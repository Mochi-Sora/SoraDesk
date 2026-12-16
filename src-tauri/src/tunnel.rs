use std::time::Duration;

#[cfg(desktop)]
use std::path::PathBuf;
#[cfg(desktop)]
use std::process::Stdio;
#[cfg(desktop)]
use tokio::io::AsyncReadExt;
#[cfg(desktop)]
use tokio::net::TcpStream;
#[cfg(desktop)]
use tokio::process::{Child, Command};

#[cfg(desktop)]
use crate::config::Profile;

/// Everything needed to run the tunnel half of an SSH connection.
#[cfg(desktop)]
#[derive(Debug, Clone)]
pub struct SshSpec {
    pub host: String,
    pub port: Option<u16>,
    pub remote_port: u16,
    pub key: Option<PathBuf>,
}

#[cfg(desktop)]
impl SshSpec {
    pub fn from_profile(profile: &Profile) -> Result<Self, String> {
        let host = profile
            .ssh_host
            .clone()
            .unwrap_or_default()
            .trim()
            .to_string();
        if host.is_empty() {
            return Err(
                "SSH profile is missing a target (use user@host, for example ubuntu@203.0.113.10)"
                    .to_string(),
            );
        }

        let key = profile
            .ssh_key
            .as_deref()
            .map(str::trim)
            .filter(|path| !path.is_empty())
            .map(expand_home);

        if let Some(path) = &key {
            if !path.is_file() {
                return Err(format!(
                    "SSH private key file not found: {}",
                    path.display()
                ));
            }
        }

        // `host` is passed to ssh as a single argv entry — never through a shell —
        // so user@host targets and ssh_config aliases both work without injection.
        Ok(Self {
            host,
            port: profile.ssh_port,
            remote_port: profile.ssh_remote_port.unwrap_or(18791),
            key,
        })
    }
}

/// A supervised `ssh -N -L` tunnel. Killed on drop as a last resort.
#[cfg(desktop)]
pub struct TunnelHandle {
    child: Child,
    pub local_port: u16,
}

#[cfg(desktop)]
impl TunnelHandle {
    pub async fn spawn(spec: &SshSpec) -> Result<Self, String> {
        let local_port = pick_free_port()?;
        let mut command = Command::new("ssh");
        command.arg("-N").arg("-T");
        // Never prompt for or store passwords: the selected private key is
        // offered explicitly, with ssh-agent left for profiles without one.
        command.args(["-o", "BatchMode=yes"]);
        // Fail fast when the forward cannot be established.
        command.args(["-o", "ExitOnForwardFailure=yes"]);
        command.args(["-o", "ServerAliveInterval=15"]);
        command.args(["-o", "ServerAliveCountMax=3"]);
        command.args(["-o", "StrictHostKeyChecking=accept-new"]);
        if let Some(port) = spec.port {
            command.arg("-p");
            command.arg(port.to_string());
        }
        if let Some(key) = &spec.key {
            // Offer exactly the selected key; otherwise the agent may exhaust its
            // identity limit before ssh tries the intended file.
            command.arg("-i").arg(key);
            command.args(["-o", "IdentitiesOnly=yes"]);
        }
        command.arg("-L");
        command.arg(format!(
            "127.0.0.1:{local_port}:127.0.0.1:{}",
            spec.remote_port
        ));
        command.arg(&spec.host);
        command
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped());
        command.kill_on_drop(true);
        let child = command
            .spawn()
            .map_err(|err| format!("failed to start ssh: {err}"))?;
        Ok(Self { child, local_port })
    }

    /// True when the ssh process is alive and the forwarded port answers.
    pub async fn healthy(&mut self) -> bool {
        match self.child.try_wait() {
            Ok(Some(_)) => return false,
            Ok(None) => {}
            Err(_) => return false,
        }
        TcpStream::connect(("127.0.0.1", self.local_port))
            .await
            .is_ok()
    }

    pub async fn wait_ready(&mut self, timeout: Duration) -> Result<(), String> {
        let deadline = tokio::time::Instant::now() + timeout;
        loop {
            match self.child.try_wait() {
                Ok(Some(status)) => {
                    let mut stderr = String::new();
                    if let Some(mut pipe) = self.child.stderr.take() {
                        let _ = pipe.read_to_string(&mut stderr).await;
                    }
                    let detail = if stderr.trim().is_empty() {
                        format!("ssh exited with {status}")
                    } else {
                        format!("ssh exited with {status}: {}", stderr.trim())
                    };
                    return Err(format!("the SSH tunnel could not be established ({detail})"));
                }
                Ok(None) => {}
                Err(err) => return Err(format!("failed to poll the ssh process: {err}")),
            }
            if TcpStream::connect(("127.0.0.1", self.local_port))
                .await
                .is_ok()
            {
                return Ok(());
            }
            if tokio::time::Instant::now() >= deadline {
                return Err("timed out waiting for the SSH tunnel to become reachable".to_string());
            }
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
    }

    pub async fn kill(mut self) {
        let _ = self.child.kill().await;
        let _ = self.child.wait().await;
    }
}

#[cfg(desktop)]
fn expand_home(path: &str) -> PathBuf {
    if path == "~" {
        if let Some(home) = dirs::home_dir() {
            return home;
        }
    }
    if let Some(rest) = path.strip_prefix("~/") {
        if let Some(home) = dirs::home_dir() {
            return home.join(rest);
        }
    }
    PathBuf::from(path)
}

#[cfg(desktop)]
fn pick_free_port() -> Result<u16, String> {
    let listener = std::net::TcpListener::bind("127.0.0.1:0")
        .map_err(|err| format!("could not allocate a local port: {err}"))?;
    let port = listener
        .local_addr()
        .map_err(|err| err.to_string())?
        .port();
    drop(listener);
    Ok(port)
}

// --- mobile in-app SSH tunnel (russh) ---------------------------------------

#[cfg(mobile)]
use std::sync::atomic::{AtomicBool, Ordering};
#[cfg(mobile)]
use std::sync::{Arc, Mutex};

#[cfg(mobile)]
use tokio::net::TcpListener;
#[cfg(mobile)]
use tokio::task::JoinHandle;
#[cfg(mobile)]
use tokio_util::sync::CancellationToken;

#[cfg(mobile)]
use crate::config::{self, Profile};
#[cfg(mobile)]
use crate::secrets;

/// Validate an imported private key before storing it.
#[cfg(mobile)]
pub fn validate_private_key(key: &str, passphrase: Option<&str>) -> Result<(), String> {
    russh::keys::decode_secret_key(key, passphrase)
        .map(|_| ())
        .map_err(|err| format!("could not parse SSH private key: {err}"))
}

#[cfg(mobile)]
struct MobileHandler {
    profile_id: String,
    expected_host_key: Option<String>,
    failure: Arc<Mutex<Option<String>>>,
}

#[cfg(mobile)]
impl russh::client::Handler for MobileHandler {
    type Error = russh::Error;

    async fn check_server_key(
        &mut self,
        server_public_key: &russh::keys::PublicKeyOrCertificate,
    ) -> Result<bool, Self::Error> {
        let public_key = server_public_key.public_key();
        let openssh = match public_key.to_openssh() {
            Ok(value) => value.trim().to_string(),
            Err(err) => {
                *self.failure.lock().unwrap() =
                    Some(format!("could not encode the SSH host key: {err}"));
                return Ok(false);
            }
        };
        match self.expected_host_key.as_deref().map(str::trim) {
            Some(expected) if expected != openssh => {
                *self.failure.lock().unwrap() = Some(
                    "the SSH host key changed for this profile — refusing to connect".to_string(),
                );
                Ok(false)
            }
            Some(_) => Ok(true),
            None => {
                // Trust on first use: remember the host key in secure storage.
                match crate::secrets::set_secret(
                    &config::ssh_hostkey_account(&self.profile_id),
                    &openssh,
                ) {
                    Ok(()) => Ok(true),
                    Err(err) => {
                        *self.failure.lock().unwrap() =
                            Some(format!("could not store the SSH host key: {err}"));
                        Ok(false)
                    }
                }
            }
        }
    }
}

#[cfg(mobile)]
pub struct TunnelHandle {
    pub local_port: u16,
    cancel: CancellationToken,
    task: JoinHandle<()>,
    ready: Arc<AtomicBool>,
    failure: Arc<Mutex<Option<String>>>,
}

#[cfg(mobile)]
impl TunnelHandle {
    pub async fn spawn(profile: &Profile) -> Result<Self, String> {
        let (username, host) = parse_target(profile)?;
        let port = profile.ssh_port.unwrap_or(22);
        let remote_port = profile.ssh_remote_port.unwrap_or(18791);
        let key_secret = secrets::get_secret(&config::ssh_key_account(&profile.id))?
            .ok_or_else(|| {
                "no SSH private key is stored for this profile — import one in Settings".to_string()
            })?;
        let passphrase = secrets::get_secret(&config::ssh_passphrase_account(&profile.id))?;
        let expected_host_key = secrets::get_secret(&config::ssh_hostkey_account(&profile.id))?;
        let key = russh::keys::decode_secret_key(&key_secret, passphrase.as_deref())
            .map_err(|err| format!("could not parse SSH private key: {err}"))?;

        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .map_err(|err| format!("could not allocate a local port: {err}"))?;
        let local_port = listener
            .local_addr()
            .map_err(|err| format!("could not read the local tunnel port: {err}"))?
            .port();

        let config = Arc::new(russh::client::Config {
            nodelay: true,
            keepalive_interval: Some(Duration::from_secs(15)),
            keepalive_max: 3,
            ..Default::default()
        });
        let cancel = CancellationToken::new();
        let ready = Arc::new(AtomicBool::new(false));
        let failure = Arc::new(Mutex::new(None));
        let profile_id = profile.id.clone();
        let task = tokio::spawn(run_tunnel(
            MobileTunnelSpec {
                profile_id,
                username,
                host,
                port,
                remote_port,
                key,
                expected_host_key,
                config,
                listener,
            },
            cancel.clone(),
            ready.clone(),
            failure.clone(),
        ));

        Ok(Self {
            local_port,
            cancel,
            task,
            ready,
            failure,
        })
    }

    pub async fn healthy(&mut self) -> bool {
        self.ready.load(Ordering::Relaxed) && !self.task.is_finished()
    }

    pub async fn wait_ready(&mut self, timeout: Duration) -> Result<(), String> {
        let deadline = tokio::time::Instant::now() + timeout;
        loop {
            if self.task.is_finished() {
                let detail = self
                    .failure
                    .lock()
                    .ok()
                    .and_then(|value| value.clone())
                    .unwrap_or_else(|| "the SSH tunnel closed".to_string());
                return Err(format!("the SSH tunnel could not be established ({detail})"));
            }
            if self.ready.load(Ordering::Relaxed) {
                return Ok(());
            }
            if tokio::time::Instant::now() >= deadline {
                return Err("timed out waiting for the SSH tunnel to become reachable".to_string());
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }

    pub async fn kill(self) {
        self.cancel.cancel();
        let _ = self.task.await;
    }
}

#[cfg(mobile)]
fn parse_target(profile: &Profile) -> Result<(String, String), String> {
    let target = profile
        .ssh_host
        .clone()
        .unwrap_or_default()
        .trim()
        .to_string();
    let Some((username, host)) = target.split_once('@') else {
        return Err(
            "SSH profile is missing a target (use user@host, for example ubuntu@203.0.113.10)"
                .to_string(),
        );
    };
    if username.trim().is_empty() || host.trim().is_empty() {
        return Err(
            "SSH profile is missing a target (use user@host, for example ubuntu@203.0.113.10)"
                .to_string(),
        );
    }
    Ok((username.to_string(), host.to_string()))
}

#[cfg(mobile)]
struct MobileTunnelSpec {
    profile_id: String,
    username: String,
    host: String,
    port: u16,
    remote_port: u16,
    key: russh::keys::PrivateKey,
    expected_host_key: Option<String>,
    config: Arc<russh::client::Config>,
    listener: TcpListener,
}

#[cfg(mobile)]
async fn run_tunnel(
    spec: MobileTunnelSpec,
    cancel: CancellationToken,
    ready: Arc<AtomicBool>,
    failure: Arc<Mutex<Option<String>>>,
) {
    let result = run_tunnel_inner(&spec, &cancel, &ready, &failure).await;
    ready.store(false, Ordering::Relaxed);
    if let Err(err) = result {
        if !cancel.is_cancelled() {
            if let Ok(mut slot) = failure.lock() {
                *slot = Some(err);
            }
        }
    }
}

#[cfg(mobile)]
async fn run_tunnel_inner(
    spec: &MobileTunnelSpec,
    cancel: &CancellationToken,
    ready: &AtomicBool,
    failure: &Arc<Mutex<Option<String>>>,
) -> Result<(), String> {
    let handler = MobileHandler {
        profile_id: spec.profile_id.clone(),
        expected_host_key: spec.expected_host_key.clone(),
        failure: failure.clone(),
    };
    let connect = tokio::select! {
        _ = cancel.cancelled() => return Ok(()),
        result = tokio::time::timeout(
            Duration::from_secs(20),
            russh::client::connect(
                spec.config.clone(),
                (spec.host.as_str(), spec.port),
                handler,
            ),
        ) => result,
    };
    let mut session = match connect {
        Ok(Ok(session)) => session,
        Ok(Err(err)) => {
            let recorded = failure.lock().ok().and_then(|value| value.clone());
            return Err(recorded.unwrap_or_else(|| {
                format!("failed to connect to {}:{}: {err}", spec.host, spec.port)
            }));
        }
        Err(_) => {
            return Err(format!(
                "timed out connecting to {}:{}",
                spec.host, spec.port
            ));
        }
    };

    let rsa_hash = session
        .best_supported_rsa_hash()
        .await
        .map_err(|err| format!("SSH key exchange failed: {err}"))?
        .flatten();
    let auth = session
        .authenticate_publickey(
            spec.username.as_str(),
            russh::keys::PrivateKeyWithHashAlg::new(Arc::new(spec.key.clone()), rsa_hash),
        )
        .await
        .map_err(|err| format!("SSH authentication failed: {err}"))?;
    if !auth.success() {
        return Err("SSH authentication failed".to_string());
    }

    ready.store(true, Ordering::Relaxed);
    loop {
        tokio::select! {
            _ = cancel.cancelled() => break,
            accepted = spec.listener.accept() => {
                let (mut local, origin) = match accepted {
                    Ok(value) => value,
                    Err(err) => {
                        return Err(format!("local tunnel listener failed: {err}"));
                    }
                };
                let channel = match session
                    .channel_open_direct_tcpip(
                        "127.0.0.1",
                        u32::from(spec.remote_port),
                        "127.0.0.1",
                        u32::from(origin.port()),
                    )
                    .await
                {
                    Ok(channel) => channel,
                    Err(err) => {
                        return Err(format!("remote SSH forwarding failed: {err}"));
                    }
                };
                let mut remote = channel.into_stream();
                tokio::select! {
                    _ = cancel.cancelled() => break,
                    copied = tokio::io::copy_bidirectional(&mut local, &mut remote) => {
                        if let Err(err) = copied {
                            eprintln!("soradesk: SSH forward closed: {err}");
                        }
                    }
                }
            }
        }
    }
    let _ = session
        .disconnect(russh::Disconnect::ByApplication, "", "English")
        .await;
    Ok(())
}
