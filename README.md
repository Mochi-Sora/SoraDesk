<p align="center">
  <img src="https://raw.githubusercontent.com/Mochi-Sora/SoraDesk/main/src-tauri/icons/icon.png" alt="SoraDesk" width="112">
</p>

<h1 align="center">SoraDesk</h1>

<p align="center"><strong>SoraAgent, on your desktop and phone.</strong></p>

<p align="center">
  <a href="https://github.com/Mochi-Sora/SoraDesk/releases"><img src="https://img.shields.io/badge/version-0.3.7-1f6feb" alt="Version 0.3.7"></a>
  <a href="https://tauri.app/"><img src="https://img.shields.io/badge/Tauri-v2-24c8db" alt="Tauri v2"></a>
  <a href="https://github.com/Mochi-Sora/SoraDesk/releases"><img src="https://img.shields.io/badge/platforms-macOS%20%7C%20Windows%20%7C%20Linux%20%7C%20iOS%20%7C%20Android-555" alt="macOS, Windows, Linux, iOS, Android"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0--only-2ea44f" alt="AGPL-3.0-only"></a>
</p>

<p align="center">
  <a href="https://discord.gg/s8W6JfBSMH">Discord</a> ·
  <a href="https://mochi-sora.github.io/SoraOfficialWebsite/">Website</a> ·
  <a href="https://github.com/Mochi-Sora/SoraDesk/releases/latest">Download</a> ·
  <a href="https://github.com/Mochi-Sora/SoraAgent/blob/main/docs/protocol/v2.md">Protocol</a> ·
  <a href="https://github.com/Mochi-Sora/SoraAgent">SoraAgent</a>
</p>

**SoraDesk is the native client for [SoraAgent](https://github.com/Mochi-Sora/SoraAgent) on desktop and mobile.** It gives a local or remote SoraAgent runtime a real window or phone app: streaming chat over one unified conversation, Specialists, calendar, memories, attachments, voice notes, approvals, and settings — over a direct local connection, a supervised SSH tunnel, or opt-in direct IP.

> **Status:** v0.3.7 is published for desktop, and the same Tauri v2 project ships iOS and Android targets. SoraDesk is a **client**, not a standalone agent: it needs SoraAgent **0.6.0+** and the matching `sora-desktop` bridge 0.3.7+. Mobile builds have been verified on iOS Simulator and Android Emulator; the v0.3.7 Android APK is signed with the release key and ready to sideload, while signed iOS builds and physical-device validation are still pending. Desktop updater artifacts are signed; macOS and Windows installers are unsigned, so first launch may show a Gatekeeper or SmartScreen warning.

## At a glance

**It is**

- a Tauri v2 desktop and mobile app: a Rust transport shell and a vanilla TypeScript UI;
- a client for one SoraAgent runtime, with the same protocol locally, over SSH, or over TLS;
- a place to chat over one continuous conversation, manage persistent Specialists, use the calendar, search memories, and approve consequential tool calls — model replies render as GitHub-flavoured Markdown (headings, emphasis, lists, task lists, tables, code, links, images);
- a small front end that deliberately does **not** duplicate the agent's state — the conversation, calendar, memory, and identity stay in SoraAgent.

**It is not**

- a model, a hosted chat service, or a replacement for SoraAgent;
- a second agent with its own prompts, tools, or memory.

**Best for**

- people already running SoraAgent who want a native desktop surface;
- a Mac/Windows/Linux workstation connecting to a home server or VPS over SSH;
- anyone who prefers explicit approvals and local state to a hosted dashboard.

## Start here

| You want to… | Go to |
| --- | --- |
| Download and run the app | [Download](#download) |
| Try the UI without Rust or SoraAgent | [UI development](#ui-development-without-rust-or-soraagent-recommended-first-run) |
| Connect a real SoraAgent backend | [Real SoraAgent backend](#real-soraagent-backend) |
| Connect over SSH to a VPS | [Real SoraAgent backend](#real-soraagent-backend) and [connection modes](docs/connections.md) |
| Build the desktop app yourself | [Desktop app](#desktop-app-needs-the-rust-toolchain) |
| Build the mobile apps | [Mobile (iOS and Android)](#mobile-ios-and-android) |
| Understand the client/server protocol | [Sora Protocol v2](https://github.com/Mochi-Sora/SoraAgent/blob/main/docs/protocol/v2.md) and the [migration guide](https://github.com/Mochi-Sora/SoraAgent/blob/main/docs/protocol/v1-to-v2.md) |
| Cut a release | [docs/release.md](docs/release.md) |
| Ask a question | [Discord](https://discord.gg/s8W6JfBSMH) |

## Why SoraDesk

- **One protocol, three connections.** Sora Protocol v2 over local loopback, supervised SSH, or opt-in direct IP; no duplicated agent state.
- **v2 all the way down.** SoraDesk 0.3.7 speaks Sora Protocol v2 only (spec 2.3.0); the v1 wire path was removed with SoraAgent 0.4.4.
- **Observable by design.** The bridge publishes the v2 `events.subscribe` `chat` topic, so companions can follow activity with the `observe` scope without chat access.
- **Framework updates built in.** Update SoraAgent from Settings; the local or remote bridge restarts into the new framework and the app reconnects.
- **Models and effort on the fly.** A header pill switches the model and reasoning effort without leaving the chat, and sent messages can be edited and regenerated.
- **Chat that streams and asks.** Tool chips, file-edit previews, human approvals, stop/interrupt, and queued drafts.
- **Specialists, managed.** Inspect, pause/resume, promote, or delete persistent delegation agents from the desktop.
- **Native files and voice.** Paperclip, drag & drop, paste, image/audio/video/file upload, and microphone voice notes.
- **Polished at the edges.** Long profile names truncate cleanly at the 900 px minimum width, approval cards stay scoped to their turn, and the Memories grid stays balanced on desktop and narrow windows.
- **Yours to inspect.** AGPL-3.0-only, local data, and a documented protocol with a live-bridge smoke test.

## Download

Get the latest build from [GitHub Releases](https://github.com/Mochi-Sora/SoraDesk/releases/latest).
v0.3.7 ships a universal macOS `.dmg`, a Windows NSIS installer, and Linux
`.AppImage`, `.deb`, and `.rpm` packages, plus a signed Android APK/AAB (and a
signed iOS IPA when Apple signing secrets are configured). Desktop updater
artifacts are signed; the macOS and Windows installers are unsigned for now.

- **Android:** download `app-universal-release.apk` from the release, open it on
the phone, and allow **Install unknown apps** for the browser or file manager when
prompted. It is signed with the SoraDesk release key and runs on Android 7.0+
(`minSdk 24`). The `.aab` is for Google Play testing; there is no Play Store
listing yet.
- **iOS:** only a signed IPA is attached when Apple signing secrets are configured;
TestFlight/App Store distribution is still pending.

## Quickstart

### UI development

```bash
npm install
npm run dev      # open the printed URL in a browser
```

The UI detects that it is running outside Tauri and talks directly to the local
`sora-desktop` bridge over Sora Protocol v2 on `ws://127.0.0.1:18791`. Start the
bridge with `sora-desktop start`, or run `python -m sora_desktop serve` from
`bridge/` in the SoraAgent environment. Try:

- send any message — streamed deltas, a final message, `turn.end`;
- approve or deny a consequential tool call;
- attach files (paperclip, drag & drop, or paste) and send a voice note;
- while an answer streams, press Enter to **queue** the draft; Esc stops the turn;
- open **Specialists** to inspect persistent delegation agents created with
  `sora delegate create`, pause/resume them, promote provisional agents, or delete them;
- `npm run smoke` — drives the real bridge over Sora Protocol v2 and checks the
  client envelope translation (hello, ping, a chat turn). Needs `../SoraAgent/.venv`.

### Desktop app (needs the Rust toolchain)

```bash
npm run tauri dev      # dev window
npm run tauri build    # .app / .dmg (or the platform equivalent)
```

Requires `cargo`/`rustc` on `PATH` (`~/.cargo/bin`). The Rust side owns the WebSocket, the
SSH tunnel supervisor, reconnect/backoff, and connection profiles. Release signing,
notarization, updater artifacts, and the tag workflow are covered in
[`docs/release.md`](docs/release.md).

### Mobile (iOS and Android)

SoraDesk has Tauri v2 mobile targets in `src-tauri/gen/apple` and
`src-tauri/gen/android`. Mobile supports direct `wss://` profiles and SSH profiles
through an in-app `russh` tunnel; tokens, imported SSH keys, passphrases, and pinned
host keys are stored in iOS Keychain / Android Keystore-backed secure storage. Local
desktop-bridge mode, the `sora-desktop` CLI, and the desktop updater are hidden on
mobile.

Prerequisites: Xcode with an iOS Simulator runtime and CocoaPods (iOS); Android SDK
with platform/build-tools 37, NDK 27.2.12479018, and JDK 17+ (Android).

```bash
# iOS Simulator debug build (unsigned)
npm run tauri -- ios build --debug --target aarch64-sim --no-sign --ci

# Android debug APK
export ANDROID_HOME=/path/to/android-sdk
export NDK_HOME="$ANDROID_HOME/ndk/27.2.12479018"
export JAVA_HOME=/path/to/jdk
npm run tauri -- android build --debug --apk --target aarch64 --ci
```

Direct IP mode requires a `wss://` endpoint (for example a TLS-terminating reverse
proxy in front of the bridge's loopback `ws://127.0.0.1:18791`). The mobile app
reconnects when it returns to the foreground; it does not keep a background
WebSocket. Signed iOS/Android release steps are in [`docs/release.md`](docs/release.md).

### Real SoraAgent backend

The bridge requires **Python 3.11 or newer**; use the same virtual environment for
SoraAgent and `bridge/`.

```bash
# SoraAgent and the bridge share one Python environment.
cd ../SoraAgent
python -m venv .venv
.venv/bin/pip install -e .

cd ../SoraDesk/bridge
../SoraAgent/.venv/bin/pip install -e .

# Start the bridge in the background.
../SoraAgent/.venv/bin/sora-desktop start
../SoraAgent/.venv/bin/sora-desktop status
../SoraAgent/.venv/bin/sora-desktop update   # update SoraAgent, then restart
```

The app's Settings → Local desktop bridge buttons (`start` / `restart` / `stop` / `update` / logs) look
for `sora-desktop` on a fixed path list. If your SoraAgent venv is elsewhere, either export
`SORA_DESKTOP_BIN` before launching the app, or link the console script into that list:

```bash
# Still in SoraDesk/bridge:
mkdir -p ~/.sora_agent/venv/bin
ln -sf "$(cd ../../SoraAgent && pwd)/.venv/bin/sora-desktop" ~/.sora_agent/venv/bin/sora-desktop

# Then launch SoraDesk.
cd ..
npm run tauri dev
```

**Update SoraAgent** runs `sora update` with the bridge's own Python environment, then
restarts the bridge so the new framework loads. It uses `SORA_BIN` when set, otherwise the
`sora` console script beside the bridge's interpreter, then falls back to `PATH`.

When the active profile is **SSH** or **direct IP**, Settings also shows **Update remote
SoraAgent**. It sends the bridge's additive `framework.update` request, which runs the same
update-and-restart flow on the remote host; SoraDesk reconnects automatically when the bridge
returns. The remote bridge must advertise `framework_update` (bridge 0.2.5+).

If an SSH host still runs an older bridge, Settings offers **Update over SSH**. It opens a
one-shot SSH session with the profile's key and runs a fixed script: `sora-desktop update`
when available, otherwise `sora update` then `sora-desktop restart`. Direct-IP profiles have
no shell path, so their bridge must be upgraded on the host once.

`Update SoraAgent` also refreshes an editable `sora-desktop` checkout: it pulls the
repository and reinstalls the bridge before restarting. Non-editable installs are skipped
with a note in the output/log.

Loopback connections are trusted by default, so no pairing prompt appears for local use or an
SSH tunnel. To require pairing on loopback, set `trust_localhost: false` in
`~/.sora_agent/desktop/config.json`; non-loopback (direct IP) connections always require a
token. Approve the code shown in the app with:

```bash
sora-desktop pairing pending
sora-desktop pairing approve <code>
sora-desktop pairing revoke <token-prefix>
```

## How it is put together

```
SoraDesk/
├── .github/workflows/     # CI + tagged release builds
├── docs/
│   ├── protocol.md        # pointer to the canonical Sora Protocol v2 spec
│   ├── connections.md     # local / SSH / IP semantics and tunnel rules
│   └── release.md         # signing, notarization, updater key, release process
├── dev/
│   ├── v2-smoke.mjs       # v2 client translation against the live bridge
│   └── check-versions.mjs # keeps package/tauri/client versions aligned
├── bridge/                # Python bridge to SoraAgent
│   ├── sora_desktop/      # v2 server, runtime adapter, history, media, pairing, CLI
│   └── tests/             # v2_smoke.py
├── src/                   # UI (vanilla TypeScript)
│   ├── main.ts            # shell, router, wiring
│   ├── protocol.ts        # internal UI frame shapes
│   ├── protocolV2.ts      # internal shapes ↔ Sora Protocol v2 envelope
│   ├── chat.ts            # events → transcript (streaming, tools, approvals, one box per turn)
│   ├── markdown.ts        # model Markdown → sanitized, Obsidian-style HTML
│   ├── media.ts           # attachments: classify, base64, upload, voice notes
│   ├── connection/        # client, profiles, bridge CLI helpers
│   └── views/             # chat, calendar, memories, settings
└── src-tauri/
    ├── icons/             # generated from icons/soradesk-icon.svg
    ├── gen/
    │   ├── apple/         # Tauri iOS XcodeGen/CocoaPods project
    │   └── android/       # Tauri Android Gradle project
    ├── tauri.conf.json    # bundle, signing, and updater config
    ├── tauri.release.conf.json  # release-only updater artifacts
    └── src/
        ├── transport.rs   # profile → "a reachable ws:// or wss:// URL"
        ├── tunnel.rs      # desktop `ssh -N -L`; mobile in-app russh tunnel
        ├── config.rs      # connection profiles + platform token handling
        ├── secrets.rs     # mobile Keychain / Keystore-backed secure storage
        └── ws.rs          # protocol client, status machine, reconnect loop
```

The load-bearing idea: **all three connection modes carry the same protocol**. SSH is a
tunnel, not a transport — see [`docs/connections.md`](docs/connections.md).

Design rules:

- one protocol everywhere, even locally — no second code path;
- Sora Protocol v2 only; the v1 wire path was removed in SoraAgent 0.4.4;
- pairing-code device authorization (revocable), never account passwords; mobile
  device tokens, SSH keys, passphrases, and pinned host keys live in platform secure
  storage rather than `profiles.json`;
- direct IP is opt-in, requires TLS + token, and plaintext `ws://` is refused for
  non-loopback hosts;
- read-only views (`calendar.list`, `memory.stats`) surface SoraAgent's own state instead of
  duplicating it in the client.

## Connecting the real thing

1. Install SoraAgent and the bridge in the same Python environment (above). The
   `sora-desktop` console script runs the WebSocket bridge and manages pairing.
2. In Settings, add a profile:
   - **local** — reads `~/.sora_agent/run/desktop.json` for the port (optionally start/stop the
     bridge via the `sora-desktop` CLI);
   - **SSH** — a profile name, `user@host` target (for example
     `ubuntu@203.0.113.10`), SSH port (default `22`), the private-key file, and the
     remote loopback port (default `18791`); the app supervises
     `ssh -N -L -i <key>` with `IdentitiesOnly=yes`;
   - **IP** — `wss://host:port`, opt-in.
3. If `trust_localhost` is off, approve the pairing code with
   `sora-desktop pairing approve <code>`. The device token is stored per profile.

Bridge files live under `~/.sora_agent/desktop/` (config, pairing ledger, media, log), and
run-state is `~/.sora_agent/run/desktop.json`. The conversation is SoraAgent's own unified
session record at `~/.sora_agent/session/history.json` (`paths.session_root` /
`SORA_SESSION_ROOT`); SoraDesk reads it fresh on every `chat.history` request and reloads the
transcript on each connect.

## Attachments

Composer media follows [Sora Protocol v2 §14](https://github.com/Mochi-Sora/SoraAgent/blob/main/docs/protocol/v2.md): every file is uploaded with
`media.upload` (base64, standard alphabet) and then referenced by id from `chat.send`. Photos,
voice notes, audio, video and arbitrary files are all the same frame.

- Sources: the paperclip picker, drag & drop onto the chat view, paste from the clipboard, and
  the microphone (voice notes) via `MediaRecorder`;
- kinds: `image` (click to open), `audio` / `video` (inline player), `file` (chip);
- sizing: the client pre-checks against `hello.limits.max_upload_bytes` (falling back to 25 MiB),
  the bridge cap is `max_upload_mb` in the bridge config (default 25) and answers `too_large`
  beyond it; a frame past the transport's own maximum closes the socket with 1009 instead;
- reloads: `chat.history` repeats the attachment records, and when the bridge advertises
  `hello.limits.max_fetch_bytes` the client fetches the bytes back over `media.fetch` to restore
  thumbnails and players (`media_gone` / `too_large` fall back to the chip, and results are
  cached per id);
- audio attachments go through SoraAgent's file understander when one is configured (the
  transcript is appended to the message the model sees);
- recording needs microphone permission: `src-tauri/Info.plist` carries the macOS
  usage description and `src-tauri/Entitlements.plist` the hardened-runtime audio
  entitlement; the iOS project carries microphone/camera/photo usage strings and the
  Android manifest declares `RECORD_AUDIO`.

## Queueing

SoraAgent runs one turn per conversation: there is no mid-turn injection. While Sora answers, the
composer stays usable:

- **Enter** queues the draft. The client holds it and sends it as the next turn when the
  running one ends (FIFO); queued chips above the input show what is waiting —
  remove one with its ✕.
- **Esc** (or **Stop**) interrupts the turn.

The bridge advertises `features: ["specialists"]`; steering (`chat.inject`) is still not offered by the UI.

## Updates

Settings → Updates checks the manifest at the endpoint in `tauri.conf.json`
(`https://github.com/Mochi-Sora/SoraDesk/releases/latest/download/latest.json`).
Update packages are signed with the Tauri updater key; the private key never lives in
the repository. Release notes are in [CHANGELOG.md](CHANGELOG.md). The tag workflow builds macOS (universal), Linux, and Windows assets,
notarizes macOS when the Apple secrets are present, signs Windows when the Authenticode
secrets are present, and uploads `latest.json`. Mobile releases build an Android
APK/AAB and, when Apple signing secrets are configured, a signed iOS IPA; mobile app
updates are delivered through the App Store and Google Play. v0.3.7 was published
without Apple notarization or Windows Authenticode, so those desktop installers are
unsigned; the updater packages are signed. See [`docs/release.md`](docs/release.md).

## Not done yet

- macOS notarization and Windows Authenticode are not configured yet. The v0.3.7
  installers are unsigned; Gatekeeper and SmartScreen will warn on first launch — see
  [`docs/release.md`](docs/release.md).
- A signed follow-up release is planned once the Apple and Windows certificates are
  available.
- Signed iOS/Android store builds are not configured yet. Mobile builds are verified
  on iOS Simulator and Android Emulator; signed iOS builds, store distribution,
  physical-device media/permission checks, and a real TLS `wss://` endpoint remain
  to be validated.

## SoraPlatform

SoraDesk is part of [SoraPlatform](https://github.com/Mochi-Sora), an umbrella of
open-source, independent products built against telemetry and bloat. The platform also
includes [SoraAgent](https://github.com/Mochi-Sora/SoraAgent), the runtime this client
talks to; [SoraOS](https://github.com/Mochi-Sora/SoraOS), the Arch-based KDE Plasma
desktop layer with an M3 installer and a bootable installed system;
[SoraSkills](https://www.agensi.io/creators/mochi-sora), framework-agnostic agent skills
published on Agensi; and the rest of the ten-product roadmap. The official site lives
at
[SoraOfficialWebsite](https://github.com/Mochi-Sora/SoraOfficialWebsite).

## Licence

**AGPL-3.0-only** — full text in [`LICENSE`](LICENSE); the copyright holder and the
standard application notice are in [`NOTICE`](NOTICE). © 2026 Tam Kuan Hou
(譚君浩 / Marco Tam), GitHub: [Mochi-Sora](https://github.com/Mochi-Sora). SoraDesk is a
separate work licensed the same way as the
[SoraAgent runtime](https://github.com/Mochi-Sora/SoraAgent) it talks to.
