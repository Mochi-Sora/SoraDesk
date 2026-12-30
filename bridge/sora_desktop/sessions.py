"""Read SoraAgent's unified conversation for the SoraDesk bridge.

SoraAgent persists one unified conversation record at
``<session root>/history.json`` (default ``~/.sora_agent/session/history.json``).
The bridge reads that single file fresh on every ``chat.history`` request and
derives presentation metadata (timestamps fall back only for old records that
predate stored timestamps; attachments come from the media sidecar index).
Nothing here writes to SoraAgent's store.
"""

from __future__ import annotations

import base64
import binascii
import hashlib
import time
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from sora_agent.channels.sessions import (
    UNIFIED_SESSION_ID,
    UNIFIED_SESSION_KEY,
    SessionEntry,
    UnifiedSessionStore,
)

from .media import UploadStore
from .media import public as public_attachment


@dataclass(frozen=True)
class ConversationRecord:
    """The persisted unified conversation, with derived presentation metadata."""

    key: str
    path: Path
    created_at: int
    updated_at: int
    entries: list[SessionEntry]


class ConversationHistory:
    """Read the one unified conversation from a ``UnifiedSessionStore``."""

    def __init__(
        self, store: UnifiedSessionStore, uploads: UploadStore | None = None
    ) -> None:
        self.store = store
        self.uploads = uploads

    @property
    def root(self) -> Path:
        return self.store.root

    def record(self) -> ConversationRecord:
        path = self.store.path()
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
            entries=self.store.entries(),
        )

    def history(
        self,
        *,
        limit: int = 100,
        before: str | None = None,
    ) -> dict[str, Any]:
        record = self.record()
        visible = _visible(record.entries)
        capped = max(1, min(500, int(limit)))
        if before:
            # The cursor is an offset into the visible transcript; the bridge
            # only returns a trailing window, so pagination walks backwards.
            end = max(0, len(visible) - _decode_cursor(before))
        else:
            end = len(visible)
        start = max(0, end - capped)
        window = visible[start:end]
        attachments = self._attachment_map(record, window, start, len(visible))
        messages = []
        for index, entry in enumerate(window, start=start):
            message = entry.message
            item: dict[str, Any] = {
                "message_id": message.message_id or _message_id(record.key, index),
                "role": message.role,
                "text": message.content,
                "ts": _timestamp(record, entry, index, len(visible)),
            }
            records = attachments.get(index)
            if records:
                item["attachments"] = records
            messages.append(item)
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
        window: list[SessionEntry],
        start: int,
        count: int,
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
        for offset, item in enumerate(window):
            message = item.message
            if message.role != "user":
                continue
            index = start + offset
            candidates = [
                position
                for position, group in enumerate(groups)
                if position not in used and _group_matches(group, message.content)
            ]
            if not candidates:
                continue
            message_ts = _timestamp(record, item, index, count)
            # Identical user messages can appear more than once; attach the
            # group whose upload time is closest to this entry's timestamp.
            match = min(
                candidates,
                key=lambda position: (
                    *_group_distance(groups[position], message_ts),
                    position,
                ),
            )
            used.add(match)
            mapped[index] = [public_attachment(entry) for entry in groups[match]]
        return mapped


def _visible(entries: list[SessionEntry]) -> list[SessionEntry]:
    return [
        entry
        for entry in entries
        if entry.message.role == "user"
        or (entry.message.role == "assistant" and entry.message.content.strip())
    ]


def _message_id(key: str, index: int) -> str:
    digest = hashlib.sha256(f"{key}:{index}".encode()).hexdigest()[:16]
    return f"h-{digest}"


def _entry_ms(ts: str) -> int | None:
    text = str(ts or "").strip()
    if not text:
        return None
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    try:
        moment = datetime.fromisoformat(text)
    except ValueError:
        return None
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=UTC)
    return int(moment.timestamp() * 1000)


def _timestamp(
    record: ConversationRecord,
    entry: SessionEntry,
    index: int,
    count: int,
) -> int:
    parsed = _entry_ms(entry.ts)
    if parsed is not None:
        return parsed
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


def _group_distance(
    group: list[dict[str, Any]], message_ts: int
) -> tuple[int, float]:
    created: list[float] = []
    for entry in group:
        value = entry.get("created_at")
        if isinstance(value, (int, float)) and not isinstance(value, bool):
            created.append(float(value) * 1000.0)
    if not created:
        return (1, 0.0)
    return (0, abs(min(created) - message_ts))


def _group_matches(group: list[dict[str, Any]], text: str) -> bool:
    for entry in group:
        recorded = entry.get("text")
        if isinstance(recorded, str) and recorded.strip():
            if recorded == text:
                return True
        elif not text.strip() or _looks_synthetic(text):
            return True
    return False
