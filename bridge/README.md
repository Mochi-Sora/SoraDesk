# SoraDesk bridge

A local WebSocket bridge that exposes a **SoraAgent** runtime to the SoraDesk
Tauri client using Sora Protocol v2 only.

The bridge is a thin adapter, not a second agent: it builds SoraAgent's own
provider, tools, memory, identity, calendar, the unified conversation store, and `ChatHandler`, then
translates the handler's cumulative stream snapshots into protocol `delta`
events and one assistant box per turn. Provider steps reuse one `message_id`
(a step change sends `replaced: true` and streams again), and the turn ends
with one authoritative `message` whose text matches SoraAgent's persisted
reply. Streaming is enabled by default; when it is disabled or the provider
cannot stream, the bridge sends a single complete `message` event instead.

## Protocol

The bridge speaks Sora Protocol v2 through
`sora_agent.protocol.v2.ProtocolServer`. Pairing and revocable tokens use the
bridge's `DeviceLedger`, and events are delivered to `events.subscribe`
subscribers. The v1 wire path was removed with SoraAgent 0.4.4; a v1 frame is
rejected with `core.protocol_mismatch` and close code 4400.

Tests: `tests/v2_smoke.py` covers the handshake, chat, history, scope
enforcement, history parameter validation, media, read-only views, the
single-box turn stream, pairing, and a live SoraAvatar-style observer on a real
`websockets` client. The client translation is covered by
[`../dev/v2-smoke.mjs`](../dev/v2-smoke.mjs).

## Observers and plugins

The bridge declares the `chat` topic (older bridges also declared `sessions`) and publishes every turn into
the v2 event hub, so any paired client with the `observe` scope can subscribe with
`events.subscribe` and follow activity without owning a turn. The
`soraavatar` product is capped to `observe`; the owning client is excluded from
its own fan-out.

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
memory, identity, files, the unified conversation, clock/calendar, and streaming are enabled,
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
| `~/.sora_agent/desktop/media/` | uploaded files and the unified attachment index |
| `~/.sora_agent/desktop/desktop.log` | daemon log |
| `~/.sora_agent/run/desktop.json` | run state read by the Tauri shell |
| `~/.sora_agent/session/` | SoraAgent's unified conversation (`history.json`, read/write via SoraAgent's store) |

## Protocol notes

- `hello.result.features` is `["specialists", "framework_update"]`: the bridge supports the
  additive specialists family and remote framework updates. SoraAgent has no mid-turn
  injection, so the client queues text while a turn runs.
- Streaming follows both `streaming` in the bridge config and SoraAgent's
  `features.streaming` / `SORA_STREAMING` setting. Deltas are coalesced by the
  handler; the bridge diffs cumulative snapshots before emitting them, keeps one
  `message_id` per turn, and emits one final `message` when the turn ends.
- `chat.history` and `media.fetch` require `chat:read`; `calendar.list` also
  requires `chat:read`. `chat.send`/`chat.interrupt`/`chat.approve`/`chat.deny`,
  `specialists.*`, and `media.upload` require `chat`. Observe-only tokens can
  subscribe to events but cannot call these endpoints.
- `calendar.list` is read-only and backed by SoraAgent's local calendar.
- `memory.stats` reports SoraAgent's `memory.doctor()` shape plus database and
  daily-store byte sizes.
- One active turn for the unified conversation; `chat.interrupt` cancels the running turn and
  denies any pending approval.
