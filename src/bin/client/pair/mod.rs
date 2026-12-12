use super::{
    Args, Command, Config, Timings, confirm_tenant, http_client, lock_config, private_file,
    save_config, service_origin, tenant_slug,
};
use harness_server::document::{sha, slug};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::BTreeSet,
    fs,
    io::{self, IsTerminal, Read, Write},
    path::{Path, PathBuf},
    time::Duration,
};

#[cfg(windows)]
mod windows;

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
const INVALID_CODE: &str =
    "接入码格式或服务地址无效；请从可信后台「添加设备」复制完整接入码。跨设备请使用 HTTPS。";
const INVALID_REPLY: &str = "配对响应无效。请在后台刷新设备列表，若已配对请先撤销，再重新添加。";
const IN_USE: &str =
    "已有配置或设备凭据，未覆盖。要添加另一身份，请运行 harness --config <新文件路径> pair。";
const BINDING: &str =
    "device credential is bound to its service, tenant and Agent identity; use a separate --config";

fn hex64(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

fn device_id(value: &str) -> bool {
    value.strip_prefix("device-").is_some_and(|id| {
        uuid::Uuid::parse_str(id).is_ok_and(|uuid| !uuid.is_nil() && uuid.to_string() == id)
    })
}

fn input(code: Option<&str>) -> Result<String> {
    if let Some(code) = code {
        eprintln!(
            "Warning: arguments may appear in shell history and process lists; prefer harness pair without arguments."
        );
        return Ok(code.into());
    }
    if io::stdin().is_terminal() {
        return Ok(rpassword::prompt_password("请粘贴接入码（输入不回显）: ")?);
    }
    let mut line = String::new();
    io::stdin().take(4097).read_to_string(&mut line)?;
    if line.ends_with('\n') {
        line.pop();
        if line.ends_with('\r') {
            line.pop();
        }
    }
    Ok(line)
}

struct Code<'a> {
    secret: &'a str,
    tenant: Option<&'a str>,
    origin: &'a str,
    base: reqwest::Url,
}

impl<'a> Code<'a> {
    fn parse(text: &'a str, args: &Args) -> Result<Self> {
        let mut parts = text.splitn(4, '.');
        if text.len() > 4096 || parts.next() != Some("hp1") {
            return Err(INVALID_CODE.into());
        }
        let secret = parts
            .next()
            .filter(|part| hex64(part))
            .ok_or(INVALID_CODE)?;
        let tenant = parts.next().ok_or(INVALID_CODE)?;
        let tenant = (!tenant.is_empty()).then_some(tenant);
        if let Some(value) = tenant {
            tenant_slug(value).map_err(|_| INVALID_CODE)?;
        }
        let origin = parts.next().ok_or(INVALID_CODE)?;
        let base = pairing_origin(origin)?;
        if origin.contains(secret) || tenant.is_some_and(|value| value.contains(secret)) {
            return Err(INVALID_CODE.into());
        }
        if args.url.as_deref().is_some_and(|url| url != origin)
            || args
                .tenant
                .as_deref()
                .is_some_and(|value| Some(value) != tenant)
        {
            return Err(
                "explicit URL or tenant differs from pairing code; check flags and environment"
                    .into(),
            );
        }
        if args.agent_id.is_some()
            || args.namespace.is_some()
            || args.read_namespaces.is_some()
            || args.scope.is_some()
            || args.write_protocol.is_some()
        {
            return Err("pair uses the issued Agent identity, scopes and write protocol; remove overrides from flags and environment".into());
        }
        Ok(Self {
            secret,
            tenant,
            origin,
            base,
        })
    }
}

fn pairing_origin(origin: &str) -> Result<reqwest::Url> {
    let base = service_origin(origin).map_err(|_| INVALID_CODE)?;
    if base.origin().ascii_serialization() != origin
        || base.port() == Some(0)
        || base.domain().is_some_and(|host| {
            host.len() > 253
                || host.split('.').any(|label| {
                    label.is_empty()
                        || label.len() > 63
                        || label.starts_with('-')
                        || label.ends_with('-')
                        || !label
                            .bytes()
                            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
                })
        })
    {
        return Err(INVALID_CODE.into());
    }
    Ok(base)
}

#[derive(Deserialize)]
struct Reply {
    token: String,
    catalog: Catalog,
}

#[derive(Deserialize)]
struct Catalog {
    registry_version: u32,
    agent_id: String,
    namespaces: Vec<Space>,
    default_write_namespace: String,
    default_read_namespaces: Vec<String>,
    write_protocols: Vec<String>,
}

#[derive(Deserialize)]
struct Space {
    id: String,
    read: bool,
    write: bool,
    status: String,
}

impl Catalog {
    fn config(self, code: &Code, token: &str) -> Result<Config> {
        let secret = token
            .strip_prefix("hd1_")
            .filter(|part| hex64(part))
            .ok_or(INVALID_REPLY)?;
        let mut readable = BTreeSet::new();
        let write = &self.default_write_namespace;
        let reads = &self.default_read_namespaces;
        if self.registry_version != 1
            || !device_id(&self.agent_id)
            || self.namespaces.iter().any(|space| {
                slug(&space.id).is_err()
                    || !space.read
                    || !readable.insert(&space.id)
                    || !matches!(space.status.as_str(), "ACTIVE" | "ARCHIVED")
                    || (space.write && space.status != "ACTIVE")
                    || space.id.contains(code.secret)
                    || space.id.contains(secret)
            })
            || !self
                .namespaces
                .iter()
                .any(|space| space.id == *write && space.write)
            || !reads.contains(write)
            || reads.len() > 8
            || reads.iter().collect::<BTreeSet<_>>().len() != reads.len()
            || !reads.iter().all(|id| readable.contains(id))
        {
            return Err(INVALID_REPLY.into());
        }
        let protocol = ["scoped-v2", "v1"]
            .into_iter()
            .find(|protocol| self.write_protocols.iter().any(|value| value == protocol))
            .ok_or(INVALID_REPLY)?;
        Ok(Config {
            url: Some(code.origin.into()),
            tenant: code.tenant.map(str::to_owned),
            agent_id: Some(self.agent_id),
            namespace: Some(self.default_write_namespace),
            read_namespaces: Some(self.default_read_namespaces),
            write_protocol: Some(protocol.into()),
            device_credential: true,
            ..Config::default()
        })
    }
}

async fn exchange(code: &Code<'_>, timing: &Timings) -> Result<Reply> {
    let client = http_client(&code.base, code.tenant, Duration::from_secs(30))?;
    let path = if code.tenant.is_some() {
        "v3/tenant/v1/pair"
    } else {
        "v1/pair"
    };
    let request = client
        .post(code.base.join(path)?)
        .json(&json!({"code":code.secret}));
    timing.request();
    let mut response = request.send().await.map_err(
        |_| "连接失败，配对结果未确认。请先在后台刷新设备列表，若已配对请撤销后重新添加。",
    )?;
    if !response.status().is_success() {
        let hint = match response.status().as_u16() {
            403 => "接入码无效、已使用或已过期，请在后台重新生成。",
            404 => "请检查服务版本、租户和反向代理是否支持设备配对。",
            409 => "空间状态已变更，请在后台检查权限，取消待配对记录后重新添加。",
            _ => "请先刷新后台确认结果，若已配对请撤销后重新添加。",
        };
        return Err(format!("配对失败（HTTP {}）：{hint}", response.status()).into());
    }
    confirm_tenant(&response, code.tenant)?;
    if code.tenant.is_none() && response.headers().contains_key("X-Harness-Tenant") {
        return Err("unexpected tenant in pairing response".into());
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| INVALID_REPLY)? {
        if bytes.len() + chunk.len() > 1024 * 1024 {
            return Err(INVALID_REPLY.into());
        }
        bytes.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&bytes).map_err(|_| INVALID_REPLY.into())
}

pub(super) fn is_link(metadata: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        metadata.file_attributes() & 0x400 != 0
    }
    #[cfg(not(windows))]
    metadata.file_type().is_symlink()
}

fn credential_path(path: &Path) -> Result<PathBuf> {
    for ancestor in path
        .ancestors()
        .filter(|entry| !entry.as_os_str().is_empty())
    {
        #[cfg(target_os = "macos")]
        if matches!(ancestor.to_str(), Some("/var" | "/tmp" | "/etc")) {
            continue;
        }
        match fs::symlink_metadata(ancestor) {
            Ok(meta) if is_link(&meta) => {
                return Err("device config must not use symlinks; choose another --config".into());
            }
            Err(error) if error.kind() != io::ErrorKind::NotFound => return Err(error.into()),
            _ => {}
        }
    }
    let mut name = path.as_os_str().to_owned();
    name.push(".device");
    Ok(PathBuf::from(name))
}

fn unused(path: &Path) -> Result<()> {
    match fs::symlink_metadata(path) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.into()),
        Ok(_) => Err(IN_USE.into()),
    }
}

fn fresh_config(path: &Path) -> Result<PathBuf> {
    let credential = credential_path(path)?;
    unused(path)?;
    unused(&credential)?;
    Ok(credential)
}

fn binding(cfg: &Config, token: &str) -> String {
    sha(&json!([
        "harness-device-v1",
        cfg.url,
        cfg.tenant,
        cfg.agent_id,
        token
    ])
    .to_string())
}

pub(super) async fn run(
    path: &Path,
    args: &Args,
    code: Option<&str>,
    timing: &Timings,
) -> Result<Value> {
    fresh_config(path)?;
    let input = input(code)?;
    let code = Code::parse(&input, args)?;
    let _lock = lock_config(path)?;
    fresh_config(path)?;
    let Reply { token, catalog } = exchange(&code, timing).await?;
    let cfg = catalog.config(&code, &token)?;
    persist(path, &cfg, &token).map_err(|error| {
        format!("服务已配对，但本机保存未确认：{error}。请先用 doctor 核验，若无法连接请在后台撤销该设备后重新添加。")
    })?;
    Ok(
        json!({"status":"paired","config":path,"url":cfg.url,"tenant":cfg.tenant,"agent_id":cfg.agent_id,
        "namespace":cfg.namespace,"read_namespaces":cfg.read_namespaces,"write_protocol":cfg.write_protocol}),
    )
}

fn persist(path: &Path, cfg: &Config, token: &str) -> Result<()> {
    let bytes = format!("{}\n{token}", binding(cfg, token)).into_bytes();
    #[cfg(windows)]
    let bytes = windows::protect(bytes)?;
    let credential = fresh_config(path)?;
    let mut file = private_file(&credential)?;
    let saved = (|| -> Result<()> {
        check_file(&credential, &file)?;
        file.write_all(&bytes)?;
        file.sync_all()?;
        drop(file);
        save_config(path, cfg, true)
    })();
    if let Err(error) = saved {
        if unused(path).is_ok() {
            let _ = fs::remove_file(credential);
        }
        return Err(error);
    }
    Ok(())
}

pub(super) fn check_selection(args: &Args, cfg: &Config) -> Result<()> {
    if cfg.url.is_none()
        || !cfg.agent_id.as_deref().is_some_and(device_id)
        || cfg.token_env.is_some()
        || matches!(
            args.command,
            Command::Setup {
                token_env: Some(_),
                ..
            }
        )
        || args
            .url
            .as_ref()
            .is_some_and(|url| Some(url) != cfg.url.as_ref())
        || args
            .tenant
            .as_ref()
            .is_some_and(|tenant| Some(tenant) != cfg.tenant.as_ref())
        || args
            .agent_id
            .as_ref()
            .is_some_and(|id| Some(id) != cfg.agent_id.as_ref())
    {
        return Err(BINDING.into());
    }
    Ok(())
}

fn check_file(path: &Path, file: &fs::File) -> Result<()> {
    let meta = fs::symlink_metadata(path)?;
    let opened = file.metadata()?;
    if !meta.is_file() || is_link(&meta) || !opened.is_file() || is_link(&opened) {
        return Err("device credential must be a regular file, not a symlink".into());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if opened.dev() != meta.dev()
            || opened.ino() != meta.ino()
            || opened.nlink() != 1
            || opened.mode() & 0o7777 != 0o600
        {
            return Err("device credential must be a private 0600 file without links".into());
        }
    }
    Ok(())
}

pub(super) fn load(path: &Path, cfg: &Config) -> Result<String> {
    let credential = credential_path(path)?;
    let meta = fs::symlink_metadata(&credential)
        .map_err(|_| "paired device credential missing or inaccessible; no environment fallback")?;
    if !meta.is_file() || is_link(&meta) {
        return Err("device credential must be a regular file, not a symlink".into());
    }
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x00200000;
        options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let file = options.open(&credential)?;
    check_file(&credential, &file)?;
    let mut bytes = Vec::new();
    file.take(8193).read_to_end(&mut bytes)?;
    if bytes.len() > 8192 {
        return Err(BINDING.into());
    }
    #[cfg(windows)]
    let bytes = windows::unprotect(bytes)?;
    let text = std::str::from_utf8(&bytes).map_err(|_| BINDING)?;
    let (digest, token) = text.split_once('\n').ok_or(BINDING)?;
    if !token.strip_prefix("hd1_").is_some_and(hex64) || binding(cfg, token) != digest {
        return Err(BINDING.into());
    }
    Ok(token.into())
}

pub(super) fn check_output(value: &Value, token: &str) -> Result<()> {
    fn contains(value: &Value, secret: &str) -> bool {
        match value {
            Value::String(text) => text.contains(secret),
            Value::Array(entries) => entries.iter().any(|entry| contains(entry, secret)),
            Value::Object(entries) => entries
                .iter()
                .any(|(key, entry)| key.contains(secret) || contains(entry, secret)),
            _ => false,
        }
    }
    if contains(value, token.strip_prefix("hd1_").unwrap_or(token)) {
        return Err("response containing device credentials suppressed".into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::pairing_origin;

    #[test]
    fn pairing_requires_the_exact_serialized_origin() {
        for origin in [
            "https://api.example.test:8443",
            "http://localhost",
            "http://127.0.0.2",
            "http://[::1]:8080",
        ] {
            assert!(pairing_origin(origin).is_ok(), "{origin}");
        }
        for origin in [
            "https://example.test/",
            "https://example.test:443",
            "https://Example.test",
            "https://bad..host",
            "https://@example.test",
            "https://example.test/path/..",
            "https://example.test#fragment",
            "https://example.test?key",
            "https://example.test\n",
            "http://localhost.example.test",
            "http://192.0.2.1",
            "http://[::]",
            "file:///tmp",
        ] {
            assert!(pairing_origin(origin).is_err(), "{origin}");
        }
    }
}
