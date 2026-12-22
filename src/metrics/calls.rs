//! Administrator-only, newest-first view over existing tenant-local telemetry.
use super::{Coverage, Event, Ledger, Purpose, detail::Activity, valid_id};
use crate::error::{Result, invalid};
use chrono::{DateTime, Duration, Utc};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{collections::BTreeMap, sync::atomic::Ordering};

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum Outcome {
    Success,
    Failure,
    Retry,
}

#[derive(Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct CallQuery {
    days: Option<u32>,
    namespace: Option<String>,
    agent_id: Option<String>,
    project: Option<String>,
    command: Option<String>,
    purpose: Option<String>,
    outcome: Option<Outcome>,
    activity: Option<Activity>,
    execution_group_id: Option<String>,
    limit: Option<usize>,
    cursor: Option<String>,
}

impl CallQuery {
    fn matches(&self, event: &Event, purpose: Option<Purpose>) -> bool {
        self.namespace
            .as_ref()
            .is_none_or(|n| *n == event.namespace)
            && self.command.as_ref().is_none_or(|c| *c == event.command)
            && (self.agent_id.is_none() || self.agent_id == event.agent_id)
            && (self.project.is_none() || self.project == event.project)
            && (self.execution_group_id.is_none()
                || self.execution_group_id == event.execution_group_id)
            && purpose.is_none_or(|p| p == event.purpose.unwrap_or(Purpose::Unlabelled))
            && self.activity.is_none_or(|filter| {
                event.success && event.detail.as_ref().is_some_and(|d| d.matches(filter))
            })
            && match self.outcome {
                None => true,
                Some(Outcome::Success) => event.success,
                Some(Outcome::Failure) => !event.success,
                Some(Outcome::Retry) => event.retry && event.success,
            }
    }
}

// A timestamp alone is not unique; the physical line number is stable on append
// even for legacy rows without event_id. The cursor never selects a file or tenant.
type Position = (DateTime<Utc>, usize);

fn page_start(
    cursor: Option<&str>,
    now: DateTime<Utc>,
    window: Duration,
) -> Result<(DateTime<Utc>, Position)> {
    let Some(raw) = cursor else {
        return Ok((now, (now, usize::MAX)));
    };
    let bad = || invalid("调用日志游标无效或已过期，请刷新");
    let mut parts = raw.split('.');
    let mut time = || {
        parts
            .next()
            .and_then(|s| s.parse::<i64>().ok())
            .map(DateTime::from_timestamp_nanos)
            .ok_or_else(bad)
    };
    let sample = time()?;
    let last = time()?;
    let index = parts
        .next()
        .and_then(|s| s.parse::<usize>().ok())
        .ok_or_else(bad)?;
    if parts.next().is_some()
        || sample > now
        || now - sample > Duration::hours(1)
        || last > sample
        || last < sample - window
    {
        return Err(bad());
    }
    Ok((sample, (last, index)))
}

impl Ledger {
    pub(crate) fn calls(&self, query: CallQuery, now: DateTime<Utc>) -> Result<Value> {
        let days = query.days.unwrap_or(1);
        let limit = query.limit.unwrap_or(25);
        if !matches!(days, 1 | 7 | 30 | 90) || !(1..=50).contains(&limit) {
            return Err(invalid("days 必须为 1、7、30 或 90；limit 必须为 1–50"));
        }
        for id in [
            &query.namespace,
            &query.agent_id,
            &query.project,
            &query.command,
            &query.execution_group_id,
        ]
        .into_iter()
        .flatten()
        {
            if !valid_id(id) {
                return Err(invalid("调用日志筛选条件需为有效 ID"));
            }
        }
        let purpose = query.purpose.as_deref().map(Purpose::parse).transpose()?;
        let window = Duration::days(i64::from(days));
        let (sample, before) = page_start(query.cursor.as_deref(), now, window)?;
        let cutoff = sample - window;
        let mut coverage = Coverage::default();
        let mut rows = BTreeMap::new();
        // Concurrent writers can append out of timestamp order. Keep only the newest
        // limit+1 matches and stop after the first UTC day that fills the page.
        let mut date = before.0.date_naive();
        while date >= cutoff.date_naive() {
            self.scan_day(date, &mut coverage, |index, event| {
                let key = (event.timestamp, index);
                if key >= before || event.timestamp < cutoff || !query.matches(&event, purpose) {
                    return;
                }
                rows.insert(key, event);
                if rows.len() > limit + 1 {
                    rows.pop_first();
                }
            });
            if rows.len() > limit {
                break;
            }
            date = date.pred_opt().expect("bounded recent window");
        }
        coverage.dropped_events_this_process = self.dropped.load(Ordering::Relaxed);
        let mut next = None;
        if rows.len() > limit {
            rows.pop_first();
            let (&(last, index), _) = rows.first_key_value().expect("nonempty page");
            let nanos = |time: DateTime<Utc>| {
                time.timestamp_nanos_opt()
                    .ok_or_else(|| invalid("时间超出日志游标范围"))
            };
            next = Some(format!("{}.{}.{}", nanos(sample)?, nanos(last)?, index));
        }
        // Revision locators are internal to the on-demand preview endpoint.
        let items: Vec<_> = rows
            .into_values()
            .rev()
            .map(|mut row| {
                if let Some(detail) = row.detail.as_mut() {
                    detail.revision = None;
                    detail.previous_revision = None;
                }
                row
            })
            .collect();
        Ok(json!({
            "items": items, "next_cursor": next, "sample_at": sample,
            "window_start": cutoff, "window_days": days, "coverage": coverage,
        }))
    }
}
