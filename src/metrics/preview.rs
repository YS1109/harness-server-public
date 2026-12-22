//! On-demand, administrator-only inspection. The query selects an observed
//! item, never a namespace, file, revision or path supplied by the browser.
use super::{Coverage, Ledger, detail::Action};
use crate::error::{Error, Result, invalid};
use chrono::{DateTime, Duration, NaiveDate, Utc};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    fs,
    io::{Read, Seek, SeekFrom},
    path::Path,
};
use uuid::Uuid;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct PreviewQuery {
    date: NaiveDate,
    event_id: Uuid,
    index: usize,
}

fn unavailable() -> Error {
    Error::NotFound("此项未保留可回看的版本或历史版本不可用".into())
}

impl Ledger {
    pub(crate) fn preview(&self, query: PreviewQuery, now: DateTime<Utc>) -> Result<Value> {
        let cutoff = now - Duration::days(90);
        if query.date < cutoff.date_naive() || query.date > now.date_naive() {
            return Err(invalid("仅支持最近90天的调用"));
        }
        let id = query.event_id.to_string();
        let mut found = None;
        self.scan_day(query.date, &mut Coverage::default(), |_, event| {
            if event.event_id.as_ref() == Some(&id)
                && event.success
                && !event.retry
                && (cutoff..=now).contains(&event.timestamp)
            {
                found = event.detail;
            }
        });
        let detail = found.ok_or_else(unavailable)?;
        let item = detail
            .items
            .get(query.index)
            .filter(|i| i.preview && i.previewable())
            .ok_or_else(unavailable)?;
        let root = self
            .directory
            .parent()
            .and_then(Path::parent)
            .ok_or_else(unavailable)?;
        let read = |previous| {
            let revision = if previous {
                detail.previous_revision
            } else {
                detail.revision
            };
            let offset = if item.action == Action::Append {
                item.append_offset?
            } else {
                0
            };
            let expected = if previous {
                item.before_characters?
            } else {
                item.characters?
            };
            let path = item.physical(previous)?;
            let content = read_snapshot(root, revision?, &path, offset)?;
            if item.action == Action::Candidate {
                // A candidate only returned its title and summary, not its body.
                let (meta, _) = crate::document::parse(&content).ok()?;
                let title = crate::document::string(&meta, "title");
                let summary = crate::document::string(&meta, "summary");
                return (title.chars().count() + summary.chars().count() == expected)
                    .then(|| format!("{title}\n\n{summary}"));
            }
            (content.chars().count() == expected).then_some(content)
        };
        let content = read(false).ok_or_else(unavailable)?;
        let mut result = json!({"content":content});
        if item.before_characters.is_some() {
            result["before"] = json!(read(true).ok_or_else(unavailable)?);
        }
        Ok(result)
    }
}

// Tenant root is canonical. Only descend through plain directories into
// validated managed documents; never follow a link or fall back to HEAD.
fn read_snapshot(root: &Path, revision: Uuid, path: &str, offset: usize) -> Option<String> {
    let mut file = root.to_owned();
    let (folders, name) = path.rsplit_once('/')?;
    for part in ["revisions", &revision.to_string()]
        .into_iter()
        .chain(folders.split('/'))
    {
        file.push(part);
        if !fs::symlink_metadata(&file).ok()?.is_dir() {
            return None;
        }
    }
    file.push(name);
    if !fs::symlink_metadata(&file).ok()?.is_file() {
        return None;
    }
    let mut file = fs::File::open(file).ok()?;
    file.seek(SeekFrom::Start(offset as u64)).ok()?;
    let mut text = String::new();
    const MAX: u64 = 256 * 1024;
    file.take(MAX + 1).read_to_string(&mut text).ok()?;
    if text.len() as u64 > MAX {
        return None;
    }
    crate::document::reject_secrets(&text).ok()?;
    Some(text)
}
