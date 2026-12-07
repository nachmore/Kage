//! Tauri setup helpers extracted from main()'s `.setup(...)` closure.
//!
//! Each function here runs once during Tauri application setup and
//! owns one concern (window configuration, hotkey hot-reload, etc.).
//! Moving them out of main.rs keeps the closure readable and
//! gives each stage a place to grow.
//!
//! These can't be unit-tested without spinning up a Tauri app, so the
//! trade is: small, self-explanatory functions with doc comments for
//! each concern, verified by building the binary and exercising it
//! manually.

use crate::events;
use crate::lock_ext::LockExt;
use crate::state::{AcpHandles, ChildProcesses, FeatureServices, UiState};
use crate::window_labels::{self, is_session_host_label};
use log::{error, info, warn};
use std::sync::Arc;
use tauri::{App, AppHandle, Listener, Manager};

/// Configure the three transparent Tauri windows created by the app
/// config (floating, context-menu, inline-assist). Missing windows
/// are logged but not fatal — if e.g. the floating window failed to
/// register we want to know about it, not crash setup.
pub fn configure_transparent_windows(app: &App) {
    if let Some(floating_window) = app.get_webview_window(window_labels::FLOATING) {
        let _ = floating_window.set_background_color(Some(tauri::window::Color(0, 0, 0, 0)));
        #[cfg(target_os = "windows")]
        let _ = floating_window.set_shadow(false);
    } else {
        error!("Floating window not found during setup — UI will be limited");
    }

    if let Some(ctx_menu) = app.get_webview_window(window_labels::CONTEXT_MENU) {
        let _ = ctx_menu.set_background_color(Some(tauri::window::Color(0, 0, 0, 0)));
        #[cfg(target_os = "windows")]
        let _ = ctx_menu.set_shadow(false);
    }

    if let Some(ia_win) = app.get_webview_window(window_labels::INLINE_ASSIST) {
        let _ = ia_win.set_background_color(Some(tauri::window::Color(0, 0, 0, 0)));
        #[cfg(target_os = "windows")]
        let _ = ia_win.set_shadow(false);
    }
}

/// Listen on `config_updated` and re-register all global hotkeys when
/// any of the three hotkey fields (main, clipboard, inline-assist)
/// actually changes. Snapshots the prior values so unrelated config
/// saves don't churn the registration.
pub fn install_hotkey_hot_reload<R: tauri::Runtime>(
    app: &App<R>,
    initial_config: &crate::config::Config,
) {
    /// Snapshot of every hotkey string (main, clipboard, inline-assist,
    /// voice). Voice was missing, so changing only the voice hotkey never
    /// re-registered — and never released a ⌘Space takeover it held.
    type HotkeySnapshot = (String, Option<String>, Option<String>, Option<String>);

    let hotkey_app = app.handle().clone();
    let hotkey_config = app.state::<FeatureServices>().config.clone();
    let last_hotkey_snapshot: Arc<std::sync::Mutex<HotkeySnapshot>> = {
        let main = initial_config.get_hotkey_string();
        let cb = initial_config.get_clipboard_hotkey_string();
        let ia = initial_config.get_inline_assist_hotkey_string();
        let voice = initial_config.get_voice_hotkey_string();
        Arc::new(std::sync::Mutex::new((main, cb, ia, voice)))
    };
    app.listen(events::CONFIG_UPDATED, move |_| {
        // Read the new hotkey strings out under a brief lock, then drop the
        // guard before doing anything else. Using lock() (via lock_or_recover)
        // instead of try_lock means we wait briefly under contention rather
        // than silently dropping the change. Pre-fix this listener used
        // try_lock and a single concurrent save of any config field would
        // make the user's hotkey edit go nowhere with no log line.
        let new_snapshot: HotkeySnapshot = {
            let config = hotkey_config.lock_or_recover();
            (
                config.get_hotkey_string(),
                config.get_clipboard_hotkey_string(),
                config.get_inline_assist_hotkey_string(),
                config.get_voice_hotkey_string(),
            )
        };

        let snapshot = last_hotkey_snapshot.lock_or_recover();
        if *snapshot == new_snapshot {
            return;
        }

        info!("Hotkeys changed — re-registering all");
        // Drop the snapshot guard before calling register_all_hotkeys — that
        // path takes its own config lock and we don't want to hold an
        // unrelated mutex across it.
        let to_store = new_snapshot;
        drop(snapshot);
        crate::commands::system::register_all_hotkeys(&hotkey_app);
        *last_hotkey_snapshot.lock_or_recover() = to_store;
    });
}

/// Route `show-sessions` events (fired by the single-instance IPC
/// listener when a second launch tries to open) into the most-recently
/// focused chat window. Falls back to `main` if no chat window has been
/// focused this session — a fresh install or one where the user only
/// ever uses the floating widget.
pub fn install_show_sessions_listener<R: tauri::Runtime>(app: &App<R>) {
    let app_handle = app.handle().clone();
    app.listen(events::SHOW_SESSIONS, move |_| {
        let handle = app_handle.clone();
        tauri::async_runtime::spawn(async move {
            let target_label = handle
                .try_state::<UiState>()
                .and_then(|ui| ui.last_focused_chat.lock().ok().and_then(|s| s.clone()))
                .filter(|label| handle.get_webview_window(label).is_some())
                .unwrap_or_else(|| window_labels::MAIN.to_string());
            info!(
                "show_sessions event received, surfacing window: {}",
                target_label
            );
            if target_label == window_labels::MAIN {
                if let Err(e) =
                    crate::commands::window::open_chat_window(handle.clone(), None, None).await
                {
                    log::error!("Failed to open chat window from IPC signal: {}", e);
                }
            } else if let Some(window) = handle.get_webview_window(&target_label) {
                let _ = window.show();
                let _ = window.set_focus();
                crate::setup::update_activation_policy(&handle);
            }
        });
    });
}

/// Self-register the `kage://` URL scheme with the OS and route
/// incoming deep links to the store window.
///
/// Two arrival paths funnel into the same handler:
///   1. Cold launch — Kage wasn't running, the OS spawned us with the
///      URL on argv. The deep-link plugin parses it; we read the
///      result via `get_current()` here at setup time.
///   2. Warm launch — Kage was already up, the OS forwarded the URL
///      via single-instance (which has the `deep-link` feature flag,
///      so the URL lands in the deep-link plugin's channel rather
///      than just in argv). The plugin fires `deep-link://new-url`
///      via `on_open_url`.
///
/// Both paths call `handle_deep_link_url`, which:
///   - parses `kage://install/<id>`,
///   - opens the store window,
///   - emits `DEEP_LINK_INSTALL` with the id so the store JS can
///     scroll to + auto-prompt the install.
///
/// `register_all()` is called at the top because it's cheap and
/// idempotent. On Windows it writes HKCU keys pointing at this exe;
/// re-running with a moved binary path keeps the registration in
/// sync. On macOS the bundler handles registration via Info.plist
/// so this is a no-op (the plugin's macOS impl is empty).
pub fn install_deep_link_handler(app: &App) {
    use tauri_plugin_deep_link::DeepLinkExt;

    // Idempotent self-registration. If this fails (e.g. registry write
    // denied on a locked-down corporate machine) we log and carry on —
    // the user can still side-load extensions via the store window's
    // .zip flow, just without the one-click web path.
    let dl = app.deep_link();
    if let Err(e) = dl.register_all() {
        warn!("deep-link: failed to register `kage://` scheme: {e}");
    }

    // Cold-launch URLs. The plugin populated `current` from argv if
    // the process started with one; an empty list is fine.
    if let Ok(Some(urls)) = dl.get_current() {
        for url in urls {
            handle_deep_link_url(app.handle(), &url);
        }
    }

    // Warm-launch URLs. Fires for every subsequent kage:// click.
    let app_handle = app.handle().clone();
    dl.on_open_url(move |event| {
        for url in event.urls() {
            handle_deep_link_url(&app_handle, &url);
        }
    });
}

/// Parse a `kage://...` URL and dispatch it. Today the only verb is
/// `install`, so unknown shapes log + drop. Adding a new verb is a
/// match arm here plus a frontend listener.
/// Parsed intent of a `kage://` deep link. Extracted as pure data so
/// the URL-shape and id-safety rules are unit-testable without an app.
#[derive(Debug, PartialEq, Eq)]
pub enum DeepLinkIntent {
    /// `kage://install/<id>` (or `kage:install/<id>`) with a valid id.
    Install(String),
}

/// Parse a deep link into an intent, or `None` for anything unexpected
/// (wrong scheme, unknown verb, unsafe/empty id). Pure — the routing
/// side effects live in `handle_deep_link_url`.
pub fn parse_deep_link(url: &url::Url) -> Option<DeepLinkIntent> {
    if url.scheme() != "kage" {
        warn!("deep-link: ignoring unexpected scheme '{}'", url.scheme());
        return None;
    }

    // We accept both `kage://install/<id>` (host=install, path=/<id>)
    // and `kage:install/<id>` (host empty, path=install/<id>) —
    // browsers and OS handlers vary on how they parse non-standard
    // schemes.
    let host = url.host_str().unwrap_or("");
    let path = url.path().trim_start_matches('/');
    let (verb, rest) = if !host.is_empty() {
        (host.to_string(), path.to_string())
    } else {
        // `kage:install/foo` → path is "install/foo"
        let mut parts = path.splitn(2, '/');
        let head = parts.next().unwrap_or("").to_string();
        let tail = parts.next().unwrap_or("").to_string();
        (head, tail)
    };

    match verb.as_str() {
        "install" => {
            // The id MUST match the validator's pattern
            // (`^[a-z0-9][a-z0-9_-]{0,63}$`) to land as a real
            // extension — anything outside that wouldn't survive the
            // catalog build. Be defensive anyway and reject obvious
            // junk so a malicious `kage://install/../../../etc/passwd`
            // can't push surprising payloads at the frontend.
            // No need to percent-decode: every char allowed in a valid
            // extension id (lowercase alnum + `_-`) is already
            // unreserved per RFC 3986, so it can't be encoded by a
            // well-behaved client. If anything came through
            // percent-encoded (e.g. an attacker wrote `%2e%2e` to mean
            // `..`), the safety check below rejects it because `%`
            // isn't in the allowed character set.
            let id = rest;
            if id.is_empty() || !is_safe_extension_id(&id) {
                warn!(
                    "deep-link: install URL has an invalid id ({} bytes), ignoring",
                    id.len()
                );
                return None;
            }
            Some(DeepLinkIntent::Install(id))
        }
        other => {
            warn!(
                "deep-link: unknown verb {}, ignoring",
                deep_link_verb_for_log(other)
            );
            None
        }
    }
}

/// A deep link's verb as it may appear in a log: the verb itself when it
/// looks like one (a short lowercase word), else only its length. The
/// rest of the link is never logged: the page that opened it chose all
/// of it, and a link can carry a token.
pub fn deep_link_verb_for_log(verb: &str) -> String {
    let word = !verb.is_empty()
        && verb.len() <= 32
        && verb
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' || c == '_');
    if word {
        format!("'{verb}'")
    } else {
        format!("<{} bytes>", verb.len())
    }
}

fn handle_deep_link_url(app: &AppHandle, url: &url::Url) {
    match parse_deep_link(url) {
        Some(DeepLinkIntent::Install(id)) => {
            info!("deep-link: open store with install intent id='{}'", id);
            // The intent rides on the URL query param
            // (`store.html?tab=extensions&install=<id>`) for fresh
            // window creates; for already-open windows the command
            // does an eval_script call into the store's
            // handleDeepLinkInstall function. Either way the
            // store-side bootstrap reads the id and triggers the
            // install — no emit/listen race.
            let app_for_open = app.clone();
            tauri::async_runtime::spawn(async move {
                if let Err(e) = crate::commands::extensions::open_store_window_with_intent(
                    app_for_open,
                    Some("extensions".to_string()),
                    Some(id),
                )
                .await
                {
                    warn!("deep-link: failed to open store window: {e}");
                }
            });
        }
        None => {
            // parse_deep_link already logged the reason.
        }
    }
}

/// Mirrors the validator pattern from Kage-Extensions
/// (`^[a-z0-9][a-z0-9_-]{0,63}$`). We re-implement here rather than
/// pulling regex in just for this one check because the rule is small
/// and stable, and avoiding regex keeps cold-start cheap. Keep in sync
/// if the catalog ever loosens its id rule.
fn is_safe_extension_id(id: &str) -> bool {
    if id.is_empty() || id.len() > 64 {
        return false;
    }
    let mut chars = id.chars();
    let first = chars.next().unwrap();
    if !first.is_ascii_alphanumeric() {
        return false;
    }
    chars.all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

/// Install a focus listener on `main` so the
/// `UiState.last_focused_chat` tracker stays accurate without each
/// chat-* peer having to coordinate with main. `chat-<uuid>` peers
/// install their own listener in `open_new_chat_window`.
pub fn install_main_focus_tracker<R: tauri::Runtime>(app: &App<R>) {
    if let Some(window) = app.get_webview_window(window_labels::MAIN) {
        let app_handle = app.handle().clone();
        window.on_window_event(move |event| {
            if matches!(event, tauri::WindowEvent::Focused(true)) {
                crate::commands::window::mark_focused_chat(&app_handle, window_labels::MAIN);
            }
        });
    }
}

/// Boot the automation scheduler in the background and stash its
/// signal sender in FeatureServices so emit_automation_signal can find it.
pub fn spawn_automation_scheduler<R: tauri::Runtime>(app: &App<R>) {
    let features: tauri::State<'_, FeatureServices> = app.state();
    let config_arc = features.config.clone();
    let signal_tx_arc = features.automation_signal_tx.clone();
    // Construct the scheduler and stash its signal sender SYNCHRONOUSLY —
    // extensions' emit_automation_signal is a silent no-op until this slot
    // is populated, so it must not race behind a spawn (and the mock-app
    // harness asserts it's Some immediately after this returns).
    let (scheduler, signal_rx) = crate::automation::AutomationScheduler::new(config_arc);
    *signal_tx_arc.lock_or_recover() = Some(scheduler.signal_sender());
    // The scheduler loop itself is Wry-typed (it drives real window emits
    // deep in the macro-execution paths). On MockRuntime the downcast
    // fails and we skip the loop — the wiring above is what tests need.
    let app_handle = app.handle().clone();
    let Some(app_handle) = (&app_handle as &dyn std::any::Any)
        .downcast_ref::<AppHandle>()
        .cloned()
    else {
        return;
    };
    tauri::async_runtime::spawn(async move {
        scheduler.run(signal_rx, app_handle).await;
    });
}

/// If Pocket TTS is configured to auto-start, spawn its Python server
/// in the background and stash the child handle in ChildProcesses so we
/// can shut it down later.
pub fn maybe_autostart_pocket_tts(app: &App, config: &crate::config::Config) {
    if !(config.pocket_tts.enabled && config.pocket_tts.auto_start && config.pocket_tts.installed) {
        return;
    }
    info!("Pocket TTS auto-start enabled, spawning server in background");
    spawn_pocket_tts_server(app.handle());
}

/// Spawn the Pocket TTS server in the background with the current config
/// and record it in ChildProcesses. Ungated: callers decide whether it
/// should run (startup auto-start, or the updater restoring a server its
/// pre-install teardown killed).
pub fn spawn_pocket_tts_server<R: tauri::Runtime>(app: &AppHandle<R>) {
    let (Some(features), Some(procs)) = (
        app.try_state::<FeatureServices>(),
        app.try_state::<ChildProcesses>(),
    ) else {
        warn!("Pocket TTS spawn skipped: app state not managed");
        return;
    };
    let config_arc = features.config.clone();
    let tts_proc = procs.pocket_tts.clone();
    // Blocking pool, not an async worker: nothing here awaits, and
    // `login_env::apply` can wait seconds for the launch-time shell probe
    // (this runs during startup, exactly when that probe is in flight).
    tauri::async_runtime::spawn_blocking(move || {
        let (port, voice, temp, eos_threshold, python, debug_mode) = {
            let config = config_arc.lock_or_recover();
            (
                config.pocket_tts.port,
                config.pocket_tts.voice.clone(),
                config.pocket_tts.temp,
                config.pocket_tts.eos_threshold,
                config
                    .pocket_tts
                    .python_path
                    .clone()
                    .unwrap_or_else(|| "python".to_string()),
                config.debug_mode,
            )
        };

        let script_path = crate::commands::pocket_tts::get_server_script_path();
        if !script_path.exists() {
            warn!("Pocket TTS server script not found, skipping auto-start");
            return;
        }

        let mut cmd = std::process::Command::new(&python);
        cmd.arg(script_path.to_str().unwrap_or(""))
            .args(["--port", &port.to_string()])
            .args(["--voice", &voice])
            .args(["--temp", &temp.to_string()])
            .args(["--eos-threshold", &eos_threshold.to_string()])
            // server.py relies on the launcher for this; without it a
            // non-ASCII write to the cp1252 pipe raises on Windows.
            .env("PYTHONIOENCODING", "utf-8:replace")
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped());
        // Match the manual `pocket_tts_start` path.
        if debug_mode {
            cmd.arg("--debug");
        }
        crate::os::login_env::apply(&mut cmd);
        crate::commands::pocket_tts::configure_no_window(&mut cmd);

        match cmd.spawn() {
            Ok(mut child) => {
                info!("Pocket TTS server auto-started (PID: {})", child.id());
                if let Some(stdout) = child.stdout.take() {
                    spawn_pipe_relay(stdout, "[pocket-tts]", log::Level::Info);
                }
                if let Some(stderr) = child.stderr.take() {
                    spawn_pipe_relay(stderr, "[pocket-tts stderr]", log::Level::Warn);
                }
                let mut proc = tts_proc.lock_or_recover();
                *proc = Some(child);
            }
            Err(e) => warn!("Failed to auto-start Pocket TTS server: {}", e),
        }
    });
}

/// Drain a child's pipe into the log for the child's whole lifetime. An
/// undrained pipe fills (~4 KB on Windows) and the server's next write to
/// it blocks that thread forever, hanging TTS requests. Reads bytes and
/// decodes lossily so one bad sequence can't stop the drain.
fn spawn_pipe_relay<P: std::io::Read + Send + 'static>(
    pipe: P,
    tag: &'static str,
    level: log::Level,
) {
    std::thread::spawn(move || {
        use std::io::BufRead;
        let mut reader = std::io::BufReader::new(pipe);
        let mut buf = Vec::new();
        loop {
            buf.clear();
            match reader.read_until(b'\n', &mut buf) {
                Ok(0) | Err(_) => break,
                Ok(_) => {
                    let line = String::from_utf8_lossy(&buf);
                    let line = line.trim_end();
                    if !line.is_empty() {
                        log::log!(level, "{} {}", tag, line);
                    }
                }
            }
        }
    });
}

/// Quiet period after the last install signal before rescanning.
/// Installers write in bursts (bundle copy, shortcuts, registry), and
/// rescanning mid-burst would just schedule another one.
const APP_INSTALL_SETTLE: std::time::Duration = std::time::Duration::from_millis(1500);
/// Upper bound on how long a continuous stream of signals (a big copy
/// into /Applications) can postpone the rescan.
const APP_INSTALL_MAX_WAIT: std::time::Duration = std::time::Duration::from_secs(10);
/// Safety-net rescan for sources the watchers miss (a watcher that
/// failed to start, a change no event describes).
const APP_RESCAN_INTERVAL: std::time::Duration = std::time::Duration::from_secs(3600);
/// One more rescan this long after an install-triggered one. A Finder/DMG
/// drag-copy creates `Foo.app` first and fills it for seconds to minutes;
/// a scan mid-copy lists the app with a "prohibited" or generic icon, and
/// NSWorkspace keeps serving that icon for ~30 s even after the copy ends.
const APP_INSTALL_FOLLOW_UP: std::time::Duration = std::time::Duration::from_secs(45);
/// How often to check whether a scanned folder that didn't exist yet
/// (`~/Applications` before the first Chrome web app) has appeared.
const APP_ROOT_POLL: std::time::Duration = std::time::Duration::from_secs(30);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RescanReason {
    Initial,
    Periodic,
    InstallTriggered,
    FollowUp,
}

/// Kick off the background app-registry scan: one scan now, a rescan
/// shortly after the OS reports an app install or removal
/// (`os::app_install_watch`) plus a follow-up once it has surely
/// finished, and an hourly safety-net refresh. Scans run on blocking
/// threads so the async runtime isn't tied up during Windows registry
/// walks.
pub fn spawn_app_registry_scan(app: &App) {
    let features: tauri::State<'_, FeatureServices> = app.state();
    let launcher = features.app_launcher.clone();
    tauri::async_runtime::spawn(async move {
        crate::os::set_current_thread_name("app-launcher");

        // Start listening before the first scan so an install that lands
        // mid-scan still triggers a follow-up. `notify_one` stores a permit
        // when nobody is waiting, so no signal is lost between scans.
        let changed = std::sync::Arc::new(tokio::sync::Notify::new());
        let signal = changed.clone();
        let mut watch =
            crate::os::app_install_watch::start(std::sync::Arc::new(move || signal.notify_one()));

        rescan_apps(&launcher, RescanReason::Initial).await;
        watch.watch_new_roots();

        let mut interval = tokio::time::interval(APP_RESCAN_INTERVAL);
        // After a long sleep, one catch-up scan is plenty.
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        interval.tick().await; // skip immediate first tick
        let mut root_poll = tokio::time::interval(APP_ROOT_POLL);
        root_poll.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        let mut follow_up: Option<tokio::time::Instant> = None;
        loop {
            let reason = tokio::select! {
                _ = interval.tick() => RescanReason::Periodic,
                _ = changed.notified() => {
                    settle(&changed, APP_INSTALL_SETTLE, APP_INSTALL_MAX_WAIT).await;
                    RescanReason::InstallTriggered
                }
                _ = sleep_until(follow_up) => RescanReason::FollowUp,
                // A root that appears signals `changed`, so the next
                // iteration rescans.
                _ = root_poll.tick(), if watch.has_pending_roots() => {
                    watch.watch_new_roots();
                    continue;
                }
            };
            rescan_apps(&launcher, reason).await;
            watch.watch_new_roots();
            follow_up = (reason == RescanReason::InstallTriggered)
                .then(|| tokio::time::Instant::now() + APP_INSTALL_FOLLOW_UP);
        }
    });
}

/// Sleep until `deadline`, or forever if there is none.
async fn sleep_until(deadline: Option<tokio::time::Instant>) {
    match deadline {
        Some(at) => tokio::time::sleep_until(at).await,
        None => std::future::pending().await,
    }
}

/// Wait until `changed` has been quiet for `quiet`, or `max` has elapsed.
async fn settle(
    changed: &tokio::sync::Notify,
    quiet: std::time::Duration,
    max: std::time::Duration,
) {
    let deadline = tokio::time::Instant::now() + max;
    loop {
        let wake = (tokio::time::Instant::now() + quiet).min(deadline);
        match tokio::time::timeout_at(wake, changed.notified()).await {
            Ok(()) if tokio::time::Instant::now() < deadline => continue,
            _ => return,
        }
    }
}

async fn rescan_apps(
    launcher: &std::sync::Arc<tokio::sync::Mutex<crate::app_launcher::AppLauncher>>,
    reason: RescanReason,
) {
    log::info!("App registry scan ({:?})", reason);
    match tauri::async_runtime::spawn_blocking(crate::app_launcher::AppLauncher::build_registry)
        .await
    {
        Ok(Ok(registry)) => launcher.lock().await.apply_registry(registry),
        Ok(Err(e)) => log::error!("App scan ({:?}) failed: {}", reason, e),
        Err(e) => log::error!("App scan ({:?}) task failed: {}", reason, e),
    }
}

/// Self-heal the computer-control MCP registration on every launch.
///
/// Why this exists: `mcp_registration::ensure_registered()` only ran on
/// first-run opt-in or explicit toggle. After an update, three things
/// can drift the entry out of sync silently:
///   1. The exe install path changed (per-user reinstall, manual move).
///   2. The agent backend changed (e.g. user switched from Kiro to
///      Claude Code) so we'd want to write to a different mcp.json.
///   3. The bundle stopped shipping the MCP binary (build regression).
///
/// In all three cases the toggle in Settings says "on" but the agent
/// doesn't actually spawn the server, and there's no surface telling
/// the user why. This re-runs the registration on every launch so the
/// path stays fresh, and emits a loud log line if the binary isn't
/// where we expect it.
///
/// Cheap: a no-op when the existing entry already matches the current
/// path, which is the common case.
pub fn refresh_mcp_registration_if_enabled() {
    if !crate::mcp_registration::is_registered() {
        // User never opted in (or explicitly toggled off). Nothing to
        // refresh; leave their mcp.json alone.
        return;
    }

    match crate::mcp_registration::get_mcp_binary_path() {
        Some(path) => {
            info!(
                "computer-control MCP binary at {} — refreshing registration",
                path.display()
            );
            crate::mcp_registration::ensure_registered();
        }
        None => {
            // Toggle says on but we can't find the binary next to the
            // exe. Most likely a botched install/update; surface it
            // loudly so the user can see why the agent isn't getting
            // computer-control tools.
            warn!(
                "computer-control MCP is enabled in mcp.json but \
                 kage-computer-control-mcp binary is missing next to the \
                 main exe. The agent will fail to spawn it. Try toggling \
                 the switch in Settings → MCP Servers, or reinstall."
            );
        }
    }
}

/// Refresh the on-disk changelog cache in the background so the MCP
/// sidecar's `get_kage_changelog` tool can answer "what changed in the
/// last update?" from local disk — offline, and without giving the
/// sidecar an HTTP client.
///
/// Refresh policy: fetch when the cached version differs from the
/// running version (i.e. first launch after an upgrade — exactly when
/// the user is most likely to ask), when the cached channel differs
/// (user switched channels), or when the cache is missing/unreadable.
/// Steady-state launches with a fresh cache are a no-op. Fetch failure
/// is logged and the stale cache (if any) is kept — worst case the
/// agent reports slightly-old notes.
pub fn spawn_changelog_cache_refresh<R: tauri::Runtime>(app: &App<R>) {
    // Config lives inside FeatureServices — it is NOT managed as a
    // standalone Arc<Mutex<Config>> state, and state() on an unmanaged
    // type panics (this exact line shipped that panic once).
    let channel = {
        let features: tauri::State<'_, FeatureServices> = app.state();
        let config = features.config.lock_or_recover();
        config.updates.channel
    };
    tauri::async_runtime::spawn(async move {
        let current_version = env!("CARGO_PKG_VERSION");
        if let Some(cache) = kage_core::changelog_cache::read() {
            if cache.version == current_version && cache.channel == channel.as_str() {
                return;
            }
        }
        let fetched =
            tauri::async_runtime::spawn_blocking(move || crate::updater::fetch_changelog(channel))
                .await;
        match fetched {
            Ok(Ok(markdown)) => {
                let cache = kage_core::changelog_cache::ChangelogCache {
                    version: current_version.to_string(),
                    channel: channel.as_str().to_string(),
                    fetched_at: chrono::Utc::now().to_rfc3339(),
                    markdown,
                };
                match kage_core::changelog_cache::write(&cache) {
                    Ok(()) => info!("Changelog cache refreshed for {current_version}"),
                    Err(e) => warn!("Failed to write changelog cache: {e}"),
                }
            }
            Ok(Err(e)) => warn!("Changelog cache refresh fetch failed: {e}"),
            Err(e) => warn!("Changelog cache refresh task failed: {e}"),
        }
    });
}

/// Window close-requested handler: hide rather than close, so the app
/// persists in the tray. Logs (rather than panics) if hide fails.
/// On macOS, also hides the app to return focus to the previous application.
pub fn handle_window_close(window: &tauri::Window, api: &tauri::CloseRequestApi) {
    if window_labels::is_ext_view_label(window.label()) {
        close_view_window(window, api);
        return;
    }
    if let Err(e) = window.hide() {
        log::warn!("Failed to hide window on close: {}", e);
    }
    api.prevent_close();

    // Hidden chat window counts as closed for the agent-shutdown
    // decision. Schedule the check; if the user reopens within the
    // grace window (e.g. by clicking the tray) we cancel.
    let label = window.label();
    if is_session_host_label(label) {
        crate::commands::window::schedule_chat_shutdown_check_public(window.app_handle());
    }

    // On macOS: update activation policy (exclude the closing window since
    // is_visible() may not reflect the hide yet). Hide the app only when
    // no other user-facing window will be visible after this close —
    // closing one chat window while others are open must not hide the
    // whole app (NSApp.hide hides every window Kage owns).
    #[cfg(target_os = "macos")]
    {
        let closing_label = window.label().to_string();
        let app = window.app_handle();
        update_activation_policy_excluding(app, Some(&closing_label));
        let others = visible_user_window_labels(app);
        let others_slice: Vec<&str> = others.iter().map(String::as_str).collect();
        if should_hide_app_on_close(&closing_label, &others_slice) {
            hide_macos_app();
        }
    }
}

/// Close of an extension view window (docs/design/EXTENSION_VIEWS.md
/// §7.3, §15.1). It hides, like every Kage window: its geometry is saved
/// first, the page is told, and a teardown timer starts. On macOS a view
/// in native full screen is destroyed instead, because hiding it would
/// leave an empty full-screen Space behind.
fn close_view_window(window: &tauri::Window, api: &tauri::CloseRequestApi) {
    let app = window.app_handle();
    let label = window.label().to_string();
    let fullscreen = window.is_fullscreen().unwrap_or(false);
    if crate::ext_views::should_destroy_on_close(cfg!(target_os = "macos"), fullscreen) {
        // Not prevented: the window system closes and destroys it.
        crate::ext_views::forget_closing(app, &label);
    } else {
        crate::ext_views::save_geometry_now(app, &label);
        if let Err(e) = window.hide() {
            log::warn!("Failed to hide view window on close: {}", e);
        }
        api.prevent_close();
        crate::ext_views::after_hide(app, &label);
    }

    #[cfg(target_os = "macos")]
    {
        update_activation_policy_excluding(app, Some(&label));
        // Only hide the app with no other user-facing window left — a
        // visible chat or settings keeps it on.
        let others = visible_user_window_labels(app);
        let others_slice: Vec<&str> = others.iter().map(String::as_str).collect();
        if should_hide_app_on_close(&label, &others_slice) {
            hide_macos_app();
        }
    }
}

/// Labels of every user-facing window currently visible — the set
/// [`is_real_window_label`] names (chat `main` and every `chat-<uuid>`
/// peer, settings, store, welcome, extension views). Used by both close
/// paths so one rule decides whether `hide_macos_app()` runs after a
/// close. May include the window being closed, since `is_visible()` can
/// lag the hide call; [`should_hide_app_on_close`] treats a solo closing
/// label as "none left".
#[cfg(target_os = "macos")]
fn visible_user_window_labels<R: tauri::Runtime>(app: &AppHandle<R>) -> Vec<String> {
    app.webview_windows()
        .iter()
        .filter(|(l, w)| is_real_window_label(l) && w.is_visible().unwrap_or(false))
        .map(|(l, _)| l.clone())
        .collect()
}

/// Windows that count as "real" for the macOS activation policy (Dock and
/// ⌘Tab): chat sessions (the legacy `main` and every `chat-<uuid>` peer),
/// settings, store, welcome, and extension views. The floating launcher,
/// inline assist and context menu are overlays and don't put the app in
/// the Dock. The close rule's walk ([`visible_user_window_labels`]) and
/// `update_activation_policy_excluding` agree on this set, so that
/// closing `main` with a peer still open leaves the Dock icon on.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub fn is_real_window_label(label: &str) -> bool {
    matches!(
        label,
        window_labels::SETTINGS | window_labels::STORE | window_labels::WELCOME
    ) || window_labels::is_session_host_label(label)
        || window_labels::is_ext_view_label(label)
}

/// The macOS close rule as a pure function: closing a window hides the
/// whole app (returning focus to the previous app) only when no other
/// user-facing window remains visible. `visible_user_windows` names the
/// windows that count — the set [`is_real_window_label`] names (chat
/// `main` and every `chat-<uuid>` peer, settings, store, welcome,
/// extension views). It may include the closing window itself, since
/// `is_visible()` can lag the hide call; the predicate treats a solo
/// closing label as "none left".
///
/// One rule for every close path: closing a chat with other chats open
/// keeps the app on, closing settings with a chat visible keeps the app
/// on, and closing the last window hides the app the way it has.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub fn should_hide_app_on_close(closing: &str, visible_user_windows: &[&str]) -> bool {
    visible_user_windows.iter().all(|l| *l == closing)
}

/// Make Kage the active app (macOS `activateIgnoringOtherApps`), e.g. before
/// a modal picker. No-op elsewhere. Safe from any thread.
pub fn activate_app<R: tauri::Runtime>(app: &AppHandle<R>) {
    #[cfg(target_os = "macos")]
    {
        let _ = app.run_on_main_thread(|| {
            use objc2::MainThreadMarker;
            use objc2_app_kit::NSApplication;
            if let Some(mtm) = MainThreadMarker::new() {
                #[allow(deprecated)]
                NSApplication::sharedApplication(mtm).activateIgnoringOtherApps(true);
            }
        });
    }
    #[cfg(not(target_os = "macos"))]
    let _ = app;
}

/// Hide the macOS app (NSApp.hide), returning focus to the previous application.
/// This is the equivalent of Cmd+H — the app stays running but yields focus.
#[cfg(target_os = "macos")]
pub fn hide_macos_app() {
    use objc2::rc::autoreleasepool;
    use objc2::MainThreadMarker;
    use objc2_app_kit::NSApplication;

    autoreleasepool(|_pool| {
        // Safe: this is always called from the main thread (UI event handlers).
        if let Some(mtm) = MainThreadMarker::new() {
            let app = NSApplication::sharedApplication(mtm);
            app.hide(None);
        }
    });
}

/// Update the macOS activation policy based on whether any "real" window
/// (chat, settings, store, welcome, extension views; see
/// [`is_real_window_label`]) is visible. When at least one is
/// visible, switch to Regular (shows in Cmd+Tab and Dock). When none are
/// visible, switch to Accessory (hidden from Cmd+Tab and Dock).
///
/// The floating window is excluded — it's a transient overlay, not
/// something the user Cmd+Tabs to.
///
/// Uses Tauri's built-in `set_activation_policy` which handles main-thread
/// dispatch internally.
#[cfg(target_os = "macos")]
pub fn update_activation_policy<R: tauri::Runtime>(app_handle: &AppHandle<R>) {
    update_activation_policy_excluding(app_handle, None);
}

/// Same as `update_activation_policy` but allows excluding a window label
/// from the visibility check (used when a window is being hidden but
/// `is_visible()` hasn't caught up yet).
#[cfg(target_os = "macos")]
pub fn update_activation_policy_excluding<R: tauri::Runtime>(
    app_handle: &AppHandle<R>,
    exclude: Option<&str>,
) {
    use tauri::ActivationPolicy;

    // Windows that count as "real" for Cmd+Tab purposes
    let any_visible = app_handle.webview_windows().iter().any(|(label, w)| {
        is_real_window_label(label)
            && exclude != Some(label.as_str())
            && w.is_visible().unwrap_or(false)
    });

    let desired = if any_visible {
        ActivationPolicy::Regular
    } else {
        ActivationPolicy::Accessory
    };

    log::debug!(
        "update_activation_policy: any_visible={}, setting {}",
        any_visible,
        if any_visible { "Regular" } else { "Accessory" }
    );

    if let Err(e) = app_handle.set_activation_policy(desired) {
        log::warn!("Failed to set activation policy: {}", e);
    } else {
        log::debug!(
            "Activation policy set → {}",
            if any_visible { "Regular" } else { "Accessory" }
        );
        // macOS quirk: switching from Accessory → Regular doesn't update
        // the Cmd+Tab list until the app goes through an activation cycle.
        // We must explicitly activate the app after the policy change.
        if any_visible {
            let _ = app_handle.run_on_main_thread(|| {
                use objc2::MainThreadMarker;
                use objc2_app_kit::NSApplication;

                let mtm = unsafe { MainThreadMarker::new_unchecked() };
                let ns_app = NSApplication::sharedApplication(mtm);
                #[allow(deprecated)]
                ns_app.activateIgnoringOtherApps(true);
            });
        }
    }
}

/// No-op on non-macOS platforms.
#[cfg(not(target_os = "macos"))]
pub fn update_activation_policy<R: tauri::Runtime>(_app_handle: &AppHandle<R>) {}

// `update_activation_policy_excluding` has no non-macOS stub on purpose:
// its only caller is the `#[cfg(target_os = "macos")]` block in
// `handle_window_close`, so a cross-platform stub would be dead code.

/// Show the welcome window on first run. Small delay so the floating
/// window has finished initializing before the welcome stacks on top.
pub fn maybe_show_welcome_window<R: tauri::Runtime>(
    app_handle: &AppHandle<R>,
    first_run_completed: bool,
) {
    if first_run_completed {
        return;
    }
    info!("First run detected, showing welcome window");
    let app_handle = app_handle.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
        let _ = crate::commands::system::open_welcome_window(app_handle).await;
    });
}

mod startup;

pub use startup::{maybe_show_floating_after_interactive_install, maybe_spawn_default_session};

/// Kick off the auto-update background loop.
pub fn start_updater(app: &App) {
    let acp: tauri::State<'_, AcpHandles> = app.state();
    let features: tauri::State<'_, FeatureServices> = app.state();
    let ui: tauri::State<'_, UiState> = app.state();
    crate::updater::start_update_loop(
        features.updater.clone(),
        features.config.clone(),
        app.handle().clone(),
        ui.window_sessions.clone(),
        acp.client.clone(),
    );
}

/// Start folder sync's engine thread. It does nothing for 10 s (and until
/// the first window painted), so sync never touches the folder or its
/// database on the startup path (docs/design/SYNC.md §14.1). A build
/// without sync starts nothing.
pub fn start_sync<R: tauri::Runtime>(app: &App<R>) {
    crate::sync_app::start(app.handle(), crate::sync_app::START_DELAY);
}

/// A Kage window was shown or focused: sync reads the folder if it last
/// did more than a minute ago (§14.1). Never blocks.
pub fn wake_sync_on_focus<R: tauri::Runtime>(app: &AppHandle<R>) {
    if let Some(features) = app.try_state::<FeatureServices>() {
        features.sync.wake(crate::sync::engine::Wake::Focus);
    }
}

/// Watch the sessions directory for external changes (e.g., the agent
/// backend creating sessions outside of this process). Returns the
/// watcher handle so the caller can drop it on shutdown — that
/// unsubscribes from the platform FS notification and cleans up the
/// background thread cleanly.
pub fn start_session_watcher(app: &App) -> Option<crate::commands::sessions::SessionWatcherHandle> {
    let features: tauri::State<'_, FeatureServices> = app.state();
    crate::commands::sessions::start_session_watcher(
        features.session_cache.clone(),
        app.handle().clone(),
    )
}

#[cfg(test)]
mod tests {
    use super::{deep_link_verb_for_log, is_real_window_label, settle, should_hide_app_on_close};

    #[test]
    fn deep_link_logs_only_a_plain_verb() {
        assert_eq!(deep_link_verb_for_log("install"), "'install'");
        assert_eq!(deep_link_verb_for_log("open-chat_2"), "'open-chat_2'");
        for (verb, logged) in [
            ("SECRET", "<6 bytes>"),
            ("", "<0 bytes>"),
            ("token=SECRET", "<12 bytes>"),
            ("a b", "<3 bytes>"),
        ] {
            assert_eq!(deep_link_verb_for_log(verb), logged, "{verb}");
        }
        let long = "a".repeat(33);
        assert_eq!(deep_link_verb_for_log(&long), "<33 bytes>");
    }
    use crate::window_labels;
    use std::sync::Arc;
    use std::time::Duration;
    use tokio::sync::Notify;
    use tokio::time::Instant;

    #[tokio::test]
    async fn settle_returns_after_the_quiet_period() {
        let changed = Notify::new();
        let started = Instant::now();
        settle(&changed, Duration::from_millis(50), Duration::from_secs(5)).await;
        let took = started.elapsed();
        assert!(took >= Duration::from_millis(50), "{took:?}");
        assert!(took < Duration::from_secs(2), "{took:?}");
    }

    #[tokio::test]
    async fn settle_waits_out_a_burst() {
        let changed = Arc::new(Notify::new());
        let burst = changed.clone();
        tokio::spawn(async move {
            for _ in 0..5 {
                tokio::time::sleep(Duration::from_millis(30)).await;
                burst.notify_one();
            }
        });
        let started = Instant::now();
        settle(&changed, Duration::from_millis(100), Duration::from_secs(5)).await;
        // Last signal at ~150 ms, then 100 ms of quiet.
        assert!(
            started.elapsed() >= Duration::from_millis(220),
            "{:?}",
            started.elapsed()
        );
    }

    #[tokio::test]
    async fn settle_gives_up_at_the_deadline_under_constant_signals() {
        let changed = Arc::new(Notify::new());
        let stream = changed.clone();
        let feeder = tokio::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_millis(10)).await;
                stream.notify_one();
            }
        });
        let started = Instant::now();
        settle(
            &changed,
            Duration::from_millis(100),
            Duration::from_millis(300),
        )
        .await;
        let took = started.elapsed();
        feeder.abort();
        assert!(took >= Duration::from_millis(300), "{took:?}");
        assert!(took < Duration::from_secs(2), "{took:?}");
    }

    #[test]
    fn real_windows_include_extension_views() {
        for label in [
            window_labels::MAIN,
            window_labels::SETTINGS,
            window_labels::STORE,
            window_labels::WELCOME,
            "ext-view:mindmap:explorer",
        ] {
            assert!(is_real_window_label(label), "{label}");
        }
        for label in [
            window_labels::FLOATING,
            window_labels::INLINE_ASSIST,
            window_labels::CONTEXT_MENU,
            "ext-view:bad:Label",
            "ext-view:",
        ] {
            assert!(!is_real_window_label(label), "{label}");
        }
    }

    /// A chat peer window is a user-facing conversation, same as the
    /// legacy `main`-labelled one — the macOS activation policy walk
    /// keys on [`is_real_window_label`], so a peer must count. Without
    /// this, closing `main` with a peer still open leaves the peer on
    /// screen but drops the app to Accessory: the Dock icon and ⌘Tab
    /// handle disappear. The ITEM 2 fix made "one chat visible after a
    /// close" a routine state, so the two walks (close rule and
    /// activation policy) must agree on which windows count.
    #[test]
    fn chat_peer_windows_count_as_real_for_the_dock() {
        let chat_a = "chat-11111111-1111-1111-1111-111111111111";
        let chat_b = "chat-22222222-2222-2222-2222-222222222222";
        assert!(is_real_window_label(chat_a));
        assert!(is_real_window_label(chat_b));
        assert!(is_real_window_label(window_labels::MAIN));
        // Overlays stay out: a visible launcher doesn't put the app in
        // the Dock, and inline-assist / context-menu are overlays too.
        assert!(!is_real_window_label(window_labels::FLOATING));
        assert!(!is_real_window_label(window_labels::INLINE_ASSIST));
        assert!(!is_real_window_label(window_labels::CONTEXT_MENU));
    }

    #[test]
    fn closing_a_window_hides_the_app_only_when_nothing_else_is_open() {
        let view = "ext-view:mindmap:explorer";
        // Last visible user window of any kind → hide.
        assert!(should_hide_app_on_close(view, &[]));
        assert!(should_hide_app_on_close(view, &[view]));
        assert!(should_hide_app_on_close(window_labels::SETTINGS, &[]));
        assert!(should_hide_app_on_close(window_labels::MAIN, &[]));

        // Views: another real window keeps it on, so does a chat peer.
        assert!(!should_hide_app_on_close(
            view,
            &[view, window_labels::MAIN]
        ));
        assert!(!should_hide_app_on_close(view, &[window_labels::SETTINGS]));
        assert!(!should_hide_app_on_close(view, &["ext-view:mindmap:board"]));

        // The unified rule: closing a chat window with another chat
        // open keeps the app visible (the old "always hide" rule would
        // have hidden them all — the bug this test fixes).
        let chat_a = "chat-11111111-1111-1111-1111-111111111111";
        let chat_b = "chat-22222222-2222-2222-2222-222222222222";
        assert!(!should_hide_app_on_close(chat_a, &[chat_a, chat_b]));
        assert!(!should_hide_app_on_close(chat_a, &[chat_b]));
        assert!(!should_hide_app_on_close(chat_a, &[window_labels::MAIN]));
        // Last chat window → hide.
        assert!(should_hide_app_on_close(chat_a, &[chat_a]));
        assert!(should_hide_app_on_close(chat_a, &[]));

        // Settings with a chat visible keeps the app on under the new
        // rule (previously it would have hidden every window).
        assert!(!should_hide_app_on_close(
            window_labels::SETTINGS,
            &[chat_a]
        ));
        assert!(!should_hide_app_on_close(
            window_labels::SETTINGS,
            &[window_labels::MAIN]
        ));

        // Inline-assist is an overlay, not user-facing: closing it with
        // a chat visible keeps the chat open (the predicate never sees
        // inline-assist in visible_user_windows because the walk filters
        // it out).
        assert!(!should_hide_app_on_close(
            window_labels::INLINE_ASSIST,
            &[window_labels::MAIN]
        ));
    }
}
