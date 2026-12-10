# SoraDesk bridge

A local WebSocket bridge that exposes a **SoraAgent** runtime to the SoraDesk
Tauri client using Sora Protocol v2, with the frozen v1 contract still available
through the same socket.

The bridge is a thin adapter, not a second agent: it builds SoraAgent's own
provider, tools, memory, identity, calendar, sessions, and `ChatHandler`, then
translates the handler's cumulative stream snapshots into protocol `delta`
events and one authoritative `message` per segment. Streaming is enabled by
default; when it is disabled or the provider cannot stream, the bridge sends a
single complete `message` event instead.

## Protocol versions

One listener serves both wire versions. The bridge reads the first frame: a
frame with `"v": 2` opens a v2 connection handled by
`sora_agent.protocol.v2.ProtocolServer`; anything else stays on the v1 path
described in [`../docs/protocol.md`](../docs/protocol.md). The two share
`DeviceLedger` for pairing and revocable tokens, and the same `_EventSink`
abstraction drives events for both.

| Version | Status | Removed |
| --- | --- | --- |
| v2 (Sora Protocol v2) | Default; `auto` profiles use it | — |
| v1 | Frozen compatibility shim, deprecated in SoraAgent 0.4.3 | SoraAgent 0.5.0 |

Tests: `tests/smoke.py` covers v1 end to end; `tests/v2_smoke.py` covers the v2
handshake, chat, sessions, media, read-only views, pairing, and a live
SoraAvatar-style observer on a real `websockets` client. The client translation is
covered by [`../dev/v2-smoke.mjs`](../dev/v2-smoke.mjs).

## Observers and plugins

The bridge declares the `chat` and `sessions` topics and publishes every turn into
the v2 event hub, so any paired client with the `observe` scope can subscribe with
`events.subscribe` and follow activity without owning a session. The
`soraavatar` product is capped to `observe`; the owning client is excluded from
its own fan-out. The v1 observer extension remains for the frozen contract.

Plugins are a SoraAgent core feature (`plugins.*`); this bridge does not host any
by default. A plugin-provided namespace (for example `office.*`) appears only
after its signed manifest is enabled on the core.

## Install

The bridge imports `sora_agent` directly, so install SoraAgent and the bridge in
the same Python environment:

From this directory (`SoraDesk/bridge`), with a sibling `SoraAgent` checkout:

```sh
cd ../../SoraAgent
python -m venv .venv
.venv/bin/pip install -e .

cd ../SoraDesk/bridge
../SoraAgent/.venv/bin/pip install -e .
```

That provides the `sora-desktop` console script. The bridge advertises the additive
`framework_update` feature so SoraDesk can request a remote framework update with
`framework.update`. `sora-desktop update` updates SoraAgent and, when the bridge was
installed editable, pulls the checkout and reinstalls the bridge before restarting.

When updating an existing
checkout, reinstall the bridge and restart it so the running process picks up
new protocol request families:

```sh
../../SoraAgent/.venv/bin/pip install -e .
../../SoraAgent/.venv/bin/sora-desktop restart
```

 To let the desktop app's Settings buttons
find it, link it into the app's search path or export `SORA_DESKTOP_BIN`:

```sh
mkdir -p ~/.sora_agent/venv/bin
ln -sf "$(cd ../../SoraAgent && pwd)/.venv/bin/sora-desktop" ~/.sora_agent/venv/bin/sora-desktop
```

## Run

```sh
sora-desktop start           # background, writes ~/.sora_agent/run/desktop.json
sora-desktop status
sora-desktop logs --tail 80 --no-follow
sora-desktop update          # update SoraAgent, then restart the bridge
sora-desktop stop
```

`serve` runs in the foreground. The default endpoint is
`ws://127.0.0.1:18791`; loopback connections are trusted by default, so no
pairing prompt appears for local use. Set `trust_localhost: false` in
`~/.sora_agent/desktop/config.json` (or bind a non-loopback host) to require
pairing:

```sh
sora-desktop pairing pending
sora-desktop pairing approve <code>
sora-desktop pairing revoke <token-prefix>
```

## First run without a SoraAgent config

If `~/.sora_agent/config.json` does not exist, the bridge does not fall back to
the bare legacy gateway defaults. It starts with desktop defaults instead:
memory, identity, files, sessions, clock/calendar, and streaming are enabled,
the provider stays `mock`, and the demo order tools stay off. This keeps the
Memories and identity views meaningful before setup, without pretending a real
model is configured. Run `sora setup` to write a config and choose a provider.

The bridge log calls this out explicitly:

```
no SoraAgent config found; using desktop defaults (local features on, provider=mock until `sora setup` writes one)
```

## Files

| Path | Purpose |
|---|---|
| `~/.sora_agent/desktop/config.json` | bridge host, port, limits, streaming, progress |
| `~/.sora_agent/desktop/pairing.json` | paired devices and live pairing codes |
| `~/.sora_agent/desktop/media/` | uploaded files and the session attachment index |
| `~/.sora_agent/desktop/desktop.log` | daemon log |
| `~/.sora_agent/run/desktop.json` | run state read by the Tauri shell |
| `~/.sora_agent/sessions/` | SoraAgent's conversation store (read/write) |

## Protocol notes

- `hello.result.features` is `["specialists", "framework_update"]`: the bridge supports the
  additive specialists family and remote framework updates. SoraAgent has no mid-turn
  injection, so the client queues text while a turn runs.
- Streaming follows both `streaming` in the bridge config and SoraAgent's
  `features.streaming` / `SORA_STREAMING` setting. Deltas are coalesced by the
  handler; the bridge diffs cumulative snapshots before emitting them.
- `calendar.list` is read-only and backed by SoraAgent's local calendar.
- `memory.stats` reports SoraAgent's `memory.doctor()` shape plus database and
  daily-store byte sizes.
- One active turn per session; `turn.interrupt` cancels the running turn and
  denies any pending approval.
