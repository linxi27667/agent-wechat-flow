use crate::wxsqlite::is_plain_sqlite;
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;
use std::fs;
use std::path::{Component, Path, PathBuf, Prefix};
use std::time::UNIX_EPOCH;

#[cfg(windows)]
use std::ffi::c_void;
#[cfg(windows)]
use windows::Win32::System::Registry::{
    RegGetValueW, HKEY_CURRENT_USER, RRF_RT_REG_DWORD, RRF_RT_REG_EXPAND_SZ, RRF_RT_REG_SZ,
    RRF_SUBKEY_WOW6432KEY, RRF_SUBKEY_WOW6464KEY,
};

const KNOWN_DBS: &[(&str, &str)] = &[
    ("message.db", "message"),
    ("session.db", "session"),
    ("user.db", "user"),
    ("company.db", "company"),
    ("crm.db", "crm"),
    ("kv.db", "kv"),
];

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredDatabase {
    pub kind: String,
    pub path: String,
    pub encrypted: bool,
    pub size_bytes: u64,
    pub mtime_ms: u64,
    pub has_wal: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredAccount {
    pub source_id: String,
    pub account_id: Option<String>,
    pub data_dir: String,
    pub is_backup: bool,
    pub latest_mtime_ms: u64,
    pub message_size_bytes: u64,
    pub databases: Vec<DiscoveredDatabase>,
}

fn modified_ms(path: &Path) -> u64 {
    fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn size_bytes(path: &Path) -> u64 {
    fs::metadata(path).map(|m| m.len()).unwrap_or(0)
}

fn normalize_local_dir(path: &Path) -> Option<PathBuf> {
    let resolved = path.canonicalize().ok()?;
    if !resolved.is_dir() {
        return None;
    }
    let mut components = resolved.components();
    let Component::Prefix(prefix) = components.next()? else {
        return None;
    };
    let drive = match prefix.kind() {
        Prefix::Disk(d) | Prefix::VerbatimDisk(d) => d,
        _ => return None,
    };
    let mut out = PathBuf::from(format!("{}:\\", char::from(drive)));
    for comp in components {
        if let Component::Normal(name) = comp {
            out.push(name);
        }
    }
    Some(out)
}

pub fn source_id_for_dir(dir: &Path) -> String {
    let normalized = dir
        .to_string_lossy()
        .replace('/', "\\")
        .to_ascii_lowercase();
    let digest = Sha256::digest(normalized.as_bytes());
    format!("wecom-{}", hex::encode(&digest[..8]))
}

fn infer_account_id(data_dir: &Path) -> Option<String> {
    let name = data_dir.file_name()?.to_str()?;
    let target = if name.eq_ignore_ascii_case("Data") {
        data_dir.parent()?.file_name()?.to_str()?
    } else {
        name
    };
    if !target.is_empty() && target.bytes().all(|b| b.is_ascii_digit()) {
        Some(target.to_owned())
    } else {
        None
    }
}

fn is_backup_dir(data_dir: &Path) -> bool {
    let named = |p: &Path, expected: &str| {
        p.file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|n| n.eq_ignore_ascii_case(expected))
    };
    named(data_dir, "Data")
        && data_dir
            .ancestors()
            .nth(2)
            .is_some_and(|p| named(p, "Backup"))
}

#[cfg(windows)]
fn read_wxwork_registry_root() -> Option<PathBuf> {
    let subkey: Vec<u16> = "Software\\Tencent\\WXWork\0".encode_utf16().collect();
    let path_name: Vec<u16> = "DataLocationPath\0".encode_utf16().collect();
    let loc_name: Vec<u16> = "DataLocation\0".encode_utf16().collect();

    for view in [RRF_SUBKEY_WOW6464KEY, RRF_SUBKEY_WOW6432KEY] {
        let mut buf = vec![0_u8; 32 * 1024];
        let mut size = buf.len() as u32;
        let status = unsafe {
            RegGetValueW(
                HKEY_CURRENT_USER,
                windows::core::PCWSTR(subkey.as_ptr()),
                windows::core::PCWSTR(path_name.as_ptr()),
                RRF_RT_REG_SZ | RRF_RT_REG_EXPAND_SZ | view,
                None,
                Some(buf.as_mut_ptr().cast::<c_void>()),
                Some(&mut size),
            )
        };
        if status.0 == 0 && (size as usize) >= 2 && (size as usize) <= buf.len() {
            let units: Vec<u16> = buf[..size as usize]
                .chunks_exact(2)
                .map(|c| u16::from_le_bytes([c[0], c[1]]))
                .take_while(|u| *u != 0)
                .collect();
            if let Ok(s) = String::from_utf16(&units) {
                let p = PathBuf::from(s.trim());
                if let Some(norm) = normalize_local_dir(&p) {
                    return Some(norm);
                }
            }
        }

        let mut dword = 0_u32;
        let mut dword_size = 4_u32;
        let status_loc = unsafe {
            RegGetValueW(
                HKEY_CURRENT_USER,
                windows::core::PCWSTR(subkey.as_ptr()),
                windows::core::PCWSTR(loc_name.as_ptr()),
                RRF_RT_REG_DWORD | view,
                None,
                Some((&mut dword as *mut u32).cast::<c_void>()),
                Some(&mut dword_size),
            )
        };
        if status_loc.0 == 0 && dword == 1 {
            if let Some(app_data) = std::env::var_os("APPDATA") {
                let p = PathBuf::from(app_data)
                    .join("Tencent")
                    .join("WXWork")
                    .join("Data");
                if let Some(norm) = normalize_local_dir(&p) {
                    return Some(norm);
                }
            }
        }
    }
    None
}

#[cfg(not(windows))]
fn read_wxwork_registry_root() -> Option<PathBuf> {
    None
}

pub fn default_search_roots() -> Vec<PathBuf> {
    let mut set = BTreeSet::new();
    if let Some(reg) = read_wxwork_registry_root() {
        set.insert(reg);
    }
    if let Some(app_data) = std::env::var_os("APPDATA") {
        let p = PathBuf::from(app_data).join("Tencent").join("WXWork");
        if let Some(norm) = normalize_local_dir(&p) {
            set.insert(norm);
        }
    }
    if let Some(profile) = std::env::var_os("USERPROFILE") {
        let p = PathBuf::from(profile).join("Documents").join("WXWork");
        if let Some(norm) = normalize_local_dir(&p) {
            set.insert(norm);
        }
    }
    set.into_iter().collect()
}

fn collect_data_dirs(dir: &Path, depth: usize, out: &mut BTreeSet<PathBuf>) {
    if depth > 5 {
        return;
    }
    let message_db = dir.join("message.db");
    if message_db.is_file() {
        if let Some(norm) = normalize_local_dir(dir) {
            out.insert(norm);
        }
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if ft.is_symlink() || !ft.is_dir() {
            continue;
        }
        collect_data_dirs(&entry.path(), depth + 1, out);
    }
}

pub fn discover_accounts(explicit_dir: Option<&Path>) -> Result<Vec<DiscoveredAccount>, String> {
    let roots = match explicit_dir {
        Some(dir) => {
            let norm = normalize_local_dir(dir)
                .ok_or_else(|| format!("data directory does not exist: {}", dir.display()))?;
            vec![norm]
        }
        None => default_search_roots(),
    };

    let mut data_dirs = BTreeSet::new();
    for root in roots {
        collect_data_dirs(&root, 0, &mut data_dirs);
    }

    let mut accounts = Vec::new();
    for data_dir in data_dirs {
        let mut dbs = Vec::new();
        let mut latest_mtime_ms = 0_u64;
        let mut message_size_bytes = 0_u64;

        for (filename, kind) in KNOWN_DBS {
            let db_path = data_dir.join(filename);
            if !db_path.is_file() {
                continue;
            }
            let plain = is_plain_sqlite(&db_path).unwrap_or(false);
            let db_size = size_bytes(&db_path);
            let db_mtime = modified_ms(&db_path);
            let wal_path = PathBuf::from(format!("{}-wal", db_path.display()));
            let has_wal = wal_path.is_file();
            let wal_mtime = if has_wal { modified_ms(&wal_path) } else { 0 };
            let effective_mtime = db_mtime.max(wal_mtime);
            if effective_mtime > latest_mtime_ms {
                latest_mtime_ms = effective_mtime;
            }
            if *kind == "message" {
                message_size_bytes = db_size;
            }
            dbs.push(DiscoveredDatabase {
                kind: (*kind).to_owned(),
                path: db_path.to_string_lossy().into_owned(),
                encrypted: !plain,
                size_bytes: db_size,
                mtime_ms: effective_mtime,
                has_wal,
            });
        }

        if dbs.is_empty() {
            continue;
        }
        accounts.push(DiscoveredAccount {
            source_id: source_id_for_dir(&data_dir),
            account_id: infer_account_id(&data_dir),
            data_dir: data_dir.to_string_lossy().into_owned(),
            is_backup: is_backup_dir(&data_dir),
            latest_mtime_ms,
            message_size_bytes,
            databases: dbs,
        });
    }

    accounts.sort_by(|a, b| {
        a.is_backup
            .cmp(&b.is_backup)
            .then_with(|| b.latest_mtime_ms.cmp(&a.latest_mtime_ms))
            .then_with(|| b.message_size_bytes.cmp(&a.message_size_bytes))
            .then_with(|| a.source_id.cmp(&b.source_id))
    });

    Ok(accounts)
}
