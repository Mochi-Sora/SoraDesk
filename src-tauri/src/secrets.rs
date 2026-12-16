// Platform secure storage for mobile builds: iOS Keychain (Protected Data)
// and Android SharedPreferences encrypted with an Android Keystore key.

use std::sync::{Arc, OnceLock};

use keyring_core::{CredentialStore, Entry};

const SERVICE: &str = "com.mochi-sora.soradesk";

fn build_store() -> Result<Arc<CredentialStore>, String> {
    #[cfg(target_os = "ios")]
    {
        apple_native_keyring_store::protected::Store::new()
            .map(|store| store as Arc<CredentialStore>)
            .map_err(|err| format!("iOS keychain unavailable: {err}"))
    }
    #[cfg(target_os = "android")]
    {
        android_native_keyring_store::Store::new()
            .map(|store| store as Arc<CredentialStore>)
            .map_err(|err| format!("Android keystore unavailable: {err}"))
    }
}

fn store() -> Result<Arc<CredentialStore>, String> {
    static STORE: OnceLock<Result<Arc<CredentialStore>, String>> = OnceLock::new();
    match STORE.get_or_init(build_store) {
        Ok(store) => Ok(store.clone()),
        Err(err) => Err(err.clone()),
    }
}

fn entry(account: &str) -> Result<Entry, String> {
    store()?
        .build(SERVICE, account, None)
        .map_err(|err| format!("secure storage unavailable: {err}"))
}

pub fn get_secret(account: &str) -> Result<Option<String>, String> {
    match entry(account)?.get_password() {
        Ok(value) => Ok(Some(value)),
        Err(keyring_core::Error::NoEntry) => Ok(None),
        Err(err) => Err(format!("could not read secured secret: {err}")),
    }
}

pub fn set_secret(account: &str, value: &str) -> Result<(), String> {
    entry(account)?
        .set_password(value)
        .map_err(|err| format!("could not store secured secret: {err}"))
}

pub fn delete_secret(account: &str) -> Result<(), String> {
    match entry(account)?.delete_credential() {
        Ok(()) | Err(keyring_core::Error::NoEntry) => Ok(()),
        Err(err) => Err(format!("could not delete secured secret: {err}")),
    }
}
