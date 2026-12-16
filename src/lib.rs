// Library exports for testing and external use

// Shared foundation now lives in the kage-core workspace crate (also
// consumed by the MCP sidecar). Re-exported here so existing
// `crate::lock_ext` / `kage::mcp_json_rpc` paths keep working.
pub use kage_core::{computer_control, lock_ext, mcp_json_rpc};
// Per-user dirs with a test-isolation switch; resolve through this, not
// `dirs::*_dir()` directly.
pub mod paths;

// Pure modules — always available, including in test mode
pub mod acp_client;
pub mod activity_tracker;
pub mod agent_calls;
pub mod agent_commands;
pub mod agent_presets;
pub mod agent_sessions;
pub mod app_launcher;
pub mod app_log;
pub mod atomic_write;
pub mod auto_compact;
pub mod auto_steering;
pub mod chunk_batcher;
pub mod config;
pub mod config_export;
pub mod config_migrations;
pub mod context_rules;
pub mod crash_recovery;
pub mod ephemeral_session;
pub mod error;
pub mod events;
pub mod extensions;
pub mod file_text;
pub mod host_commands;
pub mod hotkey_norm;
pub mod i18n;
pub mod internal_sites;
pub mod launcher_actions;
pub mod link_metadata_cache;
pub mod logger;
pub mod mcp_registration;
pub mod ollama;
pub mod os;
pub mod panic_handler;
pub mod path_complete;
pub mod permission_audit;
pub mod process_manager;
pub mod session_titler;
pub mod slash_format;
pub mod startup;
pub mod steering_io;
pub mod sync;
pub mod system_shortcut_takeover;
pub mod webview_recovery;
pub mod window_labels;

// Tauri-dependent modules
pub mod automation;
pub mod commands;
pub mod event_targets;
pub mod ext_views;
pub mod extension_data_events;
pub mod navigation_guard;
pub mod overlay_windows;
pub mod setup;
pub mod state;
pub mod sync_app;
pub mod telemetry;
pub mod tray;
pub mod updater;
