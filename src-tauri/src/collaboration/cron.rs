//! Standard 5-field Cron scheduler (`minute hour dom month dow`) evaluated in local wall-clock time.
//! Supports `*`, `*/n`, single values, comma lists (`1,3,5`), ranges (`1-5`), and stepped ranges (`0-30/5`).
//! Day-of-week accepts `0` or `7` for Sunday and `1`..`6` for Monday..Saturday.

use chrono::{Datelike, Duration, Local, TimeZone, Timelike};

use super::error::{CResult, CollabError};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CronSchedule {
    minutes: [bool; 60],
    hours: [bool; 24],
    days: [bool; 32],   // 1..=31
    months: [bool; 13], // 1..=12
    dows: [bool; 7],    // 0=Sun .. 6=Sat
    dom_wildcard: bool,
    dow_wildcard: bool,
}

fn parse_field<const N: usize>(
    raw: &str,
    min: usize,
    max: usize,
    wrap_seven_to_zero: bool,
    label: &str,
) -> CResult<([bool; N], bool)> {
    let field = raw.trim();
    if field.is_empty() {
        return Err(CollabError::invalid(format!("Cron {label} 字段不能为空")));
    }
    let mut mask = [false; N];
    let is_wildcard = field == "*";
    for part in field.split(',') {
        let part = part.trim();
        if part.is_empty() {
            return Err(CollabError::invalid(format!("Cron {label} 字段语法无效：{raw}")));
        }
        let (range_part, step) = match part.split_once('/') {
            Some((lhs, rhs)) => {
                let s: usize = rhs
                    .trim()
                    .parse()
                    .map_err(|_| CollabError::invalid(format!("Cron {label} 步长无效：{part}")))?;
                if s == 0 {
                    return Err(CollabError::invalid(format!("Cron {label} 步长必须大于 0")));
                }
                (lhs.trim(), s)
            }
            None => (part, 1),
        };
        let (start, end) = if range_part == "*" {
            (min, max)
        } else if let Some((a, b)) = range_part.split_once('-') {
            let mut s: usize = a
                .trim()
                .parse()
                .map_err(|_| CollabError::invalid(format!("Cron {label} 起始值无效：{part}")))?;
            let mut e: usize = b
                .trim()
                .parse()
                .map_err(|_| CollabError::invalid(format!("Cron {label} 结束值无效：{part}")))?;
            if wrap_seven_to_zero && s == 7 {
                s = 0;
            }
            if wrap_seven_to_zero && e == 7 {
                e = 6;
            }
            if s < min || e > max || s > e {
                return Err(CollabError::invalid(format!(
                    "Cron {label} 范围超出 {min}-{max}：{part}"
                )));
            }
            (s, e)
        } else {
            let mut v: usize = range_part
                .parse()
                .map_err(|_| CollabError::invalid(format!("Cron {label} 数值无效：{part}")))?;
            if wrap_seven_to_zero && v == 7 {
                v = 0;
            }
            if v < min || v > max {
                return Err(CollabError::invalid(format!(
                    "Cron {label} 超出范围 {min}-{max}：{part}"
                )));
            }
            (v, v)
        };
        let mut cur = start;
        while cur <= end {
            if cur < N {
                mask[cur] = true;
            }
            cur += step;
        }
    }
    if !mask.iter().any(|&v| v) {
        return Err(CollabError::invalid(format!("Cron {label} 未匹配任何有效时间")));
    }
    Ok((mask, is_wildcard))
}

impl CronSchedule {
    pub fn parse(expr: &str) -> CResult<Self> {
        let parts: Vec<&str> = expr.split_whitespace().collect();
        if parts.len() != 5 {
            return Err(CollabError::invalid(
                "Cron 表达式需要 5 个字段：分 时 日 月 周（例如 0 9 * * 1-5）",
            ));
        }
        let (minutes, _) = parse_field::<60>(parts[0], 0, 59, false, "分钟")?;
        let (hours, _) = parse_field::<24>(parts[1], 0, 23, false, "小时")?;
        let (days, dom_wildcard) = parse_field::<32>(parts[2], 1, 31, false, "日期")?;
        let (months, _) = parse_field::<13>(parts[3], 1, 12, false, "月份")?;
        let (dows, dow_wildcard) = parse_field::<7>(parts[4], 0, 7, true, "星期")?;
        Ok(Self {
            minutes,
            hours,
            days,
            months,
            dows,
            dom_wildcard,
            dow_wildcard,
        })
    }

    pub fn matches_day(&self, month: u32, day: u32, dow_sun0: u32) -> bool {
        if !self.months.get(month as usize).copied().unwrap_or(false) {
            return false;
        }
        let dom_ok = self.days.get(day as usize).copied().unwrap_or(false);
        let dow_ok = self.dows.get(dow_sun0 as usize).copied().unwrap_or(false);
        // Standard Vixie cron semantics: if both DOM and DOW are restricted, either matches; otherwise both.
        if !self.dom_wildcard && !self.dow_wildcard {
            dom_ok || dow_ok
        } else {
            dom_ok && dow_ok
        }
    }

    /// Computes the next matching local wall-clock timestamp strictly after `from_ms`.
    pub fn next_after_ms(&self, from_ms: i64) -> CResult<i64> {
        let base = Local
            .timestamp_millis_opt(from_ms)
            .single()
            .ok_or_else(|| CollabError::invalid("时间戳无效"))?;
        // Advance to the start of the next whole minute.
        let mut cursor = base
            .with_second(0)
            .and_then(|dt| dt.with_nanosecond(0))
            .unwrap_or(base)
            + Duration::minutes(1);

        // Scan up to 4 years (covers leap year Feb 29).
        let limit = cursor + Duration::days(366 * 4);
        while cursor < limit {
            let month = cursor.month();
            if !self.months.get(month as usize).copied().unwrap_or(false) {
                let (next_year, next_month) = if month == 12 {
                    (cursor.year() + 1, 1)
                } else {
                    (cursor.year(), month + 1)
                };
                cursor = Local
                    .with_ymd_and_hms(next_year, next_month, 1, 0, 0, 0)
                    .earliest()
                    .ok_or_else(|| CollabError::invalid("无法计算下一次执行时间"))?;
                continue;
            }
            let dow = cursor.weekday().num_days_from_sunday();
            if !self.matches_day(month, cursor.day(), dow) {
                let next_day = cursor.date_naive() + Duration::days(1);
                cursor = Local
                    .with_ymd_and_hms(next_day.year(), next_day.month(), next_day.day(), 0, 0, 0)
                    .earliest()
                    .ok_or_else(|| CollabError::invalid("无法计算下一次执行时间"))?;
                continue;
            }
            if !self.hours[cursor.hour() as usize] {
                cursor = cursor + Duration::hours(1);
                cursor = cursor.with_minute(0).unwrap_or(cursor);
                continue;
            }
            if !self.minutes[cursor.minute() as usize] {
                cursor = cursor + Duration::minutes(1);
                continue;
            }
            return Ok(cursor.timestamp_millis());
        }
        Err(CollabError::invalid("未来 4 年内没有匹配的触发时间，请检查 Cron 表达式"))
    }
}

pub fn validate_cron(expr: &str) -> CResult<CronSchedule> {
    CronSchedule::parse(expr)
}

pub fn next_run_after_ms(expr: &str, from_ms: i64) -> CResult<i64> {
    CronSchedule::parse(expr)?.next_after_ms(from_ms)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_common_fixed_time_schedules() {
        let daily = CronSchedule::parse("0 9 * * *").unwrap();
        let from = Local.with_ymd_and_hms(2026, 11, 20, 8, 30, 0).unwrap().timestamp_millis();
        let next = daily.next_after_ms(from).unwrap();
        let expected = Local.with_ymd_and_hms(2026, 11, 20, 9, 0, 0).unwrap().timestamp_millis();
        assert_eq!(next, expected);

        let after_nine = Local.with_ymd_and_hms(2026, 11, 20, 9, 0, 0).unwrap().timestamp_millis();
        let next_day = daily.next_after_ms(after_nine).unwrap();
        let expected_next = Local.with_ymd_and_hms(2026, 11, 21, 9, 0, 0).unwrap().timestamp_millis();
        assert_eq!(next_day, expected_next);
    }

    #[test]
    fn skips_weekend_for_weekday_cron() {
        // 2026-11-20 is Friday; after 18:00 next weekday run at 08:30 is Monday 2026-11-23.
        let weekdays = CronSchedule::parse("30 8 * * 1-5").unwrap();
        let fri_evening = Local.with_ymd_and_hms(2026, 11, 20, 18, 0, 0).unwrap().timestamp_millis();
        let next = weekdays.next_after_ms(fri_evening).unwrap();
        let mon_morning = Local.with_ymd_and_hms(2026, 11, 23, 8, 30, 0).unwrap().timestamp_millis();
        assert_eq!(next, mon_morning);
    }

    #[test]
    fn supports_stepped_and_sunday_7_syntax() {
        let stepped = CronSchedule::parse("*/15 * * * *").unwrap();
        let t = Local.with_ymd_and_hms(2026, 11, 20, 10, 14, 0).unwrap().timestamp_millis();
        assert_eq!(
            stepped.next_after_ms(t).unwrap(),
            Local.with_ymd_and_hms(2026, 11, 20, 10, 15, 0).unwrap().timestamp_millis()
        );
        let sun = CronSchedule::parse("0 10 * * 7").unwrap();
        assert!(sun.dows[0]);
    }

    #[test]
    fn rejects_invalid_cron_expressions() {
        for bad in ["", "* * *", "60 9 * * *", "0 25 * * *", "0 9 32 * *", "*/0 * * * *", "0 9 * * 9"] {
            assert!(CronSchedule::parse(bad).is_err(), "expected err for {bad}");
        }
    }
}
