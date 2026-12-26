"""Read SoraAgent's unified conversation for the SoraDesk bridge.

SoraAgent persists one unified conversation record (``UNIFIED_SESSION_KEY``) and
deliberately stores no per-message timestamps or titles.  The bridge therefore
derives presentation metadata: the title comes from the first user message,
timestamps from the file's modification time, and attachment records from the
media sidecar index.  Nothing here writes to SoraAgent's store.
"""

from __future__ import annotations

import base64
import binascii
import hashlib
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from sora_agent.channels import sessions as _sessions_module
from sora_agent.channels.sessions import SessionStore
from sora_agent.providers import Message

from .media import UploadStore
from .media import public as public_attachment

CHANNEL = "desktop"
#: Shared with SoraAgent 0.5.6+; older agents accept the same keyed store.
UNIFIED_SESSION_KEY = getattr(_sessions_module, "UNIFIED_SESSION_KEY", "desktop:main")
UNIFIED_SESSION_ID = "main"
_TITLE_CHARS = 80


@dataclass(frozen=True)
class ConversationRecord:
    """The persisted unified conversation, with derived presentation metadata."""

    key: str
    path: Path
    created_at: int
    updated_at: int
    messages: list[Message]


class ConversationHistory:
    """Read the unified conversation from a ``SessionStore``."""

    def __init__(self, store: SessionStore, uploads: UploadStore | None = None) -> None:
        self.store = store
        self.uploads = uploads

    @property
    def root(self) -> Path:
        return self.store.root

    def record(self) -> ConversationRecord:
        path = self.store.path(UNIFIED_SESSION_KEY)
        now = int(time.time() * 1000)
        try:
            stat = path.stat()
        except OSError:
            stat = None
        if stat is not None:
            created_at = _created_ms(stat)
            updated_at = int(stat.st_mtime * 1000)
        else:
            created_at = updated_at = now
        return ConversationRecord(
            key=UNIFIED_SESSION_KEY,
            path=path,
            created_at=created_at,
            updated_at=updated_at,
            messages=self.store.load(UNIFIED_SESSION_KEY),
        )

    def meta(self) -> dict[str, Any]:
        record = self.record()
        visible = _visible(record.messages)
        return {
            "id": UNIFIED_SESSION_ID,
            "title": _title(visible),
            "created_at": record.created_at,
            "updated_at": record.updated_at,
            "message_count": len(visible),
            "source": CHANNEL,
        }

    def history(
        self,
        *,
        limit: int = 100,
        before: str | None = None,
    ) -> dict[str, Any]:
        record = self.record()
        visible = _visible(record.messages)
        capped = max(1, min(500, int(limit)))
        if before:
            # The cursor is an offset into the visible transcript; the bridge
            # only returns a trailing window, so pagination walks backwards.
            end = max(0, len(visible) - _decode_cursor(before))
        else:
            end = len(visible)
        start = max(0, end - capped)
        window = visible[start:end]
        attachments = self._attachment_map(record, visible, window, start)
        messages = []
        for index, message in enumerate(window, start=start):
            entry: dict[str, Any] = {
                "message_id": _message_id(record.key, index),
                "role": message.role,
                "text": message.content,
                "ts": _timestamp(record, index, len(visible)),
            }
            records = attachments.get(index)
            if records:
                entry["attachments"] = records
            messages.append(entry)
        return {
            "session_id": UNIFIED_SESSION_ID,
            "messages": messages,
            "next_cursor": (
                _encode_cursor(len(visible) - start) if start > 0 else None
            ),
        }

    # -- attachment matching ---------------------------------------------------

    def _attachment_map(
        self,
        record: ConversationRecord,
        visible: list[Message],
        window: list[Message],
        start: int,
    ) -> dict[int, list[dict[str, Any]]]:
        if self.uploads is None:
            return {}
        entries = self.uploads.attachments_for_session(record.key)
        if not entries:
            return {}
        # Everything uploaded for one chat.send shares a batch id, so history
        # can attach every file to that user message instead of one per entry.
        groups: list[list[dict[str, Any]]] = []
        by_batch: dict[str, list[dict[str, Any]]] = {}
        for entry in entries:
            batch = entry.get("batch_id")
            if isinstance(batch, str) and batch:
                group = by_batch.get(batch)
                if group is None:
                    group = []
                    by_batch[batch] = group
                    groups.append(group)
                group.append(entry)
            else:
                groups.append([entry])
        mapped: dict[int, list[dict[str, Any]]] = {}
        used: set[int] = set()
        for offset, message in enumerate(window):
            if message.role != "user":
                continue
            index = start + offset
            match = next(
                (
                    position
                    for position, group in enumerate(groups)
                    if position not in used and _group_matches(group, message.content)
                ),
                None,
            )
            if match is None:
                continue
            used.add(match)
            mapped[index] = [public_attachment(entry) for entry in groups[match]]
        return mapped


#: Backwards-compatible alias for older imports.
SessionCatalog = ConversationHistory


def _visible(messages: list[Message]) -> list[Message]:
    return [
        message
        for message in messages
        if message.role == "user"
        or (message.role == "assistant" and message.content.strip())
    ]


def _title(messages: list[Message]) -> str:
    for message in messages:
        if message.role != "user":
            continue
        text = " ".join(message.content.split())
        if text:
            if len(text) > _TITLE_CHARS:
                return text[: _TITLE_CHARS - 1].rstrip() + "…"
            return text
    return "New conversation"


def _message_id(key: str, index: int) -> str:
    digest = hashlib.sha256(f"{key}:{index}".encode()).hexdigest()[:16]
    return f"h-{digest}"


def _timestamp(record: ConversationRecord, index: int, count: int) -> int:
    if count <= 1:
        return record.updated_at
    spaced = record.updated_at - (count - 1 - index) * 1000
    return max(record.created_at, spaced)


def _created_ms(stat: Any) -> int:
    birth = getattr(stat, "st_birthtime", None)
    seconds = birth if isinstance(birth, (int, float)) and birth > 0 else stat.st_mtime
    return int(seconds * 1000)


def _encode_cursor(offset: int) -> str:
    raw = str(max(0, int(offset))).encode("ascii")
    return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")


def _decode_cursor(cursor: str | None) -> int:
    if not cursor:
        return 0
    if cursor.isdigit():
        return int(cursor)
    padding = "=" * (-len(cursor) % 4)
    try:
        raw = base64.urlsafe_b64decode(cursor + padding)
        return max(0, int(raw.decode("ascii")))
    except (binascii.Error, ValueError, UnicodeDecodeError):
        return 0


def _looks_synthetic(text: str) -> bool:
    folded = text.strip().lower()
    return folded.startswith(("[attached file", "please review the attached"))


def _group_matches(group: list[dict[str, Any]], text: str) -> bool:
    for entry in group:
        recorded = entry.get("text")
        if isinstance(recorded, str) and recorded.strip():
            if recorded == text:
                return True
        elif not text.strip() or _looks_synthetic(text):
            return True
    return False
