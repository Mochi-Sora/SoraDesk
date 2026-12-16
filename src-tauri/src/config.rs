use std::fs;
use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    Local,
    Ssh,
    Ip,
}

impl Mode {
    pub fn as_str(self) -> &'static str {
        match self {
            Mode::Local => "local",
            Mode::Ssh => "ssh",
            Mode::Ip => "ip",
        }
    }
}

/// A persisted connection profile. See docs/connections.md.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Profile {
    pub id: String,
    pub name: String,
    pub mode: Mode,
    #[serde(default)]
    pub ssh_host: Option<String>,
    #[serde(default)]
    pub ssh_port: Option<u16>,
    #[serde(default)]
    pub ssh_key: Option<String>,
    #[serde(default)]
    pub ssh_remote_port: Option<u16>,
    #[serde(default)]
    pub url: Option<String>,
    #[serde(default)]
    pub token: Option<String>,
    #[serde(default)]
    pub auto_connect: Option<bool>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProfilesState {
    #[serde(default)]
    pub profiles: Vec<Profile>,
    #[serde(default)]
    pub active_id: Option<String>,
}

#[cfg(mobile)]
pub(crate) fn token_account(profile_id: &str) -> String {
    format!("token:{profile_id}")
}

#[cfg(mobile)]
pub(crate) fn ssh_key_account(profile_id: &str) -> String {
    format!("ssh_key:{profile_id}")
}

#[cfg(mobile)]
pub(crate) fn ssh_passphrase_account(profile_id: &str) -> String {
    format!("ssh_key_passphrase:{profile_id}")
}

#[cfg(mobile)]
pub(crate) fn ssh_hostkey_account(profile_id: &str) -> String {
    format!("ssh_hostkey:{profile_id}")
}

fn profiles_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_config_dir()
        .map_err(|err| format!("cannot resolve the app config directory: {err}"))?;
    fs::create_dir_all(&dir).map_err(|err| format!("cannot create {}: {err}", dir.display()))?;
    Ok(dir.join("profiles.json"))
}

fn load_raw(app: &AppHandle) -> ProfilesState {
    let Ok(path) = profiles_path(app) else {
        return ProfilesState::default();
    };
    let Ok(text) = fs::read_to_string(&path) else {
        return ProfilesState::default();
    };
    serde_json::from_str(&text).unwrap_or_default()
}

pub fn load(app: &AppHandle) -> ProfilesState {
    #[cfg(mobile)]
    {
        let mut state = load_raw(app);
        hydrate_tokens(&mut state);
        state
    }
    #[cfg(not(mobile))]
    {
        load_raw(app)
    }
}

#[cfg(mobile)]
fn hydrate_tokens(state: &mut ProfilesState) {
    for profile in &mut state.profiles {
        if profile.token.is_some() {
            continue;
        }
        match crate::secrets::get_secret(&token_account(&profile.id)) {
            Ok(Some(token)) => profile.token = Some(token),
            Ok(None) => {}
            Err(err) => eprintln!(
                "soradesk: could not read stored token for {}: {err}",
                profile.id
            ),
        }
    }
}

fn save(app: &AppHandle, state: &ProfilesState) -> Result<(), String> {
    let path = profiles_path(app)?;
    #[cfg(mobile)]
    let text = {
        // Tokens live in the platform keychain/keystore on mobile; never write
        // them into the plain JSON profile file.
        let mut disk = state.clone();
        for profile in &mut disk.profiles {
            profile.token = None;
        }
        serde_json::to_string_pretty(&disk).map_err(|err| err.to_string())?
    };
    #[cfg(not(mobile))]
    let text = serde_json::to_string_pretty(state).map_err(|err| err.to_string())?;
    fs::write(&path, text).map_err(|err| format!("cannot write {}: {err}", path.display()))
}

pub fn find(app: &AppHandle, id: &str) -> Option<Profile> {
    load(app).profiles.into_iter().find(|profile| profile.id == id)
}

#[cfg(mobile)]
fn forget_profile_secrets(profile_id: &str) {
    for account in [
        token_account(profile_id),
        ssh_key_account(profile_id),
        ssh_passphrase_account(profile_id),
        ssh_hostkey_account(profile_id),
    ] {
        if let Err(err) = crate::secrets::delete_secret(&account) {
            eprintln!("soradesk: could not delete {account}: {err}");
        }
    }
}

#[tauri::command]
pub fn list_profiles(app: AppHandle) -> ProfilesState {
    load(&app)
}

#[tauri::command]
pub fn upsert_profile(app: AppHandle, profile: Profile) -> Result<ProfilesState, String> {
    #[cfg(mobile)]
    let profile = {
        let mut profile = profile;
        match profile.token.take() {
            Some(token) if !token.is_empty() => {
                crate::secrets::set_secret(&token_account(&profile.id), &token)?
            }
            Some(_) => crate::secrets::delete_secret(&token_account(&profile.id))?,
            None => {}
        }
        profile
    };

    let mut state = load_raw(&app);
    #[cfg(mobile)]
    {
        let previous = state
            .profiles
            .iter()
            .find(|existing| existing.id == profile.id)
            .cloned();
        if let Some(previous) = previous {
            if previous.ssh_host != profile.ssh_host || previous.ssh_port != profile.ssh_port {
                if let Err(err) = crate::secrets::delete_secret(&ssh_hostkey_account(&profile.id)) {
                    eprintln!("soradesk: could not clear stored SSH host key: {err}");
                }
            }
        }
    }
    match state
        .profiles
        .iter_mut()
        .find(|existing| existing.id == profile.id)
    {
        Some(existing) => *existing = profile,
        None => {
            if state.active_id.is_none() {
                state.active_id = Some(profile.id.clone());
            }
            state.profiles.push(profile);
        }
    }
    save(&app, &state)?;
    Ok(load(&app))
}

#[tauri::command]
pub fn delete_profile(app: AppHandle, id: String) -> Result<ProfilesState, String> {
    #[cfg(mobile)]
    forget_profile_secrets(&id);
    let mut state = load_raw(&app);
    state.profiles.retain(|profile| profile.id != id);
    if state.active_id.as_deref() == Some(id.as_str()) {
        state.active_id = state.profiles.first().map(|profile| profile.id.clone());
    }
    save(&app, &state)?;
    Ok(load(&app))
}

#[tauri::command]
pub fn set_active_profile(app: AppHandle, id: Option<String>) -> Result<ProfilesState, String> {
    let mut state = load_raw(&app);
    state.active_id = id;
    save(&app, &state)?;
    Ok(load(&app))
}

#[tauri::command]
pub fn set_device_token(
    app: AppHandle,
    profile_id: String,
    token: Option<String>,
) -> Result<ProfilesState, String> {
    #[cfg(mobile)]
    {
        let account = token_account(&profile_id);
        match token.as_deref() {
            Some(value) if !value.is_empty() => crate::secrets::set_secret(&account, value)?,
            _ => crate::secrets::delete_secret(&account)?,
        }
        let mut state = load_raw(&app);
        let Some(profile) = state
            .profiles
            .iter_mut()
            .find(|profile| profile.id == profile_id)
        else {
            return Err(format!("unknown profile: {profile_id}"));
        };
        profile.token = None;
        save(&app, &state)?;
        return Ok(load(&app));
    }
    #[cfg(not(mobile))]
    {
        let mut state = load_raw(&app);
        let Some(profile) = state
            .profiles
            .iter_mut()
            .find(|profile| profile.id == profile_id)
        else {
            return Err(format!("unknown profile: {profile_id}"));
        };
        profile.token = token;
        save(&app, &state)?;
        Ok(state)
    }
}

#[tauri::command]
pub fn forget_ssh_host_key(app: AppHandle, profile_id: String) -> Result<ProfilesState, String> {
    #[cfg(mobile)]
    {
        if !load_raw(&app)
            .profiles
            .iter()
            .any(|profile| profile.id == profile_id)
        {
            return Err(format!("unknown profile: {profile_id}"));
        }
        crate::secrets::delete_secret(&ssh_hostkey_account(&profile_id))?;
        Ok(load(&app))
    }
    #[cfg(not(mobile))]
    {
        let _ = (app, profile_id);
        Err("SSH host-key pinning is only used on mobile".to_string())
    }
}

#[tauri::command]
pub fn import_ssh_key(
    app: AppHandle,
    profile_id: String,
    key: String,
    passphrase: Option<String>,
    label: Option<String>,
) -> Result<ProfilesState, String> {
    #[cfg(mobile)]
    {
        if key.trim().is_empty() {
            return Err("the SSH private key is empty".to_string());
        }
        let passphrase = passphrase.filter(|value| !value.is_empty());
        crate::tunnel::validate_private_key(&key, passphrase.as_deref())?;

        let mut state = load_raw(&app);
        if !state.profiles.iter().any(|profile| profile.id == profile_id) {
            return Err(format!("unknown profile: {profile_id}"));
        }
        crate::secrets::set_secret(&ssh_key_account(&profile_id), &key)?;
        match passphrase.as_deref() {
            Some(value) => {
                crate::secrets::set_secret(&ssh_passphrase_account(&profile_id), value)?
            }
            None => crate::secrets::delete_secret(&ssh_passphrase_account(&profile_id))?,
        }
        if let Some(profile) = state
            .profiles
            .iter_mut()
            .find(|profile| profile.id == profile_id)
        {
            profile.ssh_key = Some(
                label
                    .filter(|value| !value.trim().is_empty())
                    .unwrap_or_else(|| "Imported key".to_string()),
            );
        }
        save(&app, &state)?;
        Ok(load(&app))
    }
    #[cfg(not(mobile))]
    {
        let _ = (app, profile_id, key, passphrase, label);
        Err("SSH key import is only available on mobile".to_string())
    }
}
