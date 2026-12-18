// Read-only memory probe for running Tencent WXWork.exe processes.
// Verifies process identity via session ID + WinVerifyTrust Authenticode +
// publisher CN, then opens with PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ.
// Inspired by MIT-licensed TorbenXiong/wecom-archive crates/source-windows/src/probe.rs.

use crate::wxsqlite::{verify_raw_key, RawKeyTarget};
use serde::Serialize;
use std::collections::HashMap;
use std::ffi::c_void;
use std::mem::size_of;
use std::path::{Path, PathBuf};
use zeroize::{Zeroize, Zeroizing};

#[cfg(windows)]
use windows::core::{PCWSTR, PWSTR};
#[cfg(windows)]
use windows::Win32::Foundation::{CloseHandle, HANDLE, HWND};
#[cfg(windows)]
use windows::Win32::Security::Cryptography::{
    CertGetNameStringW, CERT_CONTEXT, CERT_NAME_SIMPLE_DISPLAY_TYPE,
};
#[cfg(windows)]
use windows::Win32::Security::WinTrust::{
    WTHelperGetProvCertFromChain, WTHelperGetProvSignerFromChain, WTHelperProvDataFromStateData,
    WinVerifyTrust, WINTRUST_ACTION_GENERIC_VERIFY_V2, WINTRUST_DATA, WINTRUST_DATA_0,
    WINTRUST_FILE_INFO, WTD_CACHE_ONLY_URL_RETRIEVAL, WTD_CHOICE_FILE, WTD_REVOKE_NONE,
    WTD_STATEACTION_CLOSE, WTD_STATEACTION_VERIFY, WTD_UI_NONE,
};
#[cfg(windows)]
use windows::Win32::System::Diagnostics::Debug::ReadProcessMemory;
#[cfg(windows)]
use windows::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
};
#[cfg(windows)]
use windows::Win32::System::Memory::{
    VirtualQueryEx, MEM_COMMIT, MEM_PRIVATE, MEMORY_BASIC_INFORMATION, PAGE_GUARD, PAGE_NOACCESS,
};
#[cfg(windows)]
use windows::Win32::System::ProcessStatus::{GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS};
#[cfg(windows)]
use windows::Win32::System::RemoteDesktop::ProcessIdToSessionId;
#[cfg(windows)]
use windows::Win32::System::Threading::{
    GetCurrentProcessId, OpenProcess, QueryFullProcessImageNameW,
    PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_VM_READ,
};

const TRUSTED_PUBLISHER_CN: &str = "Tencent Technology (Shenzhen) Company Limited";
const READ_CHUNK_BYTES: usize = 256 * 1024;
const MAX_SCAN_BYTES: u64 = 1024 * 1024 * 1024;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessSummary {
    pub pid: u32,
    pub working_set_bytes: usize,
    pub trusted: bool,
    pub image_path: String,
}

pub struct ProbeOutcome {
    pub key: Zeroizing<[u8; 16]>,
    pub strategy: &'static str,
    pub processes_scanned: u32,
    pub regions_scanned: u64,
    pub bytes_scanned: u64,
}

#[cfg(windows)]
struct OwnedHandle(HANDLE);

#[cfg(windows)]
impl Drop for OwnedHandle {
    fn drop(&mut self) {
        unsafe {
            let _ = CloseHandle(self.0);
        }
    }
}

#[cfg(windows)]
fn wide_string(slice: &[u16]) -> String {
    let len = slice.iter().position(|u| *u == 0).unwrap_or(slice.len());
    String::from_utf16_lossy(&slice[..len])
}

#[cfg(windows)]
fn process_image_path(pid: u32) -> Option<PathBuf> {
    let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) }.ok()?;
    let handle = OwnedHandle(handle);
    let mut buf = vec![0_u16; 4096];
    let mut len = buf.len() as u32;
    unsafe {
        QueryFullProcessImageNameW(
            handle.0,
            Default::default(),
            PWSTR(buf.as_mut_ptr()),
            &mut len,
        )
    }
    .ok()?;
    buf.truncate(len as usize);
    Some(PathBuf::from(String::from_utf16_lossy(&buf)))
}

#[cfg(windows)]
fn process_working_set(pid: u32) -> usize {
    let Ok(handle) = (unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) }) else {
        return 0;
    };
    let handle = OwnedHandle(handle);
    let mut counters = PROCESS_MEMORY_COUNTERS::default();
    let ok = unsafe {
        GetProcessMemoryInfo(
            handle.0,
            &mut counters,
            size_of::<PROCESS_MEMORY_COUNTERS>() as u32,
        )
    };
    if ok.is_ok() {
        counters.WorkingSetSize
    } else {
        0
    }
}

#[cfg(windows)]
fn verify_wxwork_signature(path: &Path) -> bool {
    let basename_ok = path
        .file_name()
        .and_then(|n| n.to_str())
        .is_some_and(|n| n.eq_ignore_ascii_case("WXWork.exe"));
    if !basename_ok {
        return false;
    }

    let mut wide: Vec<u16> = path.as_os_str().to_string_lossy().encode_utf16().collect();
    wide.push(0);

    let mut file_info = WINTRUST_FILE_INFO {
        cbStruct: size_of::<WINTRUST_FILE_INFO>() as u32,
        pcwszFilePath: PCWSTR(wide.as_ptr()),
        ..Default::default()
    };
    let mut data = WINTRUST_DATA {
        cbStruct: size_of::<WINTRUST_DATA>() as u32,
        dwUIChoice: WTD_UI_NONE,
        fdwRevocationChecks: WTD_REVOKE_NONE,
        dwUnionChoice: WTD_CHOICE_FILE,
        Anonymous: WINTRUST_DATA_0 {
            pFile: &mut file_info,
        },
        dwStateAction: WTD_STATEACTION_VERIFY,
        dwProvFlags: WTD_CACHE_ONLY_URL_RETRIEVAL,
        ..Default::default()
    };
    let mut action = WINTRUST_ACTION_GENERIC_VERIFY_V2;
    let status = unsafe {
        WinVerifyTrust(
            HWND::default(),
            &mut action,
            (&mut data as *mut WINTRUST_DATA).cast::<c_void>(),
        )
    };

    let mut trusted = false;
    if status == 0 {
        unsafe {
            let provider = WTHelperProvDataFromStateData(data.hWVTStateData);
            let signer = if provider.is_null() {
                std::ptr::null_mut()
            } else {
                WTHelperGetProvSignerFromChain(provider, 0, false, 0)
            };
            let prov_cert = if signer.is_null() {
                std::ptr::null_mut()
            } else {
                WTHelperGetProvCertFromChain(signer, 0)
            };
            let cert: *const CERT_CONTEXT = if prov_cert.is_null() {
                std::ptr::null()
            } else {
                (*prov_cert).pCert
            };
            if let Some(cn) = cert_common_name(cert) {
                trusted = cn.eq_ignore_ascii_case(TRUSTED_PUBLISHER_CN);
            }
        }
    }

    data.dwStateAction = WTD_STATEACTION_CLOSE;
    unsafe {
        WinVerifyTrust(
            HWND::default(),
            &mut action,
            (&mut data as *mut WINTRUST_DATA).cast::<c_void>(),
        );
    }
    trusted
}

#[cfg(windows)]
unsafe fn cert_common_name(cert: *const CERT_CONTEXT) -> Option<String> {
    if cert.is_null() {
        return None;
    }
    let size = unsafe { CertGetNameStringW(cert, CERT_NAME_SIMPLE_DISPLAY_TYPE, 0, None, None) };
    if size <= 1 {
        return None;
    }
    let mut buf = vec![0_u16; size as usize];
    let written = unsafe {
        CertGetNameStringW(
            cert,
            CERT_NAME_SIMPLE_DISPLAY_TYPE,
            0,
            None,
            Some(&mut buf),
        )
    };
    if written <= 1 {
        return None;
    }
    buf.truncate(written as usize - 1);
    String::from_utf16(&buf).ok()
}

#[cfg(windows)]
pub fn list_wxwork_processes() -> Result<Vec<ProcessSummary>, String> {
    let mut current_session = 0_u32;
    unsafe { ProcessIdToSessionId(GetCurrentProcessId(), &mut current_session) }
        .map_err(|e| format!("ProcessIdToSessionId failed: {e}"))?;

    let snapshot = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) }
        .map_err(|e| format!("CreateToolhelp32Snapshot failed: {e}"))?;
    let snapshot = OwnedHandle(snapshot);

    let mut entry = PROCESSENTRY32W {
        dwSize: size_of::<PROCESSENTRY32W>() as u32,
        ..Default::default()
    };
    let mut out = Vec::new();
    let mut trust_cache: HashMap<PathBuf, bool> = HashMap::new();

    if unsafe { Process32FirstW(snapshot.0, &mut entry) }.is_err() {
        return Ok(out);
    }
    loop {
        if wide_string(&entry.szExeFile).eq_ignore_ascii_case("WXWork.exe") {
            let mut sess = u32::MAX;
            if unsafe { ProcessIdToSessionId(entry.th32ProcessID, &mut sess) }.is_ok()
                && sess == current_session
            {
                if let Some(path) = process_image_path(entry.th32ProcessID) {
                    let trusted = *trust_cache
                        .entry(path.clone())
                        .or_insert_with(|| verify_wxwork_signature(&path));
                    let working_set_bytes = process_working_set(entry.th32ProcessID);
                    out.push(ProcessSummary {
                        pid: entry.th32ProcessID,
                        working_set_bytes,
                        trusted,
                        image_path: path.to_string_lossy().into_owned(),
                    });
                }
            }
        }
        if unsafe { Process32NextW(snapshot.0, &mut entry) }.is_err() {
            break;
        }
    }

    out.sort_by(|a, b| b.working_set_bytes.cmp(&a.working_set_bytes));
    Ok(out)
}

#[cfg(not(windows))]
pub fn list_wxwork_processes() -> Result<Vec<ProcessSummary>, String> {
    Ok(Vec::new())
}

#[inline]
fn is_readable_writable(protect: u32) -> bool {
    if protect & (PAGE_GUARD.0 | PAGE_NOACCESS.0) != 0 {
        return false;
    }
    matches!(protect & 0xff, 0x04 | 0x08)
}

#[inline]
fn valid_pointer32(val: u64) -> bool {
    (0x1_0000..=0x7fff_ffff).contains(&val) && val % 4 == 0
}

#[inline]
fn valid_pointer64(val: u64) -> bool {
    (0x1_0000..=0x0000_7fff_ffff_ffff).contains(&val) && val % 8 == 0
}

#[inline]
fn valid_legacy_page_size(val: i32) -> bool {
    val == 0 || ((512..=65_536).contains(&val) && (val as u32).is_power_of_two())
}

#[inline]
fn high_entropy_16(slice: &[u8]) -> bool {
    let mut non_ascii = 0_usize;
    let mut bits = [0_u64; 4];
    for &b in slice {
        if !(0x20..=0x7e).contains(&b) {
            non_ascii += 1;
        }
        bits[(b >> 6) as usize] |= 1_u64 << (b & 63);
    }
    if non_ascii < 3 {
        return false;
    }
    let distinct: u32 = bits.iter().map(|w| w.count_ones()).sum();
    distinct >= 11
}

#[cfg(windows)]
fn plausible_rijndael(process: HANDLE, address: u64) -> bool {
    let mut bytes = [0_u8; 32];
    let mut read = 0_usize;
    if unsafe {
        ReadProcessMemory(
            process,
            address as *const c_void,
            bytes.as_mut_ptr().cast(),
            bytes.len(),
            Some(&mut read),
        )
    }
    .is_err()
        || read < bytes.len()
    {
        return false;
    }
    let state = i32::from_le_bytes(bytes[0..4].try_into().unwrap());
    if state == 1 {
        return true;
    }
    let mode = i32::from_le_bytes(bytes[4..8].try_into().unwrap());
    let direction = i32::from_le_bytes(bytes[8..12].try_into().unwrap());
    let rounds = u32::from_le_bytes(bytes[28..32].try_into().unwrap());
    state == 0 && (0..=2).contains(&mode) && matches!(direction, 0 | 1) && matches!(rounds, 10 | 12 | 14)
}

#[cfg(windows)]
fn scan_pass_struct(process: HANDLE, bytes: &[u8], target: &RawKeyTarget) -> Option<[u8; 16]> {
    if bytes.len() < 40 {
        return None;
    }
    for offset in (0..=bytes.len() - 32).step_by(4) {
        let legacy = i32::from_le_bytes(bytes[offset..offset + 4].try_into().unwrap());
        let page_size = i32::from_le_bytes(bytes[offset + 4..offset + 8].try_into().unwrap());
        if !matches!(legacy, 0 | 1) || !valid_legacy_page_size(page_size) {
            continue;
        }
        let key_len = i32::from_le_bytes(bytes[offset + 8..offset + 12].try_into().unwrap());
        if key_len != 16 {
            continue;
        }
        let ptr32 = u32::from_le_bytes(bytes[offset + 28..offset + 32].try_into().unwrap()) as u64;
        let valid32 = valid_pointer32(ptr32) && plausible_rijndael(process, ptr32);
        let valid64 = if offset + 40 <= bytes.len() {
            let ptr64 = u64::from_le_bytes(bytes[offset + 32..offset + 40].try_into().unwrap());
            valid_pointer64(ptr64) && plausible_rijndael(process, ptr64)
        } else {
            false
        };
        if !(valid32 || valid64) {
            continue;
        }
        let direct: [u8; 16] = bytes[offset + 12..offset + 28].try_into().unwrap();
        if direct.iter().any(|&b| b != 0) && verify_raw_key(target, &direct) {
            return Some(direct);
        }
        let start = offset.saturating_sub(256);
        let end = (offset + 256).min(bytes.len().saturating_sub(16));
        for n_off in (start..=end).step_by(8) {
            let cand: [u8; 16] = bytes[n_off..n_off + 16].try_into().unwrap();
            if cand.iter().any(|&b| b != 0) && verify_raw_key(target, &cand) {
                return Some(cand);
            }
        }
    }
    None
}

fn scan_pass_stride(
    bytes: &[u8],
    target: &RawKeyTarget,
    start_offset: usize,
    step: usize,
) -> Option<[u8; 16]> {
    if bytes.len() < 16 + start_offset {
        return None;
    }
    for offset in (start_offset..=bytes.len() - 16).step_by(step) {
        let slice = &bytes[offset..offset + 16];
        if high_entropy_16(slice) {
            let cand: [u8; 16] = slice.try_into().unwrap();
            if verify_raw_key(target, &cand) {
                return Some(cand);
            }
        }
    }
    None
}

#[cfg(windows)]
fn scan_process_with_mode(
    pid: u32,
    target: &RawKeyTarget,
    mode: u8,
    regions_scanned: &mut u64,
    bytes_scanned: &mut u64,
) -> Result<Option<[u8; 16]>, String> {
    let process = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ, false, pid) }
        .map_err(|e| format!("OpenProcess({pid}) failed: {e}"))?;
    let process = OwnedHandle(process);

    let mut address = 0_usize;
    while *bytes_scanned < MAX_SCAN_BYTES {
        let mut info = MEMORY_BASIC_INFORMATION::default();
        let queried = unsafe {
            VirtualQueryEx(
                process.0,
                Some(address as *const c_void),
                &mut info,
                size_of::<MEMORY_BASIC_INFORMATION>(),
            )
        };
        if queried == 0 {
            break;
        }
        let base = info.BaseAddress as usize;
        let next = base.saturating_add(info.RegionSize);
        if next <= address {
            break;
        }
        if info.State == MEM_COMMIT
            && info.Type == MEM_PRIVATE
            && is_readable_writable(info.Protect.0)
        {
            *regions_scanned += 1;
            let mut cursor = base;
            let mut carry = Vec::new();
            while cursor < next && *bytes_scanned < MAX_SCAN_BYTES {
                let requested = READ_CHUNK_BYTES.min(next - cursor);
                let mut buf = vec![0_u8; requested];
                let mut read = 0_usize;
                let ok = unsafe {
                    ReadProcessMemory(
                        process.0,
                        cursor as *const c_void,
                        buf.as_mut_ptr().cast(),
                        requested,
                        Some(&mut read),
                    )
                };
                if ok.is_ok() && read > 0 {
                    buf.truncate(read);
                    *bytes_scanned += read as u64;
                    carry.extend_from_slice(&buf);

                    let found = match mode {
                        0 => scan_pass_struct(process.0, &carry, target)
                            .or_else(|| scan_pass_stride(&carry, target, 0, 8)),
                        _ => scan_pass_stride(&carry, target, 4, 8),
                    };
                    if let Some(key) = found {
                        buf.zeroize();
                        carry.zeroize();
                        return Ok(Some(key));
                    }
                    let keep_from = carry.len().saturating_sub(256);
                    let suffix = carry.split_off(keep_from);
                    carry.zeroize();
                    carry = suffix;
                }
                buf.zeroize();
                cursor = cursor.saturating_add(requested);
            }
            carry.zeroize();
        }
        address = next;
    }
    Ok(None)
}

#[cfg(windows)]
pub fn probe_running_wxwork(target: &RawKeyTarget) -> Result<ProbeOutcome, String> {
    let procs = list_wxwork_processes()?;
    let trusted: Vec<ProcessSummary> = procs.into_iter().filter(|p| p.trusted).collect();
    if trusted.is_empty() {
        return Err("no running trusted WXWork.exe found in current Windows session".into());
    }

    let mut processes_scanned = 0_u32;
    let mut regions_scanned = 0_u64;
    let mut bytes_scanned = 0_u64;

    // Pass A+B: struct detection + 8-byte aligned scan across WXWork processes (largest WS first)
    for proc in &trusted {
        processes_scanned += 1;
        if let Some(key) =
            scan_process_with_mode(proc.pid, target, 0, &mut regions_scanned, &mut bytes_scanned)?
        {
            return Ok(ProbeOutcome {
                key: Zeroizing::new(key),
                strategy: "struct_or_8byte_aligned",
                processes_scanned,
                regions_scanned,
                bytes_scanned,
            });
        }
    }

    // Pass C: odd 4-byte offset fallback if Pass A+B missed
    bytes_scanned = 0;
    for proc in &trusted {
        if let Some(key) =
            scan_process_with_mode(proc.pid, target, 1, &mut regions_scanned, &mut bytes_scanned)?
        {
            return Ok(ProbeOutcome {
                key: Zeroizing::new(key),
                strategy: "4byte_odd_fallback",
                processes_scanned,
                regions_scanned,
                bytes_scanned,
            });
        }
    }

    Err("scanned trusted WXWork.exe processes without finding a matching raw key".into())
}

#[cfg(not(windows))]
pub fn probe_running_wxwork(_target: &RawKeyTarget) -> Result<ProbeOutcome, String> {
    Err("Windows memory probe is only supported on Windows".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::wxsqlite::{derive_page_key, generate_iv};
    use aes::cipher::{generic_array::GenericArray, BlockEncrypt, KeyInit};
    use aes::Aes128;

    #[test]
    fn stride_scanner_finds_embedded_raw_key() {
        let key: [u8; 16] = [
            0x91, 0x12, 0xa4, 0x33, 0xfe, 0x77, 0x80, 0x19, 0x04, 0xc8, 0x5d, 0x62, 0xe1, 0x2a,
            0x7b, 0x09,
        ];
        let mut p1 = vec![0_u8; 4096];
        p1[..16].copy_from_slice(b"SQLite format 3\0");
        p1[16..24].copy_from_slice(&[0x10, 0x00, 0x02, 0x02, 0x00, 0x40, 0x20, 0x20]);

        let page_key = derive_page_key(&key, 1);
        let iv = generate_iv(1);
        let cipher = Aes128::new(GenericArray::from_slice(&page_key));
        let mut block = GenericArray::default();
        for i in 0..16 {
            block[i] = p1[16 + i] ^ iv[i];
        }
        cipher.encrypt_block(&mut block);

        let mut raw_hdr = [0_u8; 32];
        raw_hdr[8..16].copy_from_slice(&block[..8]);
        raw_hdr[16..24].copy_from_slice(&p1[16..24]);
        raw_hdr[24..32].copy_from_slice(&block[8..16]);

        let target = RawKeyTarget::from_page32(&raw_hdr).unwrap();
        let mut mem = vec![0_u8; 256];
        mem[64..80].copy_from_slice(&key);

        assert_eq!(scan_pass_stride(&mem, &target, 0, 8), Some(key));
    }
}
