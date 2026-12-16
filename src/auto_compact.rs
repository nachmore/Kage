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
//! Guards (it must never stack on a compaction that just happened):
//! - Only after a user turn completes, never mid-turn, and only once the
//!   session is idle (auto-steering may still prompt it right after a turn).
//!   A new user turn on the session cancels a pending check.
//! - One compaction per session at a time, ours or the agent's own.
//! - Not after a turn in which any compaction ran (agents like kiro compact
//!   on their own mid-turn), and not until the agent has reported usage
//!   again after the last compaction ended: the figure before that is stale.
//! - A compaction that didn't lower usage means the figure is cumulative
//!   (or stale): auto-compaction stays off for that session until a figure
//!   actually falls. It never fires twice on the same value.
//! - The look-ahead uses the average of the last few turns, needs at least
//!   two of them, and only applies within `LOOKAHEAD_WINDOW` of the
//!   threshold, so one huge turn can't compact a half-empty context.

use crate::acp_client::AcpClient;
use crate::config::Config;
use crate::lock_ext::LockExt;
use log::{info, warn};
use std::collections::HashMap;
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};

/// Per-turn growth samples kept per session.
const GROWTH_SAMPLES: usize = 3;
/// Samples needed before looking ahead at all.
const MIN_GROWTH_SAMPLES: usize = 2;
/// Look ahead only when usage is within this many points of the threshold.
const LOOKAHEAD_WINDOW: f64 = 15.0;
/// After a turn ends, give the agent a moment to send its final metadata.
const SETTLE_DELAY: Duration = Duration::from_millis(1500);
/// Wait at most this long for the session to go idle before giving up.
const IDLE_WAIT: Duration = Duration::from_secs(120);
const IDLE_POLL: Duration = Duration::from_millis(500);
/// A compaction that didn't lower usage by at least this much is treated as
/// ineffective (a cumulative or stale figure).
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
    /// A compaction (ours or the agent's) is running.
    compacting: bool,
    /// A compaction ran during the current turn.
    compacted_this_turn: bool,
    /// Usage when the last compaction started.
    pct_before_compaction: Option<f64>,
    /// A compaction ended and the agent hasn't reported usage since.
    awaiting_fresh_usage: bool,
    /// Usage when we last sent `/compact`.
    compacted_at_pct: Option<f64>,
    /// The last compaction didn't lower usage: hands off until it falls.
    ineffective: bool,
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
    if threshold == 0
        || u.compacting
        || u.compacted_this_turn
        || u.awaiting_fresh_usage
        || u.ineffective
    {
        return Decision::Skip;
    }
    let Some(pct) = u.pct else {
        return Decision::Skip;
    };
    let threshold = f64::from(threshold.min(100));
    // Never twice on the same figure.
    if u.compacted_at_pct
        .is_some_and(|at| (pct - at).abs() < SAME_VALUE_SLACK)
    {
        return Decision::Skip;
    }
    if pct >= threshold {
        return Decision::AtThreshold;
    }
    if u.growth.len() < MIN_GROWTH_SAMPLES || pct < threshold - LOOKAHEAD_WINDOW {
        return Decision::Skip;
    }
    let next_turn = u.growth.iter().sum::<f64>() / u.growth.len() as f64;
    if pct + next_turn >= threshold {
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
    if !u.compacting {
        // The first figure after a compaction tells us whether it worked.
        if u.awaiting_fresh_usage {
            u.awaiting_fresh_usage = false;
            if let Some(before) = u.pct_before_compaction {
                let worked = pct <= before - MIN_EFFECTIVE_DROP;
                if !worked && !u.ineffective {
                    info!(
                        "Auto-compact: usage on {} didn't fall after compaction ({:.1}% -> {:.1}%); off for this session until it does",
                        session_id, before, pct
                    );
                }
                u.ineffective = !worked;
            }
        } else if u.ineffective
            && u.pct_before_compaction
                .is_some_and(|before| pct <= before - MIN_EFFECTIVE_DROP)
        {
            u.ineffective = false;
        }
    }
    u.pct = Some(pct);
}

/// A compaction on `session_id` started or ended (`compaction/status`),
/// ours or one the agent started itself.
pub fn record_compaction(session_id: &str, running: bool) {
    let mut sessions = SESSIONS.lock_or_recover();
    let u = sessions.entry(session_id.to_string()).or_default();
    if running {
        if !u.compacting {
            u.pct_before_compaction = u.pct;
        }
        u.compacting = true;
    } else {
        if u.compacting {
            u.awaiting_fresh_usage = true;
        }
        u.compacting = false;
    }
    u.compacted_this_turn = true;
}

/// A user turn is starting on `session_id`.
pub fn on_turn_started(session_id: &str) {
    let mut sessions = SESSIONS.lock_or_recover();
    let u = sessions.entry(session_id.to_string()).or_default();
    u.generation += 1;
    u.turn_start_pct = u.pct;
    u.compacted_this_turn = false;
}

/// Record the finished turn's growth; returns the generation a check
/// should run for.
fn on_turn_completed(session_id: &str) -> u64 {
    let mut sessions = SESSIONS.lock_or_recover();
    let u = sessions.entry(session_id.to_string()).or_default();
    if let (Some(start), Some(end)) = (u.turn_start_pct.take(), u.pct) {
        let grew = end - start;
        // A turn with a compaction in it says nothing about turn size.
        if grew > 0.0 && !u.compacted_this_turn {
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
    u.pct_before_compaction = Some(pct);
    u.compacted_at_pct = Some(pct);
    Some((d, pct))
}

/// Our `/compact` never ran (refused, failed, or disconnected).
fn release_claim(session_id: &str) {
    if let Some(u) = SESSIONS.lock_or_recover().get_mut(session_id) {
        u.compacting = false;
    }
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
                release_claim(&session_id);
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
                    release_claim(&session_id);
                }
                Err(e) => {
                    warn!("Auto-compact on {} failed: {}", session_id, e);
                    release_claim(&session_id);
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

    /// One user turn: usage goes from whatever it was to `end`.
    fn turn(sid: &str, end: f64) -> u64 {
        on_turn_started(sid);
        record_usage(sid, end);
        on_turn_completed(sid)
    }

    #[test]
    fn off_when_threshold_is_zero() {
        assert_eq!(decide(&usage(99.0, &[10.0, 10.0]), 0), Decision::Skip);
    }

    #[test]
    fn at_threshold_compacts() {
        assert_eq!(decide(&usage(90.0, &[]), 90), Decision::AtThreshold);
    }

    #[test]
    fn compacts_ahead_when_an_average_turn_would_cross() {
        assert_eq!(decide(&usage(82.0, &[6.0, 10.0]), 90), Decision::Ahead);
    }

    #[test]
    fn leaves_room_alone() {
        assert_eq!(decide(&usage(80.0, &[3.0, 5.0]), 90), Decision::Skip);
        // One sample is no pattern.
        assert_eq!(decide(&usage(85.0, &[10.0]), 90), Decision::Skip);
        // One huge turn doesn't compact a half-empty context.
        assert_eq!(decide(&usage(60.0, &[40.0, 40.0]), 90), Decision::Skip);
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
    fn not_after_the_agent_compacted_on_its_own_mid_turn() {
        // kiro compacts mid-turn; the old chat-window code then compacted
        // again as soon as the turn ended.
        let sid = "test-agent-compacted";
        record_usage(sid, 85.0);
        on_turn_started(sid);
        record_usage(sid, 93.0);
        record_compaction(sid, true);
        record_compaction(sid, false);
        let generation = on_turn_completed(sid);
        assert_eq!(claim(sid, generation, 90), None);
    }

    #[test]
    fn waits_for_a_fresh_figure_after_a_compaction() {
        let sid = "test-fresh";
        record_usage(sid, 95.0);
        record_compaction(sid, true);
        record_compaction(sid, false);
        let generation = turn_without_usage(sid);
        // Still 95 on the books, but that's from before the compaction.
        assert_eq!(claim(sid, generation, 90), None);
    }

    fn turn_without_usage(sid: &str) -> u64 {
        on_turn_started(sid);
        on_turn_completed(sid)
    }

    #[test]
    fn a_compaction_that_did_not_lower_usage_turns_it_off() {
        let sid = "test-ineffective";
        record_usage(sid, 92.0);
        let generation = turn(sid, 93.0);
        assert_eq!(
            claim(sid, generation, 90).map(|c| c.0),
            Some(Decision::AtThreshold)
        );
        record_compaction(sid, true);
        record_compaction(sid, false);
        // Cumulative figure: no lower after compacting.
        record_usage(sid, 93.5);
        let generation = turn(sid, 96.0);
        assert_eq!(claim(sid, generation, 90), None);
        // A figure that does fall turns it back on.
        record_usage(sid, 30.0);
        let generation = turn(sid, 95.0);
        assert!(claim(sid, generation, 90).is_some());
    }

    #[test]
    fn a_new_turn_cancels_a_pending_check() {
        let sid = "test-superseded";
        record_usage(sid, 95.0);
        let generation = turn_without_usage(sid);
        on_turn_started(sid);
        assert_eq!(claim(sid, generation, 90), None);
    }

    #[test]
    fn a_turn_with_a_compaction_is_no_growth_sample() {
        let sid = "test-shrank";
        record_usage(sid, 70.0);
        on_turn_started(sid);
        record_compaction(sid, true);
        record_compaction(sid, false);
        record_usage(sid, 75.0);
        on_turn_completed(sid);
        let u = SESSIONS.lock_or_recover().get(sid).cloned().unwrap();
        assert!(u.growth.is_empty());
    }
}
