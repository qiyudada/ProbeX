//! probeX desktop entry point.
//!
//! One executable, two faces: with a CLI subcommand (`probeX mcp ...`,
//! `probeX ports`, ...) it runs headless and exits — this is how external
//! agents launch the MCP server without any other runtime installed. Without
//! one it opens the workbench window.

#![cfg_attr(all(not(debug_assertions), windows), windows_subsystem = "windows")]

mod commands;
mod ipc;

use std::sync::Arc;

use probex_api::ApiState;
use tauri::{Emitter, Manager, WebviewUrl, WebviewWindowBuilder};

/// Linux draws its own title bar: GNOME sizes decorations from the GTK theme
/// with no per-app override (same decision as the Electron build).
pub const USE_CUSTOM_TITLE_BAR: bool = cfg!(target_os = "linux");
const DEFAULT_WINDOW_FRACTION: f64 = 0.75;

pub struct Core {
    pub api: ApiState,
    pub router: axum::Router,
    pub requests: ipc::RequestRegistry,
    pub subscriptions: ipc::SubscriptionRegistry,
    pub staging_dir: std::path::PathBuf,
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if probex_cli::is_cli_invocation(&args) {
        #[cfg(windows)]
        probex_cli::attach_parent_console();
        std::process::exit(probex_cli::run(args));
    }
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_env("PROBEX_LOG")
                .unwrap_or_else(|_| "warn".into()),
        )
        .with_writer(std::io::stderr)
        .init();
    run_desktop();
}

fn bridge_script(api: &ApiState, port: u16, webview_version: &str) -> String {
    let token = api.service.config().api_token.clone();
    let profile = probex_storage::profile::read_profile(&api.ctx.user_data_dir);
    let theme = profile
        .pointer("/settings/theme")
        .and_then(|v| v.as_str())
        .unwrap_or("default")
        .to_string();
    let base = format!("http://127.0.0.1:{port}");
    let config = serde_json::json!({
        "appVersion": probex_domain::APP_VERSION,
        "coreVersion": format!("Rust core {}", probex_domain::APP_VERSION),
        "webviewVersion": webview_version,
        "tauriVersion": tauri::VERSION,
        "initialTheme": theme,
        "platform": probex_api::node_platform(),
        "hasCustomTitleBar": USE_CUSTOM_TITLE_BAR,
        "apiBaseUrl": base,
        "apiToken": token,
        "wsUrl": format!("ws://127.0.0.1:{port}/ws?token={}", percent_encoding::utf8_percent_encode(&token, percent_encoding::NON_ALPHANUMERIC)),
        "wsUrlPrefix": format!("ws://127.0.0.1:{port}/ws"),
    });
    include_str!("bridge/probex-bridge.js").replace("__PROBEX_CONFIG__", &config.to_string())
}

fn run_desktop() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let api = probex_api::app::boot(probex_api::app::BootOptions::desktop())
                .map_err(|e| format!("probeX core failed to start: {}", e.message))?;
            let listener =
                tauri::async_runtime::block_on(probex_api::bind(probex_api::preferred_port()));
            let port = match listener {
                Ok(listener) => {
                    let port = listener.local_addr().map(|a| a.port()).unwrap_or(0);
                    let server_state = api.clone();
                    tauri::async_runtime::spawn(async move {
                        if let Err(err) = probex_api::serve(listener, server_state).await {
                            tracing::error!("local API stopped: {err}");
                        }
                    });
                    port
                }
                Err(err) => {
                    // The UI does not need the socket (it talks over IPC);
                    // only external callers lose access.
                    tracing::error!("local API could not bind: {err}");
                    0
                }
            };
            let staging_dir =
                std::env::temp_dir().join(format!("probex-staging-{}", std::process::id()));
            let core = Arc::new(Core {
                router: probex_api::router(api.clone()),
                api: api.clone(),
                requests: Default::default(),
                subscriptions: Default::default(),
                staging_dir,
            });
            app.manage(core);

            let webview_version = tauri::webview_version().unwrap_or_default();
            let (width, height) = app
                .primary_monitor()
                .ok()
                .flatten()
                .map(|m| {
                    let size = m.size().to_logical::<f64>(m.scale_factor());
                    (
                        size.width * DEFAULT_WINDOW_FRACTION,
                        size.height * DEFAULT_WINDOW_FRACTION,
                    )
                })
                .unwrap_or((1280.0, 800.0));
            let window =
                WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                    .title("probeX")
                    .inner_size(width, height)
                    .min_inner_size(780.0, 520.0)
                    .resizable(true)
                    .decorations(!USE_CUSTOM_TITLE_BAR)
                    .background_color(tauri::window::Color(7, 10, 13, 255))
                    // HTML5 drag-and-drop inside the page (explorer rows) needs the
                    // native file-drop handler off; dropped files are staged instead.
                    .disable_drag_drop_handler()
                    .initialization_script(bridge_script(&api, port, &webview_version))
                    .build()?;
            let handle = window.clone();
            window.on_window_event(move |event| {
                if let tauri::WindowEvent::Resized(_) = event {
                    let maximized = handle.is_maximized().unwrap_or(false);
                    let _ = handle.emit(
                        "window:state",
                        serde_json::json!({ "maximized": maximized }),
                    );
                }
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            ipc::api_request,
            ipc::api_abort,
            ipc::events_subscribe,
            ipc::events_unsubscribe,
            commands::desktop_show_open_dialog,
            commands::desktop_show_save_dialog,
            commands::desktop_read_clipboard_files,
            commands::desktop_read_clipboard_text,
            commands::desktop_stat_paths,
            commands::desktop_start_drag,
            commands::desktop_stage_file,
            commands::desktop_window,
            commands::desktop_quit,
        ])
        .build(tauri::generate_context!())
        .expect("error while building probeX");

    app.run(|handle, event| {
        if let tauri::RunEvent::Exit = event {
            if let Some(core) = handle.try_state::<Arc<Core>>() {
                // Releases ports, stops agents and SSH sessions, revokes
                // attachments and flushes captures before the process ends.
                core.api.service.shutdown();
                let _ = std::fs::remove_dir_all(&core.staging_dir);
            }
        }
    });
}
