#!/usr/bin/env python3
"""End-to-end smoke test for the SoraDesk bridge speaking protocol v2.

Run it with SoraAgent's environment:

    ../SoraAgent/.venv/bin/python tests/v2_smoke.py
"""

from __future__ import annotations

import asyncio
import base64
import json
import os
import sys
import tempfile
import time
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

_TMP = tempfile.TemporaryDirectory(prefix="soradsk-v2-smoke-")
TMP = Path(_TMP.name)
os.environ["SORA_DESKTOP_ROOT"] = str(TMP / "desktop")
os.environ["SORA_DESKTOP_RUN_ROOT"] = str(TMP / "run")
os.environ["SORA_SESSION_ROOT"] = str(TMP / "session")
os.environ["SORA_CONFIG"] = str(TMP / "config.json")
os.environ["SORA_SECRETS"] = str(TMP / "secrets.env")
os.environ["SORA_SCHEDULED_DIR"] = str(TMP / "scheduled")
os.environ["SORA_CALENDAR_DB"] = str(TMP / "calendar.db")
os.environ["SORA_PROVIDER"] = "mock"
os.environ["SORA_TOOLS"] = "demo"
os.environ["SORA_MEMORY"] = "0"
os.environ["SORA_DELEGATIONS_ROOT"] = str(TMP / "delegations")
os.environ["SORA_APPROVAL"] = "off"
os.environ["SORA_FILES"] = "0"

from websockets.asyncio.client import connect

from sora_desktop.config import DesktopConfig
from sora_desktop.server import Bridge

PNG_1X1 = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII="
)


def check(name: str, condition: bool, detail: str = "") -> None:
    if condition:
        print(f"  ok   {name}")
        return
    raise AssertionError(f"{name}{': ' + detail if detail else ''}")


def _matches(event: dict[str, Any], match: dict[str, Any]) -> bool:
    return all(event.get(key) == value for key, value in match.items())


class V2Client:
    def __init__(self, websocket: Any) -> None:
        self.ws = websocket
        self.events: list[dict[str, Any]] = []
        self._next_id = 0

    async def request(
        self,
        request_type: str,
        params: dict[str, Any] | None = None,
        timeout: float = 20.0,
    ) -> dict[str, Any]:
        self._next_id += 1
        request_id = f"r{self._next_id}"
        frame = {
            "v": 2,
            "id": request_id,
            "type": request_type,
            "params": params or {},
        }
        await self.ws.send(json.dumps(frame, separators=(",", ":")))
        deadline = time.monotonic() + timeout
        while True:
            data = await self._recv(max(0.1, deadline - time.monotonic()))
            if data.get("id") == request_id and "ok" in data:
                return data
            if "event" in data:
                self.events.append(data)
            else:
                raise AssertionError(f"unexpected frame while waiting for {request_type}: {data}")

    async def next_event(self, timeout: float = 30.0) -> dict[str, Any]:
        if self.events:
            return self.events.pop(0)
        data = await self._recv(timeout)
        if "event" not in data:
            raise AssertionError(f"expected an event, got {data}")
        return data

    async def wait_event(
        self,
        event_type: str,
        match: dict[str, Any] | None = None,
        timeout: float = 30.0,
    ) -> dict[str, Any]:
        match = match or {}
        for index, event in enumerate(self.events):
            if event.get("type") == event_type and _matches(event.get("event", {}), match):
                return self.events.pop(index)
        deadline = time.monotonic() + timeout
        while True:
            data = await self._recv(max(0.1, deadline - time.monotonic()))
            if "event" in data and data.get("type") == event_type and _matches(
                data.get("event", {}), match
            ):
                return data
            self.events.append(data)

    async def collect_turn(self, turn_id: str) -> dict[str, Any]:
        deltas: list[str] = []
        messages: list[dict[str, Any]] = []
        tools: list[dict[str, Any]] = []
        other: list[dict[str, Any]] = []
        end: dict[str, Any] | None = None
        while end is None:
            event = await self.next_event()
            payload = event.get("event", {})
            if event.get("type") == "chat.delta" and payload.get("turn_id") == turn_id:
                deltas.append(payload.get("text_delta", ""))
            elif event.get("type") == "chat.message" and payload.get("turn_id") == turn_id:
                messages.append(payload)
            elif event.get("type") == "chat.tool" and payload.get("turn_id") == turn_id:
                tools.append(payload)
            elif event.get("type") == "chat.turn.end" and payload.get("turn_id") == turn_id:
                end = payload
            else:
                other.append(event)
        self.events.extend(other)
        assistant = "".join(
            message.get("text", "")
            for message in messages
            if message.get("role") == "assistant"
        )
        return {
            "deltas": deltas,
            "messages": messages,
            "tools": tools,
            "end": end,
            "text": assistant,
        }

    async def _recv(self, timeout: float) -> dict[str, Any]:
        raw = await asyncio.wait_for(self.ws.recv(), timeout=timeout)
        data = json.loads(raw)
        if not isinstance(data, dict):
            raise TypeError(f"frame is not an object: {data}")
        return data


async def _start_bridge(*, trust_localhost: bool) -> tuple[Bridge, asyncio.Task[None], str]:
    bridge = Bridge(DesktopConfig(port=0, trust_localhost=trust_localhost))
    task = asyncio.create_task(bridge.run())
    while bridge.port == 0:
        if task.done():
            await task
        await asyncio.sleep(0.02)
    return bridge, task, f"ws://127.0.0.1:{bridge.port}"


async def _stop_bridge(bridge: Bridge, task: asyncio.Task[None]) -> None:
    bridge.stop()
    await asyncio.wait_for(task, timeout=30)


def _hello(token: str | None = None, product: str = "soradesk") -> dict[str, Any]:
    return {
        "client": {
            "name": "SoraDesk v2 smoke",
            "product": product,
            "version": "0.0.1",
            "platform": "test",
        },
        "protocol": {"min": 2, "max": 2},
        "capabilities": [
            "core.hello",
            "core.ping",
            "chat.send",
            "chat.streaming",
            "chat.history",
            "chat.options",
            "chat.edit",
            "memory.stats",
            "calendar.list",
            "specialists.list",
            "media.upload",
            "media.fetch",
            "events.subscribe",
            "events.replay",
        ],
        "auth": {"token": token},
    }


async def _loopback_session() -> None:
    bridge, task, url = await _start_bridge(trust_localhost=True)
    try:
        async with connect(url, max_size=32 * 1024 * 1024) as websocket:
            client = V2Client(websocket)
            print("v2 handshake")
            hello = await client.request("core.hello", _hello())
            result = hello["result"]
            check("protocol v2", result["protocol"] == 2)
            check("loopback is paired", result["auth"]["paired"] is True)
            check("chat scope", "chat" in result["auth"]["scopes"])
            check("update scope", "update" in result["auth"]["scopes"])
            check("chat capability", "chat.send" in result["capabilities"])
            check("options capability", "chat.options" in result["capabilities"])
            check("edit capability", "chat.edit" in result["capabilities"])
            check("chat namespace", "chat" in result["namespaces"])

            ping = await client.request("core.ping", {"ts": 123})
            check("ping echoes ts", ping["result"]["ts"] == 123)
            check("ping server time", isinstance(ping["result"]["server_time"], int))

            print("v2 turn")
            sent = await client.request("chat.send", {"text": "hello from v2"})
            session_id = sent["result"]["session_id"]
            check("unified session id", session_id == "main", session_id)
            turn_id = sent["result"]["turn_id"]
            turn = await client.collect_turn(turn_id)
            user_echo = next(
                message for message in turn["messages"] if message.get("role") == "user"
            )
            check("user echo text", user_echo["text"] == "hello from v2")
            check("turn completed", turn["end"]["status"] == "completed")
            check("assistant text", bool(turn["text"].strip()))

            print("v2 history")
            history = await client.request("chat.history", {"limit": 100})
            check("history session id", history["result"]["session_id"] == "main")
            check("history has messages", bool(history["result"]["messages"]))
            compat_list = await client.request("sessions.list", {"limit": 50})
            check("sessions.list removed", compat_list["ok"] is False)
            check(
                "sessions.list unsupported",
                compat_list["error"]["code"] == "core.unsupported",
                compat_list["error"]["code"],
            )
            compat_history = await client.request(
                "sessions.history", {"session_id": "main", "limit": 100}
            )
            check("sessions.history removed", compat_history["ok"] is False)
            check(
                "sessions.history unsupported",
                compat_history["error"]["code"] == "core.unsupported",
                compat_history["error"]["code"],
            )
            bad_limit = await client.request("chat.history", {"limit": "many"})
            check("bad history limit rejected", bad_limit["ok"] is False)
            check(
                "bad history limit code",
                bad_limit["error"]["code"] == "core.bad_request",
                bad_limit["error"]["code"],
            )
            bad_before = await client.request("chat.history", {"before": 5})
            check("bad history before rejected", bad_before["ok"] is False)
            check(
                "bad history before code",
                bad_before["error"]["code"] == "core.bad_request",
                bad_before["error"]["code"],
            )

            print("v2 live options")
            options = await client.request("chat.options", {})
            check("options ok", options["ok"] is True, repr(options))
            check(
                "options provider",
                options["result"]["provider"] == "mock",
                repr(options["result"]),
            )
            check(
                "options catalog lists mock",
                any(item["id"] == "mock" for item in options["result"]["models"]),
            )
            unsupported = await client.request(
                "chat.options.set", {"reasoning_effort": "high"}
            )
            check("unsupported effort rejected", unsupported["ok"] is False)
            check(
                "unsupported effort code",
                unsupported["error"]["code"] == "core.bad_request",
                unsupported["error"]["code"],
            )
            missing = await client.request("chat.options.set", {})
            check("empty options rejected", missing["ok"] is False)
            bad_model = await client.request("chat.options.set", {"model": 5})
            check("non-string model rejected", bad_model["ok"] is False)
            reset = await client.request("chat.options.set", {"model": None})
            check("model reset ok", reset["ok"] is True, repr(reset))
            check("model reset stays mock", reset["result"]["model"] == "mock")

            print("v2 message editing")
            subscribed = await client.request(
                "events.subscribe", {"topics": ["chat"]}
            )
            check(
                "subscribed to chat for edit",
                bool(subscribed["result"]["subscription_id"]),
            )
            cleared = await client.request(
                "chat.options.set", {"reasoning_effort": None}
            )
            check("clear effort ok", cleared["ok"] is True, repr(cleared))
            updated_event = await client.wait_event(
                "chat.options.updated", {"provider": "mock"}, timeout=5
            )
            check(
                "options update event model",
                updated_event["event"]["model"] == "mock",
            )
            history_for_edit = await client.request("chat.history", {"limit": 100})
            history_messages = history_for_edit["result"]["messages"]
            target = next(
                item for item in history_messages if item["role"] == "user"
            )
            check(
                "history id is persisted id",
                target["message_id"].startswith("m-"),
                target["message_id"],
            )
            check(
                "live echo id matches history",
                target["message_id"] == user_echo["message_id"],
            )
            edit = await client.request(
                "chat.edit",
                {
                    "message_id": target["message_id"],
                    "text": "edited from v2",
                },
            )
            check("edit ok", edit["ok"] is True, repr(edit))
            check(
                "edit returns same message id",
                edit["result"]["message_id"] == target["message_id"],
            )
            edit_turn = await client.collect_turn(edit["result"]["turn_id"])
            check("edited turn completed", edit_turn["end"]["status"] == "completed")
            check("edited turn streamed assistant", bool(edit_turn["text"].strip()))
            edited_event = await client.wait_event(
                "chat.message.edited",
                {"message_id": target["message_id"]},
                timeout=5,
            )
            check("edited event text", edited_event["event"]["text"] == "edited from v2")
            edited_history = await client.request("chat.history", {"limit": 100})
            edited_messages = edited_history["result"]["messages"]
            check(
                "history starts at edited message",
                edited_messages[0]["message_id"] == target["message_id"],
            )
            check(
                "history edited text",
                edited_messages[0]["text"] == "edited from v2",
                repr(edited_messages[0]),
            )
            check(
                "no duplicate user message",
                sum(1 for item in edited_messages if item["role"] == "user") == 1,
                repr(edited_messages),
            )
            check(
                "assistant regenerated",
                edited_messages[-1]["role"] == "assistant",
            )
            bad_edit = await client.request(
                "chat.edit", {"message_id": "missing-id", "text": "x"}
            )
            check("unknown message rejected", bad_edit["ok"] is False)
            check(
                "unknown message code",
                bad_edit["error"]["code"] == "core.bad_request",
                bad_edit["error"]["code"],
            )
            assistant_id = edited_messages[-1]["message_id"]
            not_user = await client.request(
                "chat.edit", {"message_id": assistant_id, "text": "x"}
            )
            check("non-user edit rejected", not_user["ok"] is False)

            print("v2 history follows the unified file")
            history_path = TMP / "session" / "history.json"
            check("history file written by the turn", history_path.is_file())
            record = {
                "version": 2,
                "session_id": "main",
                "updated_at": "2026-01-01T00:00:01+00:00",
                "messages": [
                    {
                        "role": "user",
                        "content": "written on another machine",
                        "ts": "2026-01-01T00:00:00+00:00",
                    },
                    {
                        "role": "assistant",
                        "content": "acknowledged",
                        "ts": "2026-01-01T00:00:01+00:00",
                    },
                ],
            }
            history_path.write_text(json.dumps(record), encoding="utf-8")
            reread = await client.request("chat.history", {"limit": 100})
            check("external history session id", reread["result"]["session_id"] == "main")
            texts = [item["text"] for item in reread["result"]["messages"]]
            check(
                "external history visible",
                texts[-2:] == ["written on another machine", "acknowledged"],
                repr(texts),
            )
            stamps = [item["ts"] for item in reread["result"]["messages"]]
            check("external history timestamps", stamps[-1] == 1767225601000, repr(stamps))

            print("v2 read-only views")
            memory = await client.request("memory.stats", {})
            check("memory disabled shape", memory["result"]["enabled"] is False)
            calendar = await client.request("calendar.list", {})
            check("calendar enabled", calendar["result"]["enabled"] is True)
            specialists = await client.request("specialists.list", {})
            check("specialists list", isinstance(specialists["result"]["specialists"], list))
            check("specialists store", isinstance(specialists["result"]["store"], str))

            print("v2 media")
            upload = await client.request(
                "media.upload",
                {
                    "name": "pixel.png",
                    "mime": "image/png",
                    "kind": "image",
                    "data": base64.b64encode(PNG_1X1).decode("ascii"),
                },
            )
            attachment_id = upload["result"]["attachment_id"]
            check("upload size", upload["result"]["size"] == len(PNG_1X1))
            sent = await client.request(
                "chat.send",
                {
                    "text": "",
                    "attachments": [attachment_id],
                },
            )
            media_turn = await client.collect_turn(sent["result"]["turn_id"])
            check("attachment turn completed", media_turn["end"]["status"] == "completed")
            fetched = await client.request(
                "media.fetch",
                {"attachment_id": attachment_id},
            )
            check(
                "fetched bytes match",
                fetched["result"]["data"]
                == base64.b64encode(PNG_1X1).decode("ascii"),
            )

            print("v2 errors")
            unknown = await client.request("core.nope", {})
            check("unknown request rejected", unknown["ok"] is False)
            check("unknown request code", unknown["error"]["code"] == "core.unsupported")
    finally:
        await _stop_bridge(bridge, task)


async def _pairing_session() -> None:
    bridge, task, url = await _start_bridge(trust_localhost=False)
    try:
        async with connect(url, max_size=32 * 1024 * 1024) as websocket:
            client = V2Client(websocket)
            print("v2 pairing")
            hello = await client.request("core.hello", _hello())
            auth = hello["result"]["auth"]
            check("untrusted loopback is unpaired", auth["paired"] is False)
            check("pairing reason", auth.get("reason") == "missing")
            code = auth["pairing"]["code"]

            token = bridge.ledger.approve_code(code)
            check("CLI approved code", bool(token))
            approved = await client.wait_event("core.pairing.approved", timeout=10)
            check("approval event token", approved["event"]["device_token"] == token)

            paired = await client.request("core.hello", _hello(token=token))
            check("paired after approval", paired["result"]["auth"]["paired"] is True)
            history = await client.request("chat.history", {"limit": 10})
            check("paired request works", isinstance(history["result"]["messages"], list))
    finally:
        await _stop_bridge(bridge, task)


async def _observer_session() -> None:
    bridge, task, url = await _start_bridge(trust_localhost=True)
    try:
        async with connect(url, max_size=32 * 1024 * 1024) as owner_ws:
            owner = V2Client(owner_ws)
            await owner.request("core.hello", _hello(product="soradesk"))

            async with connect(url, max_size=32 * 1024 * 1024) as observer_ws:
                observer = V2Client(observer_ws)
                print("v2 observer")
                hello = await observer.request(
                    "core.hello", _hello(product="soraavatar")
                )
                scopes = hello["result"]["auth"]["scopes"]
                check("avatar scopes capped", scopes == ["observe"])

                subscribed = await observer.request(
                    "events.subscribe", {"topics": ["chat"]}
                )
                check("subscribed to chat", bool(subscribed["result"]["subscription_id"]))

                sent = await owner.request("chat.send", {"text": "observe me"})
                turn_id = sent["result"]["turn_id"]

                delta = await observer.wait_event(
                    "chat.delta", {"turn_id": turn_id}, timeout=15
                )
                check("observer saw a delta", "topic" in delta)
                check("delta topic", delta["topic"] == "chat")
                end = await observer.wait_event(
                    "chat.turn.end", {"turn_id": turn_id}, timeout=15
                )
                check("observer saw turn end", end["topic"] == "chat")

                denied = await observer.request("chat.send", {"text": "nope"})
                check("observer cannot chat", denied["ok"] is False)
                check(
                    "observer denied code",
                    denied["error"]["code"] == "core.unauthorized",
                )
                for name, params in (
                    ("specialists.list", {}),
                    ("specialists.set_status", {"id": "x", "status": "paused"}),
                    ("calendar.list", {}),
                    ("media.fetch", {"attachment_id": "att-0"}),
                    (
                        "media.upload",
                        {
                            "name": "x.txt",
                            "mime": "text/plain",
                            "kind": "file",
                            "data": "",
                        },
                    ),
                ):
                    blocked = await observer.request(name, params)
                    check(f"observer cannot call {name}", blocked["ok"] is False)
                    check(
                        f"observer denied {name}",
                        blocked["error"]["code"] == "core.unauthorized",
                        blocked["error"]["code"],
                    )
    finally:
        await _stop_bridge(bridge, task)


def _turn_stream_check() -> None:
    from sora_agent.channels.types import (
        STREAM_DELTA_KIND,
        STREAM_END_KIND,
        OutboundMessage,
    )

    from sora_desktop.runtime import TurnStream

    print("v2 turn stream shape")
    events: list[tuple[str, dict[str, Any]]] = []
    stream = TurnStream(
        "main", "t-stream", lambda kind, payload: events.append((kind, payload))
    )

    def outbound(kind: str, step: int, text: str) -> OutboundMessage:
        return OutboundMessage(
            channel="desktop",
            chat_id="main",
            content=text,
            metadata={"kind": kind, "stream_id": f"desktop:main:run:{step}"},
        )

    stream.on_outbound(outbound(STREAM_DELTA_KIND, 0, "Checking."))
    stream.on_outbound(outbound(STREAM_END_KIND, 0, ""))
    stream.on_outbound(outbound(STREAM_DELTA_KIND, 1, "Done."))
    stream.on_outbound(outbound(STREAM_END_KIND, 1, ""))
    stream.finish("Done.")
    messages = [payload for kind, payload in events if kind == "message"]
    finals = [payload for payload in messages if payload.get("replaced") is not True]
    check("one final message for the turn", len(finals) == 1, repr(finals))
    ids = {payload.get("message_id") for payload in messages}
    check("single box id across steps", ids == {finals[0].get("message_id")}, repr(ids))
    check("final text matches", finals[0].get("text") == "Done.", repr(finals))


async def run() -> None:
    _turn_stream_check()
    await _loopback_session()
    await _observer_session()
    await _pairing_session()


if __name__ == "__main__":
    try:
        asyncio.run(run())
    finally:
        _TMP.cleanup()
    print("v2 smoke: all checks passed")
