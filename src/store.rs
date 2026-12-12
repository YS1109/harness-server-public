use crate::{
    document::{Documents, path_kind, sha, slug, validate_all},
    error::{Result, conflict, invalid},
    file_lock::FileLock,
};
use serde::{Deserialize, Deserializer, Serialize, de};
use serde_json::Value;
use std::{
    collections::{BTreeMap, BTreeSet},
    fs::{self, File, OpenOptions},
    io::Write,
    path::{Path, PathBuf},
};
use uuid::Uuid;

#[derive(Clone, Serialize, Deserialize)]
pub struct Receipt {
    pub hash: String,
    pub response: Value,
}
#[derive(Clone, Default)]
pub struct State {
    pub documents: Documents,
    pub receipts: BTreeMap<String, Receipt>,
}
#[derive(Serialize, Deserialize)]
struct Manifest {
    schema_version: u32,
    paths: Vec<String>,
    receipts: BTreeMap<String, Receipt>,
}
pub struct Store {
    pub last_commit_ms: Option<f64>,
    root: PathBuf,
    pub state: State,
    device_hashes: BTreeMap<String, String>,
    pub revision: Option<String>,
    _lock: FileLock,
}

fn plain(path: &Path) -> Result<()> {
    if let Ok(m) = fs::symlink_metadata(path)
        && m.file_type().is_symlink()
    {
        return Err(invalid("存储不接受符号链接"));
    }
    Ok(())
}
fn exclusive_write(path: &Path, bytes: &[u8]) -> Result<()> {
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut f = options.open(path)?;
    f.write_all(bytes)?;
    f.sync_all()?;
    Ok(())
}

fn validate_device_hashes(hashes: &BTreeMap<String, String>) -> Result<()> {
    let mut seen = BTreeSet::new();
    for (agent, hash) in hashes {
        slug(agent)?;
        if hash.len() != 64
            || !hash
                .bytes()
                .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
            || !seen.insert(hash)
        {
            return Err(invalid("设备凭据哈希无效或重复"));
        }
    }
    Ok(())
}

fn read_device_hashes(path: &Path) -> Result<BTreeMap<String, String>> {
    match fs::symlink_metadata(path) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(BTreeMap::new()),
        Err(error) => return Err(error.into()),
        Ok(metadata) if !metadata.is_file() => return Err(invalid("设备凭据必须是普通文件")),
        Ok(_) => {}
    }

    struct UniqueAgents;
    impl<'de> de::Visitor<'de> for UniqueAgents {
        type Value = BTreeMap<String, String>;

        fn expecting(&self, formatter: &mut std::fmt::Formatter) -> std::fmt::Result {
            formatter.write_str("设备凭据映射")
        }

        fn visit_map<Access: de::MapAccess<'de>>(
            self,
            mut map: Access,
        ) -> std::result::Result<Self::Value, Access::Error> {
            let mut hashes = BTreeMap::new();
            while let Some((agent, hash)) = map.next_entry()? {
                if hashes.insert(agent, hash).is_some() {
                    return Err(de::Error::custom("重复设备ID"));
                }
            }
            Ok(hashes)
        }
    }

    let bytes = fs::read(path)?;
    let mut decoder = serde_json::Deserializer::from_slice(&bytes);
    let hashes = decoder
        .deserialize_map(UniqueAgents)
        .and_then(|hashes| decoder.end().map(|_| hashes))
        .map_err(|_| invalid("设备凭据文件损坏"))?;
    validate_device_hashes(&hashes)?;
    Ok(hashes)
}

impl Store {
    pub fn open(root: impl AsRef<Path>) -> Result<Self> {
        let root = root.as_ref();
        plain(root)?;
        fs::create_dir_all(root)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(root, fs::Permissions::from_mode(0o700))?;
        }
        let root = root.canonicalize()?;
        let lock = root.join(".writer.lock");
        plain(&lock)?;
        let f = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(lock)?;
        let lock =
            FileLock::acquire(f).map_err(|_| conflict("数据目录已被另一个服务或导入进程占用"))?;
        plain(&root.join("revisions"))?;
        fs::create_dir_all(root.join("revisions"))?;
        let head = root.join("HEAD");
        plain(&head)?;
        let mut state = State::default();
        let mut device_hashes = BTreeMap::new();
        let mut revision = None;
        if head.exists() {
            let id = fs::read_to_string(head)?;
            Uuid::parse_str(id.trim()).map_err(|_| invalid("存储HEAD损坏"))?;
            let dir = root.join("revisions").join(id.trim());
            plain(&dir)?;
            plain(&dir.join(".meta.json"))?;
            let manifest: Manifest = serde_json::from_slice(&fs::read(dir.join(".meta.json"))?)
                .map_err(|_| invalid("存储清单损坏"))?;
            if manifest.schema_version != 1 {
                return Err(invalid("未知存储版本"));
            }
            for path in manifest.paths {
                path_kind(&path)?;
                let mut part = dir.clone();
                for component in path.split('/') {
                    part.push(component);
                    plain(&part)?;
                }
                if state
                    .documents
                    .insert(path, fs::read_to_string(part)?)
                    .is_some()
                {
                    return Err(invalid("重复存储路径"));
                }
            }
            state.receipts = manifest.receipts;
            validate_all(&state.documents)?;
            device_hashes = read_device_hashes(&dir.join(".devices.json"))?;
            revision = Some(id.trim().to_owned());
        }
        Ok(Self {
            last_commit_ms: None,
            root,
            state,
            device_hashes,
            revision,
            _lock: lock,
        })
    }
    pub fn root(&self) -> &Path {
        &self.root
    }

    pub(crate) fn device_hashes(&self) -> &BTreeMap<String, String> {
        &self.device_hashes
    }

    /// In-memory counts; callers can release the store mutex before scanning disk.
    pub fn usage_snapshot(&self) -> Value {
        serde_json::json!({"documents":self.state.documents.len(),"document_bytes":self.state.documents.values().map(String::len).sum::<usize>(),"receipts":self.state.receipts.len(),"revision":self.revision,"document_limit":4096,"document_bytes_limit":32*1024*1024,"maintenance":"只读统计；未执行GC或删除幂等回执"})
    }
    /// Explicit read-only maintenance report; never runs on the write path.
    pub fn usage(&self) -> Result<Value> {
        let mut result = self.usage_snapshot();
        result
            .as_object_mut()
            .unwrap()
            .extend(Self::disk_usage(&self.root)?.as_object().unwrap().clone());
        Ok(result)
    }
    /// Approximate live disk usage; does not require the business store mutex.
    pub fn disk_usage(root: &Path) -> Result<Value> {
        fn scan(path: &Path) -> std::io::Result<u64> {
            let mut size = 0;
            for entry in fs::read_dir(path)? {
                let e = entry?;
                let kind = e.file_type()?;
                if kind.is_symlink() {
                    continue;
                }
                size += if kind.is_dir() {
                    scan(&e.path())?
                } else {
                    e.metadata()?.len()
                };
            }
            Ok(size)
        }
        let revisions = fs::read_dir(root.join("revisions"))?
            .filter_map(std::result::Result::ok)
            .filter(|e| e.file_type().is_ok_and(|t| t.is_dir()))
            .count();
        Ok(
            serde_json::json!({"revisions":revisions,"disk_bytes":scan(&root.join("revisions"))?,"disk_scope":"全局实时近似值，扫描不占业务锁，可能包含正在写入的修订"}),
        )
    }

    pub fn transact(
        &mut self,
        key: &str,
        request: &Value,
        operation: impl FnOnce(&mut State) -> Result<Value>,
    ) -> Result<Value> {
        self.transact_with_devices(key, request, |state, _| operation(state))
    }

    pub(crate) fn transact_with_devices(
        &mut self,
        key: &str,
        request: &Value,
        operation: impl FnOnce(&mut State, &mut BTreeMap<String, String>) -> Result<Value>,
    ) -> Result<Value> {
        self.last_commit_ms = None;
        if key.is_empty()
            || key.len() > 128
            || !key
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
        {
            return Err(invalid("写请求需要有效Idempotency-Key（1–128字）"));
        }
        let hash = sha(&request.to_string());
        if let Some(receipt) = self.state.receipts.get(key) {
            if receipt.hash != hash {
                return Err(conflict("同一幂等键已用于不同请求"));
            }
            let mut result = receipt.response.clone();
            result["idempotent"] = Value::Bool(true);
            return Ok(result);
        }
        let mut next = self.state.clone();
        let mut devices = self.device_hashes().clone();
        let mut response = operation(&mut next, &mut devices)?;
        if response.get("mode").and_then(Value::as_str) == Some("SKIP") {
            return Ok(response);
        }
        validate_all(&next.documents)?;
        validate_device_hashes(&devices)?;
        response["idempotent"] = Value::Bool(false);
        next.receipts.insert(
            key.to_owned(),
            Receipt {
                hash,
                response: response.clone(),
            },
        );
        let commit_started = std::time::Instant::now();
        let committed = self.commit(next, devices);
        self.last_commit_ms = Some(commit_started.elapsed().as_secs_f64() * 1000.0);
        committed?;
        Ok(response)
    }
    pub fn import(&mut self, documents: Documents) -> Result<()> {
        if self.revision.is_some() || !self.state.documents.is_empty() {
            return Err(conflict("只允许导入空存储；不能覆盖服务端已有数据"));
        }
        validate_all(&documents)?;
        self.commit(
            State {
                documents,
                receipts: BTreeMap::new(),
            },
            BTreeMap::new(),
        )
    }
    fn commit(&mut self, next: State, devices: BTreeMap<String, String>) -> Result<()> {
        let id = Uuid::new_v4().to_string();
        let dir = self.root.join("revisions").join(&id);
        fs::create_dir(&dir)?;
        for (relative, content) in &next.documents {
            path_kind(relative)?;
            let target = dir.join(relative);
            fs::create_dir_all(target.parent().unwrap())?;
            exclusive_write(&target, content.as_bytes())?;
        }
        if !devices.is_empty() {
            exclusive_write(
                &dir.join(".devices.json"),
                &serde_json::to_vec(&devices).map_err(|_| invalid("设备凭据无法序列化"))?,
            )?;
        }
        let manifest = Manifest {
            schema_version: 1,
            paths: next.documents.keys().cloned().collect(),
            receipts: next.receipts.clone(),
        };
        exclusive_write(
            &dir.join(".meta.json"),
            &serde_json::to_vec(&manifest).map_err(|_| invalid("存储清单无法序列化"))?,
        )?;
        #[cfg(unix)]
        {
            sync_dirs(&dir)?;
            // Persist the revision's directory entry before HEAD can reference it.
            File::open(self.root.join("revisions"))?.sync_all()?;
        }
        let tmp = self.root.join(format!(".head-{id}"));
        exclusive_write(&tmp, format!("{id}\n").as_bytes())?;
        fs::rename(tmp, self.root.join("HEAD"))?;
        // After publishing HEAD, retries must see the durable receipt, even if directory fsync reports an error.
        self.state = next;
        self.device_hashes = devices;
        self.revision = Some(id);
        #[cfg(unix)]
        {
            File::open(&self.root)?.sync_all()?;
        }
        Ok(())
    }
}
#[cfg(unix)]
fn sync_dirs(dir: &Path) -> Result<()> {
    for entry in fs::read_dir(dir)? {
        let path = entry?.path();
        if path.is_dir() {
            sync_dirs(&path)?;
        }
    }
    File::open(dir)?.sync_all()?;
    Ok(())
}

pub fn import_directory(source: &Path) -> Result<Documents> {
    fn walk(root: &Path, dir: &Path, docs: &mut Documents) -> Result<()> {
        for entry in fs::read_dir(dir)? {
            let entry = entry?;
            let file_type = entry.file_type()?;
            if file_type.is_symlink() {
                return Err(invalid("导入目录不能包含符号链接"));
            }
            if file_type.is_dir() {
                walk(root, &entry.path(), docs)?;
            } else if file_type.is_file() {
                let path = entry.path();
                let relative = path
                    .strip_prefix(root)
                    .unwrap()
                    .to_string_lossy()
                    .replace('\\', "/");
                if path_kind(&relative).is_ok() {
                    docs.insert(relative, fs::read_to_string(path)?);
                }
            }
        }
        Ok(())
    }
    let mut docs = Documents::new();
    for relative in [
        "namespaces",
        "control",
        "namespaces",
        "memory/project",
        "memory/process",
        "memory/templates",
        "memory/logs",
        "handoffs/sessions",
        "handoffs/workstreams",
    ] {
        let path = source.join(relative);
        if path.exists() {
            plain(&path)?;
            walk(source, &path, &mut docs)?;
        }
    }
    if docs.is_empty() {
        return Err(invalid("来源没有受管Markdown文档"));
    }
    validate_all(&docs)?;
    Ok(docs)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::backup;
    use serde_json::json;
    use std::io::Read;

    const DOC: &str = "memory/templates/demo.md";

    fn pair(store: &mut Store) -> Result<Value> {
        store.transact_with_devices("pair", &json!({"agent":"demo"}), |state, devices| {
            state.documents.insert(DOC.into(), "# Demo".into());
            devices.insert("demo".into(), sha("test-device"));
            Ok(json!({"paired":true}))
        })
    }

    fn revision_dir(store: &Store) -> PathBuf {
        store
            .root()
            .join("revisions")
            .join(store.revision.as_ref().unwrap())
    }

    #[test]
    fn devices_publish_with_head_and_retries_cannot_undo_revocation() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let mut store = Store::open(temp.path())?;
        let head = temp.path().join("HEAD");
        fs::create_dir(&head)?;
        assert!(pair(&mut store).is_err());
        assert!(store.revision.is_none());
        assert!(store.state.documents.is_empty());
        assert!(store.state.receipts.is_empty());
        assert!(store.device_hashes().is_empty());
        fs::remove_dir(head)?;
        assert_eq!(pair(&mut store)?["idempotent"], false);
        let original = revision_dir(&store).join(".devices.json");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(fs::metadata(&original)?.permissions().mode() & 0o777, 0o600);
        }
        store.transact("ordinary", &json!({}), |_| Ok(json!({})))?;
        drop(store);
        let mut store = Store::open(temp.path())?;
        assert_eq!(store.state.documents[DOC], "# Demo");
        assert_eq!(store.device_hashes()["demo"], sha("test-device"));
        let before = store.revision.clone();
        store.transact_with_devices("revoke", &json!({}), |state, devices| {
            state.documents.clear();
            devices.clear();
            Ok(json!({"mode":"SKIP"}))
        })?;
        assert_eq!(store.revision, before);
        assert_eq!(store.device_hashes().len(), 1);
        store.transact_with_devices("revoke", &json!({}), |_, devices| {
            devices.clear();
            Ok(json!({}))
        })?;
        assert!(original.is_file());
        assert!(!revision_dir(&store).join(".devices.json").exists());
        drop(store);
        let mut store = Store::open(temp.path())?;
        let revoked = store.revision.clone();
        assert_eq!(pair(&mut store)?["idempotent"], true);
        assert!(
            store
                .transact("pair", &json!({}), |_| unreachable!())
                .is_err()
        );
        assert_eq!(store.revision, revoked);
        assert!(store.device_hashes().is_empty());
        Ok(())
    }

    #[test]
    fn invalid_devices_never_commit_or_load() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let mut store = Store::open(temp.path())?;
        pair(&mut store)?;
        let before = store.revision.clone();
        let path = revision_dir(&store).join(".devices.json");
        let hash = sha("test-device");
        let invalid_entries = [
            ("../bad", sha("other")),
            ("other", hash.clone()),
            ("other", "a".repeat(63)),
            ("other", "A".repeat(64)),
            ("other", "g".repeat(64)),
        ];
        for &(agent, ref value) in &invalid_entries {
            let result = store.transact_with_devices("bad", &json!({}), |state, devices| {
                state.documents.clear();
                devices.insert(agent.into(), value.clone());
                Ok(json!({}))
            });
            assert!(result.is_err());
            assert_eq!(store.revision, before);
            assert_eq!(store.state.documents[DOC], "# Demo");
            assert_eq!(store.device_hashes().len(), 1);
        }
        drop(store);
        for (agent, value) in invalid_entries {
            fs::write(&path, json!({"demo":hash, (agent):value}).to_string())?;
            assert!(Store::open(temp.path()).is_err());
        }
        for contents in [
            "{",
            "{}{}",
            &format!(r#"{{"demo":"{hash}","demo":"{}"}}"#, sha("other")),
        ] {
            fs::write(&path, contents)?;
            assert!(Store::open(temp.path()).is_err());
        }
        #[cfg(unix)]
        {
            let target = temp.path().join("target");
            fs::remove_file(&path)?;
            std::os::unix::fs::symlink(&target, &path)?;
            assert!(Store::open(temp.path()).is_err());
            fs::write(target, json!({"demo":hash}).to_string())?;
            assert!(Store::open(temp.path()).is_err());
        }
        Ok(())
    }

    #[test]
    fn backup_restore_and_import_exclude_device_authority() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let config = backup::Config {
            schema_version: 1,
            data_dir: temp.path().join("source"),
            output_dir: temp.path().join("backup"),
            oss: None,
        };
        let mut store = Store::open(&config.data_dir)?;
        pair(&mut store)?;
        store.transact("ordinary", &json!({}), |_| Ok(json!({})))?;
        let result = backup::create(&config, true)?;
        let archive = config
            .output_dir
            .join(result["backup"]["archive"].as_str().unwrap());
        let mut bytes = Vec::new();
        flate2::read::GzDecoder::new(File::open(archive)?).read_to_end(&mut bytes)?;
        let contents = String::from_utf8_lossy(&bytes);
        assert!(!contents.contains(".devices.json"));
        assert!(!contents.contains(&sha("test-device")));
        let destination = temp.path().join("restored");
        tar::Archive::new(bytes.as_slice()).unpack(&destination)?;
        let mut restored = Store::open(destination)?;
        assert_eq!(restored.state.documents, store.state.documents);
        assert_eq!(pair(&mut restored)?["idempotent"], true);
        assert!(restored.device_hashes().is_empty());
        let mut imported = Store::open(temp.path().join("imported"))?;
        imported.import(import_directory(&revision_dir(&store))?)?;
        assert_eq!(imported.state.documents, store.state.documents);
        assert!(imported.device_hashes().is_empty());
        assert!(!revision_dir(&imported).join(".devices.json").exists());
        Ok(())
    }
}
