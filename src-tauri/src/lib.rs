mod config;
#[cfg(mobile)]
mod secrets;
mod transport;
mod tunnel;
mod ws;

use tauri::{Manager, RunEvent};

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default().plugin(tauri_plugin_dialog::init());

    // Updater and process relaunch are desktop-only; mobile releases are
    // updated through the platform store.
    #[cfg(desktop)]
    let builder = builder
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init());

    builder
        .manage(ws::WsState::default())
        .invoke_handler(tauri::generate_handler![
            config::list_profiles,
            config::upsert_profile,
            config::delete_profile,
            config::set_active_profile,
            config::set_device_token,
            config::import_ssh_key,
            config::forget_ssh_host_key,
            ws::connect,
            ws::disconnect,
            ws::send,
            ws::connection_status,
            transport::local_gateway_status,
            transport::gateway_cli,
            transport::remote_framework_update,
        ])
        .setup(|app| {
            // Auto-connect the active profile when the user opted in.
            let profiles = config::load(app.handle());
            let active = profiles
                .active_id
                .as_ref()
                .and_then(|id| profiles.profiles.iter().find(|profile| &profile.id == id));
            if let Some(profile) = active {
                if profile.auto_connect.unwrap_or(false) {
                    let state = app.state::<ws::WsState>();
                    if let Err(err) = ws::start(app.handle().clone(), &state, profile.id.clone()) {
                        eprintln!("soradesk: auto-connect failed: {err}");
                    }
                }
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building the SoraDesk application")
        .run(|app, event| {
            #[cfg(mobile)]
            match &event {
                RunEvent::WindowEvent {
                    event: tauri::WindowEvent::Suspended,
                    ..
                } => {
                    ws::suspend(app);
                    return;
                }
                RunEvent::WindowEvent {
                    event: tauri::WindowEvent::Resumed,
                    ..
                }
                | RunEvent::Resumed => {
                    ws::resume(app);
                    return;
                }
                _ => {}
            }

            if let RunEvent::Exit = event {
                ws::shutdown(app);
            }
        });
}
