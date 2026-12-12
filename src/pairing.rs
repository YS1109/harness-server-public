//! Tenant-local, single-use enrollment. Only non-secret receipts and policy records
//! are backed up. A pending code cannot be recovered from a Store after restart.
use crate::{
    api::App,
    document::{self, sha},
    error::{Error, Result, conflict, invalid},
    registry::{self, Agent},
    store::Store,
};
use axum::{
    Json,
    extract::{Path, State},
    http::{HeaderMap, header},
    response::{IntoResponse, Response},
};
use chrono::{DateTime, Utc};
use rand_core::{OsRng, RngCore};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    time::{Duration, Instant},
};
use subtle::ConstantTimeEq;
use uuid::Uuid;

const TTL: Duration = Duration::from_secs(600);
const CAPACITY: usize = 64;

fn random_secret() -> Result<String> {
    let mut bytes = [0; 32];
    OsRng
        .try_fill_bytes(&mut bytes)
        .map_err(|_| invalid("无法生成安全凭据"))?;
    Ok(format!(
        "{:x}",
        <sha2::Sha256 as sha2::Digest>::digest(bytes)
    ))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Grants {
    name: String,
    read_namespaces: Vec<String>,
    write_namespaces: Vec<String>,
    default_read_namespaces: Vec<String>,
    default_write_namespace: String,
}
struct Pending {
    agent: Agent,
    expires_at: DateTime<Utc>,
    deadline: Instant,
    code_hash: String,
}
impl Pending {
    fn version(&self) -> String {
        sha(&format!("pending:{}", self.agent.id))
    }
    fn public(&self) -> Value {
        let mut v = json!(self.agent);
        v["sha256"] = json!(self.version());
        v["expires_at"] = json!(self.expires_at);
        v
    }
    fn live(&self) -> bool {
        Instant::now() < self.deadline && Utc::now() < self.expires_at
    }
}

pub(crate) struct Pairings {
    // A random per-process, per-tenant secret lets the exact issue request retry
    // without putting the code in a receipt or retaining it in the pending table.
    seed: String,
    pending: BTreeMap<String, Pending>,
}
impl Pairings {
    pub(crate) fn new() -> Result<Self> {
        Ok(Self {
            seed: random_secret()?,
            pending: BTreeMap::new(),
        })
    }
    fn code(&self, id: &str) -> String {
        sha(&format!("harness-pair-v1:{id}:{}", self.seed))
    }
    fn prune(&mut self) {
        self.pending.retain(|_, p| p.live());
    }
    pub(crate) fn overview(&mut self, app: &App, store: &Store) -> Result<Value> {
        self.prune();
        let mut result = registry::overview(&store.state.documents, &app.principals)?;
        result["pairing_enabled"] = json!(true);
        result["pending_pairings"] = json!(
            self.pending
                .values()
                .map(Pending::public)
                .collect::<Vec<_>>()
        );
        for agent in result["agents"].as_array_mut().into_iter().flatten() {
            if agent["paired"] == true {
                let active = agent["id"]
                    .as_str()
                    .is_some_and(|id| store.device_hashes().contains_key(id));
                agent["device_status"] = json!(if active { "active" } else { "revoked" });
                agent["credential_configured"] = json!(active);
            }
        }
        Ok(result)
    }
    fn issue(&mut self, store: &mut Store, key: &str, body: Value) -> Result<Value> {
        self.prune();
        let grants: Grants = serde_json::from_value(body.clone())
            .map_err(|_| invalid("配对要求设备名和明确的读写授权、默认空间"))?;
        let request = json!({"command":"pair-issue","request":body});
        let agent = Agent {
            schema_version: 1,
            paired: true,
            id: format!("device-{}", Uuid::new_v4()),
            name: grants.name.trim().to_owned(),
            read_namespaces: grants.read_namespaces,
            write_namespaces: grants.write_namespaces,
            default_read_namespaces: grants.default_read_namespaces,
            default_write_namespace: Some(grants.default_write_namespace),
        };
        let receipt = store.transact(key, &request, |state| {
            if self.pending.len() >= CAPACITY {
                return Err(conflict("待配对设备已满，请先取消或等待过期"));
            }
            registry::new_device(&state.documents, &agent)?;
            registry::audit(&mut state.documents, "pair-issue", &agent.id);
            Ok(json!({"id":agent.id}))
        })?;
        let id = receipt["id"]
            .as_str()
            .ok_or_else(|| invalid("接入码回执异常"))?;
        let code = self.code(id);
        if receipt["idempotent"] == false {
            self.pending.insert(
                id.into(),
                Pending {
                    agent,
                    expires_at: Utc::now() + TTL,
                    deadline: Instant::now() + TTL,
                    code_hash: sha(&code),
                },
            );
        }
        let mut result = self
            .pending
            .get(id)
            .ok_or_else(|| conflict("该接入码已失效或已使用，请刷新设备列表"))?
            .public();
        result["idempotent"] = receipt["idempotent"].clone();
        result["code"] = json!(code);
        Ok(result)
    }
    fn revoke(&mut self, store: &mut Store, key: &str, id: &str, expected: &str) -> Result<Value> {
        self.prune();
        let request = json!({"command":"pair-revoke","id":id,"expected_sha256":expected});
        let result = store.transact_with_devices(key, &request, |state, devices| {
            let action = if let Some(pending) = self.pending.get(id) {
                if pending.version() != expected {
                    return Err(conflict("待配对记录已变化，请刷新"));
                }
                "pair-cancel"
            } else {
                registry::revoke_device(&mut state.documents, id, expected)?;
                if devices.remove(id).is_none() {
                    return Err(conflict("该设备已失效，请刷新"));
                }
                "device-revoke"
            };
            registry::audit(&mut state.documents, action, id);
            Ok(json!({"id":id,"revoked":true}))
        });
        // HEAD may already be published even if the final directory sync failed.
        if store
            .state
            .receipts
            .get(key)
            .is_some_and(|r| r.hash == sha(&request.to_string()))
        {
            self.pending.remove(id);
        }
        result
    }
    fn redeem(&mut self, app: &App, code: &str) -> Result<Value> {
        self.prune();
        let digest = sha(code);
        let mut matched = None;
        for p in self.pending.values() {
            if p.code_hash.as_bytes().ct_eq(digest.as_bytes()).unwrap_u8() == 1 {
                matched = Some(p);
            }
        }
        let p = matched.ok_or_else(invalid_code)?;
        let id = p.agent.id.clone();
        let token = format!("hd1_{}", random_secret()?);
        let hash = sha(&token);
        let mut store = app.store.lock().map_err(|_| invalid("存储锁不可用"))?;
        if !p.live() {
            return Err(invalid_code());
        }
        let key = format!("pair-{}", Uuid::new_v4());
        let request = json!({"command":"pair-redeem","id":id});
        let result = store.transact_with_devices(&key, &request, |state, devices| {
            // Revalidate on redemption: an administrator may have archived a space.
            let (path, text) = registry::new_device(&state.documents, &p.agent)?;
            state.documents.insert(path, text);
            devices.insert(id.clone(), hash);
            registry::audit_as(&mut state.documents, &id, "pair-redeem", &id);
            Ok(json!({"id":id}))
        });
        if store.state.receipts.contains_key(&key) {
            self.pending.remove(&id);
        }
        result?;
        let catalog = registry::catalog(&store.state.documents, Some(&id))?;
        Ok(json!({"token":token,"catalog":catalog}))
    }
}

fn invalid_code() -> Error {
    Error::Forbidden("接入码无效、已使用或已过期，请在后台重新生成".into())
}

// Always lock pending before Store. Invalid codes never take the Store lock.
async fn run(
    app: App,
    f: impl FnOnce(&mut Pairings, &App) -> Result<Value> + Send + 'static,
) -> Result<Json<Value>> {
    tokio::task::spawn_blocking(move || {
        let mut pairings = app.pairings.lock().map_err(|_| invalid("配对状态不可用"))?;
        f(&mut pairings, &app).map(Json)
    })
    .await
    .map_err(|_| invalid("配对操作失败"))?
}

pub(crate) async fn issue(
    State(app): State<App>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Result<Json<Value>> {
    let key = crate::admin::mutation_key(&headers)?;
    run(app, move |pairings, app| {
        let mut store = app.store.lock().map_err(|_| invalid("存储锁不可用"))?;
        pairings.issue(&mut store, &key, body)
    })
    .await
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Revoke {
    expected_sha256: String,
}
pub(crate) async fn revoke(
    State(app): State<App>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Json(body): Json<Revoke>,
) -> Result<Json<Value>> {
    document::slug(&id)?;
    let key = crate::admin::mutation_key(&headers)?;
    run(app, move |pairings, app| {
        let mut store = app.store.lock().map_err(|_| invalid("存储锁不可用"))?;
        pairings.revoke(&mut store, &key, &id, &body.expected_sha256)
    })
    .await
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Redeem {
    code: String,
}
pub(crate) async fn redeem(
    State(app): State<App>,
    headers: HeaderMap,
    input: std::result::Result<Json<Redeem>, axum::extract::rejection::JsonRejection>,
) -> Response {
    let response = match input {
        Ok(Json(body))
            if body.code.len() == 64
                && body
                    .code
                    .bytes()
                    .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
                && !headers.contains_key(header::AUTHORIZATION)
                && !headers.contains_key(header::COOKIE) =>
        {
            run(app, move |pairings, app| pairings.redeem(app, &body.code))
                .await
                .into_response()
        }
        _ => invalid_code().into_response(),
    };
    ([(header::CACHE_CONTROL, "no-store")], response).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::auth;

    #[test]
    fn expiry_by_either_clock_frees_capacity_and_never_renews_on_retry() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let mut store = Store::open(dir.path())?;
        registry::initialize(&mut store, &auth::legacy(vec!["x".repeat(32)]), true)?;
        let mut pending = Pairings::new()?;
        let grants = json!({"name":"Laptop", "read_namespaces":["shared"], "write_namespaces":["shared"],
            "default_read_namespaces":["shared"], "default_write_namespace":"shared"});
        let code = pending.issue(&mut store, "first", grants.clone())?;
        let id = code["id"].as_str().unwrap();
        assert!(pending.pending[id].deadline <= Instant::now() + Duration::from_secs(600));
        pending.pending.get_mut(id).unwrap().deadline = Instant::now();
        assert!(pending.issue(&mut store, "first", grants.clone()).is_err());
        assert!(pending.pending.is_empty());
        let next = pending.issue(&mut store, "second", grants.clone())?;
        assert!(next["code"] != code["code"]);
        pending.pending.values_mut().next().unwrap().expires_at = Utc::now();
        assert!(pending.issue(&mut store, "second", grants).is_err());
        assert!(pending.pending.is_empty());
        Ok(())
    }
}
