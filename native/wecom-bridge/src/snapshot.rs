use crate::discovery::DiscoveredAccount;
use crate::wxsqlite::{
    apply_encrypted_wal_path, decrypt_database_with_wal, decrypt_main_database_only,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

// Only decrypt databases actually queried by GcWechatAgent (skip noisy kv.db / crm.db)
const TARGET_DBS: &[(&str, &str)] = &[
    ("message.db", "message"),
    ("session.db", "session"),
    ("user.db", "user"),
    ("company.db", "company"),
];

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbPairStamp {
    pub db_len: u64,
    pub db_mtime_ms: u64,
    pub wal_len: u64,
    pub wal_mtime_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotMeta {
    pub version: u32,
    pub source_id: String,
    pub account_id: Option<String>,
    pub data_dir: String,
    pub fingerprint: String,
    pub synced_at_ms: u64,
    pub message_page_size: usize,
    pub message_plain_input: bool,
    pub db_stamps: BTreeMap<String, DbPairStamp>,
    pub databases: BTreeMap<String, String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActiveSourcePointer {
    pub version: u32,
    pub source_id: String,
    pub account_id: Option<String>,
    pub data_dir: String,
    pub out_dir: String,
    pub updated_at_ms: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncedDbInfo {
    pub kind: String,
    pub plain_path: String,
    pub mode: String,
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

fn file_len_and_mtime_ms(path: &Path) -> Option<(u64, u64)> {
    let meta = fs::metadata(path).ok()?;
    let mtime_ms = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    Some((meta.len(), mtime_ms))
}

pub fn collect_pair_stamps(data_dir: &Path) -> BTreeMap<String, DbPairStamp> {
    let mut out = BTreeMap::new();
    for (filename, kind) in TARGET_DBS {
        let base = data_dir.join(filename);
        let Some((db_len, db_mtime_ms)) = file_len_and_mtime_ms(&base) else {
            continue;
        };
        let wal = PathBuf::from(format!("{}-wal", base.display()));
        let (wal_len, wal_mtime_ms) = file_len_and_mtime_ms(&wal).unwrap_or((0, 0));
        out.insert(
            (*kind).to_owned(),
            DbPairStamp {
                db_len,
                db_mtime_ms,
                wal_len,
                wal_mtime_ms,
            },
        );
    }
    out
}

pub fn fingerprint_from_stamps(stamps: &BTreeMap<String, DbPairStamp>) -> String {
    let mut hasher = Sha256::new();
    for (kind, s) in stamps {
        hasher.update(kind.as_bytes());
        hasher.update(s.db_len.to_le_bytes());
        hasher.update(s.db_mtime_ms.to_le_bytes());
        hasher.update(s.wal_len.to_le_bytes());
        hasher.update(s.wal_mtime_ms.to_le_bytes());
    }
    hex::encode(hasher.finalize())
}

fn copy_consistent_subset(
    data_dir: &Path,
    staging_dir: &Path,
    kinds: &[(&str, &str, bool)], // (filename, kind, wal_only)
) -> Result<Vec<(String, String, bool, PathBuf)>, String> {
    for attempt in 0..4 {
        let _ = fs::remove_dir_all(staging_dir);
        fs::create_dir_all(staging_dir)
            .map_err(|e| format!("failed to create staging dir: {e}"))?;

        let before = collect_pair_stamps(data_dir);
        let mut copied = Vec::new();
        let mut copy_ok = true;

        for (filename, kind, wal_only) in kinds {
            let src = data_dir.join(filename);
            if !src.is_file() {
                continue;
            }
            let staged_base = staging_dir.join(filename);
            if !*wal_only {
                if fs::copy(&src, &staged_base).is_err() {
                    copy_ok = false;
                    break;
                }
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
            copied.push(((*filename).to_owned(), (*kind).to_owned(), *wal_only, staged_base));
        }

        let after = collect_pair_stamps(data_dir);
        if copy_ok && before == after {
            return Ok(copied);
        }

        if attempt < 3 {
            thread::sleep(Duration::from_millis(75 * (1_u64 << attempt)));
        }
    }
    Err("source database changed repeatedly during snapshot copy; retry shortly".into())
}

fn write_active_pointer(account: &DiscoveredAccount, out_dir: &Path, now_ms: u64) {
    let root = default_snapshot_root();
    if !out_dir.starts_with(&root) {
        return;
    }
    if fs::create_dir_all(&root).is_err() {
        return;
    }
    let ptr = ActiveSourcePointer {
        version: 2,
        source_id: account.source_id.clone(),
        account_id: account.account_id.clone(),
        data_dir: account.data_dir.clone(),
        out_dir: out_dir.to_string_lossy().into_owned(),
        updated_at_ms: now_ms,
    };
    if let Ok(json) = serde_json::to_string_pretty(&ptr) {
        let tmp = root.join(".active-source.tmp");
        if fs::write(&tmp, &json).is_ok() {
            let _ = fs::rename(&tmp, root.join("active-source.json"));
        }
    }
}

pub fn sync_account_snapshot(
    account: &DiscoveredAccount,
    out_dir: &Path,
    raw_key: &[u8; 16],
) -> Result<SyncReport, String> {
    let data_dir = Path::new(&account.data_dir);
    let current_stamps = collect_pair_stamps(data_dir);
    let fingerprint = fingerprint_from_stamps(&current_stamps);
    let meta_path = out_dir.join(".snapshot-meta.json");

    let prev_meta = fs::read_to_string(&meta_path)
        .ok()
        .and_then(|s| serde_json::from_str::<SnapshotMeta>(&s).ok())
        .filter(|m| m.version == 2);

    if let Some(ref meta) = prev_meta {
        let all_exist = meta
            .databases
            .values()
            .all(|p| Path::new(p).is_file());
        if meta.fingerprint == fingerprint && meta.databases.contains_key("message") && all_exist {
            let now_ms = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_millis() as u64)
                .unwrap_or(0);
            write_active_pointer(account, out_dir, now_ms);
            return Ok(SyncReport {
                ok: true,
                action: "reused".into(),
                source_id: account.source_id.clone(),
                account_id: account.account_id.clone(),
                data_dir: account.data_dir.clone(),
                out_dir: out_dir.to_string_lossy().into_owned(),
                fingerprint,
                databases: meta.databases.clone(),
                details: Vec::new(),
            });
        }
    }

    fs::create_dir_all(out_dir)
        .map_err(|e| format!("failed to create snapshot dir {}: {e}", out_dir.display()))?;

    let msg_base_path = out_dir.join("message.base.db");
    let mut plan: Vec<(&str, &str, bool)> = Vec::new();
    let mut databases = BTreeMap::new();
    let mut details = Vec::new();

    for (filename, kind) in TARGET_DBS {
        let Some(cur_stamp) = current_stamps.get(*kind) else {
            continue;
        };
        let dst_plain = out_dir.join(filename);
        let prev_stamp = prev_meta.as_ref().and_then(|m| m.db_stamps.get(*kind));

        if prev_stamp == Some(cur_stamp) && dst_plain.is_file() {
            databases.insert((*kind).to_owned(), dst_plain.to_string_lossy().into_owned());
            details.push(SyncedDbInfo {
                kind: (*kind).to_owned(),
                plain_path: dst_plain.to_string_lossy().into_owned(),
                mode: "skipped".into(),
                wal_frames_applied: 0,
                pages_decrypted: 0,
            });
            continue;
        }

        let wal_only = *kind == "message"
            && prev_meta.as_ref().is_some_and(|m| !m.message_plain_input && m.message_page_size > 0)
            && prev_stamp.is_some_and(|p| p.db_len == cur_stamp.db_len && p.db_mtime_ms == cur_stamp.db_mtime_ms)
            && msg_base_path.is_file();
        plan.push((filename, kind, wal_only));
    }

    let mut message_page_size = prev_meta.as_ref().map(|m| m.message_page_size).unwrap_or(4096);
    let mut message_plain_input = prev_meta.as_ref().map(|m| m.message_plain_input).unwrap_or(false);

    if !plan.is_empty() {
        let staging_dir = out_dir.join(format!(".staging-{}", std::process::id()));
        let copied = copy_consistent_subset(data_dir, &staging_dir, &plan)?;
        let res = (|| -> Result<(), String> {
            for (filename, kind, wal_only, staged_path) in &copied {
                let dst_plain = out_dir.join(filename);
                if *kind == "message" {
                    if *wal_only {
                        let wal_src = PathBuf::from(format!("{}-wal", staged_path.display()));
                        fs::copy(&msg_base_path, &dst_plain)
                            .map_err(|e| format!("failed to copy base message db: {e}"))?;
                        let wal_frames =
                            apply_encrypted_wal_path(&wal_src, &dst_plain, raw_key, message_page_size)?;
                        databases.insert(kind.clone(), dst_plain.to_string_lossy().into_owned());
                        details.push(SyncedDbInfo {
                            kind: kind.clone(),
                            plain_path: dst_plain.to_string_lossy().into_owned(),
                            mode: "wal-only".into(),
                            wal_frames_applied: wal_frames,
                            pages_decrypted: 0,
                        });
                    } else {
                        let (plain_in, ps, pages) =
                            decrypt_main_database_only(staged_path, &msg_base_path, raw_key)?;
                        message_page_size = ps;
                        message_plain_input = plain_in;
                        fs::copy(&msg_base_path, &dst_plain)
                            .map_err(|e| format!("failed to copy decrypted message db: {e}"))?;
                        let wal_src = PathBuf::from(format!("{}-wal", staged_path.display()));
                        let wal_frames = if plain_in {
                            0
                        } else {
                            apply_encrypted_wal_path(&wal_src, &dst_plain, raw_key, ps)?
                        };
                        databases.insert(kind.clone(), dst_plain.to_string_lossy().into_owned());
                        details.push(SyncedDbInfo {
                            kind: kind.clone(),
                            plain_path: dst_plain.to_string_lossy().into_owned(),
                            mode: "full".into(),
                            wal_frames_applied: wal_frames,
                            pages_decrypted: pages,
                        });
                    }
                } else {
                    let summary = decrypt_database_with_wal(staged_path, &dst_plain, raw_key)?;
                    databases.insert(kind.clone(), dst_plain.to_string_lossy().into_owned());
                    details.push(SyncedDbInfo {
                        kind: kind.clone(),
                        plain_path: dst_plain.to_string_lossy().into_owned(),
                        mode: "full".into(),
                        wal_frames_applied: summary.wal_frames_applied,
                        pages_decrypted: summary.pages_decrypted,
                    });
                }
            }
            Ok(())
        })();
        let _ = fs::remove_dir_all(&staging_dir);
        res?;
    }

    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let meta = SnapshotMeta {
        version: 2,
        source_id: account.source_id.clone(),
        account_id: account.account_id.clone(),
        data_dir: account.data_dir.clone(),
        fingerprint: fingerprint.clone(),
        synced_at_ms: now_ms,
        message_page_size,
        message_plain_input,
        db_stamps: current_stamps,
        databases: databases.clone(),
    };
    let meta_json = serde_json::to_string_pretty(&meta)
        .map_err(|e| format!("failed to serialize snapshot meta: {e}"))?;
    fs::write(&meta_path, meta_json)
        .map_err(|e| format!("failed to write snapshot meta: {e}"))?;
    write_active_pointer(account, out_dir, now_ms);

    Ok(SyncReport {
        ok: true,
        action: if plan.is_empty() { "reused".into() } else { "synced".into() },
        source_id: account.source_id.clone(),
        account_id: account.account_id.clone(),
        data_dir: account.data_dir.clone(),
        out_dir: out_dir.to_string_lossy().into_owned(),
        fingerprint,
        databases,
        details,
    })
}
