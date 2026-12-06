//! Code-enforced safety guardrails for Wise Hybrid Computer Use.
//!
//! Inspired by Anthropic `computer_toolset_20260801` human-in-the-loop guidance and
//! deterministic code-level guards (keeping irreversible/high-risk decisions in code
//! rather than relying solely on system prompts):
//! - Protected app blocklist (Keychain, Passwords, 1Password, Bitwarden, KeePassXC, etc.)
//! - High-risk / irreversible action interception (payments, account deletion, permanent erase,
//!   Empty Trash, Cmd+Q) requiring explicit `confirmHighRisk: true` after user confirmation.

use crate::computer_use::executor::{BatchActionRequest, BatchStep};
use crate::computer_use::ComputerUseConfig;

/// Default sensitive applications blocked when `safety_guard_enabled` is true.
pub const DEFAULT_PROTECTED_APPS: &[&str] = &[
    "com.apple.keychainaccess",
    "com.apple.passwords",
    "keychain access",
    "钥匙串访问",
    "com.1password.1password",
    "com.agilebits.onepassword7",
    "1password",
    "com.bitwarden.desktop",
    "bitwarden",
    "org.keepassxc.keepassxc",
    "keepassxc",
    "com.lastpass.lastpass",
];

/// High-risk irreversible UI label patterns (checked case-insensitively on button/menu names).
const HIGH_RISK_LABEL_PATTERNS: &[&str] = &[
    "confirm payment",
    "pay now",
    "complete purchase",
    "place order",
    "wire transfer",
    "delete account",
    "permanently delete",
    "erase all",
    "empty trash",
    "factory reset",
    "确认支付",
    "立即支付",
    "确认付款",
    "立即付款",
    "确认转账",
    "提交订单",
    "注销账户",
    "注销账号",
    "永久删除",
    "彻底删除",
    "清空废纸篓",
    "抹掉所有内容",
    "格式化",
];

fn normalize_token(raw: &str) -> String {
    raw.trim().to_ascii_lowercase()
}

/// Returns the matched protected app rule if `app_hint` or `bundle_id` targets a protected app.
pub fn match_protected_app(
    config: &ComputerUseConfig,
    app_hint: Option<&str>,
    bundle_id: Option<&str>,
) -> Option<String> {
    if !config.safety_guard_enabled {
        return None;
    }
    let candidates: Vec<String> = [app_hint, bundle_id]
        .into_iter()
        .flatten()
        .map(normalize_token)
        .filter(|s| !s.is_empty())
        .collect();
    if candidates.is_empty() {
        return None;
    }

    let rules: Vec<String> = if config.protected_apps.is_empty() {
        DEFAULT_PROTECTED_APPS
            .iter()
            .map(|s| normalize_token(s))
            .collect()
    } else {
        config
            .protected_apps
            .iter()
            .map(|s| normalize_token(s))
            .filter(|s| !s.is_empty())
            .collect()
    };

    for cand in &candidates {
        for rule in &rules {
            if cand == rule || cand.contains(rule.as_str()) {
                return Some(rule.clone());
            }
        }
    }
    None
}

pub fn guard_protected_app(
    config: &ComputerUseConfig,
    app_hint: Option<&str>,
    bundle_id: Option<&str>,
) -> Result<(), String> {
    if let Some(matched) = match_protected_app(config, app_hint, bundle_id) {
        return Err(format!(
            "[SAFETY_GUARD_PROTECTED_APP] 目标应用命中受保护列表（{matched}），已由代码级安全围栏拦截。如需操控此类敏感应用，请在「桌面控制设置 → 高级设置」中调整安全围栏配置。"
        ));
    }
    Ok(())
}

fn match_high_risk_label(label: &str) -> Option<&'static str> {
    let lower = label.trim().to_ascii_lowercase();
    if lower.is_empty() {
        return None;
    }
    for pattern in HIGH_RISK_LABEL_PATTERNS {
        if lower.contains(pattern) {
            return Some(*pattern);
        }
    }
    None
}

fn is_cmd_modifier(m: &str) -> bool {
    matches!(
        m.trim().to_ascii_lowercase().as_str(),
        "cmd" | "command" | "meta" | "super"
    )
}

fn is_shift_modifier(m: &str) -> bool {
    matches!(m.trim().to_ascii_lowercase().as_str(), "shift")
}

fn is_alt_modifier(m: &str) -> bool {
    matches!(m.trim().to_ascii_lowercase().as_str(), "alt" | "option" | "opt")
}

fn detect_high_risk_key_chord(keys: &[String]) -> Option<String> {
    let has_cmd = keys.iter().any(|k| is_cmd_modifier(k));
    if !has_cmd {
        return None;
    }
    let has_shift = keys.iter().any(|k| is_shift_modifier(k));
    let has_alt = keys.iter().any(|k| is_alt_modifier(k));

    let primary = keys
        .iter()
        .map(|k| k.trim().to_ascii_lowercase())
        .find(|k| !is_cmd_modifier(k) && !is_shift_modifier(k) && !is_alt_modifier(k) && k != "ctrl" && k != "control");

    match primary.as_deref() {
        Some("q") if !has_shift && !has_alt => Some("快捷键 Cmd+Q（退出整个应用）".to_string()),
        Some("escape") | Some("esc") if has_alt => {
            Some("快捷键 Cmd+Option+Esc（强制退出应用）".to_string())
        }
        Some("backspace") | Some("delete") if has_shift => {
            Some("快捷键 Cmd+Shift+Delete（清空废纸篓）".to_string())
        }
        _ => None,
    }
}

/// Inspects a single `BatchStep` for destructive/irreversible patterns.
pub fn detect_high_risk_step(step: &BatchStep) -> Option<String> {
    match step {
        BatchStep::Click { name, .. }
        | BatchStep::DoubleClick { name, .. }
        | BatchStep::TripleClick { name, .. }
        | BatchStep::RightClick { name, .. } => {
            if let Some(label) = name.as_deref() {
                if let Some(pat) = match_high_risk_label(label) {
                    return Some(format!("点击高风险控件「{label}」（命中规则：{pat}）"));
                }
            }
            None
        }
        BatchStep::VisualClick { target, .. } => {
            if let Some(pat) = match_high_risk_label(target) {
                return Some(format!("视觉点击高风险目标「{target}」（命中规则：{pat}）"));
            }
            None
        }
        BatchStep::InvokeMenu { path } => {
            for seg in path {
                if let Some(pat) = match_high_risk_label(seg) {
                    return Some(format!(
                        "调用高风险菜单「{}」（命中规则：{pat}）",
                        path.join(" > ")
                    ));
                }
            }
            None
        }
        BatchStep::Hotkey { keys, .. } => detect_high_risk_key_chord(keys),
        BatchStep::Press { key, modifiers, .. } => {
            let mut chord = modifiers.clone();
            chord.push(key.clone());
            detect_high_risk_key_chord(&chord)
        }
        _ => None,
    }
}

/// Runs deterministic code-level safety checks before executing a `desktop_act_batch` request.
pub fn guard_batch_safety(
    config: &ComputerUseConfig,
    req: &BatchActionRequest,
) -> Result<(), String> {
    if !config.safety_guard_enabled {
        return Ok(());
    }
    guard_protected_app(
        config,
        req.app.as_deref(),
        if req.app_bundle_id.trim().is_empty() {
            None
        } else {
            Some(req.app_bundle_id.as_str())
        },
    )?;

    if req.confirm_high_risk {
        return Ok(());
    }

    for (idx, step) in req.steps.iter().enumerate() {
        if let Some(reason) = detect_high_risk_step(step) {
            return Err(format!(
                "[SAFETY_GUARD_CONFIRMATION_REQUIRED] 第 {} 步触发代码级高风险拦截：{}。请先向用户明确说明该不可逆操作并获得确认后，再携带 `confirmHighRisk: true` 重新调用。",
                idx + 1,
                reason
            ));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_config() -> ComputerUseConfig {
        ComputerUseConfig::default()
    }

    #[test]
    fn blocks_default_protected_apps() {
        let cfg = sample_config();
        assert!(guard_protected_app(&cfg, Some("1Password"), None).is_err());
        assert!(guard_protected_app(&cfg, None, Some("com.apple.keychainaccess")).is_err());
        assert!(guard_protected_app(&cfg, Some("Finder"), Some("com.apple.finder")).is_ok());
    }

    #[test]
    fn detects_high_risk_shortcuts_and_labels() {
        let quit = BatchStep::Hotkey {
            keys: vec!["cmd".to_string(), "q".to_string()],
            element_token: None,
            x: None,
            y: None,
            delivery_mode: None,
        };
        assert!(detect_high_risk_step(&quit).is_some());

        let pay = BatchStep::Click {
            element_token: None,
            role: Some("button".to_string()),
            name: Some("确认支付 ¥199".to_string()),
            nth: None,
            x: None,
            y: None,
            from_zoom: false,
            capture_id: None,
            button: None,
            clicks: None,
            ax_action: None,
            modifiers: vec![],
            delivery_mode: None,
            fallback_visual_target: None,
            expect_change: false,
        };
        assert!(detect_high_risk_step(&pay).is_some());

        let safe_copy = BatchStep::Hotkey {
            keys: vec!["cmd".to_string(), "c".to_string()],
            element_token: None,
            x: None,
            y: None,
            delivery_mode: None,
        };
        assert!(detect_high_risk_step(&safe_copy).is_none());
    }
}
