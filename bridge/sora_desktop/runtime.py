"""SoraAgent runtime adapter for the SoraDesk bridge.

The bridge deliberately does not reimplement the agent.  It builds the same
provider, tool registry, memory, identity, calendar, session store, and chat
handler that SoraAgent's own channels use, then translates the chat handler's
stream snapshots into the SoraDesk protocol's incremental events.  When
streaming is disabled (or a provider cannot stream), the handler returns one
complete reply and the bridge emits a single authoritative ``message`` event.
"""

from __future__ import annotations

import logging
import threading
import time
import uuid
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from sora_agent import __version__ as SORA_VERSION
from sora_agent.approval import AutoApprovalGate
from sora_agent.calendar import CalendarItem
from sora_agent.channels.chat import CHAT_SYSTEM_PROMPT, ChatHandler
from sora_agent.channels.sessions import UnifiedSessionStore
from sora_agent.channels.types import (
    STREAM_DELTA_KIND,
    InboundMessage,
    OutboundMessage,
    TurnReply,
)
from sora_agent.delegation import (
    DelegationAgent,
    DelegationError,
    DelegationStore,
    SpecialistAgentRunner,
)
from sora_agent.files import Attachment
from sora_agent.model_catalog import (
    canonical_kind,
    models_for,
)
from sora_agent.model_catalog import (
    provider_info as catalog_provider_info,
)
from sora_agent.persona import apply_persona
from sora_agent.protocol import PREVIEW_MAX_CHARS, truncate_text
from sora_agent.provider_resolver import ProviderResolver
from sora_agent.runner import RunEvent
from sora_agent.runtime_setup import (
    approval_mode,
    build_calendar,
    build_file_understander,
    build_identity,
    build_memory,
    build_registry,
    build_scheduled_runner,
    build_sessions,
    context_window,
    desktop_settings,
    feature_enabled,
    load_runtime,
    quality_enabled,
    scheduled_enabled,
    state_root_path,
    streaming_enabled,
)
from sora_agent.scheduled import ScheduledScheduler

from .config import DesktopConfig
from .media import UploadStore
from .sessions import UNIFIED_SESSION_ID, UNIFIED_SESSION_KEY, ConversationHistory

log = logging.getLogger("sora_desktop.runtime")


Emit = Callable[[str, dict[str, Any]], None]

_TURN = threading.local()


@dataclass
class TurnContext:
    """State shared by one worker thread for the duration of a turn."""

    session_id: str
    turn_id: str
    emit: Emit
    stream: TurnStream
    tool_seq: int = 0


def _context() -> TurnContext | None:
    return getattr(_TURN, "context", None)


@dataclass
class TurnOutcome:
    status: str
    error: str = ""


class DesktopApprovals:
    """Blocking approval gate wired to the WebSocket event stream.

    Tool execution calls ``request`` on the worker thread.  The prompt is
    published immediately, and the worker waits for ``resolve`` (or timeout,
    cancellation, and shutdown, all of which fail closed).
    """

    def __init__(self, timeout: float = 300.0) -> None:
        self.timeout = max(1.0, float(timeout))
        self._pending: dict[str, PendingApproval] = {}
        self._lock = threading.Lock()

    def request(self, action: str, detail: str) -> bool:
        context = _context()
        if context is None:
            log.warning("approval requested outside a desktop turn: %s", action)
            return False
        approval_id = f"apr-{uuid.uuid4().hex[:12]}"
        deadline = time.time() + self.timeout
        pending = PendingApproval(
            approval_id=approval_id,
            session_id=context.session_id,
            turn_id=context.turn_id,
            tool=str(action),
            detail=str(detail),
            deadline=deadline,
        )
        with self._lock:
            busy = any(
                item.session_id == context.session_id
                for item in self._pending.values()
            )
            if busy:
                log.warning("approval already pending for %s", context.session_id)
                return False
            self._pending[approval_id] = pending
        try:
            context.emit(
                "approval",
                {
                    "session_id": context.session_id,
                    "turn_id": context.turn_id,
                    "approval_id": approval_id,
                    "tool": pending.tool,
                    "summary": _summary(detail),
                    "args_preview": truncate_text(detail, PREVIEW_MAX_CHARS),
                    "deadline": int(deadline * 1000),
                },
            )
            decided = pending.event.wait(self.timeout)
        finally:
            with self._lock:
                if self._pending.get(approval_id) is pending:
                    del self._pending[approval_id]
        if not decided:
            log.warning("approval timed out for %s", action)
            return False
        return bool(pending.decision)

    def resolve(self, approval_id: str, approved: bool) -> bool:
        with self._lock:
            pending = self._pending.pop(approval_id, None)
        if pending is None:
            return False
        pending.decision = bool(approved)
        pending.event.set()
        return True

    def cancel(self, session_id: str | None = None) -> bool:
        with self._lock:
            matches = [
                item
                for item in self._pending.values()
                if session_id is None or item.session_id == session_id
            ]
            for item in matches:
                self._pending.pop(item.approval_id, None)
        for item in matches:
            item.decision = False
            item.event.set()
        return bool(matches)

    def cancel_all(self) -> None:
        self.cancel(None)

    def log(self, action: str, decision: str, detail: str, actor: str = "agent") -> None:
        """Approval audit is best-effort in the desktop bridge (logged only)."""
        log.debug("approval audit %s %s %s", action, decision, actor)


@dataclass
class PendingApproval:
    approval_id: str
    session_id: str
    turn_id: str
    tool: str
    detail: str
    deadline: float
    event: threading.Event = field(default_factory=threading.Event)
    decision: bool | None = None


@dataclass
class _StreamEntry:
    message_id: str
    text: str = ""
    done: bool = False


class TurnStream:
    """Render one turn as a single assistant box.

    Provider steps within a turn can stream separately (for example narration
    before a tool call), but they all share one ``message_id``: a new step or a
    replaced snapshot clears the box with ``replaced: true`` and streams into
    it again. ``finish()`` emits the one authoritative ``message`` frame whose
    text matches what SoraAgent persists in the conversation history.
    """

    def __init__(self, session_id: str, turn_id: str, emit: Emit) -> None:
        self.session_id = session_id
        self.turn_id = turn_id
        self.emit = emit
        self._entry: _StreamEntry | None = None
        self._stream_id: str | None = None
        self._counter = 0
        self._emitted = 0

    def on_outbound(self, outbound: OutboundMessage) -> None:
        metadata = outbound.metadata if isinstance(outbound.metadata, dict) else {}
        if metadata.get("kind") != STREAM_DELTA_KIND:
            # STREAM_END closes a provider step; the turn stays open until
            # finish() sends the one authoritative final message.
            return
        stream_id = str(metadata.get("stream_id") or "default")
        self._delta(stream_id, outbound.content)

    def _delta(self, stream_id: str, snapshot: str) -> None:
        entry = self._entry
        if entry is None:
            entry = _StreamEntry(message_id=self._next_id())
            self._entry = entry
            self._stream_id = stream_id
        elif stream_id != self._stream_id:
            # A new provider step: replace the live box contents with this
            # step's text instead of opening a second assistant box.
            self._stream_id = stream_id
            if entry.text:
                self._replace(entry)
            entry.text = snapshot
            if snapshot:
                self._emit_delta(entry, snapshot)
            return
        if snapshot == entry.text:
            return
        if snapshot.startswith(entry.text):
            delta = snapshot[len(entry.text) :]
        else:
            # The handler replaced the snapshot (provider recovery).  Ask the
            # client to clear the box, then stream the new text into it.
            self._replace(entry)
            delta = snapshot
        entry.text = snapshot
        if delta:
            self._emit_delta(entry, delta)

    def _replace(self, entry: _StreamEntry) -> None:
        entry.text = ""
        self.emit(
            "message",
            {
                "session_id": self.session_id,
                "turn_id": self.turn_id,
                "message_id": entry.message_id,
                "role": "assistant",
                "text": "",
                "ts": _now_ms(),
                "replaced": True,
            },
        )

    def _emit_delta(self, entry: _StreamEntry, delta: str) -> None:
        self.emit(
            "delta",
            {
                "session_id": self.session_id,
                "turn_id": self.turn_id,
                "message_id": entry.message_id,
                "text_delta": delta,
            },
        )

    def finish(self, final_text: str) -> None:
        text = final_text if final_text.strip() else (
            self._entry.text if self._entry is not None else ""
        )
        if not text.strip():
            return
        entry = self._entry
        if entry is None:
            entry = _StreamEntry(message_id=self._next_id())
            self._entry = entry
        entry.text = text
        entry.done = True
        self._emitted += 1
        self.emit(
            "message",
            {
                "session_id": self.session_id,
                "turn_id": self.turn_id,
                "message_id": entry.message_id,
                "role": "assistant",
                "text": text,
                "ts": _now_ms(),
            },
        )

    def _next_id(self) -> str:
        self._counter += 1
        return f"{self.turn_id}-m{self._counter}"

    @property
    def emitted(self) -> int:
        return self._emitted


class DesktopRuntime:
    """The assembled SoraAgent runtime used by the bridge server."""

    def __init__(self, config: DesktopConfig) -> None:
        self.config = config
        self.settings, self.secrets, self.configured = load_runtime(
            fallback=desktop_settings
        )
        self.started_at = _now_ms()
        if not self.configured:
            log.warning(
                "no SoraAgent config found; using desktop defaults "
                "(local features on, provider=mock until `sora setup` writes one)"
            )
        self.version = SORA_VERSION

        self.uploads = UploadStore(
            max_upload_bytes=config.max_upload_mb * 1024 * 1024,
            max_fetch_bytes=config.max_fetch_mb * 1024 * 1024,
        )

        self.resolver = ProviderResolver(
            self.settings, self.secrets, fallback=desktop_settings
        )
        self.provider = self.resolver.provider()
        self.delegations = DelegationStore()
        self.registry = build_registry(
            self.settings, secrets=self.secrets, delegation_store=self.delegations
        )
        try:
            self.identity = build_identity(self.settings)
        except Exception:
            log.exception("identity initialization failed; continuing without it")
            self.identity = None
        try:
            self.memory = build_memory(self.settings, self.identity, self.secrets)
        except Exception:
            log.exception("memory initialization failed; continuing without it")
            self.memory = None

        sessions = build_sessions(self.settings)
        self.sessions = sessions
        # When persistence is disabled the catalog exposes an empty history;
        # the bridge never writes a private fallback session file.
        self.catalog = ConversationHistory(
            sessions if sessions is not None else UnifiedSessionStore(enabled=False),
            self.uploads,
        )

        calendar = build_calendar(self.settings)
        self.calendar: Any = False if calendar is False else calendar
        try:
            self.files = build_file_understander(self.settings, self.secrets)
        except Exception:
            log.exception("file understander initialization failed")
            self.files = None

        mode = approval_mode(self.settings)
        if mode == "off":
            self.approvals: Any = AutoApprovalGate()
        else:
            self.approvals = DesktopApprovals(
                timeout=self.settings.limits.approval_timeout
            )
        self.approval_mode = mode
        self.streaming = bool(config.streaming and streaming_enabled(self.settings))
        self.specialist_runner = SpecialistAgentRunner(
            self.settings,
            self.secrets,
            memory=self.memory,
            approval=self.approvals,
            max_tool_result_chars=self.settings.limits.max_tool_result_chars,
            tool_timeout=self.settings.limits.tool_timeout,
            provider_retries=self.settings.limits.provider_retries,
            store=self.delegations,
            redactor=getattr(self.identity, "redact_for_memory", None),
        )

        prompt = apply_persona(
            CHAT_SYSTEM_PROMPT,
            self.settings.agent.name,
            self.settings.agent.personality.base,
            self.settings.agent.personality.warmth,
        )
        self.handler = ChatHandler(
            self.provider,
            self.registry,
            memory=self.memory,
            identity=self.identity,
            approval_gate=self.approvals,
            sessions=self.sessions,
            quality=None if quality_enabled(self.settings) else False,
            emitter=self._on_outbound if self.streaming else None,
            max_steps=self.settings.limits.max_steps,
            max_turns=self.settings.limits.max_turns,
            max_history_messages=self.settings.limits.max_history_messages,
            max_tool_result_chars=self.settings.limits.max_tool_result_chars,
            tool_timeout=self.settings.limits.tool_timeout,
            provider_retries=self.settings.limits.provider_retries,
            on_event=self._on_run_event,
            max_stream_chars=self.settings.limits.max_stream_chars,
            system_prompt=prompt,
            calendar=None if self.calendar is False else self.calendar,
            context_window=context_window(self.settings),
            streaming=self.streaming,
            file_understander=self.files,
            specialist_runner=self.specialist_runner,
            state_enabled=feature_enabled(
                self.settings, "state", "SORA_STATE"
            ),
            state_root=state_root_path(self.settings),
            provider_resolver=self.resolver,
        )
        self._cancelled: set[str] = set()
        self._lock = threading.Lock()
        self.scheduled: ScheduledScheduler | None = None
        if scheduled_enabled(self.settings):
            try:
                scheduled_runner = build_scheduled_runner(
                    self.settings,
                    provider_resolver=self.resolver,
                    memory=self.memory,
                    sessions=self.sessions,
                )
                self.scheduled = ScheduledScheduler(scheduled_runner)
                self.scheduled.start()
            except Exception:
                log.exception("scheduled check-in initialization failed")

    # -- identity --------------------------------------------------------------

    @property
    def features(self) -> list[str]:
        # Additive request families this bridge understands.  SoraAgent has no
        # mid-turn steering; clients queue while busy.
        return ["specialists", "framework_update"]

    def limits(self) -> dict[str, int]:
        return {
            "max_upload_bytes": self.config.max_upload_mb * 1024 * 1024,
            "max_fetch_bytes": self.config.max_fetch_mb * 1024 * 1024,
        }

    def session_key(self, session_id: str | None = None) -> str:
        return UNIFIED_SESSION_KEY

    # -- turns -----------------------------------------------------------------

    def handle_turn(
        self,
        *,
        session_id: str = UNIFIED_SESSION_ID,
        turn_id: str,
        text: str,
        attachments: list[Attachment],
        emit: Emit,
        message_id: str | None = None,
        record_user: bool = True,
    ) -> TurnOutcome:
        session_id = UNIFIED_SESSION_ID
        with self._lock:
            self._cancelled.discard(session_id)
        stream = TurnStream(session_id, turn_id, emit)
        context = TurnContext(
            session_id=session_id,
            turn_id=turn_id,
            emit=emit,
            stream=stream,
        )
        _TURN.context = context
        metadata = {"message_id": message_id} if message_id else {}
        try:
            inbound = InboundMessage(
                channel="desktop",
                sender_id="desktop",
                chat_id=session_id,
                content=text,
                attachments=attachments,
                metadata=metadata,
            )
            result = self.handler.handle(inbound, record_user=record_user)
            final_text = result.text if isinstance(result, TurnReply) else str(result)
            stream.finish(final_text)
            with self._lock:
                interrupted = session_id in self._cancelled
                self._cancelled.discard(session_id)
            return TurnOutcome("interrupted" if interrupted else "completed")
        except Exception as exc:
            log.exception("desktop turn failed")
            with self._lock:
                self._cancelled.discard(session_id)
            return TurnOutcome("error", f"{type(exc).__name__}: {exc}")
        finally:
            _TURN.context = None

    def cancel(self, session_id: str | None = None) -> bool:
        stopped = self.handler.cancel()
        cancel = getattr(self.approvals, "cancel", None)
        if callable(cancel):
            stopped = cancel(UNIFIED_SESSION_ID) or stopped
        if stopped:
            with self._lock:
                self._cancelled.add(UNIFIED_SESSION_ID)
        return bool(stopped)

    def close(self) -> None:
        if self.scheduled is not None:
            try:
                self.scheduled.close()
            except Exception:
                log.exception("closing scheduled check-in failed")
        try:
            self.handler.cancel_all()
        except Exception:
            log.exception("cancelling turns during shutdown failed")
        cancel_all = getattr(self.approvals, "cancel_all", None)
        if callable(cancel_all):
            cancel_all()
        if self.memory is not None:
            try:
                self.memory.close()
            except Exception:
                log.exception("closing memory failed")

    # -- live options and editing ----------------------------------------------

    def edit_message(self, message_id: str, text: str) -> Any:
        """Replace a stored user message and drop the suffix after it."""
        return self.handler.edit_user_message(message_id, text)

    def chat_options(self) -> dict[str, Any]:
        """Return the active provider/model/reasoning options and catalog."""
        state = self.resolver.state()
        catalog_kind = canonical_kind(state.kind)
        info = catalog_provider_info(catalog_kind)
        models = [
            {
                "id": item.id,
                "label": item.label or item.id,
                "context_window": item.context_window,
                "vision": item.vision,
                "reasoning_efforts": list(item.reasoning_efforts),
                "default_reasoning_effort": item.default_reasoning_effort,
            }
            for item in models_for(catalog_kind)
        ]
        return {
            "provider": state.kind,
            "provider_label": info.label if info is not None else state.kind,
            "model": state.model,
            "reasoning_effort": state.reasoning_effort,
            "effective_reasoning_effort": (
                state.reasoning_effort or state.default_effort or None
            ),
            "default_reasoning_effort": state.default_effort or None,
            "supported_efforts": list(state.supported_efforts),
            "models": models,
        }

    def set_chat_options(self, changes: dict[str, Any]) -> dict[str, Any]:
        """Persist model/reasoning changes and rebuild the provider in place."""
        kwargs: dict[str, Any] = {}
        if "model" in changes:
            kwargs["model"] = changes["model"]
        if "reasoning_effort" in changes:
            kwargs["reasoning_effort"] = changes["reasoning_effort"]
        if not kwargs:
            raise ValueError("model or reasoning_effort is required")
        self.resolver.set_options(**kwargs)
        return self.chat_options()

    # -- chat handler callbacks ------------------------------------------------

    def _on_outbound(self, outbound: OutboundMessage) -> None:
        context = _context()
        if context is not None:
            context.stream.on_outbound(outbound)

    def _on_run_event(self, event: RunEvent) -> None:
        context = _context()
        if context is None:
            return
        if event.kind == "tool_finished":
            context.tool_seq += 1
            ok = bool(event.ok)
            summary = event.detail.strip() if event.detail else ("done" if ok else "failed")
            context.emit(
                "tool",
                {
                    "session_id": context.session_id,
                    "turn_id": context.turn_id,
                    "tool_call_id": (
                        f"{context.turn_id}-tool-{event.step}-{context.tool_seq}"
                    ),
                    "name": event.name or "tool",
                    "phase": "end" if ok else "error",
                    "summary": truncate_text(summary, 240),
                    "ok": ok,
                },
            )
        elif event.kind == "provider_retry" and self.config.send_progress:
            context.emit(
                "progress",
                {
                    "session_id": context.session_id,
                    "turn_id": context.turn_id,
                    "kind": "provider",
                    "text": "Retrying the model…",
                },
            )

    # -- read-only views -------------------------------------------------------

    def memory_stats(self) -> dict[str, Any]:
        if self.memory is None:
            root = Path.home() / ".sora_agent"
            return {
                "enabled": False,
                "root": str(root),
                "db_path": str(root / "memory" / "cortexdb.db"),
                "db_bytes": 0,
                "daily": {
                    "days": 0,
                    "messages": 0,
                    "oldest": "",
                    "newest": "",
                    "bytes": 0,
                },
                "backup": {
                    "count": 0,
                    "active": 0,
                    "daily": 0,
                    "bytes": 0,
                    "latest": "",
                },
                "sidecar": {
                    "enabled": False,
                    "binary_present": False,
                    "running": False,
                    "healthy": False,
                    "http_addr": "",
                    "grpc_addr": "",
                    "db_path": "",
                    "backup_dir": "",
                    "version": "",
                    "log": "",
                },
                "config": {},
            }
        try:
            doctor = self.memory.doctor()
        except Exception as exc:
            log.exception("memory doctor failed")
            return {
                "enabled": True,
                "root": "",
                "db_path": "",
                "db_bytes": 0,
                "daily": {"days": 0, "messages": 0, "oldest": "", "newest": "", "bytes": 0},
                "backup": {"count": 0, "active": 0, "daily": 0, "bytes": 0, "latest": ""},
                "sidecar": {},
                "config": {},
                "error": str(exc),
            }
        config = doctor.get("config") if isinstance(doctor.get("config"), dict) else {}
        db_path = str(config.get("db_path") or "")
        daily_dir = str(config.get("daily_dir") or "")
        daily = doctor.get("daily") if isinstance(doctor.get("daily"), dict) else {}
        return {
            "enabled": True,
            "root": str(config.get("root") or ""),
            "db_path": db_path,
            "db_bytes": _file_size(db_path),
            "daily": {
                "days": int(daily.get("days") or 0),
                "messages": int(daily.get("messages") or 0),
                "oldest": str(daily.get("oldest") or ""),
                "newest": str(daily.get("newest") or ""),
                "bytes": _tree_size(daily_dir),
            },
            "backup": doctor.get("backup") if isinstance(doctor.get("backup"), dict) else {},
            "sidecar": doctor.get("sidecar") if isinstance(doctor.get("sidecar"), dict) else {},
            "config": {
                "recall_mode": config.get("recall_mode"),
                "auto_dream": config.get("auto_dream"),
                "scheduler_running": config.get("scheduler_running"),
                "dream_hour_utc": config.get("dream_hour_utc"),
            },
        }

    def specialists_list(self) -> dict[str, Any]:
        agents = self.delegations.list(include_paused=True)
        return {
            "specialists": [_specialist_summary(agent) for agent in agents],
            "store": str(self.delegations.root),
        }

    def specialist_set_status(self, agent_id: str, status: str) -> dict[str, Any]:
        if status not in {"active", "paused"}:
            raise DelegationError("status must be active or paused")
        agent = self.delegations.get(agent_id)
        if agent is None:
            raise DelegationError(f"unknown specialist {agent_id!r}")
        agent.status = status
        self.delegations.save(agent)
        return _specialist_summary(agent)

    def specialist_delete(self, agent_id: str) -> dict[str, Any]:
        if not self.delegations.delete(agent_id):
            raise DelegationError(f"unknown specialist {agent_id!r}")
        return {"deleted": agent_id}

    def specialist_promote(self, agent_id: str) -> dict[str, Any]:
        agent = self.delegations.get(agent_id)
        if agent is None:
            raise DelegationError(f"unknown specialist {agent_id!r}")
        agent.metadata.pop("provisional", None)
        self.delegations.save(agent)
        return _specialist_summary(agent)

    def calendar_list(self, limit: int = 200) -> dict[str, Any]:
        if self.calendar is False or self.calendar is None:
            return {"items": [], "enabled": False, "error": None}
        try:
            items = self.calendar.list_items(
                include_completed=True,
                limit=max(1, min(500, int(limit))),
            )
        except Exception as exc:
            log.exception("calendar listing failed")
            return {"items": [], "enabled": True, "error": str(exc)}
        return {
            "items": [_calendar_item(item) for item in items],
            "enabled": True,
            "error": None,
        }


def _specialist_summary(agent: DelegationAgent) -> dict[str, Any]:
    return {
        "id": agent.id,
        "name": agent.name,
        "description": agent.description,
        "when_to_use": agent.when_to_use,
        "status": agent.status,
        "provider": agent.provider,
        "model": agent.model,
        "tools": list(agent.tools),
        "created_by": agent.created_by,
        "provisional": bool(agent.metadata.get("provisional")),
        "version": int(agent.version),
    }


def _calendar_item(item: CalendarItem) -> dict[str, Any]:
    return {
        "id": int(item.id),
        "kind": item.kind,
        "title": item.title,
        "starts_at": item.starts_at,
        "ends_at": item.ends_at,
        "due_at": item.due_at,
        "notes": item.notes,
        "importance": item.importance,
        "importance_rank": int(item.importance_rank),
        "done": bool(item.done),
        "created_at": item.created_at,
        "updated_at": item.updated_at,
        "completed_at": item.completed_at,
    }


def _summary(detail: str) -> str:
    text = detail.strip()
    if text.upper().startswith("ACTION:"):
        text = text[len("ACTION:") :].strip()
    return truncate_text(text, 240)


def _file_size(path: str) -> int:
    if not path:
        return 0
    try:
        return Path(path).stat().st_size
    except OSError:
        return 0


def _tree_size(path: str) -> int:
    if not path:
        return 0
    root = Path(path)
    total = 0
    try:
        for item in root.rglob("*"):
            if item.is_file():
                try:
                    total += item.stat().st_size
                except OSError:
                    continue
    except OSError:
        return total
    return total


def _now_ms() -> int:
    return int(time.time() * 1000)
