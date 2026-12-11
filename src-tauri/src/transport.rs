use std::path::PathBuf;
use std::process::Stdio;
use std::time::Duration;

use serde::Serialize;
use tauri::AppHandle;

use crate::config::{self, Mode, Profile};
use crate::tunnel::{SshSpec, TunnelHandle};

/// The result of resolving a profile: "a reachable ws:// URL".
/// Everything above this boundary is mode-agnostic.
pub struct Target {
    pub ws_url: String,
}

/// Tolerant view of `~/.sora_agent/run/desktop.json` (written by the bridge CLI).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GatewayState {
    pub found: bool,
    pub running: bool,
    pub port: Option<u16>,
    pub pid: Option<u32>,
    pub launch_mode: Option<String>,
    pub started_at: Option<String>,
    pub log_path: Option<String>,
    pub state_path: String,
}

pub fn gateway_state_path() -> Result<PathBuf, String> {
    let home = dirs::home_dir().ok_or_else(|| "cannot resolve the home directory".to_string())?;
    Ok(home
        .join(".sora_agent")
        .join("run")
        .join("desktop.json"))
}

/// Read the desktop bridge run-state file. Keys are matched
/// case/spacing-insensitively, because the exact serialization is the bridge's business.
pub fn read_gateway_state() -> GatewayState {
    let path = gateway_state_path();
    let state_path = path
        .as_ref()
        .map(|path| path.display().to_string())
        .unwrap_or_default();
    let mut out = GatewayState {
        found: false,
        running: false,
        port: None,
        pid: None,
        launch_mode: None,
        started_at: None,
        log_path: None,
        state_path,
    };
    let Ok(path) = path else { return out };
    let Ok(text) = std::fs::read_to_string(&path) else {
        return out;
    };
    let Ok(value) = serde_json::from_str::<serde_json::Value>(&text) else {
        return out;
    };
    out.found = true;

    let lookup = |names: &[&str]| -> Option<serde_json::Value> {
        let object = value.as_object()?;
        object.iter().find_map(|(key, value)| {
            let normalized: String = key
                .chars()
                .filter(|c| c.is_ascii_alphanumeric())
                .collect::<String>()
                .to_ascii_lowercase();
            if names.contains(&normalized.as_str()) {
                Some(value.clone())
            } else {
                None
            }
        })
    };

    out.port = lookup(&["port"])
        .and_then(|value| value.as_u64())
        .and_then(|port| u16::try_from(port).ok());
    out.pid = lookup(&["pid"])
        .and_then(|value| value.as_u64())
        .and_then(|pid| u32::try_from(pid).ok());
    out.launch_mode =
        lookup(&["launchmode", "mode"]).and_then(|value| value.as_str().map(str::to_string));
    out.started_at =
        lookup(&["startedat", "started"]).and_then(|value| value.as_str().map(str::to_string));
    out.log_path =
        lookup(&["logpath", "logs", "log"]).and_then(|value| value.as_str().map(str::to_string));
    out.running = out.port.is_some();
    out
}

/// Resolve a profile to a reachable WebSocket URL, spawning or reusing the SSH tunnel
/// when needed. A healthy tunnel is kept across WebSocket reconnects.
pub async fn resolve(
    profile: &Profile,
    tunnel: &mut Option<TunnelHandle>,
) -> Result<Target, String> {
    match profile.mode {
        Mode::Local => {
            let state = read_gateway_state();
            let Some(port) = state.port else {
                return Err(format!(
                    "no local desktop bridge run-state found at {} — start it with `sora-desktop start`",
                    state.state_path
                ));
            };
            Ok(Target {
                ws_url: format!("ws://127.0.0.1:{port}"),
            })
        }
        Mode::Ssh => {
            let spec = SshSpec::from_profile(profile)?;
            let alive = match tunnel.as_mut() {
                Some(handle) => handle.healthy().await,
                None => false,
            };
            if !alive {
                if let Some(old) = tunnel.take() {
                    old.kill().await;
                }
                *tunnel = Some(TunnelHandle::spawn(&spec).await?);
            }
            let handle = tunnel
                .as_mut()
                .expect("the tunnel was just spawned or reused");
            handle.wait_ready(Duration::from_secs(20)).await?;
            Ok(Target {
                ws_url: format!("ws://127.0.0.1:{}", handle.local_port),
            })
        }
        Mode::Ip => {
            let url = profile.url.clone().unwrap_or_default();
            if !(url.starts_with("wss://") || url.starts_with("ws://")) {
                return Err("IP mode requires a ws:// or wss:// URL".to_string());
            }
            let is_loopback = url.starts_with("ws://127.0.0.1")
                || url.starts_with("ws://localhost")
                || url.starts_with("ws://[::1]");
            if url.starts_with("ws://") && !is_loopback {
                return Err(
                    "refusing plaintext ws:// to a non-loopback host — direct mode requires wss:// (TLS)"
                        .to_string(),
                );
            }
            Ok(Target { ws_url: url })
        }
    }
}

#[tauri::command]
pub fn local_gateway_status() -> GatewayState {
    read_gateway_state()
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CliOutput {
    pub ok: bool,
    pub output: String,
}

/// Run the `sora-desktop` CLI (local mode only). Never via a shell.
#[tauri::command]
pub async fn gateway_cli(action: String) -> Result<CliOutput, String> {
    let args: Vec<&str> = match action.as_str() {
        "start" => vec!["start"],
        "stop" => vec!["stop"],
        "restart" => vec!["restart"],
        "update" => vec!["update"],
        "status" => vec!["status"],
        "logs" => vec!["logs", "--tail", "80", "--no-follow"],
        other => return Err(format!("unsupported bridge action: {other}")),
    };
    let binary = find_sora_desktop_binary().ok_or_else(|| {
        "could not find the `sora-desktop` CLI (checked $SORA_DESKTOP_BIN, ~/.local/bin, \
         ~/.local/share/sora-agent/venv/bin, ~/.sora_agent/venv/bin, Homebrew and PATH)"
            .to_string()
    })?;
    let output = tokio::process::Command::new(binary)
        .args(args)
        .output()
        .await
        .map_err(|err| format!("failed to run sora-desktop: {err}"))?;
    let mut text = String::from_utf8_lossy(&output.stdout).into_owned();
    let stderr = String::from_utf8_lossy(&output.stderr);
    if !stderr.trim().is_empty() {
        if !text.is_empty() {
            text.push('\n');
        }
        text.push_str(&stderr);
    }
    Ok(CliOutput {
        ok: output.status.success(),
        output: text,
    })
}

fn find_sora_desktop_binary() -> Option<PathBuf> {
    if let Ok(explicit) = std::env::var("SORA_DESKTOP_BIN") {
        let path = PathBuf::from(explicit);
        if path.is_file() {
            return Some(path);
        }
    }
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Some(home) = dirs::home_dir() {
        candidates.push(home.join(".local").join("bin").join("sora-desktop"));
        // SoraAgent installer venv (XDG data dir).
        if let Ok(data_home) = std::env::var("XDG_DATA_HOME") {
            candidates.push(
                PathBuf::from(data_home)
                    .join("sora-agent")
                    .join("venv")
                    .join("bin")
                    .join("sora-desktop"),
            );
        }
        candidates.push(
            home.join(".local")
                .join("share")
                .join("sora-agent")
                .join("venv")
                .join("bin")
                .join("sora-desktop"),
        );
        // Legacy bridge venv kept for older installs.
        candidates.push(
            home.join(".sora_agent")
                .join("venv")
                .join("bin")
                .join("sora-desktop"),
        );
    }
    candidates.push(PathBuf::from("/opt/homebrew/bin/sora-desktop"));
    candidates.push(PathBuf::from("/usr/local/bin/sora-desktop"));
    for candidate in &candidates {
        if candidate.is_file() {
            return Some(candidate.clone());
        }
    }
    if let Ok(path) = std::env::var("PATH") {
        for dir in std::env::split_paths(&path) {
            let candidate = dir.join("sora-desktop");
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

/// Fixed remote script: update SoraAgent, refresh an editable bridge checkout
/// when `sora-desktop update` exists, then restart the bridge.
const REMOTE_UPDATE_SCRIPT: &str = r#"
BIN=""
for dir in "$HOME/.local/share/sora-agent/venv/bin" "$HOME/.sora_agent/venv/bin" "$HOME/SoraAgent/.venv/bin" "$HOME/.local/bin" "/usr/local/bin" "/usr/bin"; do
  if [ -x "$dir/sora-desktop" ]; then BIN="$dir"; break; fi
done
if [ -z "$BIN" ]; then
  if command -v sora-desktop >/dev/null 2>&1; then
    BIN=$(dirname "$(command -v sora-desktop)")
  fi
fi
if [ -z "$BIN" ]; then
  echo "sora-desktop not found on the remote host" >&2
  exit 127
fi
if "$BIN/sora-desktop" update --help >/dev/null 2>&1; then
  exec "$BIN/sora-desktop" update
fi
if [ -x "$BIN/sora" ]; then
  "$BIN/sora" update || exit $?
else
  sora update || exit $?
fi
exec "$BIN/sora-desktop" restart
"#;

fn ssh_command(spec: &SshSpec) -> tokio::process::Command {
    let mut command = tokio::process::Command::new("ssh");
    command.arg("-T");
    command.args(["-o", "BatchMode=yes"]);
    command.args(["-o", "ServerAliveInterval=15"]);
    command.args(["-o", "ServerAliveCountMax=3"]);
    command.args(["-o", "StrictHostKeyChecking=accept-new"]);
    if let Some(port) = spec.port {
        command.arg("-p");
        command.arg(port.to_string());
    }
    if let Some(key) = &spec.key {
        command.arg("-i").arg(key);
        command.args(["-o", "IdentitiesOnly=yes"]);
    }
    command
}

/// Run the fixed update script on an SSH profile's host, then let the
/// bridge restart. No user-supplied shell text is involved.
#[tauri::command]
pub async fn remote_framework_update(
    app: AppHandle,
    profile_id: String,
) -> Result<CliOutput, String> {
    let profile = config::find(&app, &profile_id)
        .ok_or_else(|| format!("unknown profile: {profile_id}"))?;
    if profile.mode != Mode::Ssh {
        return Err("SSH framework updates require an SSH profile".to_string());
    }
    let spec = SshSpec::from_profile(&profile)?;
    let mut command = ssh_command(&spec);
    command.arg(&spec.host);
    command.arg(REMOTE_UPDATE_SCRIPT);
    command.stdin(Stdio::null());
    command.kill_on_drop(true);
    let output = tokio::time::timeout(Duration::from_secs(1200), command.output())
        .await
        .map_err(|_| "the remote update timed out after 20 minutes".to_string())?
        .map_err(|err| format!("failed to run ssh: {err}"))?;
    let mut text = String::from_utf8_lossy(&output.stdout).into_owned();
    let stderr = String::from_utf8_lossy(&output.stderr);
    if !stderr.trim().is_empty() {
        if !text.is_empty() {
            text.push('\n');
        }
        text.push_str(&stderr);
    }
    Ok(CliOutput {
        ok: output.status.success(),
        output: text,
    })
}
