use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use zeroize::Zeroizing;

#[cfg(windows)]
use std::slice;
#[cfg(windows)]
use windows::core::PCWSTR;
#[cfg(windows)]
use windows::Win32::Foundation::{LocalFree, HLOCAL};
#[cfg(windows)]
use windows::Win32::Security::Cryptography::{
    CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
};

const DPAPI_ENTROPY: &[u8] = b"gc-wecom-bridge-v1";
const B64_PREFIX: &str = "dpapi:";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeyStoreEntry {
    pub protected_key_b64: String,
    pub key_fingerprint: String,
    pub data_dir: String,
    pub updated_at: u64,
}

#[derive(Debug, Default, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeyStoreFile {
    pub version: u32,
    #[serde(default)]
    pub entries: BTreeMap<String, KeyStoreEntry>,
}

pub fn default_keystore_path() -> PathBuf {
    let home = std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir);
    home.join(".weflow-cli").join("wecom-keys.json")
}

pub fn key_fingerprint(raw_key: &[u8; 16]) -> String {
    let digest = Sha256::digest(raw_key);
    hex::encode(&digest[..4])
}

#[cfg(windows)]
pub fn protect_bytes(plaintext: &[u8]) -> Result<Vec<u8>, String> {
    let input = CRYPT_INTEGER_BLOB {
        cbData: plaintext.len() as u32,
        pbData: plaintext.as_ptr().cast_mut(),
    };
    let entropy = CRYPT_INTEGER_BLOB {
        cbData: DPAPI_ENTROPY.len() as u32,
        pbData: DPAPI_ENTROPY.as_ptr().cast_mut(),
    };
    let mut output = CRYPT_INTEGER_BLOB::default();
    unsafe {
        CryptProtectData(
            &input,
            PCWSTR::null(),
            Some(&entropy),
            None,
            None,
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut output,
        )
        .map_err(|e| format!("CryptProtectData failed: {e}"))?;
        take_blob(output)
    }
}

#[cfg(windows)]
pub fn unprotect_bytes(protected: &[u8]) -> Result<Zeroizing<Vec<u8>>, String> {
    let input = CRYPT_INTEGER_BLOB {
        cbData: protected.len() as u32,
        pbData: protected.as_ptr().cast_mut(),
    };
    let entropy = CRYPT_INTEGER_BLOB {
        cbData: DPAPI_ENTROPY.len() as u32,
        pbData: DPAPI_ENTROPY.as_ptr().cast_mut(),
    };
    let mut output = CRYPT_INTEGER_BLOB::default();
    unsafe {
        CryptUnprotectData(
            &input,
            None,
            Some(&entropy),
            None,
            None,
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut output,
        )
        .map_err(|e| format!("CryptUnprotectData failed: {e}"))?;
        let plain = take_blob(output)?;
        Ok(Zeroizing::new(plain))
    }
}

#[cfg(windows)]
unsafe fn take_blob(blob: CRYPT_INTEGER_BLOB) -> Result<Vec<u8>, String> {
    if blob.pbData.is_null() || blob.cbData == 0 {
        return Err("DPAPI returned empty buffer".into());
    }
    let out = unsafe { slice::from_raw_parts(blob.pbData, blob.cbData as usize) }.to_vec();
    let _ = unsafe { LocalFree(Some(HLOCAL(blob.pbData.cast()))) };
    Ok(out)
}

#[cfg(not(windows))]
pub fn protect_bytes(_plaintext: &[u8]) -> Result<Vec<u8>, String> {
    Err("DPAPI is only supported on Windows".into())
}

#[cfg(not(windows))]
pub fn unprotect_bytes(_protected: &[u8]) -> Result<Zeroizing<Vec<u8>>, String> {
    Err("DPAPI is only supported on Windows".into())
}

pub fn load_keystore(path: &Path) -> KeyStoreFile {
    let Ok(raw) = fs::read_to_string(path) else {
        return KeyStoreFile {
            version: 1,
            entries: BTreeMap::new(),
        };
    };
    serde_json::from_str::<KeyStoreFile>(&raw).unwrap_or(KeyStoreFile {
        version: 1,
        entries: BTreeMap::new(),
    })
}

pub fn save_key(
    path: &Path,
    source_id: &str,
    data_dir: &str,
    raw_key: &[u8; 16],
) -> Result<String, String> {
    let protected = protect_bytes(raw_key)?;
    let encoded = format!("{B64_PREFIX}{}", b64_encode(&protected));
    let fp = key_fingerprint(raw_key);

    let mut store = load_keystore(path);
    store.version = 1;
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    store.entries.insert(
        source_id.to_owned(),
        KeyStoreEntry {
            protected_key_b64: encoded,
            key_fingerprint: fp.clone(),
            data_dir: data_dir.to_owned(),
            updated_at: now,
        },
    );

    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("failed to create {}: {e}", parent.display()))?;
    }
    let json = serde_json::to_string_pretty(&store)
        .map_err(|e| format!("failed to serialize keystore: {e}"))?;
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, json).map_err(|e| format!("failed to write keystore tmp: {e}"))?;
    fs::rename(&tmp, path).map_err(|e| format!("failed to persist keystore: {e}"))?;
    Ok(fp)
}

pub fn load_key(path: &Path, source_id: &str) -> Result<Option<Zeroizing<[u8; 16]>>, String> {
    let store = load_keystore(path);
    let Some(entry) = store.entries.get(source_id) else {
        return Ok(None);
    };
    let Some(payload) = entry.protected_key_b64.strip_prefix(B64_PREFIX) else {
        return Err("unsupported protected key prefix".into());
    };
    let protected = b64_decode(payload)?;
    let plain = unprotect_bytes(&protected)?;
    if plain.len() != 16 {
        return Err("unprotected key has unexpected length".into());
    }
    let mut out = Zeroizing::new([0_u8; 16]);
    out.copy_from_slice(&plain);
    Ok(Some(out))
}

const B64_TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

fn b64_encode(input: &[u8]) -> String {
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0];
        let b1 = if chunk.len() > 1 { chunk[1] } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] } else { 0 };
        out.push(B64_TABLE[(b0 >> 2) as usize] as char);
        out.push(B64_TABLE[(((b0 & 0x03) << 4) | (b1 >> 4)) as usize] as char);
        if chunk.len() > 1 {
            out.push(B64_TABLE[(((b1 & 0x0f) << 2) | (b2 >> 6)) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(B64_TABLE[(b2 & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

fn b64_val(c: u8) -> Option<u8> {
    match c {
        b'A'..=b'Z' => Some(c - b'A'),
        b'a'..=b'z' => Some(c - b'a' + 26),
        b'0'..=b'9' => Some(c - b'0' + 52),
        b'+' => Some(62),
        b'/' => Some(63),
        _ => None,
    }
}

fn b64_decode(input: &str) -> Result<Vec<u8>, String> {
    let bytes: Vec<u8> = input.bytes().filter(|b| !b.is_ascii_whitespace()).collect();
    if bytes.len() % 4 != 0 {
        return Err("invalid base64 length".into());
    }
    let mut out = Vec::with_capacity((bytes.len() / 4) * 3);
    for chunk in bytes.chunks_exact(4) {
        let v0 = b64_val(chunk[0]).ok_or("invalid base64 char")?;
        let v1 = b64_val(chunk[1]).ok_or("invalid base64 char")?;
        out.push((v0 << 2) | (v1 >> 4));
        if chunk[2] != b'=' {
            let v2 = b64_val(chunk[2]).ok_or("invalid base64 char")?;
            out.push((v1 << 4) | (v2 >> 2));
            if chunk[3] != b'=' {
                let v3 = b64_val(chunk[3]).ok_or("invalid base64 char")?;
                out.push((v2 << 6) | v3);
            }
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64_roundtrip() {
        for raw in [&b"hello"[..], &b"a"[..], &b"0123456789abcdef"[..], &b""[..]] {
            let enc = b64_encode(raw);
            let dec = b64_decode(&enc).unwrap();
            assert_eq!(dec, raw);
        }
    }

    #[cfg(windows)]
    #[test]
    fn dpapi_roundtrip_current_user() {
        let secret = [0x42_u8; 16];
        let encrypted = protect_bytes(&secret).unwrap();
        let decrypted = unprotect_bytes(&encrypted).unwrap();
        assert_eq!(&*decrypted, &secret);
    }
}
