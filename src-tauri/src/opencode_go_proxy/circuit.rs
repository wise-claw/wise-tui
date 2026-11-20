//! 按模型的简易熔断器（对齐 oc-go-cc：3 次失败后冷却 30 秒）。

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

const FAILURE_THRESHOLD: u32 = 3;
const COOLDOWN: Duration = Duration::from_secs(30);
const STALE_ENTRY_TTL: Duration = Duration::from_secs(300);
const MAX_CIRCUIT_ENTRIES: usize = 256;

#[derive(Debug, Clone)]
struct Entry {
    consecutive_failures: u32,
    open_until: Option<Instant>,
    last_touched: Instant,
}

static CIRCUIT: OnceLock<Mutex<HashMap<String, Entry>>> = OnceLock::new();

fn cell() -> &'static Mutex<HashMap<String, Entry>> {
    CIRCUIT.get_or_init(|| Mutex::new(HashMap::new()))
}

fn prune_circuit_locked(guard: &mut HashMap<String, Entry>, now: Instant) {
    guard.retain(|_, entry| {
        if let Some(until) = entry.open_until {
            if now < until {
                return true;
            }
            return now.duration_since(until) < STALE_ENTRY_TTL;
        }
        now.duration_since(entry.last_touched) < STALE_ENTRY_TTL
    });
    while guard.len() > MAX_CIRCUIT_ENTRIES {
        let oldest_key = guard
            .iter()
            .min_by_key(|(_, entry)| entry.last_touched)
            .map(|(k, _)| k.clone());
        let Some(k) = oldest_key else { break };
        guard.remove(&k);
    }
}

pub fn is_open(model_id: &str) -> bool {
    let key = model_id.trim();
    if key.is_empty() {
        return false;
    }
    let Ok(mut guard) = cell().lock() else {
        return false;
    };
    let now = Instant::now();
    let Some(entry) = guard.get(key) else {
        return false;
    };
    if let Some(until) = entry.open_until {
        if now < until {
            return true;
        }
        guard.remove(key);
    }
    false
}

pub fn record_success(model_id: &str) {
    let key = model_id.trim();
    if key.is_empty() {
        return;
    }
    let Ok(mut guard) = cell().lock() else {
        return;
    };
    guard.remove(key);
}

pub fn record_failure(model_id: &str) {
    let key = model_id.trim();
    if key.is_empty() {
        return;
    }
    let Ok(mut guard) = cell().lock() else {
        return;
    };
    let now = Instant::now();
    prune_circuit_locked(&mut guard, now);
    let entry = guard.entry(key.to_string()).or_insert(Entry {
        consecutive_failures: 0,
        open_until: None,
        last_touched: now,
    });
    entry.last_touched = now;
    entry.consecutive_failures = entry.consecutive_failures.saturating_add(1);
    if entry.consecutive_failures >= FAILURE_THRESHOLD {
        entry.open_until = Some(now + COOLDOWN);
        entry.consecutive_failures = 0;
    }
}

pub fn filter_available_models(models: Vec<String>) -> Vec<String> {
    models
        .into_iter()
        .filter(|m| !is_open(m))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn opens_after_three_failures() {
        let model = "test-model-circuit-unique";
        record_success(model);
        record_failure(model);
        record_failure(model);
        assert!(!is_open(model));
        record_failure(model);
        assert!(is_open(model));
        record_success(model);
        assert!(!is_open(model));
    }

    #[test]
    fn prunes_stale_entries_and_enforces_capacity_cap() {
        let mut map = HashMap::new();
        let now = Instant::now();
        let stale = now.checked_sub(STALE_ENTRY_TTL + Duration::from_secs(5));
        if let Some(stale_ts) = stale {
            map.insert(
                "stale-model".to_string(),
                Entry {
                    consecutive_failures: 1,
                    open_until: None,
                    last_touched: stale_ts,
                },
            );
        }
        for i in 0..(MAX_CIRCUIT_ENTRIES + 20) {
            map.insert(
                format!("m-{i}"),
                Entry {
                    consecutive_failures: 1,
                    open_until: None,
                    last_touched: now,
                },
            );
        }
        prune_circuit_locked(&mut map, now);
        assert!(!map.contains_key("stale-model"));
        assert!(map.len() <= MAX_CIRCUIT_ENTRIES);
    }
}
