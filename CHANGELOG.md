# Changelog

All notable changes to SoraDesk are documented here.

## [0.3.7] - 2026-12-30

### Added

- **Model and reasoning selector:** a pill in the chat header shows the active
  `model · effort` and opens a sheet listing the current provider's models
  (name, context window, vision) and reasoning-effort choices (Default plus the
  model's supported efforts). Applying calls `chat.options.set`; changes made
  from `/reasoning` in the terminal or another client arrive as
  `chat.options.updated` and keep every surface in sync.
- **Message editing:** edit any sent user message — after it was sent or after
  a response was stopped — with a pencil action on desktop and a long-press
  action sheet on mobile. Editing truncates the transcript at that message and
  regenerates the reply via `chat.edit`; it is rejected with `chat.busy` while
  a turn is running, and the history reloads on failure.
- **Protocol 2.3.0 client support:** `chat.options`, `chat.options.set`,
  `chat.edit`, and the `chat.options.updated` / `chat.message.edited` events,
  gated on the bridge's `chat.options` / `chat.edit` capabilities so older
  bridges show an upgrade hint instead of failing. The client subscribes to the
  `chat` topic after pairing.
- **Connection sheet on mobile:** tapping the status pill opens a sheet with the
  connection/profile switcher instead of a wrapping topbar row.

### Changed

- **Mobile UI rework (iOS and Android):** fixed five-item icon + label bottom
  tab bar with safe-area padding and keyboard hiding, a compact top bar, bottom
  sheets for the model selector, connection switcher, attachments, and message
  actions, a scroll-to-bottom button, full-width approval cards, 16 px inputs,
  and edge-to-edge chat bubbles that work at 360 px width.
- **Code organization:** `views/chat.ts` is split into `views/chat/` modules
  (transcript, messages, model sheet), `views/settings.ts` extracts the profile
  form, `styles.css` is an `@import` entry over `styles/` section files, and a
  shared overlay helper (sheets, action rows) lives in `ui/overlay.ts`.
- **Settings → About** shows `Sora Protocol v2 (spec 2.3.0)`.
- The matching bridge requirement is now `sora-desktop` 0.3.7+ with SoraAgent
  0.6.0+.

## [0.3.6] - 2026-12-28

### Added

- **Markdown rendering in chat:** model replies (and history) now render as
  GitHub-flavoured Markdown — headings, bold/italic/strikethrough, ordered and
  unordered lists, task-list checkboxes, blockquotes, tables, inline code and
  fenced code blocks, links, and images — instead of raw text with literal
  `**`/`##`/`|` syntax. Rendering uses `marked` with DOMPurify sanitization
  (only `http(s)`/`mailto` links and `http(s)`/`data:image` images survive;
  external links open in a new window) and Obsidian-style bubble styles.

### Changed

- The matching bridge requirement is now `sora-desktop` 0.3.6+ with SoraAgent
  0.5.8+ (0.5.11 recommended).

## [0.3.5] - 2026-12-27

### Fixed

- **Bridge compatibility:** the client derives a `chat_history` feature from the
  capabilities advertised in `core.hello` and only requests `chat.history` when
  the bridge supports it. Older bridges (0.3.0/0.3.1) now produce one actionable
  toast — `history unavailable: update the sora-desktop bridge on this host` —
  instead of `history: unknown request type: chat.history`, and the unified
  transcript loads again as soon as a 0.3.2+ bridge is connected.
- **Bridge self-update:** `sora-desktop update` now upgrades non-editable bridge
  installations to the bridge version pinned by the installed SoraAgent
  (git when available, release archive fallback) instead of skipping them with
  "not an editable checkout".

### Changed

- The `dev/v2-smoke.mjs` client translation smoke test checks the derived
  `chat_history` feature.
- The matching bridge requirement is now `sora-desktop` 0.3.5+ with SoraAgent
  0.5.8+ (0.5.10 recommended).

## [0.3.4] - 2026-12-27

### Fixed

- **Reconnect and auto-connect:** the client now sends `hello` when Tauri
  auto-connect finished before the webview attached, rejects pending requests
  on connection loss, clears the in-flight hello state on reconnect, and ignores
  late results from an old connection. The Rust bridge rejects frames while
  reconnecting and drops stale queued frames before a new `hello`.
- **Device tokens:** tokens persisted during `hello` now update the profile
  store, and connecting to the same profile keeps the in-memory token, so a
  manual reconnect no longer re-pairs an untrusted bridge or churns loopback
  tokens.
- **History reloads:** `chat.history` loads are sequenced and generation-checked;
  a reload triggered by reconnect/profile switch is no longer dropped while a
  previous fetch is in flight, stale responses cannot overwrite newer state, and
  live messages/turns that arrive during a load are preserved.
- **Queues:** `reset()` clears queued messages and pending deliveries; a queued
  item removed while a busy retry sleeps is not sent; a failed send no longer
  overwrites text typed during the upload.
- **Profile switching:** changing or deleting the active profile while connected
  disconnects/reconnects (or disconnects on delete) instead of keeping the
  socket on the old profile.
- **Single-box streaming:** one turn renders as one assistant message even when
  the model narrates before tool calls; the authoritative final message matches
  SoraAgent's persisted reply.
- **Scopes and validation:** `specialists.*`, `calendar.list`, and `media.*`
  declare their scopes (`chat` / `chat:read`), `chat.history` and
  `calendar.list` reject non-numeric limits with `core.bad_request`, and
  specialist `DelegationError`s map to `core.bad_request` instead of
  `core.internal`.
- **Media and attachments:** pending uploads are pruned periodically, and
  history replay attaches upload groups to the user message whose timestamp is
  closest to the upload.
- **Turn cancellation:** cancelling when no turn is active no longer marks the
  next completed turn as interrupted.

## [0.3.3] - 2026-12-26

### Changed

- **Single-session history folder:** the bridge reads SoraAgent's unified
  conversation from `~/.sora_agent/session/history.json`
  (`paths.session_root` / `SORA_SESSION_ROOT`) fresh on every `chat.history`
  request, so changes made on another machine or surface appear without a
  reconnect. History paginates up to 500 messages per page and carries stored
  per-message timestamps.
- **Full history reload:** the client fetches the complete unified transcript
  (paginating through `chat.history`) on every connect and after switching the
  active profile, clearing the old transcript first.
- **Requires SoraAgent 0.5.7+** for the `history.json` file; the bridge still
  reads older `desktop:main` records when pointed at a legacy session file.
- **Removed shims:** the bridge no longer registers `sessions.list` or
  `sessions.history` (requests fail with `core.unsupported`), matching
  SoraAgent's protocol spec 2.2.0.
- **Python 3.11 tooling:** the bridge's Pyright and Ruff settings now target
  Python 3.11, matching `requires-python` (fixes `datetime.UTC` diagnostics).

## [0.3.2] - 2026-12-26

### Changed

- **Unified conversation:** SoraDesk now shows one continuous conversation with
  SoraAgent. New messages continue the same transcript; `chat.history` loads it
  on connect, and `chat.send` no longer sends a session id.
- **Sessionless UI:** the Sessions view, the "New session" button, the session
  subtitle, and session switching are removed. The sidebar is Chat, Calendar,
  Specialists, Memories, and Settings.
- **Bridge:** `sessions.list` and `sessions.history` remain as deprecated
  compatibility shims for older clients (`sessions.updated` is no longer
  emitted, and the bridge declares only the `chat` event topic).
  `media.fetch` no longer requires `session_id`; uploads and history use the
  unified conversation key.
- **Requires SoraAgent 0.5.6+** for the unified conversation and migration. The
  bridge keeps running against SoraAgent 0.5.5 in degraded mode (no legacy
  migration; new history uses the unified key).
- App, protocol, Tauri, Cargo, and bridge versions are 0.3.2.

## [0.3.1] - 2026-12-16

### Added

- **iOS and Android targets** in the same Tauri v2 project (`src-tauri/gen/apple`,
  `src-tauri/gen/android`) with a responsive mobile shell, bottom navigation, safe
  area handling, and keyboard-aware composer sizing.
- Mobile direct-IP (`wss://`) profiles and an in-app `russh` SSH tunnel with
  public-key auth, encrypted-key support, TOFU host-key pinning, a **Forget pinned
  host key** action, and fail-closed reporting for permanent connection errors.
- Mobile secure storage for device tokens, imported SSH keys, passphrases, and
  pinned host keys using iOS Keychain / Android Keystore-backed storage.
- Mobile lifecycle reconnect: suspend cancels the socket and returning to the
  foreground reconnects the active profile.
- Android microphone permission and iOS microphone/camera/photo usage strings.
- Mobile signing/CI scaffolding: Android optional `keystore.properties`, mobile
  Rust checks in CI, and Android/iOS release jobs.

### Changed

- App, protocol, Tauri, Cargo, and bridge versions are 0.3.1.

## [0.3.0] - 2026-12-10

### Removed

- The v1 wire protocol. SoraDesk now speaks Sora Protocol v2 only; the bridge
  rejects v1 frames with `core.protocol_mismatch` and close code 4400.
- The per-profile **Protocol** setting and the client-side v1/v2 switch.
- The v1 mock gateway (`dev/mock-gateway.mjs`), its 69-check suite, and the v1
  bridge smoke test.

### Changed

- The client translation layer is the only protocol adapter: it translates the
  internal UI frame shapes to and from the v2 envelope.
- `npm run smoke` now runs the v2 bridge/client end-to-end check.
- App, protocol, Tauri, Cargo, and bridge versions are 0.3.0.

## [0.2.7] - 2026-12-10

### Changed

- **Sora Protocol v2 is now the default.** `auto` profiles speak v2 to the
  dual-stack bridge; choose `v1` explicitly for older bridges. v1 was deprecated
  in SoraAgent 0.4.3 and removed in 0.4.4.
- The Settings protocol hint and About panel reflect the v2 default.
- App, protocol, Tauri, Cargo, and bridge versions are 0.2.7.

## [0.2.6] - 2026-12-03

### Added

- SSH profiles now offer **Update over SSH** for hosts whose bridge predates
  `framework_update`. SoraDesk runs a fixed update-and-restart script with the profile's SSH
  key, so remote framework updates work before the bridge itself is upgraded.

### Fixed

- `sora-desktop update` now refreshes an editable `sora-desktop` checkout (pull + reinstall)
  before restarting, so the bridge stays current after the first 0.2.5 upgrade.
- The release finalize job now runs with `contents: write`, so GitHub exposes draft
  releases to the completeness check.

### Changed

- App, protocol, Tauri, Cargo, and bridge versions are 0.2.6.

## [0.2.5] - 2026-12-03

### Added

- Settings now shows **Update remote SoraAgent** for SSH and direct-IP profiles. It sends
  the additive `framework.update` request; the remote bridge updates SoraAgent and restarts,
  and SoraDesk reconnects automatically.

### Fixed

- The release completeness check finds draft releases, and the release workflow uses the
  current `tauri-action` updater-manifest input.

### Changed

- App, protocol, Tauri, Cargo, and bridge versions are 0.2.5.

## [0.2.4] - 2026-12-03

### Added

- Settings → Local desktop bridge now has an **Update SoraAgent** button. It runs
  `sora update` with the bridge's own Python environment, then restarts the
  bridge so the new SoraAgent framework loads.

### Changed

- App, protocol, Tauri, Cargo, and bridge versions are 0.2.4.

## [0.2.3] - 2026-11-23

### Fixed

- Sidebar: the paired badge now hugs its text instead of stretching across the
  footer.
- Chat: long session titles ellipsize to one line, and **New session** / **Stop**
  keep their labels on one line at the 900 px minimum window width.
- Topbar: long connection-profile names and status text truncate cleanly, and
  the profile picker is capped so the status chip and connect button stay
  visible.
- Approvals: cards are scoped to the open conversation and are removed when
  their turn ends or the connection closes, so timed-out approvals no longer
  linger above the composer.
- Specialists: empty-state commands render as inline code instead of literal
  backticks.
- Memories: the card grid uses wider columns, keeping a 4×2 layout on desktop and
  two columns at the minimum width without splitting paths mid-word.

### Changed

- App, protocol, Tauri, Cargo, and bridge versions are 0.2.3.

## [0.2.2] - 2026-11-17

### Added

- Desktop bridge now passes session-state configuration to SoraAgent 0.3.0+
  (`features.state`, `SORA_STATE`, `SORA_STATE_ROOT`).

### Changed

- Requires SoraAgent 0.3.0 or newer for the state-aware `ChatHandler`.
- App, protocol, Tauri, Cargo, and bridge versions are 0.2.2.

## [0.2.1] - 2026-11-17

### Fixed

- The Specialists view now checks the bridge's advertised `features` before
  requesting `specialists.list`. Older bridges show an actionable
  "update the `sora-desktop` bridge" message instead of an `unknown request
  type` error.
- The bridge advertises `specialists` and reports its own version in `hello`
  (`bridge_version`), so the client can distinguish an old bridge from a
  SoraAgent/runtime problem.
- `sora-desktop --version` now reads the bridge package version instead of a
  hard-coded string.

### Changed

- Bridge package version is 0.2.1. Updating the app alone is not enough:
  reinstall/restart the bridge in the same Python environment as SoraAgent.

## [0.2.0] - 2026-11-16

### Added

- **Specialists** view and bridge API (`specialists.list`, `set_status`,
  `delete`, `promote`) for persistent delegation agents created by SoraAgent's
  `sora delegate` CLI or opt-in auto-creation.

### Changed

- The bridge forwards SoraAgent's specialist runner and registry into the chat
  handler, so the main agent can route work to specialists. This requires
  SoraAgent 0.2.0 or newer.
- App, protocol, Tauri, and Cargo versions are now 0.2.0.

## [0.1.1] - 2026-11-13

### Added

- SSH connection profiles now ask for a profile name, a `user@host` target, an
  SSH port (default `22`), and a private-key file. The app passes the key with
  `ssh -i` and `IdentitiesOnly=yes`.
- Native private-key picker in **Settings → Connection profiles** (Tauri dialog
  plugin).

### Changed

- SSH profile validation requires a target and a key file; the remote bridge
  port defaults to `18791`.
- `~/.ssh/config` aliases still resolve, but the profile's port takes precedence
  over an alias's `Port`.
- README and connection docs describe the new profile fields and key handling.

## [0.1.0] - 2026-11-09

Initial release: the Tauri v2 client, the local `sora_desktop` bridge, local /
SSH-tunnel / direct-IP connections, chat with streaming and approvals, sessions,
calendar, memories, settings, attachments, and signed updater artifacts.
