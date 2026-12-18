// wxSQLite3 AES-128-CBC page decryption & WAL replay.
// Derived from MIT-licensed SQLite3MultipleCiphers (utelle) and
// TorbenXiong/wecom-archive verification/WAL helpers.

use aes::cipher::{generic_array::GenericArray, BlockDecrypt, KeyInit};
use aes::Aes128;
use md5::{Digest, Md5};
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::Path;

const SQLITE_HEADER: &[u8; 16] = b"SQLite format 3\0";
const SALT_SUFFIX: &[u8; 4] = b"sAlT";
const MODMULT_A: i64 = 52_774;
const MODMULT_B: i64 = 40_692;
const MODMULT_C: i64 = 3_791;
const MODMULT_M: i64 = 2_147_483_399;

#[derive(Debug, Clone)]
pub struct RawKeyTarget {
    pub fragment: [u8; 8],
    pub cipher_block: [u8; 16],
    pub iv1: [u8; 16],
    pub page_size: usize,
}

#[derive(Debug, Clone, Copy, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DecryptSummary {
    pub plain_input: bool,
    pub page_size: usize,
    pub pages_decrypted: usize,
    pub wal_frames_applied: usize,
}

impl RawKeyTarget {
    pub fn from_page32(page: &[u8]) -> Option<Self> {
        if page.len() < 32 {
            return None;
        }
        let encoded = u16::from_be_bytes([page[16], page[17]]);
        let page_size = if encoded == 1 {
            65_536_usize
        } else {
            usize::from(encoded)
        };
        if !(512..=65_536).contains(&page_size) || !page_size.is_power_of_two() {
            return None;
        }
        if page[21..24] != [0x40, 0x20, 0x20] {
            return None;
        }
        let mut fragment = [0_u8; 8];
        fragment.copy_from_slice(&page[16..24]);
        let mut cipher_block = [0_u8; 16];
        cipher_block[..8].copy_from_slice(&page[8..16]);
        cipher_block[8..16].copy_from_slice(&page[24..32]);
        Some(Self {
            fragment,
            cipher_block,
            iv1: generate_iv(1),
            page_size,
        })
    }
}

pub fn generate_iv(page_number: i32) -> [u8; 16] {
    let mut z = i64::from((page_number as u32).wrapping_add(1) as i32);
    let mut initkey = [0_u8; 16];
    for j in 0..4 {
        let q = z / MODMULT_A;
        z = MODMULT_B * (z - MODMULT_A * q) - MODMULT_C * q;
        if z < 0 {
            z += MODMULT_M;
        }
        let word = (z as u32).to_le_bytes();
        initkey[4 * j..4 * j + 4].copy_from_slice(&word);
    }
    Md5::digest(initkey).into()
}

pub fn derive_page_key(raw_key: &[u8; 16], page_number: u32) -> [u8; 16] {
    let mut nkey = [0_u8; 24];
    nkey[..16].copy_from_slice(raw_key);
    nkey[16..20].copy_from_slice(&page_number.to_le_bytes());
    nkey[20..24].copy_from_slice(SALT_SUFFIX);
    Md5::digest(nkey).into()
}

pub fn verify_raw_key(target: &RawKeyTarget, raw_key: &[u8; 16]) -> bool {
    let page_key = derive_page_key(raw_key, 1);
    let cipher = Aes128::new(GenericArray::from_slice(&page_key));
    let mut block = *GenericArray::from_slice(&target.cipher_block);
    cipher.decrypt_block(&mut block);
    for i in 0..8 {
        if (block[i] ^ target.iv1[i]) != target.fragment[i] {
            return false;
        }
    }
    true
}

fn cbc_decrypt_blocks(page_key: &[u8; 16], iv: &[u8; 16], input: &[u8], output: &mut [u8]) {
    debug_assert_eq!(input.len(), output.len());
    debug_assert!(input.len() % 16 == 0);
    let cipher = Aes128::new(GenericArray::from_slice(page_key));
    let mut prev_iv = *iv;
    for (src_chunk, dst_chunk) in input.chunks_exact(16).zip(output.chunks_exact_mut(16)) {
        let mut block = *GenericArray::from_slice(src_chunk);
        cipher.decrypt_block(&mut block);
        for i in 0..16 {
            dst_chunk[i] = block[i] ^ prev_iv[i];
        }
        prev_iv.copy_from_slice(src_chunk);
    }
}

pub fn decrypt_page(
    input: &[u8],
    page_number: u32,
    raw_key: &[u8; 16],
    output: &mut [u8],
) -> Result<(), String> {
    if page_number < 1 || input.len() < 32 || input.len() != output.len() || input.len() % 16 != 0
    {
        return Err("invalid page buffer or page number".into());
    }
    let page_key = derive_page_key(raw_key, page_number);
    let iv = generate_iv(page_number as i32);

    if page_number == 1 {
        let mut fragment = [0_u8; 8];
        fragment.copy_from_slice(&input[16..24]);
        let mut encrypted = vec![0_u8; input.len() - 16];
        encrypted[..8].copy_from_slice(&input[8..16]);
        encrypted[8..].copy_from_slice(&input[24..]);
        output[..16].copy_from_slice(SQLITE_HEADER);
        cbc_decrypt_blocks(&page_key, &iv, &encrypted, &mut output[16..]);
        if output[16..24] != fragment {
            return Err("wxSQLite3 page-1 key verification failed".into());
        }
        return Ok(());
    }

    cbc_decrypt_blocks(&page_key, &iv, input, output);
    Ok(())
}

pub fn is_plain_sqlite(path: &Path) -> std::io::Result<bool> {
    let mut f = File::open(path)?;
    let mut hdr = [0_u8; 16];
    let n = f.read(&mut hdr)?;
    Ok(n == 16 && &hdr == SQLITE_HEADER)
}

pub fn read_page32(path: &Path) -> std::io::Result<[u8; 32]> {
    let mut f = File::open(path)?;
    let mut buf = [0_u8; 32];
    f.read_exact(&mut buf)?;
    Ok(buf)
}

pub fn decrypt_main_database_only(
    src_db: &Path,
    dst_plain_db: &Path,
    raw_key: &[u8; 16],
) -> Result<(bool, usize, usize), String> {
    let mut input = Vec::new();
    File::open(src_db)
        .and_then(|mut f| f.read_to_end(&mut input))
        .map_err(|e| format!("failed to read {}: {e}", src_db.display()))?;

    if input.len() < 32 {
        return Err(format!("database file {} is too short", src_db.display()));
    }

    if let Some(parent) = dst_plain_db.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("failed to create {}: {e}", parent.display()))?;
    }

    if &input[..16] == SQLITE_HEADER {
        fs::write(dst_plain_db, &input)
            .map_err(|e| format!("failed to write {}: {e}", dst_plain_db.display()))?;
        let encoded = u16::from_be_bytes([input[16], input[17]]);
        let page_size = if encoded == 1 {
            65_536
        } else {
            usize::from(encoded)
        };
        return Ok((true, page_size, 0));
    }

    let target = RawKeyTarget::from_page32(&input[..32])
        .ok_or_else(|| format!("unsupported or corrupt header in {}", src_db.display()))?;
    let page_size = target.page_size;

    if input.len() % page_size != 0 {
        let padded = input.len().div_ceil(page_size) * page_size;
        input.resize(padded, 0);
    }

    let page_count = input.len() / page_size;
    let mut output = vec![0_u8; input.len()];
    for (idx, (src_page, dst_page)) in input
        .chunks_exact(page_size)
        .zip(output.chunks_exact_mut(page_size))
        .enumerate()
    {
        decrypt_page(src_page, (idx + 1) as u32, raw_key, dst_page)?;
    }

    fs::write(dst_plain_db, &output)
        .map_err(|e| format!("failed to write {}: {e}", dst_plain_db.display()))?;

    Ok((false, page_size, page_count))
}

pub fn decrypt_database_with_wal(
    src_db: &Path,
    dst_plain_db: &Path,
    raw_key: &[u8; 16],
) -> Result<DecryptSummary, String> {
    let (plain_input, page_size, pages_decrypted) =
        decrypt_main_database_only(src_db, dst_plain_db, raw_key)?;

    let wal_src = Path::new(&format!("{}-wal", src_db.display())).to_path_buf();
    if plain_input {
        if wal_src.is_file() {
            let wal_dst = Path::new(&format!("{}-wal", dst_plain_db.display())).to_path_buf();
            let _ = fs::copy(&wal_src, &wal_dst);
        }
        return Ok(DecryptSummary {
            plain_input: true,
            page_size,
            pages_decrypted: 0,
            wal_frames_applied: 0,
        });
    }

    let wal_frames_applied = apply_encrypted_wal_path(&wal_src, dst_plain_db, raw_key, page_size)?;
    Ok(DecryptSummary {
        plain_input: false,
        page_size,
        pages_decrypted,
        wal_frames_applied,
    })
}

#[derive(Clone, Copy)]
enum ChecksumEndian {
    Little,
    Big,
}

fn wal_checksum(endian: ChecksumEndian, bytes: &[u8], initial: (u32, u32)) -> (u32, u32) {
    let mut first = initial.0;
    let mut second = initial.1;
    for chunk in bytes.chunks_exact(8) {
        let (left, right) = match endian {
            ChecksumEndian::Little => (
                u32::from_le_bytes(chunk[..4].try_into().unwrap()),
                u32::from_le_bytes(chunk[4..8].try_into().unwrap()),
            ),
            ChecksumEndian::Big => (
                u32::from_be_bytes(chunk[..4].try_into().unwrap()),
                u32::from_be_bytes(chunk[4..8].try_into().unwrap()),
            ),
        };
        first = first.wrapping_add(left).wrapping_add(second);
        second = second.wrapping_add(right).wrapping_add(first);
    }
    (first, second)
}

fn read_be_u32(bytes: &[u8]) -> u32 {
    u32::from_be_bytes(bytes[..4].try_into().unwrap())
}

pub fn apply_encrypted_wal_path(
    wal_path: &Path,
    dst_plain_db: &Path,
    raw_key: &[u8; 16],
    page_size: usize,
) -> Result<usize, String> {
    let wal = match fs::read(&wal_path) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(0),
        Err(e) => return Err(format!("failed to read {}: {e}", wal_path.display())),
    };
    if wal.is_empty() {
        return Ok(0);
    }
    if wal.len() < 32 {
        return Ok(0);
    }
    let magic = read_be_u32(&wal[0..4]);
    if (magic & !1) != 0x377f_0682 || read_be_u32(&wal[8..12]) as usize != page_size {
        return Ok(0);
    }
    let endian = if magic & 1 == 1 {
        ChecksumEndian::Big
    } else {
        ChecksumEndian::Little
    };
    let mut checksum = wal_checksum(endian, &wal[..24], (0, 0));
    if checksum != (read_be_u32(&wal[24..28]), read_be_u32(&wal[28..32])) {
        return Ok(0);
    }

    let salt = &wal[16..24];
    let frame_size = 24_usize.checked_add(page_size).ok_or("WAL frame overflow")?;
    let mut frames: Vec<(u32, Vec<u8>)> = Vec::new();
    let mut committed_frame_count = 0_usize;
    let mut committed_database_pages = 0_u32;
    let mut offset = 32_usize;

    while let Some(end) = offset.checked_add(frame_size) {
        if end > wal.len() {
            break;
        }
        let frame = &wal[offset..end];
        if &frame[8..16] != salt {
            break;
        }
        checksum = wal_checksum(endian, &frame[..8], checksum);
        checksum = wal_checksum(endian, &frame[24..], checksum);
        if checksum != (read_be_u32(&frame[16..20]), read_be_u32(&frame[20..24])) {
            break;
        }
        let page_number = read_be_u32(&frame[..4]);
        if page_number == 0 || page_number > i32::MAX as u32 {
            break;
        }
        let mut decrypted = vec![0_u8; page_size];
        decrypt_page(&frame[24..], page_number, raw_key, &mut decrypted)?;
        frames.push((page_number, decrypted));
        let db_pages = read_be_u32(&frame[4..8]);
        if db_pages != 0 {
            committed_frame_count = frames.len();
            committed_database_pages = db_pages;
        }
        offset = end;
    }

    if committed_frame_count == 0 {
        return Ok(0);
    }

    let final_len = u64::from(committed_database_pages) * (page_size as u64);
    let mut out = OpenOptions::new()
        .read(true)
        .write(true)
        .open(dst_plain_db)
        .map_err(|e| format!("failed to open {}: {e}", dst_plain_db.display()))?;
    out.set_len(final_len)
        .map_err(|e| format!("failed to resize {}: {e}", dst_plain_db.display()))?;

    let mut applied = 0_usize;
    for (page_number, page) in frames.into_iter().take(committed_frame_count) {
        if page_number > committed_database_pages {
            continue;
        }
        let page_offset = u64::from(page_number - 1) * (page_size as u64);
        out.seek(SeekFrom::Start(page_offset))
            .and_then(|_| out.write_all(&page))
            .map_err(|e| format!("failed to write WAL frame {page_number}: {e}"))?;
        applied += 1;
    }
    out.flush()
        .map_err(|e| format!("failed to flush {}: {e}", dst_plain_db.display()))?;
    Ok(applied)
}

#[cfg(test)]
mod tests {
    use super::*;
    use aes::cipher::BlockEncrypt;

    fn cbc_encrypt_blocks(page_key: &[u8; 16], iv: &[u8; 16], input: &[u8]) -> Vec<u8> {
        let cipher = Aes128::new(GenericArray::from_slice(page_key));
        let mut out = vec![0_u8; input.len()];
        let mut prev_iv = *iv;
        for (src, dst) in input.chunks_exact(16).zip(out.chunks_exact_mut(16)) {
            let mut block = GenericArray::default();
            for i in 0..16 {
                block[i] = src[i] ^ prev_iv[i];
            }
            cipher.encrypt_block(&mut block);
            dst.copy_from_slice(&block);
            prev_iv.copy_from_slice(&block);
        }
        out
    }

    fn encrypt_page_for_test(plain_page: &[u8], page_number: u32, raw_key: &[u8; 16]) -> Vec<u8> {
        let page_key = derive_page_key(raw_key, page_number);
        let iv = generate_iv(page_number as i32);
        if page_number == 1 {
            let enc = cbc_encrypt_blocks(&page_key, &iv, &plain_page[16..]);
            let mut out = vec![0_u8; plain_page.len()];
            out[8..16].copy_from_slice(&enc[..8]);
            out[16..24].copy_from_slice(&plain_page[16..24]);
            out[24..].copy_from_slice(&enc[8..]);
            out
        } else {
            cbc_encrypt_blocks(&page_key, &iv, plain_page)
        }
    }

    #[test]
    fn roundtrip_page1_page2_and_verify() {
        let key: [u8; 16] = [
            0x10, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88, 0x99, 0xaa, 0xbb, 0xcc, 0xdd, 0xee,
            0xff, 0x01,
        ];
        let mut p1 = vec![0_u8; 4096];
        p1[..16].copy_from_slice(SQLITE_HEADER);
        p1[16..24].copy_from_slice(&[0x10, 0x00, 0x02, 0x02, 0x00, 0x40, 0x20, 0x20]);
        for (i, b) in p1[24..].iter_mut().enumerate() {
            *b = (i % 251) as u8;
        }
        let enc1 = encrypt_page_for_test(&p1, 1, &key);
        let target = RawKeyTarget::from_page32(&enc1[..32]).unwrap();
        assert!(verify_raw_key(&target, &key));

        let mut wrong_key = key;
        wrong_key[0] ^= 0xff;
        assert!(!verify_raw_key(&target, &wrong_key));

        let mut dec1 = vec![0_u8; 4096];
        decrypt_page(&enc1, 1, &key, &mut dec1).unwrap();
        assert_eq!(dec1, p1);

        let mut p2 = vec![0_u8; 4096];
        for (i, b) in p2.iter_mut().enumerate() {
            *b = ((i * 7) % 253) as u8;
        }
        let enc2 = encrypt_page_for_test(&p2, 2, &key);
        let mut dec2 = vec![0_u8; 4096];
        decrypt_page(&enc2, 2, &key, &mut dec2).unwrap();
        assert_eq!(dec2, p2);
    }

    #[test]
    fn roundtrip_database_and_wal_replay() {
        let key: [u8; 16] = [7_u8; 16];
        let tmp = std::env::temp_dir().join(format!("wecom_bridge_test_{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();

        let mut p1 = vec![0_u8; 4096];
        p1[..16].copy_from_slice(SQLITE_HEADER);
        p1[16..24].copy_from_slice(&[0x10, 0x00, 0x02, 0x02, 0x00, 0x40, 0x20, 0x20]);
        let enc1 = encrypt_page_for_test(&p1, 1, &key);

        let src_db = tmp.join("message.db");
        fs::write(&src_db, &enc1).unwrap();

        // Build encrypted WAL with 1 committed frame updating page 2
        let mut p2 = vec![0xab_u8; 4096];
        p2[0] = 0x55;
        let enc2 = encrypt_page_for_test(&p2, 2, &key);

        let mut wal = Vec::new();
        wal.extend_from_slice(&0x377f_0682_u32.to_be_bytes());
        wal.extend_from_slice(&3_007_000_u32.to_be_bytes());
        wal.extend_from_slice(&4096_u32.to_be_bytes());
        wal.extend_from_slice(&0_u32.to_be_bytes());
        let salt = [1_u8, 2, 3, 4, 5, 6, 7, 8];
        wal.extend_from_slice(&salt);
        let hdr_cksum = wal_checksum(ChecksumEndian::Little, &wal[..24], (0, 0));
        wal.extend_from_slice(&hdr_cksum.0.to_be_bytes());
        wal.extend_from_slice(&hdr_cksum.1.to_be_bytes());

        let mut frame = vec![0_u8; 24 + 4096];
        frame[0..4].copy_from_slice(&2_u32.to_be_bytes());
        frame[4..8].copy_from_slice(&2_u32.to_be_bytes());
        frame[8..16].copy_from_slice(&salt);
        frame[24..].copy_from_slice(&enc2);
        let c1 = wal_checksum(ChecksumEndian::Little, &frame[..8], hdr_cksum);
        let c2 = wal_checksum(ChecksumEndian::Little, &frame[24..], c1);
        frame[16..20].copy_from_slice(&c2.0.to_be_bytes());
        frame[20..24].copy_from_slice(&c2.1.to_be_bytes());
        wal.extend_from_slice(&frame);

        let src_wal = tmp.join("message.db-wal");
        fs::write(&src_wal, &wal).unwrap();

        let dst_db = tmp.join("out.db");
        let summary = decrypt_database_with_wal(&src_db, &dst_db, &key).unwrap();
        assert_eq!(summary.pages_decrypted, 1);
        assert_eq!(summary.wal_frames_applied, 1);
        let out_bytes = fs::read(&dst_db).unwrap();
        assert_eq!(out_bytes.len(), 8192);
        assert_eq!(&out_bytes[..4096], &p1[..]);
        assert_eq!(&out_bytes[4096..8192], &p2[..]);

        // Also verify WAL-only fast path on top of decrypted base DB
        let base_db = tmp.join("base.db");
        let (plain_in, ps, pages) = decrypt_main_database_only(&src_db, &base_db, &key).unwrap();
        assert!(!plain_in);
        assert_eq!(ps, 4096);
        assert_eq!(pages, 1);
        let fast_db = tmp.join("fast.db");
        fs::copy(&base_db, &fast_db).unwrap();
        let applied = apply_encrypted_wal_path(&src_wal, &fast_db, &key, ps).unwrap();
        assert_eq!(applied, 1);
        assert_eq!(fs::read(&fast_db).unwrap(), out_bytes);

        let _ = fs::remove_dir_all(&tmp);
    }
}
