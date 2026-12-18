use crate::discovery::DiscoveredAccount;
use crate::wxsqlite::{decrypt_database_with_wal, DecryptSummary};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const TARGET_DBS: &[(&str, &str)] = &[
    ("message.db", "message"),
    ("session.db", "session"),
    ("user.db", "user"),
    ("company.db", "company"),
    ("crm.db", "crm"),
    ("kv.db", "kv"),
];

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotMeta {
    pub version: u32,
    pub source_id: String,
    pub data_dir: String,
    pub fingerprint: String,
    pub synced_at_ms: u64,
    pub databases: BTreeMap<String, String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncedDbInfo {
    pub kind: String,
    pub plain_path: String,
    pub wal_frames_applied: usize,
    pub pages_decrypted: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncReport {
    pub ok: bool,
    pub action: String,
    pub source_id: String,
    pub account_id: Option<String>,
    pub data_dir: String,
    pub out_dir: String,
    pub fingerprint: String,
    pub databases: BTreeMap<String, String>,
    pub details: Vec<SyncedDbInfo>,
}

pub fn default_snapshot_root() -> PathBuf {
    let base = std::env::var_os("LOCALAPPDATA")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir);
    base.join("agent-wechat-flow").join("wecom-snapshot")
}

#[derive(Debug, PartialEq, Eq)]
struct FileStamp {
    len: u64,
    mtime_ns: u128,
}

fn collect_stamps(data_dir: &Path) -> BTreeMap<PathBuf, FileStamp> {
    let mut out = BTreeMap::new();
    for (filename, _) in TARGET_DBS {
        let base = data_dir.join(filename);
        if !base.is_file() {
            continue;
        }
        for path in [
            base.clone(),
            PathBuf::from(format!("{}-wal", base.display())),
            PathBuf::from(format!("{}-shm", base.display())),
        ] {
            if let Ok(meta) = fs::metadata(&path) {
                let mtime_ns = meta
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                    .map(|d| d.as_nanos())
                    .unwrap_or(0);
                out.insert(
                    path,
                    FileStamp {
                        len: meta.len(),
                        mtime_ns,
                    },
                );
            }
        }
    }
    out
}

pub fn compute_fingerprint(data_dir: &Path) -> String {
    let stamps = collect_stamps(data_dir);
    let mut hasher = Sha256::new();
    for (path, stamp) in stamps {
        let name = path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        hasher.update(name.as_bytes());
        hasher.update(stamp.len.to_le_bytes());
        hasher.update(stamp.mtime_ns.to_le_bytes());
    }
    hex::encode(hasher.finalize())
}

fn copy_consistent_staging(data_dir: &Path, staging_dir: &Path) -> Result<Vec<(String, String, PathBuf)>, String> {
    for attempt in 0..4 {
        let _ = fs::remove_dir_all(staging_dir);
        fs::create_dir_all(staging_dir)
            .map_err(|e| format!("failed to create staging dir: {e}"))?;

        let before = collect_stamps(data_dir);
        let mut copied = Vec::new();
        let mut copy_ok = true;

        for (filename, kind) in TARGET_DBS {
            let src = data_dir.join(filename);
            if !src.is_file() {
                continue;
            }
            let dst = staging_dir.join(filename);
            if fs::copy(&src, &dst).is_err() {
                copy_ok = false;
                break;
            }
            for suffix in ["-wal", "-shm"] {
                let side_src = PathBuf::from(format!("{}{}", src.display(), suffix));
                if side_src.is_file() {
                    let side_dst = staging_dir.join(format!("{filename}{suffix}"));
                    if fs::copy(&side_src, &side_dst).is_err() {
                        copy_ok = false;
                        break;
                    }
                }
            }
            if !copy_ok {
                break;
            }
            copied.push(((*filename).to_owned(), (*kind).to_owned(), dst));
        }

        let after = collect_stamps(data_dir);
        if copy_ok && before == after && !copied.is_empty() {
            return Ok(copied);
        }

        if attempt < 3 {
            thread::sleep(Duration::from_millis(75 * (1_u64 << attempt)));
        }
    }
    Err("source database changed repeatedly during snapshot copy; retry shortly".into())
}

pub fn sync_account_snapshot(
    account: &DiscoveredAccount,
    out_dir: &Path,
    raw_key: &[u8; 16],
) -> Result<SyncReport, String> {
    let data_dir = Path::new(&account.data_dir);
    let fingerprint = compute_fingerprint(data_dir);
    let meta_path = out_dir.join(".snapshot-meta.json");

    if let Ok(raw_meta) = fs::read_to_string(&meta_path) {
        if let Ok(meta) = serde_json::from_str::<SnapshotMeta>(&raw_meta) {
            let msg_ok = meta
                .databases
                .get("message")
                .is_some_and(|p| Path::new(p).is_file());
            if meta.fingerprint == fingerprint && msg_ok {
                return Ok(SyncReport {
                    ok: true,
                    action: "reused".into(),
                    source_id: account.source_id.clone(),
                    account_id: account.account_id.clone(),
                    data_dir: account.data_dir.clone(),
                    out_dir: out_dir.to_string_lossy().into_owned(),
                    fingerprint,
                    databases: meta.databases,
                    details: Vec::new(),
                });
            }
        }
    }

    fs::create_dir_all(out_dir)
        .map_err(|e| format!("failed to create snapshot dir {}: {e}", out_dir.display()))?;
    let staging_dir = out_dir.join(format!(".staging-{}", std::process::id()));
    let copied = copy_consistent_staging(data_dir, &staging_dir)?;

    let mut databases = BTreeMap::new();
    let mut details = Vec::new();
    let decrypt_res = (|| -> Result<(), String> {
        for (filename, kind, staged_path) in &copied {
            let dst_plain = out_dir.join(filename);
            let summary: DecryptSummary =
                decrypt_database_with_wal(staged_path, &dst_plain, raw_key)?;
            databases.insert(kind.clone(), dst_plain.to_string_lossy().into_owned());
            details.push(SyncedDbInfo {
                kind: kind.clone(),
                plain_path: dst_plain.to_string_lossy().into_owned(),
                wal_frames_applied: summary.wal_frames_applied,
                pages_decrypted: summary.pages_decrypted,
            });
        }
        Ok(())
    })();

    let _ = fs::remove_dir_all(&staging_dir);
    decrypt_res?;

    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let meta = SnapshotMeta {
        version: 1,
        source_id: account.source_id.clone(),
        data_dir: account.data_dir.clone(),
        fingerprint: fingerprint.clone(),
        synced_at_ms: now_ms,
        databases: databases.clone(),
    };
    let meta_json = serde_json::to_string_pretty(&meta)
        .map_err(|e| format!("failed to serialize snapshot meta: {e}"))?;
    fs::write(&meta_path, meta_json)
        .map_err(|e| format!("failed to write snapshot meta: {e}"))?;

    Ok(SyncReport {
        ok: true,
        action: "synced".into(),
        source_id: account.source_id.clone(),
        account_id: account.account_id.clone(),
        data_dir: account.data_dir.clone(),
        out_dir: out_dir.to_string_lossy().into_owned(),
        fingerprint,
        databases,
        details,
    })
}
