#![cfg(feature = "service")]

use axum::{
    Json, Router,
    body::Bytes,
    http::{HeaderMap, Method, StatusCode, Uri},
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};
use std::{
    fs,
    io::Write,
    path::Path,
    process::{Command, Output, Stdio},
    sync::{Arc, Mutex},
};

const DEVICE: &str = "device-4cba0ac4-25c2-4fb8-ad72-460fda8c23bc";
const OLD: &str = "unrelated-static-token";

fn secret() -> String {
    "abcdef01".repeat(8)
}

fn token() -> String {
    format!("hd1_{}", "fedcba98".repeat(8))
}

fn reply() -> Value {
    json!({"token": token(), "catalog": {
        "registry_version": 1, "agent_id": DEVICE, "write_protocols": ["v1","scoped-v2"],
        "default_write_namespace": "work", "default_read_namespaces": ["shared","work"],
        "namespaces": [
            {"id":"shared","read":true,"write":false,"status":"ACTIVE"},
            {"id":"work","read":true,"write":true,"status":"ACTIVE"}
        ]
    }})
}

fn client(home: &Path) -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_harness"));
    command.current_dir(home).stdin(Stdio::null());
    for (key, _) in std::env::vars_os() {
        if key
            .to_string_lossy()
            .to_ascii_uppercase()
            .starts_with("HARNESS_")
        {
            command.env_remove(key);
        }
    }
    for key in ["HOME", "USERPROFILE", "XDG_CONFIG_HOME", "APPDATA"] {
        command.env(key, home);
    }
    command
}

fn no_secrets(bytes: &[u8]) {
    let text = String::from_utf8_lossy(bytes);
    for sensitive in [&secret(), &token(), OLD] {
        assert!(!text.contains(sensitive));
    }
}

fn invoke(command: &mut Command, input: Option<&str>, success: bool) -> Output {
    let output = if let Some(input) = input {
        let mut child = command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        child
            .stdin
            .take()
            .unwrap()
            .write_all(input.as_bytes())
            .unwrap();
        child.wait_with_output().unwrap()
    } else {
        command.output().unwrap()
    };
    no_secrets(&output.stdout);
    no_secrets(&output.stderr);
    assert_eq!(
        output.status.success(),
        success,
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    output
}

fn run(command: &mut Command) -> Value {
    serde_json::from_slice(&invoke(command, None, true).stdout).unwrap()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn issued_code_works_with_local_tenant_router_without_environment_credentials() {
    use harness_server::{
        auth,
        tenancy::{self, Tenant},
    };

    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().canonicalize().unwrap().join("store");
    let admin = uuid::Uuid::new_v4().to_string();
    let app = tenancy::router_with_tenants(
        &root,
        vec![Tenant {
            id: "demo".into(),
            admin_token: admin.clone(),
            admin_login: None,
            secure_cookie: false,
            principals: auth::legacy(vec![uuid::Uuid::new_v4().to_string()]),
        }],
    )
    .unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let issued: Value = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap()
        .post(format!("{origin}/admin/api/pairings"))
        .bearer_auth(admin)
        .header("X-Harness-Tenant", "demo")
        .header("Idempotency-Key", "issue-test")
        .json(
            &json!({"name":"test","read_namespaces":["shared"],"write_namespaces":["shared"],
            "default_read_namespaces":["shared"],"default_write_namespace":"shared"}),
        )
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let secret = issued["code"].as_str().unwrap();
    let code = format!("hp1.{secret}.demo.{origin}");
    let cli = || client(temp.path());
    let output = invoke(cli().arg("pair"), Some(&code), true);
    for bytes in [&output.stdout, &output.stderr] {
        let text = String::from_utf8_lossy(bytes);
        assert!(!text.contains(secret) && !text.contains("hd1_"));
    }
    assert_eq!(run(cli().arg("doctor"))["connection"], "verified");
    assert_eq!(
        run(cli().arg("health"))["identity"]["agent_id"],
        issued["id"]
    );
    assert_eq!(run(cli().arg("namespaces"))["tenant"], "demo");
    server.abort();
}

struct Request {
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
}

struct Mock {
    origin: String,
    requests: Arc<Mutex<Vec<Request>>>,
    response: Arc<Mutex<Option<Response>>>,
}

impl Mock {
    async fn start() -> Self {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let requests = Arc::new(Mutex::new(Vec::new()));
        let response = Arc::new(Mutex::new(None));
        let incoming = requests.clone();
        let outgoing = response.clone();
        let app = Router::new().fallback(
            move |method: Method, uri: Uri, headers: HeaderMap, body: Bytes| {
                incoming.lock().unwrap().push(Request {
                    method,
                    uri,
                    headers,
                    body,
                });
                let result = outgoing
                    .lock()
                    .unwrap()
                    .take()
                    .unwrap_or_else(|| StatusCode::BAD_REQUEST.into_response());
                async move { result }
            },
        );
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        Self {
            origin,
            requests,
            response,
        }
    }

    fn code(&self, tenant: &str) -> String {
        format!("hp1.{}.{tenant}.{}", secret(), self.origin)
    }

    fn respond(&self, status: StatusCode, tenant: Option<&'static str>, body: Value) {
        let mut response = (status, Json(body)).into_response();
        if status.is_redirection() {
            response
                .headers_mut()
                .insert("Location", "/redirected".parse().unwrap());
        }
        if let Some(tenant) = tenant {
            response
                .headers_mut()
                .insert("X-Harness-Tenant", tenant.parse().unwrap());
        }
        response
            .headers_mut()
            .insert("X-Harness-Protocol", "scoped-v2".parse().unwrap());
        *self.response.lock().unwrap() = Some(response);
    }

    fn only_request(&self, method: Method, path: &str) -> Request {
        let mut requests = self.requests.lock().unwrap();
        assert_eq!(requests.len(), 1);
        let request = requests.pop().unwrap();
        assert_eq!(request.method, method);
        assert_eq!(request.uri, path);
        request
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn stdin_pairs_default_config_then_doctor_route_and_scoped_write_use_only_device() {
    let temp = tempfile::tempdir().unwrap();
    let cli = || client(temp.path());
    let mock = Mock::start().await;
    let tenant = Some("team-red");
    mock.respond(StatusCode::OK, tenant, reply());
    let output = invoke(
        cli().env("HARNESS_TOKEN", OLD).arg("pair"),
        Some(&format!("{}\r\n", mock.code("team-red"))),
        true,
    );
    let paired: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(paired["status"], "paired");
    let request = mock.only_request(Method::POST, "/v3/tenant/v1/pair");
    assert_eq!(request.headers["X-Harness-Tenant"], "team-red");
    assert_eq!(request.headers["content-type"], "application/json");
    for name in [
        "Authorization",
        "X-Harness-Agent-Id",
        "X-Harness-Namespace",
        "Idempotency-Key",
    ] {
        assert!(!request.headers.contains_key(name));
    }
    assert_eq!(
        serde_json::from_slice::<Value>(&request.body).unwrap(),
        json!({"code":secret()})
    );
    let dir = temp.path().join("harness-server");
    let config = dir.join("client.json");
    let saved: Value = serde_json::from_slice(&fs::read(&config).unwrap()).unwrap();
    assert_eq!(saved["url"], mock.origin);
    assert_eq!(saved["tenant"], "team-red");
    assert_eq!(saved["agent_id"], DEVICE);
    assert_eq!(saved["namespace"], "work");
    assert_eq!(saved["read_namespaces"], json!(["shared", "work"]));
    assert_eq!(saved["write_protocol"], "scoped-v2");
    let check_headers = |request: Request| {
        assert_eq!(request.headers["X-Harness-Tenant"], "team-red");
        assert_eq!(request.headers["X-Harness-Agent-Id"], DEVICE);
        assert_eq!(
            request.headers["Authorization"],
            format!("Bearer {}", token())
        );
    };
    mock.respond(StatusCode::OK, tenant, reply()["catalog"].clone());
    let doctor = run(cli().arg("doctor"));
    assert_eq!(doctor["connection"], "verified");
    assert_eq!(doctor["token_present"], true);
    assert_eq!(doctor["credential_source"], "device");
    check_headers(mock.only_request(Method::GET, "/v1/namespaces"));
    run(cli().args(["bind", "demo", "."]));
    let result = json!({"identity":{"namespace":"work","agent_id":DEVICE},"read_namespaces":["shared","work"]});
    for (args, path) in [
        (vec!["route", "query"], "/v1/route"),
        (
            vec![
                "start",
                "task",
                "--agent",
                "cli",
                "--native-session-id",
                "123",
            ],
            "/v3/tenant/v2/scoped/start",
        ),
    ] {
        mock.respond(StatusCode::OK, tenant, result.clone());
        run(cli().env("HARNESS_TOKEN", OLD).args(args));
        let request = mock.only_request(Method::POST, path);
        assert_eq!(request.headers["X-Harness-Namespace"], "work");
        assert_eq!(request.headers["X-Harness-Read-Namespaces"], "shared,work");
        check_headers(request);
    }
    let mut backups = 0;
    for entry in fs::read_dir(&dir).unwrap() {
        let path = entry.unwrap().path();
        if path.ends_with("client.json.device") {
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                assert_eq!(
                    fs::metadata(&path).unwrap().permissions().mode() & 0o777,
                    0o600
                );
            }
            #[cfg(windows)]
            no_secrets(&fs::read(path).unwrap());
        } else {
            backups += usize::from(path.extension().is_some_and(|ext| ext == "bak"));
            no_secrets(&fs::read(path).unwrap());
        }
    }
    assert_eq!(backups, 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn argument_pair_binds_single_tenant_and_refuses_overrides_replacement_and_tampering() {
    let temp = tempfile::tempdir().unwrap();
    let config = temp.path().join("custom.json");
    let cli = || {
        let mut command = client(temp.path());
        command
            .arg("--config")
            .arg(&config)
            .env("HARNESS_TOKEN", OLD);
        command
    };
    let mock = Mock::start().await;
    let other = Mock::start().await;
    let code = mock.code("");
    let mut response = reply();
    response["catalog"]["write_protocols"] = json!(["v1"]);
    mock.respond(StatusCode::OK, None, response);
    let result = invoke(
        cli().args(["pair", &code, "--url", &mock.origin]),
        None,
        true,
    );
    assert!(String::from_utf8_lossy(&result.stderr).contains("history"));
    let request = mock.only_request(Method::POST, "/v1/pair");
    assert!(!request.headers.contains_key("Authorization"));
    assert!(!request.headers.contains_key("X-Harness-Tenant"));
    let original = fs::read(&config).unwrap();
    let saved: Value = serde_json::from_slice(&original).unwrap();
    assert_eq!(saved["write_protocol"], "v1");
    let duplicate = invoke(cli().args(["pair", &code]), None, false);
    assert!(String::from_utf8_lossy(&duplicate.stderr).contains("--config"));
    for args in [
        vec!["--url", &other.origin, "health"],
        vec!["--url", &other.origin, "init"],
        vec!["--tenant", "team-blue", "doctor"],
        vec!["--agent-id", "other", "connect"],
        vec!["setup", "--token-env", "HARNESS_TOKEN"],
    ] {
        invoke(cli().args(args), None, false);
    }
    invoke(
        cli().env("HARNESS_URL", &other.origin).arg("doctor"),
        None,
        false,
    );
    invoke(
        cli().env("HARNESS_AGENT_ID", "other").arg("health"),
        None,
        false,
    );
    assert_eq!(fs::read(&config).unwrap(), original);
    for (key, value) in [
        ("url", other.origin.clone()),
        ("agent_id", format!("device-{}", uuid::Uuid::new_v4())),
        ("tenant", "team-blue".into()),
    ] {
        let mut changed = saved.clone();
        changed[key] = json!(value);
        fs::write(&config, changed.to_string()).unwrap();
        invoke(cli().arg("health"), None, false);
    }
    fs::write(&config, original).unwrap();
    mock.respond(StatusCode::UNAUTHORIZED, None, json!({"error":token()}));
    invoke(cli().arg("health"), None, false);
    mock.only_request(Method::GET, "/v1/health");
    let credential = temp.path().join("custom.json.device");
    #[cfg(unix)]
    {
        use std::os::unix::fs::{PermissionsExt, symlink};
        let private = temp.path().join("private");
        fs::rename(&credential, &private).unwrap();
        symlink(&private, &credential).unwrap();
        invoke(cli().arg("health"), None, false);
        fs::remove_file(&credential).unwrap();
        fs::rename(&private, &credential).unwrap();
        fs::hard_link(&credential, &private).unwrap();
        invoke(cli().arg("health"), None, false);
        fs::remove_file(&private).unwrap();
        fs::set_permissions(&credential, fs::Permissions::from_mode(0o644)).unwrap();
        invoke(cli().arg("doctor"), None, false);
    }
    fs::remove_file(credential).unwrap();
    invoke(cli().arg("health"), None, false);
    assert!(mock.requests.lock().unwrap().is_empty());
    assert!(other.requests.lock().unwrap().is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn malformed_codes_conflicts_and_existing_files_fail_before_exchange() {
    let temp = tempfile::tempdir().unwrap();
    let mock = Mock::start().await;
    let config = temp.path().join("client.json");
    let cli = || {
        let mut command = client(temp.path());
        command.arg("--config").arg(&config).arg("pair");
        command
    };
    let code = mock.code("team-red");
    for invalid in [
        code.replace("hp1.", "hp2."),
        code.replace(&secret(), &secret().to_uppercase()),
        code.replace(&secret(), &secret()[..63]),
        code.replace("team-red", "Team"),
        code.replace("127.0.0.1", "user:password@127.0.0.1"),
        code.replace("127.0.0.1", "127.1"),
        format!("{code}/"),
        format!("{code}/path/.."),
        format!("{code}?x=1"),
        format!("{code}#fragment"),
        format!("{code}\n{code}"),
    ] {
        invoke(&mut cli(), Some(&invalid), false);
    }
    for args in [
        vec!["--tenant", "team-blue"],
        vec!["--url", "http://localhost:8080"],
        vec!["--agent-id", "existing"],
        vec!["--namespace", "shared"],
        vec!["--bad-option", &code],
    ] {
        invoke(cli().arg(&code).args(args), None, false);
    }
    assert!(!config.exists());
    #[cfg(unix)]
    {
        use std::os::unix::fs::symlink;
        let link = temp.path().join("linked");
        symlink(temp.path(), &link).unwrap();
        invoke(
            client(temp.path())
                .arg("--config")
                .arg(link.join("client.json"))
                .args(["pair", &code]),
            None,
            false,
        );
        for link in [
            config.clone(),
            temp.path().join("client.json.device"),
            temp.path().join(".client.json.lock"),
        ] {
            symlink(temp.path().join("missing"), &link).unwrap();
            invoke(cli().arg(&code), None, false);
            fs::remove_file(link).unwrap();
        }
    }
    let original = r#"{"token_env":"OLD_TOKEN","agent_id":"existing"}"#;
    fs::write(&config, original).unwrap();
    let output = invoke(cli().arg(&code), None, false);
    assert!(String::from_utf8_lossy(&output.stderr).contains("--config"));
    assert_eq!(fs::read_to_string(&config).unwrap(), original);
    assert!(mock.requests.lock().unwrap().is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn redirect_missing_ack_and_invalid_catalog_never_disclose_or_save_credentials() {
    let temp = tempfile::tempdir().unwrap();
    let mock = Mock::start().await;
    let config = temp.path().join("new.json");
    let attempt = || {
        invoke(
            client(temp.path()).arg("--config").arg(&config).arg("pair"),
            Some(&mock.code("team-red")),
            false,
        );
        mock.only_request(Method::POST, "/v3/tenant/v1/pair");
        assert!(!config.exists());
        assert!(!temp.path().join("new.json.device").exists());
    };
    for (status, tenant) in [
        (StatusCode::TEMPORARY_REDIRECT, Some("team-red")),
        (StatusCode::FORBIDDEN, Some("team-red")),
        (StatusCode::OK, Some("team-blue")),
        (StatusCode::OK, None),
    ] {
        let mut body = reply();
        body["message"] = json!(secret());
        mock.respond(status, tenant, body);
        attempt();
    }
    for (pointer, invalid) in [
        ("/token", json!(format!("hd1_{}", "A".repeat(64)))),
        ("/catalog/agent_id", json!("device-not-a-uuid")),
        ("/catalog/registry_version", json!(2)),
        ("/catalog/write_protocols", json!(["unsupported"])),
        ("/catalog/default_read_namespaces", json!(["shared"])),
        ("/catalog/default_read_namespaces", json!(["work", "work"])),
        (
            "/catalog/default_read_namespaces",
            json!(["work", "unknown"]),
        ),
        ("/catalog/default_write_namespace", json!("shared")),
        ("/catalog/namespaces/1/status", json!("ARCHIVED")),
        ("/catalog/namespaces/1/read", json!(false)),
        ("/catalog/namespaces/1/id", json!("shared")),
        ("/catalog/namespaces/1/write", json!(token())),
    ] {
        let mut body = reply();
        *body.pointer_mut(pointer).unwrap() = invalid;
        mock.respond(StatusCode::OK, Some("team-red"), body);
        attempt();
    }
}
