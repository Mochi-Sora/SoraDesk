# SoraDesk ⇄ SoraAgent protocol

SoraDesk and the `sora_desktop` bridge speak **Sora Protocol v2** only. The
v1 bridge protocol was deprecated in SoraAgent 0.4.3 and removed in 0.4.4.
SoraDesk uses `chat.history` for the unified conversation, reloading it on every
connect and profile switch. The deprecated `sessions.list`/`sessions.history`
shims were removed with protocol spec 2.2.0; those requests now fail with
`core.unsupported`.

The canonical specification and migration guide live in SoraAgent:

- [Sora Protocol v2 specification](https://github.com/Mochi-Sora/SoraAgent/blob/main/docs/protocol/v2.md)
- [Migrating from v1 to v2](https://github.com/Mochi-Sora/SoraAgent/blob/main/docs/protocol/v1-to-v2.md)

The old v1 contract remains available in git history for reference.
