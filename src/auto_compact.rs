//! Background context compaction, ahead of the turn that would need it.
//!
//! The agent reports each session's context use in its `metadata`
//! notifications (`contextUsagePercentage`, 0..100). When a user turn ends,
//! we look at how far the session's usage is from the auto-compact threshold
//! (`acp.agent.auto_compact_threshold`, 0 = off) and how much recent turns
//! have added. If usage is already at the threshold, or one more turn like
//! the recent ones would cross it, Kage sends `/compact` right away, while
//! the user is off doing something else. The next prompt then starts on a
//! compacted context instead of waiting for compaction first. A prompt sent
//! while the compaction runs waits on the existing compaction gate
//! (`AcpClient::wait_for_compaction`).
//!
//! This runs in the backend so it covers every session — the launcher's as
//! well as the chat window's — whether or not a window is showing it.
//!
//! Guards:
//! - Only after a user turn completes, never mid-turn, and only once the
//!   session is idle (auto-steering may still prompt it right after a turn).
//!   A new user turn on the session cancels a pending check.
//! - One compaction per session at a time.
//! - Some agents report a cumulative figure that compaction doesn't lower.
//!   Usage that didn't drop after a compaction turns off the look-ahead for
//!   that session, and the at-threshold path only fires again once the
//!   figure has moved, so it can't loop.

use crate::acp_client::AcpClient;
use crate::config::Config;
use crate::lock_ext::LockExt;
use log::{info, warn};
use std::collections::HashMap;
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};

/// Per-turn growth samples kept per session.
const GROWTH_SAMPLES: usize = 3;
/// After a turn ends, give the agent a moment to send its final metadata.
const SETTLE_DELAY: Duration = Duration::from_millis(1500);
/// Wait at most this long for the session to go idle before giving up.
const IDLE_WAIT: Duration = Duration::from_secs(120);
const IDLE_POLL: Duration = Duration::from_millis(500);
/// A compaction that didn't lower usage by at least this much is treated as
/// ineffective (a cumulative figure).
const MIN_EFFECTIVE_DROP: f64 = 5.0;
/// Float jitter allowed when asking whether usage has moved.
const SAME_VALUE_SLACK: f64 = 1.0;

#[derive(Debug, Default, Clone)]
struct SessionUsage {
    /// Latest reported usage, percent.
    pct: Option<f64>,
    /// Usage when the current user turn started.
    turn_start_pct: Option<f64>,
    /// Recent per-turn growth, newest last.
    growth: Vec<f64>,
    /// Bumped by every user turn start; a pending check for an older
    /// generation is dropped.
    generation: u64,
    /// A `/compact` we sent is running.
    compacting: bool,
    /// Usage when we last sent `/compact`.
    compacted_at_pct: Option<f64>,
    /// Usage didn't fall after a compaction: the look-ahead is off.
    lookahead_off: bool,
}

static SESSIONS: LazyLock<Mutex<HashMap<String, SessionUsage>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Decision {
    /// Usage is at or over the threshold.
    AtThreshold,
    /// One more turn like the recent ones would cross the threshold.
    Ahead,
    Skip,
}

/// Whether to compact now. Pure, so it can be tested on its own.
fn decide(u: &SessionUsage, threshold: u32) -> Decision {
    if threshold == 0 || u.compacting {
        return Decision::Skip;
    }
    let Some(pct) = u.pct else {
        return Decision::Skip;
    };
    let threshold = f64::from(threshold.min(100));
    // Never twice on the same figure: a cumulative metric would loop.
    let unchanged = u
        .compacted_at_pct
        .is_some_and(|at| (pct - at).abs() < SAME_VALUE_SLACK);
    if unchanged {
        return Decision::Skip;
    }
    if pct >= threshold {
        return Decision::AtThreshold;
    }
    if u.lookahead_off {
        return Decision::Skip;
    }
    // The biggest recent turn: a cautious guess at the next one.
    let next_turn = u.growth.iter().copied().fold(0.0_f64, f64::max);
    if next_turn > 0.0 && pct + next_turn >= threshold {
        return Decision::Ahead;
    }
    Decision::Skip
}

/// The agent reported `pct` for `session_id` (a `metadata` notification).
pub fn record_usage(session_id: &str, pct: f64) {
    if !pct.is_finite() || pct < 0.0 {
        return;
    }
    let mut sessions = SESSIONS.lock_or_recover();
    let u = sessions.entry(session_id.to_string()).or_default();
    // The first figure after one of our compactions tells us whether it
    // worked. One that didn't fall is cumulative: stop looking ahead.
    if let Some(at) = u.compacted_at_pct {
        if !u.compacting && u.pct == Some(at) && pct > at - MIN_EFFECTIVE_DROP {
            if !u.lookahead_off {
                info!(
                    "Auto-compact: usage on {} didn't fall after compaction ({:.1}% -> {:.1}%); look-ahead off for this session",
                    session_id, at, pct
                );
            }
            u.lookahead_off = true;
        }
    }
    u.pct = Some(pct);
}

/// A compaction on `session_id` started or ended (`compaction/status`).
/// Tracks ours and the agent's own, so we don't start a second one.
pub fn record_compaction(session_id: &str, running: bool) {
    let mut sessions = SESSIONS.lock_or_recover();
    let u = sessions.entry(session_id.to_string()).or_default();
    u.compacting = running;
}

/// A user turn is starting on `session_id`.
pub fn on_turn_started(session_id: &str) {
    let mut sessions = SESSIONS.lock_or_recover();
    let u = sessions.entry(session_id.to_string()).or_default();
    u.generation += 1;
    u.turn_start_pct = u.pct;
}

/// Record the finished turn's growth; returns the generation a check
/// should run for.
fn on_turn_completed(session_id: &str) -> u64 {
    let mut sessions = SESSIONS.lock_or_recover();
    let u = sessions.entry(session_id.to_string()).or_default();
    if let (Some(start), Some(end)) = (u.turn_start_pct.take(), u.pct) {
        let grew = end - start;
        // A drop means the agent compacted mid-turn; that's no turn size.
        if grew > 0.0 {
            u.growth.push(grew);
            if u.growth.len() > GROWTH_SAMPLES {
                u.growth.remove(0);
            }
        }
    }
    u.generation
}

/// Claim the compaction if it's still wanted for `generation`.
fn claim(session_id: &str, generation: u64, threshold: u32) -> Option<(Decision, f64)> {
    let mut sessions = SESSIONS.lock_or_recover();
    let u = sessions.get_mut(session_id)?;
    if u.generation != generation {
        return None;
    }
    let d = decide(u, threshold);
    if d == Decision::Skip {
        return None;
    }
    let pct = u.pct?;
    u.compacting = true;
    u.compacted_at_pct = Some(pct);
    Some((d, pct))
}

fn still_current(session_id: &str, generation: u64) -> bool {
    SESSIONS
        .lock_or_recover()
        .get(session_id)
        .is_some_and(|u| u.generation == generation)
}

/// A user turn on `session_id` finished. Checks, off the caller's thread,
/// whether to compact now, and does it once the session is idle.
pub fn after_turn(client: Arc<AcpClient>, config: Arc<Mutex<Config>>, session_id: String) {
    let generation = on_turn_completed(&session_id);
    let spawned = std::thread::Builder::new()
        .name("kage-auto-compact".into())
        .spawn(move || {
            std::thread::sleep(SETTLE_DELAY);
            let threshold = config.lock_or_recover().acp.agent.auto_compact_threshold;
            if threshold == 0 {
                return;
            }
            // Wait for anything still prompting the session (auto-steering)
            // to finish; a new user turn cancels the check.
            let deadline = Instant::now() + IDLE_WAIT;
            while client.is_turn_in_flight(&session_id) {
                if Instant::now() >= deadline || !still_current(&session_id, generation) {
                    return;
                }
                std::thread::sleep(IDLE_POLL);
            }
            let Some((decision, pct)) = claim(&session_id, generation, threshold) else {
                return;
            };
            if !client.is_connected() {
                record_compaction(&session_id, false);
                return;
            }
            info!(
                "Auto-compact: compacting {} in the background ({:.1}% used, threshold {}%, {:?})",
                session_id, pct, threshold, decision
            );
            let result = client.send_request(
                &client.vendor_method("commands/execute"),
                serde_json::json!({
                    "sessionId": &session_id,
                    "command": { "command": "compact", "args": {} }
                }),
            );
            match result {
                Ok(resp) if resp.error.is_none() => {
                    // Running until the agent's `compaction/status` says
                    // it's over. An agent that never sends one: the request
                    // returning is all we get.
                }
                Ok(resp) => {
                    warn!(
                        "Auto-compact on {} refused: {}",
                        session_id,
                        resp.error.map(|e| e.message).unwrap_or_default()
                    );
                    record_compaction(&session_id, false);
                }
                Err(e) => {
                    warn!("Auto-compact on {} failed: {}", session_id, e);
                    record_compaction(&session_id, false);
                }
            }
        });
    if let Err(e) = spawned {
        warn!("Auto-compact: couldn't start the check thread: {}", e);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn usage(pct: f64, growth: &[f64]) -> SessionUsage {
        SessionUsage {
            pct: Some(pct),
            growth: growth.to_vec(),
            ..Default::default()
        }
    }

    #[test]
    fn off_when_threshold_is_zero() {
        assert_eq!(decide(&usage(99.0, &[10.0]), 0), Decision::Skip);
    }

    #[test]
    fn at_threshold_compacts() {
        assert_eq!(decide(&usage(90.0, &[]), 90), Decision::AtThreshold);
    }

    #[test]
    fn compacts_ahead_when_the_next_turn_would_cross() {
        assert_eq!(decide(&usage(78.0, &[3.0, 12.0, 4.0]), 90), Decision::Ahead);
    }

    #[test]
    fn leaves_room_alone() {
        assert_eq!(decide(&usage(60.0, &[3.0, 5.0]), 90), Decision::Skip);
        // No history: no guess.
        assert_eq!(decide(&usage(89.0, &[]), 90), Decision::Skip);
    }

    #[test]
    fn never_while_compacting() {
        let mut u = usage(95.0, &[]);
        u.compacting = true;
        assert_eq!(decide(&u, 90), Decision::Skip);
    }

    #[test]
    fn never_twice_on_the_same_figure() {
        let mut u = usage(95.0, &[]);
        u.compacted_at_pct = Some(95.4);
        assert_eq!(decide(&u, 90), Decision::Skip);
        u.pct = Some(97.0);
        assert_eq!(decide(&u, 90), Decision::AtThreshold);
    }

    #[test]
    fn a_compaction_that_did_not_lower_usage_turns_off_look_ahead() {
        let sid = "test-ineffective";
        record_usage(sid, 80.0);
        on_turn_started(sid);
        record_usage(sid, 85.0);
        let generation = on_turn_completed(sid);
        assert_eq!(
            claim(sid, generation, 90).map(|c| c.0),
            Some(Decision::Ahead)
        );
        record_compaction(sid, false);
        // Cumulative figure: still 85 after compacting.
        record_usage(sid, 85.5);
        on_turn_started(sid);
        record_usage(sid, 88.0);
        let generation = on_turn_completed(sid);
        assert_eq!(claim(sid, generation, 90), None);
    }

    #[test]
    fn an_effective_compaction_keeps_look_ahead() {
        let sid = "test-effective";
        record_usage(sid, 80.0);
        on_turn_started(sid);
        record_usage(sid, 85.0);
        let generation = on_turn_completed(sid);
        assert!(claim(sid, generation, 90).is_some());
        record_compaction(sid, false);
        record_usage(sid, 20.0);
        let u = SESSIONS.lock_or_recover().get(sid).cloned().unwrap();
        assert!(!u.lookahead_off);
    }

    #[test]
    fn a_new_turn_cancels_a_pending_check() {
        let sid = "test-superseded";
        record_usage(sid, 95.0);
        on_turn_started(sid);
        let generation = on_turn_completed(sid);
        on_turn_started(sid);
        assert_eq!(claim(sid, generation, 90), None);
    }

    #[test]
    fn a_turn_that_shrank_is_no_growth_sample() {
        let sid = "test-shrank";
        record_usage(sid, 70.0);
        on_turn_started(sid);
        record_usage(sid, 30.0);
        on_turn_completed(sid);
        let u = SESSIONS.lock_or_recover().get(sid).cloned().unwrap();
        assert!(u.growth.is_empty());
    }
}
