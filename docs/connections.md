# Connection modes — local, SSH, direct IP, mobile

The app has one protocol — Sora Protocol v2 — and exactly one client
implementation. A *connection mode* only decides **how a reachable `ws://` URL is
obtained**. Nothing above that boundary ever branches on the mode.

Every profile uses v2; there is no per-profile protocol setting and no v1 wire
path. See [`protocol.md`](./protocol.md) for the canonical specification link.

## The three modes

| Mode | How the URL is obtained | Notes |
|---|---|---|
| **Local** | Read the bridge run-state file, dial `ws://127.0.0.1:<port>` | Desktop only; optionally start/stop the bridge through the `sora-desktop` CLI |
| **SSH** (default remote) | Supervise `ssh -N -L -i <key> …`, dial `ws://127.0.0.1:<localport>` | Desktop system `ssh`; mobile uses an in-app `russh` tunnel |
| **IP** (opt-in) | Dial the profile's `wss://host:port` | Requires TLS + token; gated behind a warning |

## Mobile (iOS and Android)

Mobile profiles support `ip` and `ssh` only; there is no local bridge on a phone.

- **IP:** the profile URL must be `wss://…` (loopback `ws://` is allowed for local
development). The bridge itself still listens on loopback, so expose it through a
TLS-terminating reverse proxy or tunnel. For example, Caddy:

  ```caddyfile
  vps.example.com {
      reverse_proxy 127.0.0.1:18791
  }
  ```

  Then use `wss://vps.example.com` as the mobile profile endpoint. Never expose
  plaintext `ws://127.0.0.1:18791` directly to a public interface.
- **SSH:** the profile target must be `user@host`. The app opens an in-app SSH
  connection with `russh` (public-key authentication), forwards a local loopback port
  to the remote bridge port (default `18791`), and dials the same local WebSocket URL
  as desktop. Import the private key through the file picker; an optional passphrase
  is supported. There is no `ssh-agent` or `~/.ssh/config` alias resolution on mobile.
- **Host keys:** the first connection trusts and pins the server host key in secure
  storage. A changed host key is rejected; changing the profile's host or port clears
  the pinned key.
- **Secrets:** the revocable device token, imported SSH private key, optional key
  passphrase, and pinned host keys live in iOS Keychain / Android Keystore-backed
  storage, never in `profiles.json`.
- **Lifecycle:** backgrounding the app cancels the active socket; returning to the
  foreground reconnects the active profile. Mobile does not keep a background
  WebSocket alive.

## Local mode

Run-state file: `~/.sora_agent/run/desktop.json` — written by the bridge, read by the app.

- The reader is **tolerant**: keys are matched case/spacing-insensitively (`port`,
  `Port`, `pid`, `launch_mode`, `started_at`, `log_path`…), because the exact serialization
  is the bridge's business.
- If the file is missing or has no port, the app shows "bridge not running" and offers
  `sora-desktop start` (executed through the CLI, never in a shell).
- The memories screen gets its data from the protocol's `memory.stats` frame, which combines
  SoraAgent's `MemoryHook.doctor()` diagnostics with database/daily-store byte sizes.

CLI actions exposed in Settings (local mode only, spawn without a shell):

```
sora-desktop start
sora-desktop status | restart | stop
sora-desktop update
sora-desktop logs --tail 80 --no-follow
```

The binary is resolved in this order: `$SORA_DESKTOP_BIN`, `~/.local/bin/sora-desktop`,
`$XDG_DATA_HOME/sora-agent/venv/bin/sora-desktop`,
`~/.local/share/sora-agent/venv/bin/sora-desktop` (the SoraAgent installer venv),
`~/.sora_agent/venv/bin/sora-desktop` (legacy), `/opt/homebrew/bin/sora-desktop`,
`/usr/local/bin/sora-desktop`, then `PATH`.

## SSH mode

On **desktop**, implemented as a **tunnel only** — the app supervises the system `ssh`
binary and then dials loopback, exactly like local mode. On **mobile**, the tunnel is
implemented in-app with `russh` because there is no system `ssh` binary; the resulting
forwarded loopback WebSocket URL is the same.

```
ssh -N -T \
    -o BatchMode=yes \
    -o ExitOnForwardFailure=yes \
    -o ServerAliveInterval=15 \
    -o ServerAliveCountMax=3 \
    -o StrictHostKeyChecking=accept-new \
    [-p <ssh_port>] \
    -i <private_key> \
    -o IdentitiesOnly=yes \
    -L 127.0.0.1:<localport>:127.0.0.1:<remote_port> \
    <target>
```

- `<target>` is `user@host` as you would type it after `ssh`, for example
  `ubuntu@203.0.113.10`. A plain `~/.ssh/config` alias still resolves (including
  `ProxyJump`), but the profile's SSH port takes precedence over the alias's `Port`.
- `<private_key>` is the private-key file selected in the profile. `~/` is expanded,
  the file must exist, and `IdentitiesOnly=yes` makes ssh offer only that key instead of
  exhausting the agent's identity limit.
- `ssh_port` defaults to `22`; enter a custom port for servers that listen elsewhere.
- `remote_port` is the bridge port **on the remote machine's loopback** — default
  `18791`.
- `<localport>` is chosen by binding `127.0.0.1:0` and releasing it, then passed to `ssh`.
- `BatchMode=yes`: the app **never** prompts for or stores passwords. Authentication is
  the selected private key; an encrypted key must already be loaded in ssh-agent.
- `ExitOnForwardFailure=yes`: if the forward can't be established, `ssh` exits nonzero and
  the supervisor reports a real error instead of hanging.
- `-T -N`: no remote command, no TTY.

**Supervisor duties** (Rust, `src-tauri/src/tunnel.rs` + `ws.rs`):

1. Spawn; poll TCP `127.0.0.1:<localport>` (250 ms) until reachable, up to 20 s.
2. If `ssh` exits or the port stops answering, respawn with exponential backoff
   (1 s → 30 s, jittered).
3. Kill the child on disconnect and on app exit (`kill_on_drop` + explicit kill).

A healthy tunnel is **kept across WebSocket reconnects**; it is only torn down when it fails
a health check or the user disconnects.

## Direct IP mode (opt-in)

- URL must be `wss://…` **unless** the host is loopback (`ws://` to loopback is allowed for
  development). The app refuses plaintext `ws://` to non-loopback hosts: the bridge is
  designed for loopback or a TLS-terminating tunnel, and direct exposure is opt-in.
- A device token is required; the pairing handshake is identical.
- The UI states the trade-off explicitly before this mode can be saved.
- On mobile, see the reverse-proxy example in [Mobile (iOS and Android)](#mobile-ios-and-android).

## Framework updates

- **Local:** Settings → Local desktop bridge runs `sora-desktop update` (never in a shell).
  It runs `sora update` in the bridge's Python environment, then restarts the bridge.
- **SSH and direct IP:** Settings shows **Update remote SoraAgent** for the active remote
  profile. It sends the additive `framework.update` request; the bridge runs the same
  `sora-desktop update` flow and restarts, and SoraDesk reconnects automatically. The remote
  bridge must advertise `framework_update` (bridge 0.2.5+).
- **SSH fallback:** when the remote bridge predates `framework_update`, SSH profiles also offer
  **Update over SSH**. SoraDesk opens a one-shot SSH session with the profile's key and runs a
  fixed script: `sora-desktop update` when available, otherwise `sora update` followed by
  `sora-desktop restart`. This works even when the bridge is older; after it restarts, the
  normal remote button becomes available. Direct-IP profiles have no shell path, so their
  bridge must be upgraded on the host once.
- Any paired device may request the update. The command is fixed; the client cannot supply
  a version, repository, or shell command. The bridge leaves itself running if `sora update`
  fails, and writes the updater output to its log.
- `sora-desktop update` also refreshes an editable bridge checkout: it pulls the repository
  and reinstalls the bridge before restarting. Non-editable installs are left alone with a
  note in the log.

## Profiles

Persisted in the Tauri app-config directory (`profiles.json`):

| field | meaning |
|---|---|
| `id`, `name` | identity + display name |
| `mode` | `local` \| `ssh` \| `ip` (`local` desktop only) |
| `sshHost`, `sshPort?`, `sshKey?`, `sshRemotePort?` | SSH target, port (default 22), private-key path (desktop) or imported-key label (mobile), remote bridge port |
| `url` | IP mode endpoint (`wss://…`) |
| `token` | device token issued by the pairing handshake (revocable; secure storage on mobile) |
| `autoConnect?` | connect on app start |

Rules:

- No account passwords are stored or prompted. On desktop the profile stores the
  **path** to the private key; `ssh` reads the file directly, and the only secret in
  `profiles.json` is the revocable device token. On mobile, the token, imported key,
  optional key passphrase, and pinned host key live in iOS Keychain / Android
  Keystore-backed secure storage; `profiles.json` keeps only non-secret fields (the
  token field is `null`).
- Tokens are replaced automatically when the server rotates them, and are cleared with
  "Forget token" in Settings (the owner should also `sora-desktop pairing revoke <token-prefix>`
  on the bridge host).

## Reconnect and status

One status machine is shared by all modes (`connecting → connected → reconnecting →
disconnected | error | unauthorized`). Backoff and stop conditions are specified in
[`protocol.md` §7](./protocol.md#7-client-reconnect-policy). On mobile, the app
suspends the socket when backgrounded, remembers the profile, and reconnects when it
returns to the foreground.
