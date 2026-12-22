//! Bounded, content-free description of the response and committed document diff.
//! Never serialize the request, a business response, titles, or arbitrary paths.
use super::{safe_id, valid_id};
use crate::document::path_kind;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use uuid::Uuid;

const MAX_ITEMS: usize = 50;

#[derive(Deserialize, Clone, Copy)]
#[serde(rename_all = "snake_case")]
pub(super) enum Activity {
    MemoryRead,
    Candidates,
    MissingProject,
    NoTopics,
    KnowledgeWrite,
    NoKnowledge,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
enum RouteOutcome {
    NoProject,
    NoTopics,
    Explicit,
    Auto,
    CandidatesOnly,
    NoQuery,
    Ambiguous,
    Fallback,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum SessionAction {
    Created,
    Continued,
}

#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(super) enum Action {
    Content,
    Reference,
    Candidate,
    Summary,
    Create,
    Update,
    Index,
    Append,
    Delete,
}

#[derive(Serialize, Deserialize)]
pub(super) struct Item {
    pub action: Action,
    pub kind: String,
    namespace: String,
    id: String,
    // Topic owner, Session bucket or Workstream archive. No free-form path.
    #[serde(skip_serializing_if = "Option::is_none")]
    parent: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    previous_bucket: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub characters: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub before_characters: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub append_offset: Option<usize>,
    pub preview: bool,
}

impl Item {
    fn new(namespace: &str, path: &str, action: Action) -> Option<Self> {
        let kind = path_kind(path).ok()?;
        let id = safe_id(path.rsplit('/').next()?.strip_suffix(".md")?)?;
        let parent = match kind {
            "project_topic" | "session" => Some(safe_id(path.rsplit('/').nth(1)?)?),
            "workstream" if path.starts_with("handoffs/workstreams/archive/") => {
                Some("archive".into())
            }
            _ => None,
        };
        let item = Self {
            action,
            kind: kind.into(),
            namespace: safe_id(namespace)?,
            id,
            parent,
            previous_bucket: None,
            characters: None,
            before_characters: None,
            append_offset: None,
            preview: false,
        };
        (item.logical(false).as_deref() == Some(path)).then_some(item)
    }

    // Also used when reading a potentially damaged local JSONL. Only document
    // kinds supported here can be resolved in a tenant's immutable revision.
    fn logical(&self, previous: bool) -> Option<String> {
        let id = &self.id;
        let parent = self.parent.as_deref();
        let path = match self.kind.as_str() {
            "project" if id != "daily" => format!("memory/project/{id}.md"),
            "project_topic" if parent != Some("daily") => {
                format!("memory/project/{}/{id}.md", parent?)
            }
            "process" => format!("memory/process/{id}.md"),
            "template" => format!("memory/templates/{id}.md"),
            "log" => format!("memory/logs/{id}.md"),
            "session" => {
                let bucket = if previous {
                    self.previous_bucket.as_deref().or(parent)
                } else {
                    parent
                };
                format!("handoffs/sessions/{}/{id}.md", bucket?)
            }
            "workstream" if parent == Some("archive") => {
                format!("handoffs/workstreams/archive/{id}.md")
            }
            "workstream" => format!("handoffs/workstreams/{id}.md"),
            "execution_task" => format!("executions/tasks/{id}.md"),
            "execution_attempt" => format!("executions/attempts/{id}.md"),
            "execution_context" => format!("executions/contexts/{id}.md"),
            _ => return None,
        };
        (path_kind(&path).ok()? == self.kind).then_some(path)
    }

    pub(super) fn physical(&self, previous: bool) -> Option<String> {
        Some(crate::namespace::physical(
            &self.namespace,
            &self.logical(previous)?,
        ))
    }

    fn valid(&self) -> bool {
        valid_id(&self.id)
            && valid_id(&self.namespace)
            && self.parent.as_deref().is_none_or(valid_id)
            && self
                .previous_bucket
                .as_deref()
                .is_none_or(|s| matches!(s, "active" | "completed" | "stale"))
            && self.logical(false).is_some()
            && (!self.preview || self.previewable())
    }

    pub(super) fn previewable(&self) -> bool {
        match self.kind.as_str() {
            "project_topic" if self.action == Action::Candidate => true,
            "log" => self.action == Action::Append && self.append_offset.is_some(),
            "project" | "project_topic" | "process" | "template" | "workstream" | "session" => {
                matches!(
                    self.action,
                    Action::Content | Action::Create | Action::Update | Action::Index
                )
            }
            _ => false,
        }
    }
}

#[derive(Default, Serialize, Deserialize)]
pub struct Detail {
    #[serde(skip_serializing_if = "Option::is_none")]
    route_outcome: Option<RouteOutcome>,
    #[serde(skip_serializing_if = "Option::is_none")]
    topic_count: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    session_action: Option<SessionAction>,
    #[serde(skip_serializing_if = "Option::is_none")]
    memory_updates: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) revision: Option<Uuid>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) previous_revision: Option<Uuid>,
    omitted: usize,
    pub(super) items: Vec<Item>,
}

impl Detail {
    pub(super) fn matches(&self, activity: Activity) -> bool {
        let knowledge =
            |item: &Item| matches!(item.kind.as_str(), "project" | "project_topic" | "process");
        match activity {
            Activity::MemoryRead => self
                .items
                .iter()
                .any(|i| knowledge(i) && i.action == Action::Content),
            Activity::Candidates => self.items.iter().any(|i| i.action == Action::Candidate),
            Activity::MissingProject => matches!(self.route_outcome, Some(RouteOutcome::NoProject)),
            Activity::NoTopics => matches!(self.route_outcome, Some(RouteOutcome::NoTopics)),
            Activity::KnowledgeWrite => self
                .items
                .iter()
                .any(|i| knowledge(i) && matches!(i.action, Action::Create | Action::Update)),
            // Only a successful, non-replayed finish reports memory_updates.
            Activity::NoKnowledge => self.memory_updates == Some(0),
        }
    }

    pub(super) fn valid(&self) -> bool {
        self.items.len() <= MAX_ITEMS && self.items.iter().all(Item::valid)
    }

    fn push(&mut self, item: Option<Item>) {
        if let Some(item) = item
            && self.items.len() < MAX_ITEMS
        {
            self.items.push(item);
        } else {
            self.omitted += 1;
        }
    }

    pub(crate) fn change(
        &mut self,
        namespace: &str,
        path: &str,
        before: Option<&str>,
        after: Option<&str>,
        direct: Option<&str>,
    ) {
        if self.items.len() >= MAX_ITEMS {
            self.omitted += 1;
            return;
        }
        let Some(mut item) = Item::new(namespace, path, Action::Delete) else {
            self.omitted += 1;
            return;
        };
        if item.kind == "log" {
            // A finish appends one entry. Never return the preceding month's
            // contents, and do not scan the entire log to count its characters.
            let offset = before.map_or(0, str::len);
            item.action = Action::Append;
            item.append_offset = Some(offset);
            item.characters = after
                .and_then(|s| s.get(offset..))
                .map(|s| s.chars().count());
        } else {
            item.before_characters = before.map(|s| s.chars().count());
            if let Some(content) = after {
                item.characters = Some(content.chars().count());
                item.action = if item.kind == "project" && direct != Some(path) {
                    Action::Index
                } else if before.is_none() {
                    Action::Create
                } else {
                    Action::Update
                };
                // Moving an existing Session between active/completed/stale
                // buckets is a single update, not deletion plus new knowledge.
                if item.kind == "session"
                    && let Some(old) = self.items.iter_mut().find(|i| {
                        i.action == Action::Delete
                            && i.kind == item.kind
                            && i.id == item.id
                            && i.namespace == namespace
                    })
                {
                    item.action = Action::Update;
                    item.previous_bucket = old.parent.take();
                    item.before_characters = old.before_characters;
                    *old = item;
                    return;
                }
            }
        }
        self.push(Some(item));
    }

    fn returned(&mut self, doc: &Value, namespace: &str, action: Action) {
        if doc["project"] == "daily" {
            return;
        }
        let origin = doc["namespace"].as_str().unwrap_or(namespace);
        let item = doc["path"]
            .as_str()
            .and_then(|p| Item::new(origin, p, action))
            .map(|mut item| {
                if action == Action::Content {
                    item.characters = doc["content"].as_str().map(|s| s.chars().count());
                } else if action == Action::Candidate {
                    item.characters = doc["title"]
                        .as_str()
                        .zip(doc["summary"].as_str())
                        .map(|(title, summary)| title.chars().count() + summary.chars().count());
                }
                item
            });
        self.push(item);
    }

    fn route(&mut self, memories: &Value, namespace: &str) {
        self.route_outcome = serde_json::from_value(memories["route_outcome"].clone()).ok();
        self.topic_count = memories["topic_count"].as_u64();
        if let Some(content) = memories["content"].as_array() {
            for doc in content {
                self.returned(doc, namespace, Action::Content);
            }
        } else if let Some(sources) = memories["memory_sources"].as_array() {
            for doc in sources {
                self.returned(doc, namespace, Action::Reference);
            }
        }
        for doc in memories["topic_candidates"]
            .as_array()
            .into_iter()
            .flatten()
        {
            self.returned(doc, namespace, Action::Candidate);
        }
    }

    fn execution(&mut self, response: &Value, namespace: &str) {
        for (field, folder, key) in [
            ("task", "tasks", "task_id"),
            ("latest_attempt", "attempts", "attempt_id"),
            ("attempt", "attempts", "attempt_id"),
            ("context", "contexts", "conversation_id"),
            ("tasks", "tasks", "task_id"),
            ("attempts", "attempts", "attempt_id"),
        ] {
            let Some(data) = response.get(field) else {
                continue;
            };
            let (rows, action) = match data.as_array() {
                Some(rows) => (rows.as_slice(), Action::Summary),
                None => (std::slice::from_ref(data), Action::Content),
            };
            for row in rows {
                if let Some(id) = row[key].as_str()
                    && row["project"] != "daily"
                {
                    self.push(Item::new(
                        namespace,
                        &format!("executions/{folder}/{id}.md"),
                        action,
                    ));
                }
            }
        }
    }

    /// Called only after a successful response. A replay may return original
    /// content but did not perform a write and cannot use today's revision.
    pub(crate) fn complete(
        mut self,
        command: &str,
        namespace: &str,
        response: &Value,
        previous: Option<&str>,
        current: Option<&str>,
    ) -> Self {
        let replay = response["idempotent"] == true;
        match command {
            "route" => self.route(response, namespace),
            "start" => {
                self.route(&response["memories"], namespace);
                for key in ["session", "workstream"] {
                    self.returned(&response["handoff"][key], namespace, Action::Content);
                }
                if !replay {
                    self.session_action =
                        serde_json::from_value(response["session_action"].clone()).ok();
                }
            }
            "finish" if !replay => self.memory_updates = response["memory_updates"].as_u64(),
            "get" => self.returned(response, namespace, Action::Content),
            "list" => {
                for doc in response["documents"].as_array().into_iter().flatten() {
                    self.returned(doc, namespace, Action::Summary);
                }
            }
            "admin-document-put" if !replay => {
                for change in response["changes"].as_array().into_iter().flatten() {
                    if let Some(path) = change["path"].as_str() {
                        self.change(
                            namespace,
                            path,
                            change["before"].as_str(),
                            change["after"].as_str(),
                            response["path"].as_str(),
                        );
                    }
                }
            }
            cmd if cmd.starts_with("execution-")
                || cmd.starts_with("attempt-")
                || cmd.starts_with("context-") =>
            {
                self.execution(response, namespace)
            }
            _ => {}
        }
        if !replay && let Some(revision) = current.and_then(|s| s.parse().ok()) {
            for item in &mut self.items {
                if item.previewable() {
                    item.preview = true;
                    self.revision = Some(revision);
                    if item.before_characters.is_some() {
                        self.previous_revision = previous.and_then(|s| s.parse().ok());
                    }
                }
            }
        }
        self
    }
}
