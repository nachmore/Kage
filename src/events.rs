//! Tauri event names. Centralised so a typo in either the emit or the
//! listen side fails to compile (Rust) or fails a test (JS) instead of
//! silently dropping the event at runtime.
//!
//! **Casing convention: snake_case.** Several legacy events used hyphens
//! (`show-sessions`, `inline-assist-show`, `context-menu-action`) — they
//! were renamed to underscore form when these constants were introduced.
//! Add new events as snake_case; the test below enforces the rule.
//!
//! **Scope.** Only events with multiple emit sites or cross-language
//! Rust↔JS use carry a constant. Single-emit, single-listen events
//! that live entirely in Rust are already centralised by virtue of
//! having one definition and don't need a const just to have one.
//!
//! Mirror constants live in `ui/js/shared/events.js`; the alignment
//! test verifies the two lists agree.

// --- Config / app state ---------------------------------------------

/// Config was saved or imported. Every window listens and reapplies
/// theme + hotkeys + cached config from this signal.
pub const CONFIG_UPDATED: &str = "config_updated";

/// A **full** backup was just imported. Fires strictly AFTER
/// `CONFIG_UPDATED` so the ordinary onConfigChange handler has already
/// invalidated caches by the time listeners run. Emitted ONLY by
/// `import_config_bundle` and only when the imported bundle is a full
/// backup (never for settings-only imports, never for regular saves,
/// never for sync-applied changes).
///
/// Listeners (chat + floating): force-remount every loaded extension
/// sandbox so stale pre-import state (spotify's "no creds" cache,
/// calendar's `_events` cache, …) is reset even when the version and
/// capability set did not change. Keeping this as a dedicated event
/// lets regular `config_updated` traffic keep hitting the fast-path.
pub const CONFIG_IMPORTED: &str = "config_imported";

/// Extension list / config / install state changed. Settings page
/// re-renders; floating window invalidates its cached store list.
pub const EXTENSIONS_CHANGED: &str = "extensions_changed";

// --- Updater --------------------------------------------------------

/// New update is available — payload is the version string.
/// Both the daily-check loop and the `check_for_update` command emit.
pub const UPDATE_AVAILABLE: &str = "update_available";

/// Show a banner on the floating window. Used for both the post-update
/// celebration and the welcome banner.
pub const SHOW_FLOATING_BANNER: &str = "show_floating_banner";

// --- Streaming / agent traffic --------------------------------------

/// Streaming chunk for the active session. Routed to chat-host windows
/// (main + chat-<uuid>); the chunk_batcher emits at ~60fps.
pub const MESSAGE_CHUNK: &str = "message_chunk";

/// Final commit for an in-flight message — payload includes the
/// canonical message id.
pub const MESSAGE_COMPLETE: &str = "message_complete";

/// Failure during a send / stream — payload is a string error.
pub const MESSAGE_ERROR: &str = "message_error";

/// Tool-call status update from the agent. Frontend filters by sessionId
/// in the payload, so this fires unconditionally.
pub const TOOL_CALL_UPDATE: &str = "tool_call_update";

/// Conversation compaction progress (kage/kiro vendor extension).
pub const COMPACTION_STATUS: &str = "compaction_status";

/// A user-initiated prompt started on a session. Payload:
/// `{ sessionId, source }` where source is the originating window
/// label. Lets chat hosts show live activity (spinner/unread badges)
/// for sessions they are NOT currently viewing. Steering, titling,
/// and other hidden prompts do not emit this.
pub const SESSION_ACTIVITY: &str = "session_activity";

// --- Permissions ----------------------------------------------------

/// User dismissed a pending permission prompt — refresh the UI's
/// pending-permission slot indicator.
pub const PERMISSION_DISMISSED: &str = "permission_dismissed";

// --- Inline assist (formerly hyphen-cased) --------------------------

/// Show the inline-assist window — emitted to the inline-assist webview
/// when a hotkey fires. Renamed from `inline-assist-show`.
pub const INLINE_ASSIST_SHOW: &str = "inline_assist_show";

/// Inline assist failure (string payload).
pub const INLINE_ASSIST_ERROR: &str = "inline_assist_error";

// --- Sessions (formerly hyphen-cased) -------------------------------

/// Single-instance second-launch reactivation: bring main + sessions
/// list to the front. Renamed from `show-sessions`.
pub const SHOW_SESSIONS: &str = "show_sessions";

/// Switch the main chat window to a session (the floating launcher's, when
/// `>chats` opens it). Payload: `{ sessionId, label }`; `label` is the
/// target window, which is the only one that acts on it.
pub const CHAT_OPEN_SESSION: &str = "chat_open_session";

/// Open the main chat window's find bar (the launcher's Ctrl+F / ⌘F, via
/// `open_chat_window`). Payload: `{ label }`, the target window, which is
/// the only one that acts on it.
pub const CHAT_OPEN_FIND: &str = "chat_open_find";

/// Selection capture is on but can't run: macOS hasn't granted this build
/// Accessibility (ad-hoc signed builds lose it on every update). Sent to
/// the floating launcher on each show while that lasts; it says why the
/// selected text isn't included once per run. No payload.
pub const SELECTION_CAPTURE_UNAVAILABLE: &str = "selection_capture_unavailable";

// --- Context menu ---------------------------------------------------

/// A menu for the context-menu window to render (`MenuRender` payload:
/// token, owner window, items, context). Sent only to that window. Its
/// answer, `context_menu_action`, is emitted window-to-window from JS.
pub const CONTEXT_MENU_RENDER: &str = "context_menu_render";

// --- Hotkey-loop event names ----------------------------------------

/// Floating window: enter clipboard-history mode. Fired after the
/// clipboard hotkey opens the floating window so the JS bootstrap
/// has time to initialise before switching modes.
pub const CLIPBOARD_HISTORY_MODE: &str = "clipboard_history_mode";

/// Floating window: enter voice-input mode. Same delayed pattern as
/// `CLIPBOARD_HISTORY_MODE`.
pub const VOICE_MODE: &str = "voice_mode";

/// One or more global hotkeys could not be registered with the OS (another
/// app already owns the combo, most commonly). Payload is a JSON array of
/// `{ slot, hotkey }` objects. Broadcast so any open window — but especially
/// Settings → Hotkeys — can surface a warning instead of the failure being
/// buried in the log.
pub const HOTKEY_REGISTRATION_FAILED: &str = "hotkey_registration_failed";

/// The agent backend's stream closed (EOF or error) — the process died or the
/// remote connection dropped. Emitted from the ACP reader thread's teardown so
/// windows can drop their "connected" indicator immediately instead of looking
/// healthy until the next send fails. No payload.
pub const AGENT_DISCONNECTED: &str = "agent_disconnected";

// --- Automation -----------------------------------------------------

/// Each step of an automation plan finished. Multiple emit sites
/// (success, error, retry) target the same listener.
pub const AUTOMATION_STEP_COMPLETE: &str = "automation_step_complete";

// --- Background agent calls -----------------------------------------

/// An extension's background agent call started or ended, or the number
/// of waiting calls changed. Payload: `{ running: [{ extension_id, name,
/// purpose, label?, started_at }], waiting }`. Sent to first-party
/// windows only, never to extension sandboxes.
pub const AGENT_CALLS_ACTIVITY: &str = "agent_calls_activity";

// --- Extension file text --------------------------------------------

/// Progress of an extension's `pick_file_text` request. Payload:
/// `{ extension_id, phase, file? }`; `phase` is `dialog_closed` (with
/// `picked: bool`), `reading`, `downloading`, `extracting` or `done`, and
/// `file` is the cleaned file name. Sent only to the window that called
/// the command, never to extension sandboxes.
pub const FILE_TEXT_PROGRESS: &str = "file_text_progress";

// --- Extension views ------------------------------------------------

/// A view window was opened again while it exists. Payload: `{ params,
/// open_seq, source }`. Sent only to that view window.
pub const EXT_VIEW_REOPEN: &str = "ext_view_reopen";

/// A view window was shown or hidden. Payload: `{ visible }`. Sent only to
/// that view window.
pub const EXT_VIEW_VISIBILITY: &str = "ext_view_visibility";

/// Focus left a view window, and neither the launcher nor another view
/// has it. No payload. Sent to the floating launcher, which hides if it
/// stayed open as the view's companion.
pub const EXT_VIEW_FOCUS_LOST: &str = "ext_view_focus_lost";

/// Put text in the launcher's input without sending it. Payload:
/// `{ text }`. Sent to the floating launcher by `ext_view_compose`.
pub const FLOATING_COMPOSE: &str = "floating_compose";

/// An extension's stored data changed. Payload: `{ extension_id, changes:
/// [{ key, op, source, window? }] }`, key names only, never data. Sent to
/// the windows that run extension instances
/// (`event_targets::emit_to_extension_hosts`).
pub const EXTENSION_DATA_CHANGED: &str = "extension_data_changed";

// --- Folder sync ----------------------------------------------------

/// The sync status changed. Payload: `SyncStatus` (docs/design/SYNC.md
/// §19.4). Listened to by Settings → Sync, the tray and the Settings
/// sidebar badge.
pub const SYNC_STATUS_CHANGED: &str = "sync_status_changed";

/// The number of open conflicts changed. Payload: `{ open }`.
pub const SYNC_CONFLICTS_CHANGED: &str = "sync_conflicts_changed";

/// Sync wrote values into `config.json`. Payload: `{ keys: [catalog
/// paths] }`. Emitted before `config_updated`, so a Settings section with
/// unsaved edits can say what changed.
pub const SYNC_APPLIED: &str = "sync_applied";

/// Synced records of an extension changed. Payload: `{ extension_id,
/// collections, reason }`, where reason is `remote`, `enabled`, `reset` or
/// `purged`. The sandbox hosts pass it to that extension only.
pub const EXTENSION_SYNC_CHANGES: &str = "extension_sync_changes";
// --- Commands the user runs themselves -------------------------------

/// Output of a command the user ran from a shell block's sandbox notice
/// (`run_user_shell_command`), sent only to the window that started it.
/// Payload: `{ runId, text, skipped }` — `skipped` counts bytes printed
/// since the previous event that didn't fit in this one.
pub const USER_SHELL_OUTPUT: &str = "user_shell_output";

// --- Commands an agent runs outside its sandbox ----------------------

/// An agent asked Kage to run a command outside its sandbox
/// (`run_outside_sandbox`) and the user must decide: sent to the window
/// that owns the asking session (else the floating window). Payload: the
/// prompt (`host_commands::server::prompt_payload`).
pub const HOST_COMMAND_PROMPT: &str = "host_command_prompt";

/// What became of such a request, sent to the same window: `{ requestId,
/// phase }` with `phase` `started` (it runs: `runId`, `approvedBy`, …),
/// `finished` (`result`), `failed` (`error`) or `closed` (`reason`:
/// `expired`, `withdrawn` — the agent went away, its turn was stopped or
/// its tool call ended —, `busy`, `shutdown`). Output streams as
/// `USER_SHELL_OUTPUT` with the run's id.
pub const HOST_COMMAND_UPDATE: &str = "host_command_update";

#[cfg(test)]
mod tests {
    use super::*;

    /// All event names follow snake_case. The convention check is the
    /// whole point of this module — mixing hyphens and underscores at
    /// runtime makes events silently miss listeners.
    #[test]
    fn all_event_names_are_snake_case() {
        let all = [
            CONFIG_UPDATED,
            CONFIG_IMPORTED,
            EXTENSIONS_CHANGED,
            UPDATE_AVAILABLE,
            SHOW_FLOATING_BANNER,
            MESSAGE_CHUNK,
            MESSAGE_COMPLETE,
            MESSAGE_ERROR,
            TOOL_CALL_UPDATE,
            COMPACTION_STATUS,
            SESSION_ACTIVITY,
            PERMISSION_DISMISSED,
            INLINE_ASSIST_SHOW,
            INLINE_ASSIST_ERROR,
            SHOW_SESSIONS,
            CHAT_OPEN_SESSION,
            CHAT_OPEN_FIND,
            SELECTION_CAPTURE_UNAVAILABLE,
            CONTEXT_MENU_RENDER,
            CLIPBOARD_HISTORY_MODE,
            VOICE_MODE,
            HOTKEY_REGISTRATION_FAILED,
            AGENT_DISCONNECTED,
            AUTOMATION_STEP_COMPLETE,
            AGENT_CALLS_ACTIVITY,
            FILE_TEXT_PROGRESS,
            EXT_VIEW_REOPEN,
            EXT_VIEW_VISIBILITY,
            EXT_VIEW_FOCUS_LOST,
            FLOATING_COMPOSE,
            EXTENSION_DATA_CHANGED,
            SYNC_STATUS_CHANGED,
            SYNC_CONFLICTS_CHANGED,
            SYNC_APPLIED,
            EXTENSION_SYNC_CHANGES,
            USER_SHELL_OUTPUT,
            HOST_COMMAND_PROMPT,
            HOST_COMMAND_UPDATE,
        ];
        for name in all {
            assert!(
                !name.contains('-'),
                "event {:?} contains a hyphen — events use snake_case",
                name
            );
            assert!(
                name.chars().all(|c| c.is_ascii_lowercase() || c == '_'),
                "event {:?} must be lowercase a-z plus underscores",
                name
            );
        }
    }
}
