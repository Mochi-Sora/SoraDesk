"""WebSocket server for the SoraDesk ↔ SoraAgent bridge (Sora Protocol v2)."""

from __future__ import annotations

import asyncio
import base64
import functools
import ipaddress
import logging
import os
import signal
import subprocess
import sys
import time
import uuid
from collections.abc import Callable, Iterable, Mapping
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from typing import Any

from sora_agent import __version__ as SORA_VERSION
from sora_agent.channels.sessions import new_message_id
from sora_agent.delegation import DelegationError
from sora_agent.files import Attachment
from sora_agent.protocol import clamp_int
from sora_agent.protocol.v2 import (
    ERROR_UNAUTHORIZED as V2_ERROR_UNAUTHORIZED,
)
from sora_agent.protocol.v2 import (
    SCOPE_CHAT,
    SCOPE_CHAT_READ,
    SCOPE_MEMORY_READ,
    SCOPE_OBSERVE,
    SCOPE_UPDATE,
    DeviceToken,
    Limits,
    PairingChallenge,
    ProductProfile,
    ProtocolError,
    ProtocolServer,
    ServerInfo,
    TokenStore,
    encode_frame,
)
from sora_agent.protocol.v2 import (
    Session as V2Session,
)
from sora_agent.providers import ProviderConfigError
from websockets.asyncio.server import ServerConnection, serve
from websockets.exceptions import ConnectionClosed

from . import __version__
from .config import (
    LOG_PATH,
    DesktopConfig,
    clear_run_state,
    ensure_paths,
    write_run_state,
)
from .devices import DeviceLedger
from .errors import (
    CLOSE_HELLO_TIMEOUT,
    CLOSE_UNAUTHORIZED,
    ERROR_BAD_REQUEST,
    ERROR_BUSY,
    ERROR_INTERNAL,
    ERROR_NO_APPROVAL,
    ERROR_NO_ATTACHMENT,
    ERROR_NO_TURN,
)
from .media import UploadError
from .media import public as public_attachment
from .runtime import DesktopRuntime, TurnOutcome
from .sessions import UNIFIED_SESSION_ID

log = logging.getLogger("sora_desktop.server")

HELLO_TIMEOUT_S = 10.0
PAIRING_POLL_S = 0.75
MAX_ATTACHMENTS_PER_SEND = 24


class BridgeError(Exception):
    """A protocol-level failure that maps to an error response."""

    def __init__(self, code: str, message: str, details: dict[str, Any] | None = None) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.details = details or {}


@dataclass
class RequestOutcome:
    result: dict[str, Any]
    after: Callable[[], None] | None = None


BRIDGE_PAIRING_SCOPES = frozenset(
    {SCOPE_CHAT, SCOPE_CHAT_READ, SCOPE_MEMORY_READ, SCOPE_OBSERVE, SCOPE_UPDATE}
)

V2_EVENT_TYPES = {
    "message": "chat.message",
    "delta": "chat.delta",
    "reasoning_delta": "chat.reasoning.delta",
    "reasoning_end": "chat.reasoning.end",
    "tool": "chat.tool",
    "file_edit": "chat.file_edit",
    "progress": "chat.progress",
    "approval": "chat.approval",
    "turn.end": "chat.turn.end",
    "options.updated": "chat.options.updated",
    "message.edited": "chat.message.edited",
}

V2_ERROR_CODES = {
    "protocol_mismatch": "core.protocol_mismatch",
    "unauthorized": "core.unauthorized",
    "not_paired": "core.not_paired",
    "bad_request": "core.bad_request",
    "unsupported": "core.unsupported",
    "busy": "chat.busy",
    "no_turn": "chat.no_turn",
    "no_approval": "chat.no_approval",
    "no_attachment": "media.not_found",
    "media_gone": "media.gone",
    "too_large": "media.too_large",
    "rate_limited": "core.rate_limited",
    "internal": "core.internal",
}


class LedgerTokenStore(TokenStore):
    """Keep v2 tokens in the bridge's existing pairing ledger."""

    def __init__(self, ledger: DeviceLedger) -> None:
        self.ledger = ledger
        self._pending: dict[str, PairingChallenge] = {}

    def authenticate(self, token: str) -> DeviceToken | None:
        if not self.ledger.is_approved(token) or self.ledger.is_revoked(token):
            return None
        self.ledger.touch(token)
        return DeviceToken(token=token, device=token, scopes=BRIDGE_PAIRING_SCOPES)

    def issue(
        self,
        device: str,
        scopes: frozenset[str] | set[str],
        *,
        token: str | None = None,
        ttl_ms: int | None = None,
    ) -> DeviceToken:
        value = token or f"local-{uuid.uuid4().hex[:20]}"
        self.ledger.approve_token(value, device)
        return DeviceToken(token=value, device=device, scopes=frozenset(scopes))

    def request_pairing(
        self,
        device: str,
        scopes: frozenset[str] | set[str] = BRIDGE_PAIRING_SCOPES,
        *,
        ttl_ms: int = 0,
    ) -> PairingChallenge:
        token = f"dev-{uuid.uuid4().hex[:24]}"
        code, expires_at = self.ledger.issue_code(token)
        challenge = PairingChallenge(
            code=code,
            expires_at=int(expires_at * 1000),
            token=token,
            device=device,
            scopes=frozenset(scopes),
        )
        self._pending[code.upper()] = challenge
        return challenge

    def pending(self, code: str) -> PairingChallenge | None:
        return self._pending.get(code.upper())

    def pending_token(self, code: str) -> str | None:
        challenge = self.pending(code)
        return challenge.token if challenge is not None else None

    def approve(self, code: str) -> DeviceToken:
        challenge = self.pending(code)
        token = self.ledger.approve_code(code)
        if (
            token is None
            and challenge is not None
            and self.ledger.is_approved(challenge.token)
        ):
            token = challenge.token
        if token is None:
            raise ProtocolError(
                V2_ERROR_UNAUTHORIZED, "pairing code is unknown or expired"
            )
        self._pending.pop(code.upper(), None)
        scopes = challenge.scopes if challenge is not None else BRIDGE_PAIRING_SCOPES
        device = challenge.device if challenge is not None else token
        return DeviceToken(token=token, device=device, scopes=frozenset(scopes))

    def deny(self, code: str) -> bool:
        self._pending.pop(code.upper(), None)
        self.ledger.deny_code(code)
        return True

    def revoke(self, token: str) -> bool:
        if self.ledger.is_revoked(token):
            return True
        return self.ledger.revoke(token) is not None


class V2Connection:
    """One WebSocket connection speaking protocol v2."""

    def __init__(self, bridge: Bridge, client: Client) -> None:
        self.bridge = bridge
        self.client = client
        self.session = bridge._v2_server.new_session(
            remote=client.remote,
            loopback=bridge._trusted(client.remote),
        )

    @property
    def device_token(self) -> str:
        return self.session.token.token if self.session.token is not None else ""

    def flush(self) -> None:
        for frame in self.session.drain():
            self.client.enqueue(frame)


class _EventSink:
    def emit(self, event_type: str, payload: dict[str, Any]) -> None:
        raise NotImplementedError


class _V2EventSink(_EventSink):
    def __init__(self, bridge: Bridge, conn: V2Connection) -> None:
        self.bridge = bridge
        self.conn = conn

    def emit(self, event_type: str, payload: dict[str, Any]) -> None:
        self.bridge._emit_v2_event(self.conn, event_type, payload)


class Client:
    """One WebSocket connection, including its ordered outbound queue."""

    def __init__(self, websocket: ServerConnection, remote: str) -> None:
        self.websocket = websocket
        self.remote = remote
        self.loop = asyncio.get_running_loop()
        self.outbox: asyncio.Queue[dict[str, Any] | None] = asyncio.Queue()
        self.connected = True
        self.hello_ok = False

    @property
    def writer(self) -> asyncio.Task[None]:
        return self._writer_task

    def start(self) -> None:
        self._writer_task = self.loop.create_task(self._write_loop())

    def enqueue(self, frame: dict[str, Any]) -> None:
        if self.connected:
            self.outbox.put_nowait(frame)

    async def close(self, code: int = 1000, reason: str = "", *, flush: bool = True) -> None:
        if not self.connected:
            return
        self.connected = False
        if flush:
            try:
                await asyncio.wait_for(self.outbox.join(), timeout=1.0)
            except TimeoutError:
                log.debug("timed out flushing the outbound queue")
        self.outbox.put_nowait(None)
        try:
            await self.websocket.close(code, reason)
        except Exception:
            log.debug("close failed", exc_info=True)

    async def wait_closed(self) -> None:
        try:
            await self._writer_task
        except asyncio.CancelledError:
            pass
        except Exception:
            log.debug("writer task ended with an error", exc_info=True)

    async def _write_loop(self) -> None:
        while True:
            frame = await self.outbox.get()
            try:
                if frame is None:
                    return
                await self.websocket.send(encode_frame(frame))
            except ConnectionClosed:
                self.connected = False
                return
            except Exception:
                self.connected = False
                log.debug("send failed", exc_info=True)
                return
            finally:
                self.outbox.task_done()


class Bridge:
    """Owns the socket server, the SoraAgent runtime, and pairing state."""

    def __init__(self, config: DesktopConfig, *, launch_mode: str = "foreground") -> None:
        self.config = config
        self.launch_mode = launch_mode
        self.ledger = DeviceLedger()
        self.runtime = DesktopRuntime(config)
        self.executor = ThreadPoolExecutor(
            max_workers=max(4, min(16, (os.cpu_count() or 4) * 2)),
            thread_name_prefix="soradsk-turn",
        )
        self._clients: set[Client] = set()
        self._active_turns: dict[str, str] = {}
        self._v2_connections: set[V2Connection] = set()
        self._v2_by_session: dict[V2Session, V2Connection] = {}
        self._v2_tokens = LedgerTokenStore(self.ledger)
        self._v2_server = ProtocolServer(
            info=ServerInfo(
                name="SoraAgent",
                version=SORA_VERSION,
                adapter="sora-desktop",
                adapter_version=__version__,
            ),
            limits=Limits(
                max_frame_bytes=max(
                    1024 * 1024,
                    int(config.max_upload_mb * 1024 * 1024 * 4 / 3) + 1024 * 1024,
                ),
                max_upload_bytes=config.max_upload_mb * 1024 * 1024,
                max_fetch_bytes=config.max_fetch_mb * 1024 * 1024,
                max_inflight=8,
                replay_window=256,
                hello_timeout_ms=int(HELLO_TIMEOUT_S * 1000),
            ),
            token_store=self._v2_tokens,
            trust_loopback=True,
            event_topics=("chat",),
            products={
                "soradesk": ProductProfile(),
                "soraavatar": ProductProfile(scopes=frozenset({SCOPE_OBSERVE})),
            },
        )
        self._register_v2_handlers()
        self._update_started = False
        self._server: Any = None
        self._watch_task: asyncio.Task[None] | None = None
        self._stop = asyncio.Event()
        self._loop: asyncio.AbstractEventLoop | None = None
        self.port = config.port

    # -- lifecycle -------------------------------------------------------------

    async def run(self) -> None:
        ensure_paths()
        self._loop = asyncio.get_running_loop()
        max_frame = max(
            1024 * 1024,
            int(self.config.max_upload_mb * 1024 * 1024 * 4 / 3) + 1024 * 1024,
        )
        self._server = await serve(
            self._handle,
            self.config.host,
            self.config.port,
            max_size=max_frame,
            max_queue=32,
            ping_interval=20,
            ping_timeout=20,
            close_timeout=5,
        )
        socket = next(iter(self._server.sockets), None)
        self.port = int(socket.getsockname()[1]) if socket is not None else self.config.port
        write_run_state(
            port=self.port,
            host=self.config.host,
            launch_mode=self.launch_mode,
            log_path=LOG_PATH,
        )
        self._install_signal_handlers()
        self._watch_task = asyncio.create_task(self._watch_pairings())
        log.info(
            "SoraDesk bridge listening on ws://%s:%s (approval=%s, streaming=%s)",
            self.config.host,
            self.port,
            self.runtime.approval_mode,
            "on" if self.runtime.streaming else "off",
        )
        try:
            await self._stop.wait()
        finally:
            await self._shutdown()

    def stop(self) -> None:
        self._stop.set()

    def _install_signal_handlers(self) -> None:
        loop = asyncio.get_running_loop()
        for sig in (signal.SIGINT, signal.SIGTERM):
            try:
                loop.add_signal_handler(sig, self._stop.set)
            except (NotImplementedError, RuntimeError, ValueError):
                pass

    async def _shutdown(self) -> None:
        log.info("SoraDesk bridge shutting down")
        if self._watch_task is not None:
            self._watch_task.cancel()
        self.runtime.close()
        for client in list(self._clients):
            await client.close(1011, "bridge stopping")
        self._server.close()
        await self._server.wait_closed()
        clients = list(self._clients)
        if clients:
            await asyncio.gather(*(client.wait_closed() for client in clients), return_exceptions=True)
        self.executor.shutdown(wait=False, cancel_futures=True)
        clear_run_state(pid=os.getpid())

    # -- connection ------------------------------------------------------------

    async def _handle(self, websocket: ServerConnection) -> None:
        remote = _peer_ip(websocket)
        client = Client(websocket, remote)
        client.start()
        self._clients.add(client)
        log.info("connection from %s", remote)
        deadline = asyncio.get_running_loop().time() + HELLO_TIMEOUT_S
        conn = self._new_v2_connection(client)
        try:
            while True:
                raw = await self._recv(websocket, client, deadline)
                if raw is None:
                    return
                await self._handle_v2(conn, raw)
                if conn.session.close_code is not None or not client.connected:
                    return
        except (ConnectionClosed, asyncio.CancelledError):
            pass
        finally:
            self._clients.discard(client)
            self._v2_connections.discard(conn)
            self._v2_by_session.pop(conn.session, None)
            self._v2_server.close_session(conn.session)
            if conn.device_token:
                self.runtime.uploads.release(conn.device_token)
            await client.close()
            await client.wait_closed()
            log.info("connection from %s closed", remote)

    def _new_v2_connection(self, client: Client) -> V2Connection:
        conn = V2Connection(self, client)
        self._v2_connections.add(conn)
        self._v2_by_session[conn.session] = conn
        return conn

    async def _handle_v2(self, conn: V2Connection, raw: str) -> None:
        frames = await self._v2_server.process(conn.session, raw)
        for frame in frames:
            conn.client.enqueue(frame)
        if conn.session.hello_received:
            conn.client.hello_ok = True
        if conn.session.close_code is not None and conn.client.connected:
            await conn.client.close(conn.session.close_code, "protocol closed")

    async def _recv(
        self, websocket: ServerConnection, client: Client, deadline: float
    ) -> str | None:
        try:
            if not client.hello_ok:
                remaining = deadline - asyncio.get_running_loop().time()
                if remaining <= 0:
                    await client.close(CLOSE_HELLO_TIMEOUT, "hello timeout")
                    return None
                raw = await asyncio.wait_for(websocket.recv(), timeout=remaining)
            else:
                raw = await websocket.recv()
        except TimeoutError:
            await client.close(CLOSE_HELLO_TIMEOUT, "hello timeout")
            return None
        except ConnectionClosed:
            return None
        if isinstance(raw, bytes):
            return None
        return raw

    def _trusted(self, remote: str) -> bool:
        if not self.config.trust_localhost:
            return False
        try:
            address = ipaddress.ip_address(remote)
        except ValueError:
            return remote in {"localhost", "ip6-localhost"}
        mapped = getattr(address, "ipv4_mapped", None)
        if mapped is not None:
            address = mapped
        return address.is_loopback

    async def _watch_pairings(self) -> None:
        last_prune = 0.0
        while True:
            try:
                await asyncio.sleep(PAIRING_POLL_S)
                now = asyncio.get_running_loop().time()
                if now - last_prune >= 60.0:
                    last_prune = now
                    self.runtime.uploads.prune()
                for conn in list(self._v2_connections):
                    session = conn.session
                    if not session.authenticated and session.pending_code:
                        code = session.pending_code
                        token = self._v2_tokens.pending_token(code)
                        if token and self.ledger.is_approved(token):
                            try:
                                self._v2_server.approve_pairing(code)
                            except ProtocolError:
                                log.debug("v2 pairing approval failed", exc_info=True)
                            else:
                                conn.flush()
                        elif token and self.ledger.code_for_token(token) is None:
                            self._v2_server.deny_pairing(code)
                            conn.flush()
                    elif (
                        session.authenticated
                        and session.token is not None
                        and self.ledger.is_revoked(session.token.token)
                    ):
                        self._v2_server.revoke_token(session.token.token)
                        conn.flush()
                        await conn.client.close(CLOSE_UNAUTHORIZED, "revoked")
                        self._v2_connections.discard(conn)
                        self._v2_by_session.pop(session, None)
            except asyncio.CancelledError:
                return
            except Exception:
                log.exception("pairing watcher failed")

    # -- requests --------------------------------------------------------------

    def _framework_update(self) -> RequestOutcome:
        """Start `sora-desktop update` and let it restart this bridge.

        The updater runs in a new session and waits briefly, so this response
        reaches the client before the bridge is stopped.  Paired devices may
        request it; the update runs in the bridge's own Python environment and
        its output goes to the bridge log.
        """
        if self._update_started:
            raise BridgeError(ERROR_BUSY, "a framework update is already starting")
        LOG_PATH.parent.mkdir(parents=True, exist_ok=True)
        handle = LOG_PATH.open("ab", buffering=0)
        try:
            subprocess.Popen(
                [
                    sys.executable,
                    "-m",
                    "sora_desktop",
                    "update",
                    "--delay",
                    "1.0",
                ],
                stdin=subprocess.DEVNULL,
                stdout=handle,
                stderr=handle,
                start_new_session=True,
                close_fds=True,
            )
        except OSError as exc:
            raise BridgeError(
                ERROR_INTERNAL, f"could not start the framework update: {exc}"
            ) from exc
        finally:
            handle.close()
        self._update_started = True
        log.info("framework update requested; restarting the bridge shortly")
        return RequestOutcome({"started": True, "restart": True})

    # -- v2 adapter ------------------------------------------------------------

    def _register_v2_handlers(self) -> None:
        self._v2_register("chat.send", self._v2_chat_send)
        self._v2_register("chat.history", self._v2_chat_history, scopes={SCOPE_CHAT_READ})
        self._v2_register(
            "chat.options",
            self._v2_chat_options,
            scopes={SCOPE_CHAT_READ},
            capability="chat.options",
        )
        self._v2_register(
            "chat.options.set",
            self._v2_chat_options_set,
            scopes={SCOPE_CHAT},
            capability="chat.options",
        )
        self._v2_register("chat.edit", self._v2_chat_edit, scopes={SCOPE_CHAT})
        self._v2_register("chat.interrupt", self._v2_interrupt)
        self._v2_register("chat.approve", self._v2_approve)
        self._v2_register("chat.deny", self._v2_deny)
        self._v2_register("memory.stats", self._v2_memory_stats)
        self._v2_register("specialists.list", self._v2_specialists_list, scopes={SCOPE_CHAT})
        self._v2_register(
            "specialists.set_status",
            self._v2_specialist_set_status,
            scopes={SCOPE_CHAT},
        )
        self._v2_register(
            "specialists.delete", self._v2_specialist_delete, scopes={SCOPE_CHAT}
        )
        self._v2_register(
            "specialists.promote", self._v2_specialist_promote, scopes={SCOPE_CHAT}
        )
        self._v2_register("calendar.list", self._v2_calendar_list, scopes={SCOPE_CHAT_READ})
        self._v2_register("media.upload", self._v2_media_upload, scopes={SCOPE_CHAT})
        self._v2_register("media.fetch", self._v2_media_fetch, scopes={SCOPE_CHAT_READ})
        self._v2_register("core.update", self._v2_update, scopes={SCOPE_UPDATE})

    def _v2_register(
        self,
        request_type: str,
        handler: Callable[[V2Session, dict[str, Any]], Any],
        *,
        scopes: Iterable[str] | None = None,
        capability: str | None = None,
    ) -> None:
        """Adapt a dict-typed bridge handler to the core's Mapping-based Handler."""

        def adapted(session: V2Session, params: Mapping[str, Any]) -> Any:
            return handler(session, dict(params))

        self._v2_server.register(
            request_type, adapted, scopes=scopes, capability=capability
        )

    def _v2_conn(self, session: V2Session) -> V2Connection:
        conn = self._v2_by_session.get(session)
        if conn is None:
            raise ProtocolError("core.internal", "unknown v2 session")
        return conn

    def _v2_error(self, exc: BridgeError) -> ProtocolError:
        return ProtocolError(
            V2_ERROR_CODES.get(exc.code, "core.internal"),
            exc.message,
            exc.details,
            retryable=exc.code == ERROR_BUSY,
        )

    def _v2_call(self, fn: Callable[[], dict[str, Any]]) -> dict[str, Any]:
        try:
            return fn()
        except BridgeError as exc:
            raise self._v2_error(exc) from exc

    def _v2_chat_send(
        self, session: V2Session, params: dict[str, Any]
    ) -> dict[str, Any]:
        conn = self._v2_conn(session)
        try:
            outcome = self._chat_send(
                conn.device_token, params, _V2EventSink(self, conn)
            )
        except BridgeError as exc:
            raise self._v2_error(exc) from exc
        if outcome.after is not None:
            asyncio.get_running_loop().call_soon(outcome.after)
        return outcome.result

    def _v2_chat_options(
        self, _session: V2Session, _params: dict[str, Any]
    ) -> Any:
        return self._run_options(self.runtime.chat_options)

    def _v2_chat_options_set(
        self, _session: V2Session, params: dict[str, Any]
    ) -> Any:
        return self._apply_options(params)

    def _run_options(self, fn: Callable[[], dict[str, Any]]) -> Any:
        async def run() -> dict[str, Any]:
            return await asyncio.get_running_loop().run_in_executor(
                self.executor, fn
            )

        return run()

    def _apply_options(self, params: dict[str, Any]) -> Any:
        async def run() -> dict[str, Any]:
            changes: dict[str, Any] = {}
            for key in ("model", "reasoning_effort"):
                if key not in params:
                    continue
                value = params[key]
                if value is not None and not isinstance(value, str):
                    raise self._v2_error(
                        BridgeError(
                            ERROR_BAD_REQUEST,
                            f"{key} must be a string or null",
                        )
                    )
                changes[key] = value
            if not changes:
                raise self._v2_error(
                    BridgeError(
                        ERROR_BAD_REQUEST,
                        "model or reasoning_effort is required",
                    )
                )
            try:
                options = await asyncio.get_running_loop().run_in_executor(
                    self.executor,
                    functools.partial(self.runtime.set_chat_options, changes),
                )
            except (ValueError, ProviderConfigError, ImportError) as exc:
                raise self._v2_error(
                    BridgeError(ERROR_BAD_REQUEST, str(exc))
                ) from exc
            self._publish_v2_event(
                "chat", _v2_event_name("options.updated"), options, None
            )
            return options

        return run()

    def _v2_chat_edit(
        self, session: V2Session, params: dict[str, Any]
    ) -> dict[str, Any]:
        conn = self._v2_conn(session)
        try:
            outcome = self._chat_edit(
                conn.device_token, params, _V2EventSink(self, conn)
            )
        except BridgeError as exc:
            raise self._v2_error(exc) from exc
        if outcome.after is not None:
            asyncio.get_running_loop().call_soon(outcome.after)
        return outcome.result

    def _v2_interrupt(
        self, _session: V2Session, params: dict[str, Any]
    ) -> dict[str, Any]:
        return self._v2_call(lambda: self._interrupt(params).result)

    def _v2_approve(
        self, _session: V2Session, params: dict[str, Any]
    ) -> dict[str, Any]:
        return self._v2_call(lambda: self._resolve_approval(True, params).result)

    def _v2_deny(
        self, _session: V2Session, params: dict[str, Any]
    ) -> dict[str, Any]:
        return self._v2_call(lambda: self._resolve_approval(False, params).result)

    async def _v2_chat_history(
        self, _session: V2Session, params: dict[str, Any]
    ) -> dict[str, Any]:
        try:
            raw_limit = params.get("limit")
            if raw_limit is not None and (
                isinstance(raw_limit, bool)
                or not isinstance(raw_limit, (int, float))
            ):
                raise BridgeError(ERROR_BAD_REQUEST, "limit must be a number")
            limit = clamp_int(raw_limit, 100, 1, 500)
            before = params.get("before")
            if before is not None and not isinstance(before, str):
                raise BridgeError(ERROR_BAD_REQUEST, "before must be a string or null")
            return await asyncio.get_running_loop().run_in_executor(
                self.executor,
                functools.partial(
                    self.runtime.catalog.history,
                    limit=limit,
                    before=before if isinstance(before, str) else None,
                ),
            )
        except BridgeError as exc:
            raise self._v2_error(exc) from exc


    async def _v2_memory_stats(
        self, _session: V2Session, _params: dict[str, Any]
    ) -> dict[str, Any]:
        return await asyncio.get_running_loop().run_in_executor(
            self.executor, self.runtime.memory_stats
        )

    async def _v2_specialists_list(
        self, _session: V2Session, _params: dict[str, Any]
    ) -> dict[str, Any]:
        return await asyncio.get_running_loop().run_in_executor(
            self.executor, self.runtime.specialists_list
        )

    async def _v2_specialist_set_status(
        self, _session: V2Session, params: dict[str, Any]
    ) -> dict[str, Any]:
        try:
            agent_id = _require_string(params, "id")
            status = _require_string(params, "status")
            return await asyncio.get_running_loop().run_in_executor(
                self.executor,
                functools.partial(self.runtime.specialist_set_status, agent_id, status),
            )
        except DelegationError as exc:
            raise self._v2_error(
                BridgeError(ERROR_BAD_REQUEST, str(exc))
            ) from exc
        except BridgeError as exc:
            raise self._v2_error(exc) from exc

    async def _v2_specialist_delete(
        self, _session: V2Session, params: dict[str, Any]
    ) -> dict[str, Any]:
        try:
            agent_id = _require_string(params, "id")
            return await asyncio.get_running_loop().run_in_executor(
                self.executor,
                functools.partial(self.runtime.specialist_delete, agent_id),
            )
        except DelegationError as exc:
            raise self._v2_error(
                BridgeError(ERROR_BAD_REQUEST, str(exc))
            ) from exc
        except BridgeError as exc:
            raise self._v2_error(exc) from exc

    async def _v2_specialist_promote(
        self, _session: V2Session, params: dict[str, Any]
    ) -> dict[str, Any]:
        try:
            agent_id = _require_string(params, "id")
            return await asyncio.get_running_loop().run_in_executor(
                self.executor,
                functools.partial(self.runtime.specialist_promote, agent_id),
            )
        except DelegationError as exc:
            raise self._v2_error(
                BridgeError(ERROR_BAD_REQUEST, str(exc))
            ) from exc
        except BridgeError as exc:
            raise self._v2_error(exc) from exc

    async def _v2_calendar_list(
        self, _session: V2Session, params: dict[str, Any]
    ) -> dict[str, Any]:
        raw_limit = params.get("limit")
        if raw_limit is not None and (
            isinstance(raw_limit, bool)
            or not isinstance(raw_limit, (int, float))
        ):
            raise self._v2_error(BridgeError(ERROR_BAD_REQUEST, "limit must be a number"))
        limit = clamp_int(raw_limit, 200, 1, 500)
        return await asyncio.get_running_loop().run_in_executor(
            self.executor, functools.partial(self.runtime.calendar_list, limit)
        )

    async def _v2_media_upload(
        self, session: V2Session, params: dict[str, Any]
    ) -> dict[str, Any]:
        conn = self._v2_conn(session)
        try:
            outcome = await asyncio.get_running_loop().run_in_executor(
                self.executor, functools.partial(self._upload, conn.device_token, params)
            )
            return outcome.result
        except BridgeError as exc:
            raise self._v2_error(exc) from exc

    async def _v2_media_fetch(
        self, _session: V2Session, params: dict[str, Any]
    ) -> dict[str, Any]:
        try:
            outcome = await asyncio.get_running_loop().run_in_executor(
                self.executor, functools.partial(self._fetch, params)
            )
            return outcome.result
        except BridgeError as exc:
            raise self._v2_error(exc) from exc

    def _v2_update(
        self, _session: V2Session, _params: dict[str, Any]
    ) -> dict[str, Any]:
        return self._v2_call(lambda: self._framework_update().result)

    def _chat_send(
        self, device_token: str, params: dict[str, Any], sink: _EventSink
    ) -> RequestOutcome:
        # The conversation is unified; any client-supplied session_id is ignored.
        session_id = UNIFIED_SESSION_ID

        text = params.get("text")
        if not isinstance(text, str):
            raise BridgeError(ERROR_BAD_REQUEST, "text must be a string")
        raw_ids = params.get("attachments", [])
        if raw_ids is None:
            raw_ids = []
        if not isinstance(raw_ids, list) or any(
            not isinstance(item, str) for item in raw_ids
        ):
            raise BridgeError(ERROR_BAD_REQUEST, "attachments must be an array of ids")
        if len(raw_ids) > MAX_ATTACHMENTS_PER_SEND:
            raise BridgeError(
                ERROR_BAD_REQUEST,
                f"at most {MAX_ATTACHMENTS_PER_SEND} attachments per message",
            )
        if not text.strip() and not raw_ids:
            raise BridgeError(ERROR_BAD_REQUEST, "text or an attachment is required")

        token = device_token or ""
        uploads = self.runtime.uploads
        records = []
        for attachment_id in raw_ids:
            record = uploads.pending(attachment_id, token)
            if record is None:
                raise BridgeError(
                    ERROR_NO_ATTACHMENT,
                    f"attachment {attachment_id} is unknown, expired, or not yours",
                )
            records.append(record)
        if self._active_turns.get(session_id):
            raise BridgeError(ERROR_BUSY, "a turn is already running")

        if not text.strip():
            # SoraAgent stores the user content verbatim, and some providers
            # reject an empty user message. Name the files instead of sending "".
            names = ", ".join(record.name for record in records)
            text = f"See attached: {names}"

        attachments: list[Attachment] = []
        try:
            for record in records:
                data = record.path.read_bytes()
                attachments.append(
                    Attachment(
                        filename=record.name,
                        mime_type=record.mime,
                        kind="" if record.kind == "file" else record.kind,
                        file_id=record.attachment_id,
                        data=data,
                        metadata={
                            "attachment_id": record.attachment_id,
                            "duration_ms": record.duration_ms,
                        },
                    )
                )
        except OSError as exc:
            raise BridgeError(ERROR_INTERNAL, "failed to read an uploaded attachment") from exc

        consumed = []
        for attachment_id in raw_ids:
            record = uploads.consume(attachment_id, token)
            if record is None:
                raise BridgeError(ERROR_NO_ATTACHMENT, f"attachment {attachment_id} expired")
            consumed.append(record)

        key = self.runtime.session_key(session_id)
        turn_id = f"turn-{uuid.uuid4().hex[:12]}"
        message_id = new_message_id()
        for record in consumed:
            uploads.remember(record, key, text, batch_id=message_id)
        self._active_turns[session_id] = turn_id

        def after() -> None:
            sink.emit(
                "message",
                {
                    "session_id": session_id,
                    "turn_id": turn_id,
                    "message_id": message_id,
                    "role": "user",
                    "text": text,
                    "ts": _now_ms(),
                    "attachments": [public_attachment(record) for record in consumed],
                },
            )
            asyncio.create_task(
                self._run_turn(
                    sink,
                    session_id=session_id,
                    turn_id=turn_id,
                    text=text,
                    attachments=attachments,
                    message_id=message_id,
                )
            )

        return RequestOutcome({"session_id": session_id, "turn_id": turn_id}, after)

    def _chat_edit(
        self, device_token: str, params: dict[str, Any], sink: _EventSink
    ) -> RequestOutcome:
        session_id = UNIFIED_SESSION_ID
        message_id = _require_string(params, "message_id")
        text = params.get("text")
        if not isinstance(text, str):
            raise BridgeError(ERROR_BAD_REQUEST, "text must be a string")
        if not text.strip():
            raise BridgeError(ERROR_BAD_REQUEST, "text must not be empty")
        if self._active_turns.get(session_id):
            raise BridgeError(ERROR_BUSY, "a turn is already running")
        edited = self.runtime.edit_message(message_id, text)
        if edited is None:
            raise BridgeError(
                ERROR_BAD_REQUEST, "unknown user message or the message cannot be edited"
            )
        turn_id = f"turn-{uuid.uuid4().hex[:12]}"
        self._active_turns[session_id] = turn_id

        def after() -> None:
            self._publish_v2_event(
                "chat",
                _v2_event_name("message.edited"),
                {
                    "session_id": session_id,
                    "message_id": message_id,
                    "text": text,
                    "ts": _now_ms(),
                },
                None,
            )
            asyncio.create_task(
                self._run_turn(
                    sink,
                    session_id=session_id,
                    turn_id=turn_id,
                    text=text,
                    attachments=[],
                    message_id=message_id,
                    record_user=False,
                )
            )

        return RequestOutcome(
            {"session_id": session_id, "turn_id": turn_id, "message_id": message_id},
            after,
        )

    def _interrupt(self, params: dict[str, Any]) -> RequestOutcome:
        raw_session = params.get("session_id")
        if raw_session is not None and not isinstance(raw_session, str):
            raise BridgeError(ERROR_BAD_REQUEST, "session_id must be a string or null")
        session_id = UNIFIED_SESSION_ID
        turn_id = _require_string(params, "turn_id")
        if self._active_turns.get(session_id) != turn_id:
            raise BridgeError(ERROR_NO_TURN, "that turn is not running")
        stopped = self.runtime.cancel(session_id)
        return RequestOutcome({"interrupted": bool(stopped)})

    def _resolve_approval(
        self, approved: bool, params: dict[str, Any]
    ) -> RequestOutcome:
        approval_id = _require_string(params, "approval_id")
        resolve = getattr(self.runtime.approvals, "resolve", None)
        if not callable(resolve) or not resolve(approval_id, approved):
            raise BridgeError(
                ERROR_NO_APPROVAL, f"approval {approval_id} is not pending"
            )
        return RequestOutcome({"approval_id": approval_id, "approved": approved})

    def _emit_v2_event(
        self, conn: V2Connection, event_type: str, payload: dict[str, Any]
    ) -> None:
        loop = self._loop
        if loop is None or loop.is_closed():
            return
        loop.call_soon_threadsafe(self._deliver_v2_event, conn, event_type, payload)
        mapped = _v2_event_name(event_type)
        loop.call_soon_threadsafe(
            self._publish_v2_event,
            _v2_topic(mapped),
            mapped,
            payload,
            conn.session,
        )

    def _deliver_v2_event(
        self, conn: V2Connection, event_type: str, payload: dict[str, Any]
    ) -> None:
        if not conn.client.connected:
            return
        conn.session.send_event(_v2_event_name(event_type), payload)
        conn.flush()

    def _publish_v2_event(
        self,
        topic: str,
        event_type: str,
        payload: dict[str, Any],
        exclude: V2Session | None,
    ) -> None:
        """Fan an event into the v2 hub and flush the subscriber connections."""
        try:
            recipients = self._v2_server.publish(
                topic, event_type, payload, exclude=exclude
            )
        except ProtocolError:
            log.debug("dropping event for undeclared topic %s", topic, exc_info=True)
            return
        for session in dict.fromkeys(recipients):
            conn = self._v2_by_session.get(session)
            if conn is not None:
                conn.flush()

    def _upload(self, device_token: str, params: dict[str, Any]) -> RequestOutcome:
        name = params.get("name")
        mime = params.get("mime")
        kind = params.get("kind")
        data = params.get("data")
        duration = params.get("duration_ms")
        if not isinstance(name, str) or not name.strip():
            raise BridgeError(ERROR_BAD_REQUEST, "name must be a non-empty string")
        if not isinstance(mime, str):
            raise BridgeError(ERROR_BAD_REQUEST, "mime must be a string")
        if not isinstance(kind, str):
            raise BridgeError(ERROR_BAD_REQUEST, "kind must be a string")
        if not isinstance(data, str):
            raise BridgeError(ERROR_BAD_REQUEST, "data must be base64 text")
        duration_ms = None
        if isinstance(duration, (int, float)) and not isinstance(duration, bool):
            duration_ms = max(0, int(duration))
        try:
            record = self.runtime.uploads.store(
                device_token or "",
                kind=kind,
                data=data,
                name=name,
                mime=mime,
                duration_ms=duration_ms,
            )
        except UploadError as exc:
            raise BridgeError(exc.code, exc.message, exc.details) from exc
        return RequestOutcome(public_attachment(record))

    def _fetch(self, params: dict[str, Any]) -> RequestOutcome:
        attachment_id = _require_string(params, "attachment_id")
        key = self.runtime.session_key()
        try:
            entry, data = self.runtime.uploads.fetch(key, attachment_id)
        except UploadError as exc:
            raise BridgeError(exc.code, exc.message, exc.details) from exc
        result = public_attachment(entry)
        result["data"] = base64.b64encode(data).decode("ascii")
        return RequestOutcome(result)

    # -- turn execution --------------------------------------------------------

    async def _run_turn(
        self,
        sink: _EventSink,
        *,
        session_id: str,
        turn_id: str,
        text: str,
        attachments: list[Attachment],
        message_id: str | None = None,
        record_user: bool = True,
    ) -> None:
        loop = asyncio.get_running_loop()
        outcome: TurnOutcome
        try:
            outcome = await loop.run_in_executor(
                self.executor,
                functools.partial(
                    self.runtime.handle_turn,
                    session_id=session_id,
                    turn_id=turn_id,
                    text=text,
                    attachments=attachments,
                    message_id=message_id,
                    record_user=record_user,
                    emit=lambda event_type, payload: sink.emit(event_type, payload),
                ),
            )
        except Exception as exc:
            log.exception("desktop turn crashed")
            outcome = TurnOutcome("error", f"{type(exc).__name__}: {exc}")
        finally:
            self._active_turns.pop(session_id, None)
        payload: dict[str, Any] = {
            "session_id": session_id,
            "turn_id": turn_id,
            "status": outcome.status,
        }
        if outcome.error:
            payload["error"] = outcome.error
        sink.emit("turn.end", payload)


def _require_string(params: dict[str, Any], name: str) -> str:
    value = params.get(name)
    if not isinstance(value, str) or not value.strip():
        raise BridgeError(ERROR_BAD_REQUEST, f"{name} must be a non-empty string")
    return value.strip()


def _v2_event_name(event_type: str) -> str:
    return V2_EVENT_TYPES.get(event_type, f"chat.{event_type}")


def _v2_topic(_event_type: str) -> str:
    return "chat"


def _peer_ip(websocket: ServerConnection) -> str:
    address = getattr(websocket, "remote_address", None)
    if isinstance(address, tuple) and address:
        return str(address[0])
    return ""


def _now_ms() -> int:
    return int(time.time() * 1000)


def _token_prefix(token: str | None) -> str:
    return f"{token[:10]}…" if token else "?"
