//! Tauri desktop application entry point and command-registration boundary.
//!
//! This module owns process startup, plugin and tray wiring, global shortcut
//! setup, platform-specific initialization for screen capture permissions and
//! external share helpers, state registration, and the full `invoke_handler!`
//! surface exposed to the frontend. It also defines the keyring cache and the
//! small DTOs and commands that belong to the app shell itself. It does not own
//! audio capture internals (`audio_capture.rs`), native media transport
//! (`media.rs`), share-source enumeration (`share_sources.rs`), or backend and
//! shared signaling rules.
//!
//! Invariants:
//! - Every frontend command exposed from Rust must be registered in
//!   `invoke_handler!`.
//! - Every window label used with Tauri `listen`/`emit` paths must stay aligned
//!   with `capabilities/default.json`, or event delivery can fail silently.
//! - Platform-specific modules such as portal auth, screen-recording auth, and
//!   the external share helper must compile to real implementations on supported
//!   targets and safe stubs elsewhere.
// Prevents additional console window on Windows in release
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod audio_capture;
#[cfg(target_os = "linux")]
mod external_share_helper;
#[cfg(target_os = "linux")]
mod linux_mic;
#[cfg(any(target_os = "linux", target_os = "windows"))]
mod local_http_guard;
#[cfg(target_os = "windows")]
mod repaint;
#[cfg(target_os = "windows")]
mod taskbar_toolbar;
#[cfg(not(target_os = "linux"))]
mod external_share_helper {
    pub struct ExternalShareHelperState;
    impl ExternalShareHelperState {
        pub fn new() -> Self {
            Self
        }
    }

    #[tauri::command]
    pub fn external_share_start() -> Result<(), String> {
        Err("external share helper is only available on Linux".to_string())
    }

    #[tauri::command]
    pub fn external_share_stop() -> Result<(), String> {
        Ok(())
    }
}
#[cfg(any(target_os = "linux", target_os = "windows"))]
mod media;
#[cfg(not(any(target_os = "linux", target_os = "windows")))]
mod media {
    /// Stub for macOS — the LiveKit JS SDK handles media directly.
    pub struct MediaState;
    impl MediaState {
        pub fn new() -> Self {
            Self
        }
        pub fn ensure_audio_streams(&self) -> Result<(), String> {
            Ok(())
        }
        pub fn set_selected_device(&self, _kind: &str, _raw_name: &str) {}
        pub fn set_input_gain(&self, _gain: f32) {}
    }

    #[tauri::command]
    pub fn media_connect(
        _url: String,
        _token: String,
        _denoise_enabled: bool,
    ) -> Result<(), String> {
        Ok(())
    }

    #[tauri::command]
    pub fn media_disconnect() -> Result<(), String> {
        Ok(())
    }

    #[tauri::command]
    pub fn media_set_mic_enabled(_enabled: bool) -> Result<(), String> {
        Ok(())
    }

    #[tauri::command]
    pub fn media_set_denoise_enabled(_enabled: bool) {}

    #[tauri::command]
    pub fn media_set_participant_volume(_identity: String, _volume: u8) -> Result<(), String> {
        Ok(())
    }

    #[tauri::command]
    pub fn media_set_participant_passthrough(_id: String, _enabled: bool) -> Result<(), String> {
        Ok(())
    }

    #[tauri::command]
    pub fn media_set_passthrough_filter_settings(
        _enabled: bool,
        _strength: u32,
    ) -> Result<(), String> {
        Ok(())
    }

    #[tauri::command]
    pub fn media_set_screen_share_audio_volume(
        _identity: String,
        _volume: u8,
    ) -> Result<(), String> {
        Ok(())
    }

    #[tauri::command]
    pub fn media_attach_screen_share_audio(_identity: String) -> Result<(), String> {
        Ok(())
    }

    #[tauri::command]
    pub fn media_detach_screen_share_audio(_identity: String) -> Result<(), String> {
        Ok(())
    }

    #[tauri::command]
    pub fn media_set_master_volume(_volume: u8) -> Result<(), String> {
        Ok(())
    }

    #[tauri::command]
    pub fn media_is_connected() -> Result<bool, String> {
        Ok(false)
    }

    #[tauri::command]
    pub fn screen_share_start() -> Result<(), String> {
        Err("screen share is only available on Linux/Windows".to_string())
    }

    #[tauri::command]
    pub fn screen_share_start_source(_source_id: String) -> Result<(), String> {
        Err("screen share is only available on Linux/Windows".to_string())
    }

    #[tauri::command]
    pub fn screen_share_stop() -> Result<(), String> {
        Ok(())
    }

    #[tauri::command]
    pub fn screen_share_poll_frame() -> Result<Option<String>, String> {
        Ok(None)
    }

    #[tauri::command]
    pub fn screen_share_poll_i420_frame() -> Result<Option<String>, String> {
        Ok(None)
    }

    #[tauri::command]
    pub fn screen_share_get_i420_stream_url() -> Result<String, String> {
        Err("Windows I420 stream is only available on Windows".to_string())
    }

    #[tauri::command]
    pub fn screen_share_set_jpeg_fallback_enabled(_enabled: bool) -> Result<(), String> {
        Ok(())
    }

    #[tauri::command]
    pub fn media_poll_screen_share_frame(
        _identity: String,
        _last_seq: Option<u64>,
    ) -> Result<Option<String>, String> {
        Ok(None)
    }

    #[tauri::command]
    pub fn media_get_screen_share_stream_url(_identity: String) -> Result<String, String> {
        Err("remote screen share stream URL is only available on Linux".to_string())
    }

    #[tauri::command]
    pub fn media_open_native_screen_share_viewer(
        _identity: String,
        _title: String,
    ) -> Result<(), String> {
        Err("native screen share viewer is only available on Linux".to_string())
    }

    #[tauri::command]
    pub fn media_close_native_screen_share_viewer(_identity: String) -> Result<(), String> {
        Ok(())
    }

    #[tauri::command]
    pub fn media_set_screen_share_quality(_quality: String) -> Result<(), String> {
        Ok(())
    }

    #[tauri::command]
    pub fn media_camera_start(
        _device_id: Option<String>,
        _width: u32,
        _height: u32,
        _fps: u32,
    ) -> Result<(), String> {
        Err("camera is only available on Linux".to_string())
    }

    #[tauri::command]
    pub fn media_camera_stop() -> Result<(), String> {
        Ok(())
    }

    #[tauri::command]
    pub fn screen_share_get_capture_diagnostics() -> Result<Option<()>, String> {
        Ok(None)
    }

    #[tauri::command]
    pub fn media_poll_camera_frame(
        _identity: String,
        _last_seq: Option<u64>,
    ) -> Result<Option<serde_json::Value>, String> {
        Ok(None)
    }

    #[tauri::command]
    pub fn media_poll_local_camera_frame(
        _last_seq: Option<u64>,
    ) -> Result<Option<serde_json::Value>, String> {
        Ok(None)
    }
}
#[cfg(target_os = "linux")]
mod portal_auth;
#[cfg(not(target_os = "linux"))]
mod portal_auth {
    /// Stub for non-Linux platforms — portal auth is Linux-only.
    pub struct PortalAuthState;
    impl PortalAuthState {
        pub fn new() -> Self {
            Self
        }
    }

    #[tauri::command]
    pub fn authorize_screen_capture() -> Result<String, String> {
        Ok("not_needed".to_string())
    }

    #[tauri::command]
    pub fn get_capture_auth_status() -> Result<CaptureAuthStatus, String> {
        Ok(CaptureAuthStatus {
            display_server: "unsupported".to_string(),
            authorized: false,
            needs_auth: false,
            was_attempted: false,
        })
    }

    #[derive(Debug, Clone, serde::Serialize)]
    pub struct CaptureAuthStatus {
        pub display_server: String,
        pub authorized: bool,
        pub needs_auth: bool,
        pub was_attempted: bool,
    }
}
#[cfg(target_os = "macos")]
mod screen_recording_auth {
    #[derive(Debug, Clone, serde::Serialize)]
    #[serde(rename_all = "camelCase")]
    pub struct ScreenRecordingAccessStatus {
        pub authorized: bool,
        pub prompt_shown: bool,
        pub restart_required: bool,
    }

    #[link(name = "CoreGraphics", kind = "framework")]
    unsafe extern "C" {
        fn CGPreflightScreenCaptureAccess() -> bool;
        fn CGRequestScreenCaptureAccess() -> bool;
    }

    #[tauri::command]
    pub fn ensure_screen_recording_access() -> Result<ScreenRecordingAccessStatus, String> {
        // CGPreflightScreenCaptureAccess / CGRequestScreenCaptureAccess are
        // available since macOS 10.15, which is our minimum deployment target.
        let already_authorized = unsafe { CGPreflightScreenCaptureAccess() };
        if already_authorized {
            return Ok(ScreenRecordingAccessStatus {
                authorized: true,
                prompt_shown: false,
                restart_required: false,
            });
        }

        let granted = unsafe { CGRequestScreenCaptureAccess() };

        Ok(ScreenRecordingAccessStatus {
            authorized: granted,
            prompt_shown: true,
            // macOS commonly requires the process to relaunch before a newly granted
            // Screen Recording permission becomes usable by capture APIs.
            restart_required: granted,
        })
    }
}
#[cfg(not(target_os = "macos"))]
mod screen_recording_auth {
    #[derive(Debug, Clone, serde::Serialize)]
    #[serde(rename_all = "camelCase")]
    pub struct ScreenRecordingAccessStatus {
        pub authorized: bool,
        pub prompt_shown: bool,
        pub restart_required: bool,
    }

    #[tauri::command]
    pub fn ensure_screen_recording_access() -> Result<ScreenRecordingAccessStatus, String> {
        Ok(ScreenRecordingAccessStatus {
            authorized: true,
            prompt_shown: false,
            restart_required: false,
        })
    }
}
mod bug_report;
mod crash_handler;
mod debug_env;
mod diagnostics;
mod frame_ops;
#[cfg(target_os = "windows")]
mod native_mic;
#[cfg(not(target_os = "windows"))]
mod native_mic {
    pub struct NativeMicState;
    impl NativeMicState {
        pub fn new() -> Self {
            Self
        }
    }

    #[tauri::command]
    pub fn native_mic_start(
        _denoise_enabled: bool,
        _device_id: Option<String>,
    ) -> Result<(), String> {
        Ok(())
    }

    #[tauri::command]
    pub fn native_mic_stop() -> Result<(), String> {
        Ok(())
    }

    #[tauri::command]
    pub fn native_mic_set_denoise_enabled(_enabled: bool) -> Result<(), String> {
        Ok(())
    }

    #[tauri::command]
    pub fn native_mic_set_input_device(_device_id: String) -> Result<(), String> {
        Ok(())
    }
}
#[cfg(any(target_os = "linux", target_os = "windows", test))]
mod screen_capture;
mod share_sources;
mod tray;

use cpal::traits::{DeviceTrait, HostTrait};
#[cfg(target_os = "linux")]
use serde_json::Value;
#[cfg(target_os = "linux")]
use std::process::Command;
use std::sync::atomic::Ordering;
use tauri::{Emitter, Manager};

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct UpdateInstallContext {
    version: String,
    current_binary: Option<UpdateBinaryInfo>,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct UpdateBinaryInfo {
    path: String,
    size: Option<u64>,
    modified_ms: Option<u128>,
}

#[tauri::command]
fn get_update_install_context(app: tauri::AppHandle) -> UpdateInstallContext {
    let version = app.package_info().version.to_string();
    let current_binary = tauri::process::current_binary(&app.env()).ok().map(|path| {
        let metadata = std::fs::metadata(&path).ok();
        let modified_ms = metadata
            .as_ref()
            .and_then(|meta| meta.modified().ok())
            .and_then(|modified| modified.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|duration| duration.as_millis());

        UpdateBinaryInfo {
            path: path.display().to_string(),
            size: metadata.as_ref().map(|meta| meta.len()),
            modified_ms,
        }
    });

    UpdateInstallContext {
        version,
        current_binary,
    }
}

fn main() {
    // Load .env in debug builds so WAVIS_* vars work without manually exporting them.
    // dotenvy searches from CWD upward, so it finds clients/wavis-gui/.env from src-tauri/.
    // No-op in release builds or when no .env file is present.
    #[cfg(debug_assertions)]
    let _ = dotenvy::dotenv();

    // Work around WebKitGTK + Wayland compositing crash (GDK Protocol error 71).
    #[cfg(target_os = "linux")]
    if std::env::var("WEBKIT_DISABLE_COMPOSITING_MODE").is_err() {
        std::env::set_var("WEBKIT_DISABLE_COMPOSITING_MODE", "1");
    }

    // WebKitGTK 2.40+ ships a DMA-BUF renderer that is the most common cause
    // of silent WebProcess crashes on Linux (NVIDIA proprietary, hybrid GPUs,
    // older Mesa). Symptom: the window vanishes with no error during heavy
    // GPU/compositing work — e.g. watching multiple screen shares or moving
    // windows around. Disabling it falls back to a stable shared-memory path.
    #[cfg(target_os = "linux")]
    if std::env::var("WEBKIT_DISABLE_DMABUF_RENDERER").is_err() {
        std::env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "1");
    }

    // Create the shared Rust log buffer for bug report diagnostics.
    let log_buffer = bug_report::new_shared_buffer(200);
    crash_handler::install(log_buffer.clone());
    let log_layer = bug_report::build_bug_report_log_layer(log_buffer.clone());

    let mut builder = tauri::Builder::default();

    // Embedded WebDriver server for the e2e-tooling harness (issue #297).
    // The Cargo feature makes the plugin available, while the runtime flag
    // is set only by @wdio/tauri-service's embedded provider. Linux uses the
    // external provider; registering the embedded server there would contend
    // with WebKitWebDriver for native port 4445 and make the app exit before
    // tauri-driver can create a session.
    #[cfg(feature = "e2e-webdriver")]
    if matches!(std::env::var("WDIO_EMBEDDED_SERVER").as_deref(), Ok("true")) {
        builder = builder.plugin(tauri_plugin_wdio_webdriver::init());
    }

    // Single-instance lock (#323): scoped to the effective auth-store name so
    // PR #292's two-real-GUI-instance e2e capability (each launch with a
    // distinct WAVIS_AUTH_STORE_NAME) keeps working. The plugin only forwards
    // the second launch's argv/cwd to the already-running instance's
    // callback, not its env vars, so a live two-way key comparison isn't
    // possible. Instead each process independently decides whether to join
    // the OS-level lock based on its OWN store key: e2e instances (non-empty
    // override) never register the plugin and stay invisible to it, while
    // two real default-store launches (no override, the normal end-user
    // case) lock against each other as intended.
    #[cfg(desktop)]
    if get_auth_store_name().is_none() {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(vis) = app.try_state::<tray::WindowVisibility>() {
                let _ = tray::show_main_window(app.clone(), vis);
            }
        }));
    }

    builder
        .plugin(
            tauri_plugin_log::Builder::new()
                // Global minimum is always Info so the ring buffer captures
                // voice/WebRTC/room activity for crash reports and bug reports,
                // even without debug flags. The Stdout target filters independently
                // so console output stays quiet in normal operation.
                .level(log::LevelFilter::Info)
                .clear_targets()
                .target(
                    tauri_plugin_log::Target::new(tauri_plugin_log::TargetKind::Stdout).filter({
                        let min = debug_env::tauri_log_level()
                            .to_level()
                            .unwrap_or(log::Level::Warn);
                        move |metadata| metadata.level() <= min
                    }),
                )
                .target(tauri_plugin_log::Target::new(
                    tauri_plugin_log::TargetKind::Dispatch(log_layer),
                ))
                .build(),
        )
        .plugin(tauri_plugin_store::Builder::new().build())
        .plugin(tauri_plugin_http::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        // Off by default (Windows registry Run key / macOS LaunchAgent /
        // Linux desktop autostart file) — the frontend enables it only
        // after the user opts in (see DeviceSetup step 4, Settings toggle).
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            None,
        ))
        .manage(KeyringCache::new())
        .manage(media::MediaState::new())
        .manage(external_share_helper::ExternalShareHelperState::new())
        .manage(portal_auth::PortalAuthState::new())
        .manage(audio_capture::AudioCaptureState::new())
        .manage(native_mic::NativeMicState::new())
        .manage(bug_report::RustLogBufferState::new(log_buffer))
        .manage(diagnostics::DiagnosticsSystemState(std::sync::Mutex::new(
            sysinfo::System::new(),
        )))
        .setup(|app| {
            crash_handler::register_app_handle(app.handle().clone());
            #[cfg(desktop)]
            {
                if let Err(err) = app
                    .handle()
                    .plugin(tauri_plugin_global_shortcut::Builder::new().build())
                {
                    eprintln!("wavis: global shortcut plugin unavailable: {err}");
                }

                if let Err(err) = tray::setup_tray(app) {
                    eprintln!("wavis: tray unavailable: {err}");
                }

                #[cfg(target_os = "windows")]
                if let Err(err) = taskbar_toolbar::setup_taskbar_toolbar(app) {
                    log::warn!("wavis: taskbar toolbar unavailable: {err}");
                }

                #[cfg(target_os = "windows")]
                repaint::start_periodic_nudge(app.handle().clone());
            }

            #[cfg(target_os = "linux")]
            install_web_process_crash_logger(app);

            Ok(())
        })
        .on_window_event(|window, event| {
            match event {
                tauri::WindowEvent::CloseRequested { api, .. } => {
                    let label = window.label();
                    let app = window.app_handle();

                    // Only the main window gets minimize-to-tray behavior
                    if label == "main" {
                        if let Some(webview_window) = app.get_webview_window(label) {
                            if let (Some(flag), Some(vis)) = (
                                app.try_state::<tray::MinimizeToTrayFlag>(),
                                app.try_state::<tray::WindowVisibility>(),
                            ) {
                                if tray::handle_close_requested(&webview_window, &flag, &vis) {
                                    api.prevent_close();
                                    return;
                                }
                            }
                        }
                        // Main window is actually closing (not minimized to tray).
                        // Prevent the close so JS can tear down LiveKit cleanly (send
                        // the Leave signal to the SFU) before the webview is destroyed.
                        api.prevent_close();

                        // Notify the frontend so it can tear down the voice session
                        // and close child windows. The JS listener must call
                        // close_main_window when it's done; the safety timeout below
                        // ensures the window closes even if the listener never fires.
                        let _ = app.emit("main-window-closing", ());

                        // Also emit voice-session:ended directly so pop-out windows
                        // (ScreenSharePage) self-close even if the main window's JS
                        // listener doesn't execute in time (race condition on destroy).
                        let _ = app.emit("voice-session:ended", ());

                        // Safety timeout: close the window after 1.5 s regardless,
                        // in case the JS listener crashes or never fires.
                        let app_handle = app.clone();
                        tauri::async_runtime::spawn(async move {
                            tokio::time::sleep(std::time::Duration::from_millis(1500)).await;
                            if let Some(window) = app_handle.get_webview_window("main") {
                                let _ = window.destroy();
                            }
                        });
                    }
                }
                tauri::WindowEvent::Focused(focused) => {
                    #[cfg(target_os = "windows")]
                    if *focused && repaint::is_repaint_nudge_target(window.label()) {
                        if let Some(webview_window) =
                            window.app_handle().get_webview_window(window.label())
                        {
                            repaint::nudge_repaint(&webview_window);
                        }
                    }
                    if window.label() == "main" {
                        let app = window.app_handle();
                        if let Some(vis) = app.try_state::<tray::WindowVisibility>() {
                            // Skip if already hidden to tray — tray manages its own events
                            if !vis.hidden.load(Ordering::SeqCst) {
                                if *focused {
                                    let _ = window.emit(
                                        "window-visibility-changed",
                                        tray::WindowVisibilityPayload { visible: true },
                                    );
                                } else {
                                    // Only suppress notifications when actually minimized,
                                    // not just when the user switches to another app.
                                    let minimized = window.is_minimized().unwrap_or(false);
                                    if minimized {
                                        let _ = window.emit(
                                            "window-visibility-changed",
                                            tray::WindowVisibilityPayload { visible: false },
                                        );
                                    }
                                }
                            }
                        }
                    }
                }
                _ => {}
            }
        })
        .invoke_handler(tauri::generate_handler![
            list_audio_devices,
            store_token,
            get_token,
            delete_token,
            get_auth_store_name,
            set_peer_volume,
            set_master_volume,
            set_audio_device,
            set_input_gain,
            get_linux_desktop_context,
            bug_report::get_rust_log_buffer,
            bug_report::capture_window_screenshot,
            get_update_install_context,
            media::media_connect,
            media::media_disconnect,
            media::media_set_mic_enabled,
            media::media_set_denoise_enabled,
            media::media_set_participant_volume,
            media::media_set_participant_passthrough,
            media::media_set_passthrough_filter_settings,
            media::media_set_screen_share_audio_volume,
            media::media_attach_screen_share_audio,
            media::media_detach_screen_share_audio,
            media::media_set_master_volume,
            media::media_is_connected,
            media::media_camera_start,
            media::media_camera_stop,
            media::screen_share_start,
            media::screen_share_start_source,
            media::screen_share_stop,
            media::screen_share_get_capture_diagnostics,
            media::screen_share_poll_frame,
            media::screen_share_poll_i420_frame,
            media::screen_share_get_i420_stream_url,
            media::screen_share_set_jpeg_fallback_enabled,
            media::media_poll_screen_share_frame,
            media::media_poll_camera_frame,
            media::media_poll_local_camera_frame,
            media::media_get_screen_share_stream_url,
            media::media_open_native_screen_share_viewer,
            media::media_close_native_screen_share_viewer,
            media::media_set_screen_share_quality,
            is_window_visible,
            tray::show_main_window,
            share_sources::list_share_sources,
            share_sources::fetch_source_thumbnail,
            share_sources::share_picker_select,
            share_sources::share_picker_cancel,
            share_sources::share_picker_use_portal,
            portal_auth::authorize_screen_capture,
            portal_auth::get_capture_auth_status,
            screen_recording_auth::ensure_screen_recording_access,
            external_share_helper::external_share_start,
            external_share_helper::external_share_stop,
            audio_capture::get_default_audio_monitor,
            audio_capture::get_default_audio_monitor_fast,
            audio_capture::audio_share_start,
            audio_capture::audio_share_stop,
            audio_capture::check_audio_driver,
            audio_capture::install_audio_driver,
            diagnostics::get_diagnostics_config,
            diagnostics::get_diagnostics_snapshot,
            diagnostics::get_shootout_env,
            diagnostics::write_shootout_sample,
            native_mic::native_mic_start,
            native_mic::native_mic_stop,
            native_mic::native_mic_set_denoise_enabled,
            native_mic::native_mic_set_input_device,
            close_main_window,
            #[cfg(debug_assertions)]
            panic_now,
        ])
        .build(tauri::generate_context!())
        .expect("error while building wavis")
        .run(|_app, event| {
            if let tauri::RunEvent::Exit = event {
                // Stop any active screen capture so the OS overlay is removed
                // before the process exits.
                #[cfg(any(target_os = "linux", target_os = "windows"))]
                if let Some(state) = _app.try_state::<media::MediaState>() {
                    let mut sc_guard = state
                        .screen_capture
                        .lock()
                        .unwrap_or_else(|e| e.into_inner());
                    if let Some(cap) = sc_guard.take() {
                        cap.stop();
                        log::info!("[wavis] exit: screen capture stopped");
                    }
                }
            }
        });
}

/// Connect a `web-process-terminated` handler on the main window's WebKitGTK
/// WebView so that a renderer crash leaves a log entry instead of the parent
/// process exiting silently. WebKitGTK terminates the WebProcess for several
/// reasons (Crashed, ExceededMemoryLimit, LoadFailed, etc.) — in all cases the
/// Tauri parent has historically just disappeared, which made these crashes
/// nearly impossible to diagnose from user reports.
#[cfg(target_os = "linux")]
fn install_web_process_crash_logger(app: &mut tauri::App) {
    use tauri::Manager;

    let Some(window) = app.get_webview_window("main") else {
        eprintln!("wavis: web-process crash logger: main window not found");
        return;
    };

    let result = window.with_webview(|webview| {
        use webkit2gtk::WebViewExt;
        let inner = webview.inner();
        inner.connect_web_process_terminated(|_view, reason| {
            let msg = format!(
                "wavis: WebKitGTK WebProcess terminated (reason={reason:?}) — \
                 the window will close. Common causes: GPU driver crash in the \
                 DMA-BUF renderer, OOM under heavy screen-share decode, or a \
                 compositor protocol error. Check the surrounding stderr for \
                 GL/Wayland diagnostics."
            );
            eprintln!("{msg}");
            log::error!("{msg}");
        });
    });

    if let Err(err) = result {
        eprintln!("wavis: failed to install web-process crash logger: {err}");
    }
}

// ─── IPC Commands ──────────────────────────────────────────────────

#[derive(serde::Serialize)]
struct AudioDevice {
    id: String,
    name: String,
    kind: String, // "input" | "output"
    is_default: bool,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct LinuxDesktopContext {
    desktop_env: String,
    session_type: String,
}

#[tauri::command]
fn get_linux_desktop_context() -> LinuxDesktopContext {
    #[cfg(target_os = "linux")]
    {
        LinuxDesktopContext {
            desktop_env: std::env::var("XDG_CURRENT_DESKTOP").unwrap_or_default(),
            session_type: std::env::var("XDG_SESSION_TYPE").unwrap_or_default(),
        }
    }

    #[cfg(not(target_os = "linux"))]
    {
        LinuxDesktopContext {
            desktop_env: String::new(),
            session_type: String::new(),
        }
    }
}

#[tauri::command]
fn list_audio_devices() -> Result<Vec<AudioDevice>, String> {
    #[cfg(target_os = "linux")]
    if let Ok(devices) = list_linux_pulse_audio_devices() {
        if !devices.is_empty() {
            return Ok(devices);
        }
    }

    list_cpal_audio_devices()
}

fn list_cpal_audio_devices() -> Result<Vec<AudioDevice>, String> {
    let host = cpal::default_host();

    let default_input_name = host
        .default_input_device()
        .and_then(|device| device.name().ok());
    let default_output_name = host
        .default_output_device()
        .and_then(|device| device.name().ok());

    let mut devices = Vec::new();

    if let Ok(inputs) = host.input_devices() {
        for device in inputs {
            if let Ok(name) = device.name() {
                devices.push(AudioDevice {
                    id: format!("input:{name}"),
                    is_default: default_input_name.as_deref() == Some(name.as_str()),
                    kind: "input".into(),
                    name,
                });
            }
        }
    }

    if let Ok(outputs) = host.output_devices() {
        for device in outputs {
            if let Ok(name) = device.name() {
                devices.push(AudioDevice {
                    id: format!("output:{name}"),
                    is_default: default_output_name.as_deref() == Some(name.as_str()),
                    kind: "output".into(),
                    name,
                });
            }
        }
    }

    Ok(devices)
}

#[cfg(target_os = "linux")]
fn list_linux_pulse_audio_devices() -> Result<Vec<AudioDevice>, String> {
    let default_sink = pactl_default_name("Default Sink:");
    let default_source = pactl_default_name("Default Source:");

    let mut devices = Vec::new();
    devices.extend(parse_pactl_devices(
        "sinks",
        "output",
        default_sink.as_deref(),
    )?);
    devices.extend(parse_pactl_devices(
        "sources",
        "input",
        default_source.as_deref(),
    )?);

    Ok(devices)
}

#[cfg(target_os = "linux")]
fn pactl_default_name(prefix: &str) -> Option<String> {
    let output = Command::new("pactl").arg("info").output().ok()?;
    if !output.status.success() {
        return None;
    }

    let stdout = String::from_utf8(output.stdout).ok()?;
    stdout.lines().find_map(|line| {
        line.strip_prefix(prefix)
            .map(|value| value.trim().to_string())
    })
}

#[cfg(target_os = "linux")]
fn parse_pactl_devices(
    category: &str,
    kind: &str,
    default_name: Option<&str>,
) -> Result<Vec<AudioDevice>, String> {
    let output = Command::new("pactl")
        .args(["-f", "json", "list", category])
        .output()
        .map_err(|err| format!("failed to execute pactl: {err}"))?;

    if !output.status.success() {
        return Err(format!(
            "pactl list {category} failed with status {}",
            output.status
        ));
    }

    let entries: Value = serde_json::from_slice(&output.stdout)
        .map_err(|err| format!("failed to parse pactl {category} json: {err}"))?;
    let items = entries
        .as_array()
        .ok_or_else(|| format!("unexpected pactl {category} json shape"))?;

    let mut devices = Vec::new();
    for item in items {
        let name = item.get("name").and_then(Value::as_str).unwrap_or_default();
        if name.is_empty() {
            continue;
        }

        let description = item
            .get("description")
            .and_then(Value::as_str)
            .or_else(|| {
                item.get("properties")
                    .and_then(|props| props.get("device.description"))
                    .and_then(Value::as_str)
            })
            .or_else(|| {
                item.get("properties")
                    .and_then(|props| props.get("node.description"))
                    .and_then(Value::as_str)
            })
            .unwrap_or(name);

        devices.push(AudioDevice {
            id: format!("{kind}:{name}"),
            name: description.to_string(),
            kind: kind.to_string(),
            is_default: default_name == Some(name),
        });
    }

    Ok(devices)
}

const KEYRING_SERVICE: &str = "com.wavis.gui";

/// Overridable so live-backend e2e runs (clients/wavis-gui/e2e-tooling) use a
/// keychain service distinct from a developer's real persisted session on the
/// same machine — driver.mjs sets WAVIS_KEYRING_SERVICE per-launch.
fn keyring_service() -> String {
    std::env::var("WAVIS_KEYRING_SERVICE").unwrap_or_else(|_| KEYRING_SERVICE.to_string())
}

/// Runtime override for the Tauri store filename, read by auth.ts on top of
/// its build-time VITE_AUTH_STORE_NAME fallback. Exists so two Playwright-
/// driven live-backend e2e instances launched from the SAME debug exe
/// (clients/wavis-gui/e2e-tooling's driver.mjs launchApp) can each point at a
/// distinct auth store file instead of racing last-writer-wins on one — see
/// driver.mjs's `authStoreName` option. `None` (unset or empty) means "no
/// override", so a normal launch is unaffected.
#[tauri::command]
fn get_auth_store_name() -> Option<String> {
    std::env::var("WAVIS_AUTH_STORE_NAME")
        .ok()
        .filter(|s| !s.is_empty())
}

/// In-memory cache for keyring values.
///
/// Each keyring read on macOS triggers a system "allow" prompt. By caching
/// after the first read we hit the keychain exactly once per key per session:
/// the cache is populated lazily on the first `get_token` and kept in sync
/// by `store_token` / `delete_token`. The cache lives only in process memory
/// and is never persisted to disk.
struct KeyringCache(std::sync::Mutex<std::collections::HashMap<String, String>>);

impl KeyringCache {
    fn new() -> Self {
        Self(std::sync::Mutex::new(std::collections::HashMap::new()))
    }
}

/// Upper bound on a single keyring round-trip. The keyring crate uses
/// blocking D-Bus on Linux (sync-secret-service); if no Secret Service is
/// running, or the keyring is locked and waiting on a prompt that never
/// arrives, the call would otherwise hang indefinitely.
const KEYRING_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);

async fn run_keyring_blocking<T, F>(op: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, String> + Send + 'static,
{
    let handle = tokio::task::spawn_blocking(op);
    match tokio::time::timeout(KEYRING_TIMEOUT, handle).await {
        Ok(Ok(res)) => res,
        Ok(Err(join_err)) => Err(format!("keyring task panicked: {join_err}")),
        Err(_) => Err(
            "keyring timed out — is a Secret Service (gnome-keyring / kwalletd / keepassxc) running and unlocked?"
                .to_string(),
        ),
    }
}

/// The only keychain entry the frontend may touch. The key used to be a
/// caller-supplied argument, which let any script running in any webview
/// (including a pop-out window) read or overwrite arbitrary entries under the
/// Wavis keychain service. The commands below take no key at all.
const REFRESH_TOKEN_KEY: &str = "wavis_refresh_token";

#[tauri::command]
async fn store_token(value: String, cache: tauri::State<'_, KeyringCache>) -> Result<(), String> {
    let value_for_keyring = value.clone();
    let service = keyring_service();
    run_keyring_blocking(move || {
        let entry = keyring::Entry::new(&service, REFRESH_TOKEN_KEY).map_err(|e| e.to_string())?;
        entry
            .set_password(&value_for_keyring)
            .map_err(|e| e.to_string())?;
        Ok(())
    })
    .await?;
    // Keep cache in sync so the next get_token is served from memory.
    cache
        .0
        .lock()
        .unwrap()
        .insert(REFRESH_TOKEN_KEY.to_string(), value);
    Ok(())
}

#[tauri::command]
async fn get_token(cache: tauri::State<'_, KeyringCache>) -> Result<Option<String>, String> {
    {
        let map = cache.0.lock().unwrap();
        if let Some(cached) = map.get(REFRESH_TOKEN_KEY) {
            return Ok(Some(cached.clone()));
        }
    }
    // Cache miss — read from keychain once and populate the cache.
    let service = keyring_service();
    let result = run_keyring_blocking(move || {
        let entry = keyring::Entry::new(&service, REFRESH_TOKEN_KEY).map_err(|e| e.to_string())?;
        match entry.get_password() {
            Ok(val) => Ok(Some(val)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(e.to_string()),
        }
    })
    .await?;
    if let Some(val) = &result {
        cache
            .0
            .lock()
            .unwrap()
            .insert(REFRESH_TOKEN_KEY.to_string(), val.clone());
    }
    Ok(result)
}

#[tauri::command]
async fn delete_token(cache: tauri::State<'_, KeyringCache>) -> Result<(), String> {
    cache.0.lock().unwrap().remove(REFRESH_TOKEN_KEY);
    let service = keyring_service();
    run_keyring_blocking(move || {
        let entry = keyring::Entry::new(&service, REFRESH_TOKEN_KEY).map_err(|e| e.to_string())?;
        match entry.delete_credential() {
            Ok(()) => Ok(()),
            Err(keyring::Error::NoEntry) => Ok(()), // already gone — idempotent
            Err(e) => Err(e.to_string()),
        }
    })
    .await
}

#[tauri::command]
fn set_peer_volume(participant_id: String, level: u32) -> Result<(), String> {
    let _clamped = level.min(100) as u8;
    let _ = participant_id;
    // TODO: Wire to PeerVolumes (Arc<Mutex<HashMap<String, u8>>>)
    Ok(())
}

#[tauri::command]
fn set_master_volume(level: u32) -> Result<(), String> {
    let _clamped = level.min(100) as u8;
    // TODO: Wire to AudioBuffer::set_volume
    Ok(())
}

#[tauri::command]
fn set_audio_device(
    device_id: String,
    kind: String,
    state: tauri::State<'_, media::MediaState>,
) -> Result<(), String> {
    if kind != "input" && kind != "output" {
        return Err(format!(
            "invalid device kind: {kind}, expected \"input\" or \"output\""
        ));
    }

    let expected_prefix = if kind == "input" { "input:" } else { "output:" };
    let raw_name = device_id
        .strip_prefix(expected_prefix)
        .ok_or_else(|| format!("invalid {kind} device id: {device_id}"))?;

    #[cfg(target_os = "linux")]
    {
        let pactl_command = if kind == "input" {
            "set-default-source"
        } else {
            "set-default-sink"
        };

        let output = Command::new("pactl")
            .args([pactl_command, raw_name])
            .output()
            .map_err(|err| format!("failed to run pactl {pactl_command}: {err}"))?;

        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            return Err(format!(
                "pactl {pactl_command} failed with status {}: {}",
                output.status,
                stderr.trim()
            ));
        }
    }

    // Store the selected device name so CPAL opens the right device on restart.
    state.set_selected_device(&kind, raw_name);

    state.ensure_audio_streams()?;

    Ok(())
}

#[tauri::command]
fn set_input_gain(gain: f32, state: tauri::State<'_, media::MediaState>) -> Result<(), String> {
    state.set_input_gain(gain.clamp(0.0, 1.0));
    Ok(())
}

#[tauri::command]
fn is_window_visible(state: tauri::State<'_, tray::WindowVisibility>) -> bool {
    !state.hidden.load(std::sync::atomic::Ordering::SeqCst)
}

/// Called by the frontend after LiveKit cleanup to allow the main window to
/// close. Pairs with the `prevent_close()` in the CloseRequested handler.
#[tauri::command]
fn close_main_window(app: tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.destroy();
    }
}

#[cfg(debug_assertions)]
#[tauri::command]
fn panic_now() {
    panic!("Manual panic triggered via panic_now command");
}
