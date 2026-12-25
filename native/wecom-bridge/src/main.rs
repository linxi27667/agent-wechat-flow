mod discovery;
mod dpapi;
mod probe;
mod snapshot;
mod wxsqlite;

use crate::discovery::{discover_accounts, DiscoveredAccount};
use crate::probe::{list_wxwork_processes, probe_running_wxwork};
use crate::snapshot::{default_snapshot_root, sync_account_snapshot};
use crate::wxsqlite::{read_page32, verify_raw_key, RawKeyTarget};
use serde::Serialize;
use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use zeroize::Zeroizing;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ErrorJson {
    ok: bool,
    code: String,
    error: String,
}

fn fail(code: &str, msg: &str) -> ! {
    let payload = ErrorJson {
        ok: false,
        code: code.to_owned(),
        error: msg.to_owned(),
    };
    println!("{}", serde_json::to_string(&payload).unwrap());
    std::process::exit(1);
}

fn parse_flag_value(args: &[String], flag: &str) -> Option<String> {
    args.windows(2)
        .find(|w| w[0] == flag)
        .map(|w| w[1].clone())
}

fn has_flag(args: &[String], flag: &str) -> bool {
    args.iter().any(|a| a == flag)
}

fn select_account(data_dir: Option<&Path>) -> Result<DiscoveredAccount, String> {
    let accounts = discover_accounts(data_dir)?;
    accounts.into_iter().next().ok_or_else(|| {
        "no WXWork account directory containing message.db was found".to_owned()
    })
}

fn validation_target_for_account(account: &DiscoveredAccount) -> Result<Option<RawKeyTarget>, String> {
    let msg_db = Path::new(&account.data_dir).join("message.db");
    let page32 = read_page32(&msg_db)
        .map_err(|e| format!("failed to inspect {}: {e}", msg_db.display()))?;
    if &page32[..16] == b"SQLite format 3\0" {
        return Ok(None);
    }
    let target = RawKeyTarget::from_page32(&page32).ok_or_else(|| {
        format!(
            "database {} is encrypted in an unrecognized format",
            msg_db.display()
        )
    })?;
    Ok(Some(target))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ProbeStats {
    strategy: String,
    processes_scanned: u32,
    regions_scanned: u64,
    bytes_scanned: u64,
}

fn ensure_key(
    account: &DiscoveredAccount,
    force_probe: bool,
    allow_probe: bool,
) -> Result<(Zeroizing<[u8; 16]>, &'static str, String, Option<ProbeStats>), String> {
    let keystore = dpapi::default_keystore_path();
    let Some(target) = validation_target_for_account(account)? else {
        return Ok((Zeroizing::new([0_u8; 16]), "plaintext", "plaintext".into(), None));
    };

    if !force_probe {
        if let Ok(Some(cached)) = dpapi::load_key(&keystore, &account.source_id) {
            if verify_raw_key(&target, &cached) {
                let fp = dpapi::key_fingerprint(&cached);
                return Ok((cached, "reused", fp, None));
            }
        }
    }

    if !allow_probe {
        return Err(
            "KEY_CACHE_REQUIRED: cached DPAPI key missing or invalid and memory probe is disabled (--no-probe / WECOM_NO_MEMORY_PROBE=1)"
                .to_owned(),
        );
    }

    let outcome = probe_running_wxwork(&target)?;
    let fp = dpapi::save_key(&keystore, &account.source_id, &account.data_dir, &outcome.key)?;
    Ok((
        outcome.key,
        "scanned",
        fp,
        Some(ProbeStats {
            strategy: outcome.strategy.to_owned(),
            processes_scanned: outcome.processes_scanned,
            regions_scanned: outcome.regions_scanned,
            bytes_scanned: outcome.bytes_scanned,
        }),
    ))
}

fn cmd_discover(args: &[String]) {
    let data_dir = parse_flag_value(args, "--data-dir").map(PathBuf::from);
    let accounts = match discover_accounts(data_dir.as_deref()) {
        Ok(a) => a,
        Err(e) => fail("DISCOVERY_FAILED", &e),
    };
    let processes = list_wxwork_processes().unwrap_or_default();
    let keystore = dpapi::default_keystore_path();
    let store = dpapi::load_keystore(&keystore);

    let enriched: Vec<serde_json::Value> = accounts
        .into_iter()
        .map(|acc| {
            let entry = store.entries.get(&acc.source_id);
            let has_cached_key = entry.is_some();
            let cached_key_valid = match (
                dpapi::load_key(&keystore, &acc.source_id).ok().flatten(),
                validation_target_for_account(&acc).ok().flatten(),
            ) {
                (Some(k), Some(t)) => verify_raw_key(&t, &k),
                (_, None) => true,
                _ => false,
            };
            serde_json::json!({
                "sourceId": acc.source_id,
                "accountId": acc.account_id,
                "dataDir": acc.data_dir,
                "isBackup": acc.is_backup,
                "latestMtimeMs": acc.latest_mtime_ms,
                "messageSizeBytes": acc.message_size_bytes,
                "hasCachedKey": has_cached_key,
                "cachedKeyValid": cached_key_valid,
                "keyFingerprint": entry.map(|e| e.key_fingerprint.clone()),
                "databases": acc.databases,
            })
        })
        .collect();

    let payload = serde_json::json!({
        "ok": true,
        "keystorePath": keystore.to_string_lossy(),
        "snapshotRoot": default_snapshot_root().to_string_lossy(),
        "accounts": enriched,
        "processes": processes,
    });
    println!("{}", serde_json::to_string(&payload).unwrap());
}

fn cmd_probe(args: &[String]) {
    let data_dir = parse_flag_value(args, "--data-dir").map(PathBuf::from);
    let force = has_flag(args, "--force");
    let no_probe = has_flag(args, "--no-probe")
        || env::var("WECOM_NO_MEMORY_PROBE").is_ok_and(|v| v == "1" || v.eq_ignore_ascii_case("true"));
    let account = match select_account(data_dir.as_deref()) {
        Ok(a) => a,
        Err(e) => fail("DISCOVERY_FAILED", &e),
    };
    let (_key, action, fp, stats) = match ensure_key(&account, force, !no_probe) {
        Ok(res) => res,
        Err(e) => fail("PROBE_FAILED", &e),
    };
    let payload = serde_json::json!({
        "ok": true,
        "action": action,
        "sourceId": account.source_id,
        "accountId": account.account_id,
        "dataDir": account.data_dir,
        "keyFingerprint": fp,
        "strategy": stats.as_ref().map(|s| s.strategy.as_str()),
        "probeStats": stats,
        "keystorePath": dpapi::default_keystore_path().to_string_lossy(),
    });
    println!("{}", serde_json::to_string(&payload).unwrap());
}

fn cmd_sync(args: &[String]) {
    let data_dir = parse_flag_value(args, "--data-dir").map(PathBuf::from);
    let force_probe = has_flag(args, "--probe");
    let no_probe = has_flag(args, "--no-probe")
        || env::var("WECOM_NO_MEMORY_PROBE").is_ok_and(|v| v == "1" || v.eq_ignore_ascii_case("true"));
    let account = match select_account(data_dir.as_deref()) {
        Ok(a) => a,
        Err(e) => fail("DISCOVERY_FAILED", &e),
    };
    let out_dir = parse_flag_value(args, "--out-dir")
        .map(PathBuf::from)
        .unwrap_or_else(|| default_snapshot_root().join(&account.source_id));

    let (key, key_action, fp, _strategy) = match ensure_key(&account, force_probe, force_probe || !no_probe) {
        Ok(res) => res,
        Err(e) => fail("KEY_UNAVAILABLE", &e),
    };
    let report = match sync_account_snapshot(&account, &out_dir, &key) {
        Ok(r) => r,
        Err(e) => fail("SYNC_FAILED", &e),
    };
    let payload = serde_json::json!({
        "ok": true,
        "action": report.action,
        "keyAction": key_action,
        "keyFingerprint": fp,
        "sourceId": report.source_id,
        "accountId": report.account_id,
        "dataDir": report.data_dir,
        "outDir": report.out_dir,
        "fingerprint": report.fingerprint,
        "databases": report.databases,
        "details": report.details,
    });
    println!("{}", serde_json::to_string(&payload).unwrap());
}

fn cmd_clean(args: &[String]) {
    let out_dir = parse_flag_value(args, "--out-dir")
        .map(PathBuf::from)
        .unwrap_or_else(default_snapshot_root);
    let existed = out_dir.exists();
    if existed {
        if let Err(e) = fs::remove_dir_all(&out_dir) {
            fail("CLEAN_FAILED", &format!("failed to remove {}: {e}", out_dir.display()));
        }
    }
    let payload = serde_json::json!({
        "ok": true,
        "removed": existed,
        "outDir": out_dir.to_string_lossy(),
    });
    println!("{}", serde_json::to_string(&payload).unwrap());
}

fn main() {
    let args: Vec<String> = env::args().collect();
    match args.get(1).map(String::as_str) {
        Some("discover") => cmd_discover(&args[2..]),
        Some("probe") => cmd_probe(&args[2..]),
        Some("sync") => cmd_sync(&args[2..]),
        Some("clean") => cmd_clean(&args[2..]),
        _ => {
            fail(
                "USAGE",
                "usage: wecom-bridge <discover|probe|sync|clean> [--data-dir <dir>] [--out-dir <dir>] [--force] [--probe] [--no-probe]",
            );
        }
    }
}
