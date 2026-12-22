#![cfg(feature = "service")]

use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Request, StatusCode},
};
use harness_server::{
    api,
    auth::{self, Principal},
    document,
    store::Store,
    tenancy::{self, Tenant},
};
use serde_json::{Value, json};
use tower::ServiceExt;

const STATIC: &str = "static-fixture-0000000000000000000000000";
const ADMIN: &str = "admin-fixture-00000000000000000000000000";
const ISSUE: &str = "/admin/api/pairings";
const OVERVIEW: &str = "/admin/api/overview";
const CATALOG: &str = "/v1/namespaces";
fn principals() -> Vec<Principal> {
    vec![Principal {
        agent_id: Some("desktop".into()),
        token: STATIC.into(),
        read_namespaces: vec!["work".into(), "shared".into(), "other".into()],
        write_namespaces: vec!["work".into(), "shared".into(), "other".into()],
    }]
}
fn router(dir: &tempfile::TempDir) -> Router {
    api::router_with_admin(
        Store::open(dir.path()).unwrap(),
        principals(),
        Some(ADMIN.into()),
    )
    .unwrap()
}
fn grants() -> Value {
    json!({"name":"工作笔记本","read_namespaces":["work","shared"],"write_namespaces":["work"],"default_read_namespaces":["work","shared"],"default_write_namespace":"work"})
}
async fn call(
    app: &Router,
    method: &str,
    path: &str,
    bearer: &str,
    body: Value,
    headers: &[(&str, &str)],
) -> (StatusCode, Value) {
    let mut req = Request::builder()
        .uri(path)
        .method(method)
        .header("content-type", "application/json");
    if !bearer.is_empty() {
        req = req.header("authorization", format!("Bearer {bearer}"));
    }
    for (k, v) in headers {
        req = req.header(*k, *v);
    }
    let r = app
        .clone()
        .oneshot(req.body(Body::from(body.to_string())).unwrap())
        .await
        .unwrap();
    let status = r.status();
    if (path.ends_with("/v1/pair") || path == ISSUE) && status.is_success() {
        assert_eq!(r.headers()["cache-control"], "no-store");
        if path.starts_with("/v3/tenant/") {
            assert_eq!(r.headers()["x-harness-tenant"], "first");
        }
    }
    let bytes = to_bytes(r.into_body(), 1024 * 1024).await.unwrap();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}
async fn admin(app: &Router, path: &str, key: &str, body: Value) -> (StatusCode, Value) {
    call(app, "POST", path, ADMIN, body, &[("idempotency-key", key)]).await
}
async fn issue(app: &Router, key: &str) -> Value {
    let (status, body) = admin(app, ISSUE, key, grants()).await;
    assert_eq!(status, 200);
    assert_eq!(body["code"].as_str().unwrap().len(), 64);
    body
}
async fn get(app: &Router, path: &str, bearer: &str) -> Value {
    let (status, body) = call(app, "GET", path, bearer, Value::Null, &[]).await;
    assert_eq!(status, 200);
    body
}
async fn redeem(app: &Router, pending: &Value) -> (StatusCode, Value) {
    call(
        app,
        "POST",
        "/v1/pair",
        "",
        json!({"code":pending["code"]}),
        &[],
    )
    .await
}
async fn revoke(app: &Router, record: &Value, key: &str) -> (StatusCode, Value) {
    admin(
        app,
        &format!("{ISSUE}/{}/revoke", record["id"].as_str().unwrap()),
        key,
        json!({"expected_sha256":record["sha256"]}),
    )
    .await
}
fn device(overview: &Value) -> Value {
    overview["agents"]
        .as_array()
        .unwrap()
        .iter()
        .find(|a| a["device_status"].is_string())
        .unwrap()
        .clone()
}

#[tokio::test]
async fn one_redemption_live_grants_restart_revocation_and_no_secret_receipts() {
    let dir = tempfile::tempdir().unwrap();
    let app = router(&dir);
    let code = issue(&app, "one").await;
    let retry = issue(&app, "one").await;
    assert!(retry["code"] == code["code"] && retry["idempotent"] == true);
    let initial = get(&app, OVERVIEW, ADMIN).await;
    assert_eq!(initial["pairing_enabled"], true);
    assert_eq!(initial["pending_pairings"][0]["sha256"], code["sha256"]);
    assert_eq!(initial["agents"].as_array().unwrap().len(), 1);
    assert!(!initial.to_string().contains(code["code"].as_str().unwrap()));
    let (a, b) = tokio::join!(redeem(&app, &code), redeem(&app, &code));
    let (success, other) = if a.0.is_success() { (a, b) } else { (b, a) };
    assert_eq!(success.0, 200);
    assert_eq!(other.0, 403);
    assert_eq!(admin(&app, ISSUE, "one", grants()).await.0, 409);
    assert_eq!(revoke(&app, &code, "stale").await.0, 409);
    let token = success.1["token"].as_str().unwrap();
    assert!(token.starts_with("hd1_") && token.len() == 68);
    let id = code["id"].as_str().unwrap();
    let catalog = get(&app, CATALOG, token).await;
    assert_eq!(catalog, success.1["catalog"]);
    assert_eq!(catalog["agent_id"], id);
    assert_eq!(
        catalog["default_read_namespaces"],
        json!(["work", "shared"])
    );
    assert_eq!(catalog["namespaces"][1]["write"], false);
    for (k, v) in [
        ("x-harness-agent-id", "desktop"),
        ("x-harness-namespace", "other"),
    ] {
        assert_eq!(
            call(&app, "GET", "/v1/health", token, Value::Null, &[(k, v)])
                .await
                .0,
            403
        );
    }
    assert_eq!(
        call(&app, "GET", OVERVIEW, token, Value::Null, &[]).await.0,
        401
    );
    let payload = json!({"agent":"pi","native_session_id":"device","project":"demo","title":"验证设备","content":true});
    let start = "/v2/scoped/start";
    assert_eq!(
        call(
            &app,
            "POST",
            start,
            token,
            payload.clone(),
            &[
                ("x-harness-namespace", "shared"),
                ("idempotency-key", "start")
            ]
        )
        .await
        .0,
        403
    );
    for replay in [false, true] {
        let (status, body) = call(
            &app,
            "POST",
            start,
            token,
            payload.clone(),
            &[("idempotency-key", "start")],
        )
        .await;
        assert_eq!(status, 200);
        assert_eq!(body["idempotent"], replay);
        assert_eq!(body["identity"]["namespace"], "work");
    }
    let log = get(&app, "/admin/api/calls?outcome=retry", ADMIN).await;
    assert_eq!(log["items"].as_array().unwrap().len(), 1);
    assert_eq!(log["items"][0]["agent_id"], id);
    assert_eq!(log["items"][0]["protocol"], "scoped-v2");
    assert_eq!(log["items"][0]["command"], "start");
    assert!(!log.to_string().contains(token));
    assert!(!log.to_string().contains(code["code"].as_str().unwrap()));
    let overview = get(&app, OVERVIEW, ADMIN).await;
    let active = device(&overview);
    assert!(
        overview["audit"]
            .as_array()
            .unwrap()
            .iter()
            .any(|event| event["action"] == "pair-redeem"
                && event["actor"] == id
                && event["target"] == id)
    );
    assert_eq!(active["device_status"], "active");
    assert_eq!(active["credential_configured"], true);
    assert_eq!(overview["pending_pairings"], json!([]));
    for secret in [token, code["code"].as_str().unwrap(), &document::sha(token)] {
        assert!(!overview.to_string().contains(secret));
    }
    let path = format!("/admin/api/agents/{id}");
    let restricted = json!({"name":"工作笔记本","read_namespaces":["work"],"write_namespaces":["work"],"default_read_namespaces":["work"],"default_write_namespace":"work","expected_sha256":active["sha256"]});
    assert_eq!(
        call(
            &app,
            "PUT",
            &path,
            ADMIN,
            restricted.clone(),
            &[("idempotency-key", "restrict")]
        )
        .await
        .0,
        200
    );
    assert_eq!(revoke(&app, &active, "revoke-old").await.0, 409);
    assert_eq!(
        get(&app, CATALOG, token).await["namespaces"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert_eq!(
        call(
            &app,
            "POST",
            start,
            token,
            payload.clone(),
            &[("idempotency-key", "start")]
        )
        .await
        .0,
        403
    );
    drop(app);
    let app = router(&dir);
    assert_eq!(get(&app, CATALOG, token).await["agent_id"], id);
    let current = device(&get(&app, OVERVIEW, ADMIN).await);
    for replay in [false, true] {
        let (status, body) = revoke(&app, &current, "revoke").await;
        assert_eq!(status, 200);
        assert_eq!(body["revoked"], true);
        assert_eq!(body["idempotent"], replay);
    }
    assert_eq!(
        call(&app, "GET", CATALOG, token, Value::Null, &[]).await.0,
        401
    );
    assert_eq!(
        call(
            &app,
            "POST",
            start,
            token,
            payload,
            &[("idempotency-key", "start")]
        )
        .await
        .0,
        401
    );
    let revoked = device(&get(&app, OVERVIEW, ADMIN).await);
    assert_eq!(revoked["device_status"], "revoked");
    assert_eq!(revoked["read_namespaces"], json!([]));
    assert_eq!(revoked["credential_configured"], false);
    assert_eq!(
        call(
            &app,
            "PUT",
            &path,
            ADMIN,
            restricted,
            &[("idempotency-key", "restore")]
        )
        .await
        .0,
        409
    );
    drop(app);
    let app = router(&dir);
    assert_eq!(
        call(&app, "GET", CATALOG, token, Value::Null, &[]).await.0,
        401
    );
    assert_eq!(get(&app, CATALOG, STATIC).await["agent_id"], "desktop");
    drop(app);
    let store = Store::open(dir.path()).unwrap();
    let contents = json!([store.state.documents, store.state.receipts]).to_string();
    for secret in [token, code["code"].as_str().unwrap(), &document::sha(token)] {
        assert!(!contents.contains(secret));
    }
    let mut collision = principals();
    collision[0].agent_id = Some(id.into());
    assert!(api::router_with_admin(store, collision, Some(ADMIN.into())).is_err());
}

#[tokio::test]
async fn issue_and_cancel_are_admin_only_bound_to_policy_and_never_resurrect_a_code() {
    let dir = tempfile::tempdir().unwrap();
    let app = router(&dir);
    for bad in [STATIC, ""] {
        assert_eq!(
            call(
                &app,
                "POST",
                ISSUE,
                bad,
                grants(),
                &[("idempotency-key", "issue")]
            )
            .await
            .0,
            401
        );
    }
    assert_eq!(call(&app, "POST", ISSUE, ADMIN, grants(), &[]).await.0, 400);
    for (field, value) in [
        ("name", json!(" ")),
        ("name", json!(format!("hd1_{}", "b".repeat(64)))),
        ("agent_id", json!("desktop")),
        ("default_write_namespace", Value::Null),
        ("default_read_namespaces", json!(["shared"])),
        ("read_namespaces", json!(["shared"])),
        ("write_namespaces", json!(["work", "other"])),
    ] {
        let mut malformed = grants();
        malformed[field] = value;
        assert_eq!(admin(&app, ISSUE, "bad", malformed).await.0, 400);
    }
    let first = issue(&app, "issue").await;
    let mut changed = grants();
    changed["name"] = json!("其他");
    assert_eq!(admin(&app, ISSUE, "issue", changed).await.0, 409);
    let static_agent = &get(&app, OVERVIEW, ADMIN).await["agents"][0];
    assert_eq!(revoke(&app, static_agent, "static").await.0, 400);
    let head = std::fs::read(dir.path().join("HEAD")).unwrap();
    assert_eq!(redeem(&app, &json!({"code":"a".repeat(64)})).await.0, 403);
    assert_eq!(
        call(
            &app,
            "POST",
            "/v1/pair",
            STATIC,
            json!({"code":first["code"]}),
            &[]
        )
        .await
        .0,
        403
    );
    assert_eq!(
        call(
            &app,
            "POST",
            "/v1/pair",
            "",
            json!({"code":first["code"],"name":"override"}),
            &[]
        )
        .await
        .0,
        403
    );
    assert_eq!(std::fs::read(dir.path().join("HEAD")).unwrap(), head);
    for replay in [false, true] {
        let (s, r) = revoke(&app, &first, "cancel").await;
        assert_eq!(s, 200);
        assert_eq!(r["idempotent"], replay);
    }
    assert_eq!(redeem(&app, &first).await.0, 403);
    assert_eq!(admin(&app, ISSUE, "issue", grants()).await.0, 409);
    let second = issue(&app, "next").await;
    let overview = get(&app, OVERVIEW, ADMIN).await;
    let work = overview["namespaces"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["id"] == "work")
        .unwrap();
    let archive = json!({"name":"工作","description":"","status":"ARCHIVED","expected_sha256":work["sha256"]});
    assert_eq!(
        call(
            &app,
            "PUT",
            "/admin/api/namespaces/work",
            ADMIN,
            archive,
            &[("idempotency-key", "archive")]
        )
        .await
        .0,
        200
    );
    assert_eq!(redeem(&app, &second).await.0, 409);
    assert_eq!(admin(&app, ISSUE, "archived", grants()).await.0, 409);
    drop(app);
    let app = router(&dir);
    assert_eq!(redeem(&app, &second).await.0, 403);
    assert_eq!(admin(&app, ISSUE, "next", grants()).await.0, 409);
    assert_eq!(
        get(&app, OVERVIEW, ADMIN).await["pending_pairings"],
        json!([])
    );
}

#[tokio::test]
async fn tenant_selection_does_not_transfer_pairing_codes_or_credentials() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap().join("data");
    let tenants = || {
        ["first", "second"]
            .map(|id| Tenant {
                id: id.into(),
                admin_token: format!("{ADMIN}-{id}"),
                admin_login: None,
                secure_cookie: false,
                principals: auth::legacy(vec![format!("{STATIC}-{id}")]),
            })
            .into_iter()
            .collect::<Vec<_>>()
    };
    let app = tenancy::router_with_tenants(&root, tenants()).unwrap();
    let admin = format!("{ADMIN}-first");
    let scope = json!({"name":"笔记本","read_namespaces":["shared"],"write_namespaces":["shared"],"default_read_namespaces":["shared"],"default_write_namespace":"shared"});
    let (status, record) = call(
        &app,
        "POST",
        ISSUE,
        &admin,
        scope,
        &[("x-harness-tenant", "first"), ("idempotency-key", "tenant")],
    )
    .await;
    assert_eq!(status, 200);
    let path = "/v3/tenant/v1/pair";
    let body = json!({"code":record["code"]});
    assert_eq!(call(&app, "POST", path, "", body.clone(), &[]).await.0, 404);
    assert_eq!(
        call(
            &app,
            "POST",
            path,
            "",
            body.clone(),
            &[("x-harness-tenant", "second")]
        )
        .await
        .0,
        403
    );
    let (s, exchange) = call(
        &app,
        "POST",
        path,
        "",
        body,
        &[("x-harness-tenant", "first")],
    )
    .await;
    assert_eq!(s, 200);
    let token = exchange["token"].as_str().unwrap();
    for (tenant, expected) in [("first", 200), ("second", 401)] {
        assert_eq!(
            call(
                &app,
                "GET",
                CATALOG,
                token,
                Value::Null,
                &[("x-harness-tenant", tenant)]
            )
            .await
            .0,
            expected
        );
    }
    let shared_start =
        json!({"agent":"pi","native_session_id":"tenant","project":"demo","title":"Task"});
    let h = [("x-harness-tenant", "first"), ("idempotency-key", "same")];
    let legacy = format!("{STATIC}-first");
    for credential in [legacy.as_str(), token] {
        let (status, body) = call(
            &app,
            "POST",
            "/v3/tenant/v1/start",
            credential,
            shared_start.clone(),
            &h,
        )
        .await;
        assert_eq!(status, 200);
        assert_eq!(body["idempotent"], false);
    }
    drop(app);
    let mut conflict = tenants();
    conflict[1].admin_token = token.into();
    assert!(tenancy::router_with_tenants(&root, conflict).is_err());
}
