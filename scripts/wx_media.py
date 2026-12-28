#!/usr/bin/env python3
"""Self-contained WeChat 4.x local media extractor for CLI-First `wx` / `im`.

Supports:
  - Images (`local_type = 3`): `message_resource.db` file_id + `hardlink.db` + `cache/` fallback;
    decrypts V2 `.dat` images (`.jpg`/`.png`/`.gif`/`.webp`, and optional `--full-images` WxAM).
  - Files (`local_type & 0xFFFFFFFF = 49` subtype 6): exact plaintext path via `hardlink.db`
    (`file_hardlink_info_v4`) or `msg/file/` scan.
  - Videos (`local_type = 43`): exact plaintext `.mp4` path via `hardlink.db` (`video_hardlink_info_v4`).
  - Voices (`local_type = 34`): `media_*.db` `VoiceInfo` SILK/OPUS extraction + `packed_info_data`
    native WeChat voice-to-text transcript reporting.

Zero dependency on `export_chat_html.py`. Writes `<outDir>/manifest.json` keyed by `<localId>:<createTime>`
and emits clean JSON to stdout (empty stderr on normal runs).
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import pathlib
import re
import shutil
import sys
from datetime import datetime

SCRIPT_DIR = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(SCRIPT_DIR))

try:
    sys.stdout.reconfigure(encoding='utf-8', errors='replace')
    sys.stderr.reconfigure(encoding='utf-8', errors='replace')
except Exception:
    pass

from _cli import emit  # noqa: E402
from _utils import decrypt_lock, load_config  # noqa: E402
from _wxpaths import kvcomm_dirs  # noqa: E402
import media_export as me  # noqa: E402
from nt_common import (  # noqa: E402
    derive_database_key,
    discover_message_shards,
    extract_forward_media_entries,
    extract_record_rec_id,
    table_columns,
)
import nt_decrypt as nd  # noqa: E402


XML_TITLE_RE = re.compile(r'<title>\s*(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?</title>', re.I)
XML_MD5_RE = re.compile(r'\bmd5\s*=\s*["\']([0-9a-fA-F]{32})["\']', re.I)
XML_SIZE_RE = re.compile(r'<(?:totallen|datasize)>\s*(\d+)\s*</(?:totallen|datasize)>', re.I)
HEX32_RE = re.compile(rb'[0-9a-f]{32}')


def _find_forward_rec_file(
    account_dir: pathlib.Path,
    talker_hash: str,
    month: str,
    rec_id: str,
    item_idx: int,
    filename: str,
    hl_file_map: dict[str, pathlib.Path],
    md5_hex: str = '',
) -> tuple[pathlib.Path | None, str]:
    """定位合并转发（sub=19）内嵌文件：优先 `Rec/<rec_id>/F/<idx>/`，再回退 hardlink / msg/file。"""
    if rec_id and talker_hash:
        if month:
            idx_dir = account_dir / 'msg' / 'attach' / talker_hash / month / 'Rec' / rec_id / 'F' / str(item_idx)
            if idx_dir.is_dir():
                if filename:
                    exact = idx_dir / filename
                    if exact.is_file() and exact.stat().st_size > 0:
                        return exact, 'forward_rec'
                for cand in sorted(idx_dir.iterdir()):
                    if cand.is_file() and not cand.name.lower().endswith(('.tmp', '.downloading')) and cand.stat().st_size > 0:
                        return cand, 'forward_rec_dir'
        talker_dir = account_dir / 'msg' / 'attach' / talker_hash
        if talker_dir.is_dir():
            for cand in sorted(talker_dir.glob(f'*/Rec/{rec_id}/F/{item_idx}/*')):
                if cand.is_file() and not cand.name.lower().endswith(('.tmp', '.downloading')) and cand.stat().st_size > 0:
                    return cand, 'forward_rec_scan'

    if md5_hex and md5_hex in hl_file_map:
        hl_p = hl_file_map[md5_hex]
        if hl_p.is_file() and hl_p.stat().st_size > 0:
            return hl_p, 'hardlink'

    if filename and month:
        mf_p = account_dir / 'msg' / 'file' / month / filename
        if mf_p.is_file() and mf_p.stat().st_size > 0:
            return mf_p, 'month+name'

    if filename:
        froot = account_dir / 'msg' / 'file'
        if froot.is_dir():
            for cand in sorted(froot.glob(f'*/{filename}')):
                if cand.is_file() and not cand.name.lower().endswith(('.tmp', '.downloading')) and cand.stat().st_size > 0:
                    return cand, 'file_name'

    return None, ''


def _find_forward_rec_image(
    account_dir: pathlib.Path,
    talker_hash: str,
    month: str,
    rec_id: str,
    item_idx: int,
    full_images: bool,
) -> list[pathlib.Path]:
    """定位合并转发（sub=19）内嵌图片：`Rec/<rec_id>/Img/<idx>[_t][.dat]`。"""
    if not (rec_id and talker_hash):
        return []
    names = (
        [f'{item_idx}', f'{item_idx}.dat', f'{item_idx}_t', f'{item_idx}_t.dat']
        if full_images
        else [f'{item_idx}_t', f'{item_idx}_t.dat', f'{item_idx}', f'{item_idx}.dat']
    )
    img_dirs: list[pathlib.Path] = []
    if month:
        d = account_dir / 'msg' / 'attach' / talker_hash / month / 'Rec' / rec_id / 'Img'
        if d.is_dir():
            img_dirs.append(d)
    if not img_dirs:
        talker_dir = account_dir / 'msg' / 'attach' / talker_hash
        if talker_dir.is_dir():
            img_dirs.extend(sorted(p for p in talker_dir.glob(f'*/Rec/{rec_id}/Img') if p.is_dir()))

    cands: list[pathlib.Path] = []
    for d in img_dirs:
        for nm in names:
            p = d / nm
            if p.is_file() and p.stat().st_size > 0:
                cands.append(p)
    return cands


def _dat_key_cache_path() -> pathlib.Path:
    base = os.environ.get('LOCALAPPDATA') or os.path.expanduser('~')
    return pathlib.Path(base) / 'agent-wechat-flow' / 'wx-cache' / 'dat-key.json'


def _load_or_calibrate_dat_keys(account_dir: pathlib.Path, wxid: str) -> tuple[bytes, int] | None:
    cache_path = _dat_key_cache_path()
    wxid_key = (wxid or '').strip().lower()
    try:
        if cache_path.is_file():
            raw = json.loads(cache_path.read_text(encoding='utf-8'))
            entry = raw.get(wxid_key) if isinstance(raw, dict) else None
            if isinstance(entry, dict) and entry.get('uin') and entry.get('wxid'):
                return me.derive_keys(int(entry['uin']), str(entry['wxid']))
    except Exception:
        pass

    attach_dir = account_dir / 'msg' / 'attach'
    samples: list[pathlib.Path] = []
    if attach_dir.is_dir():
        for p in attach_dir.rglob('*_t.dat'):
            samples.append(p)
            if len(samples) >= 20:
                break
        if len(samples) < 6:
            for p in attach_dir.rglob('*.dat'):
                samples.append(p)
                if len(samples) >= 20:
                    break
    if not samples:
        return None

    uins = me.find_uin_candidates(kvcomm_dirs())
    wxids = me.wxid_variants(wxid)
    cal = me.calibrate(samples, uins, wxids)
    if not cal:
        return None
    uin, used_wxid = cal
    try:
        cache_path.parent.mkdir(parents=True, exist_ok=True)
        existing = {}
        if cache_path.is_file():
            try:
                existing = json.loads(cache_path.read_text(encoding='utf-8'))
                if not isinstance(existing, dict):
                    existing = {}
            except Exception:
                existing = {}
        existing[wxid_key] = {'uin': int(uin), 'wxid': str(used_wxid)}
        cache_path.write_text(json.dumps(existing, indent=2), encoding='utf-8')
    except Exception:
        pass
    return me.derive_keys(uin, used_wxid)


def _open_sub_db(db_path: pathlib.Path, key: str, salt: str, pw: str):
    if not db_path.is_file():
        return None, None
    try:
        k, s = derive_database_key(str(db_path), key, salt, pw)
        return nd.connect_encrypted_readonly(str(db_path), f"x'{k}{s}'")
    except Exception:
        return None, None


def _load_resource_file_ids(account_dir: pathlib.Path, talker: str, key: str, salt: str, pw: str) -> dict[tuple[int, int], str]:
    res_db = account_dir / 'db_storage' / 'message' / 'message_resource.db'
    conn, cur = _open_sub_db(res_db, key, salt, pw)
    if not conn:
        return {}
    out: dict[tuple[int, int], str] = {}
    try:
        chat_id = None
        for rid, uname in cur.execute('SELECT rowid, user_name FROM ChatName2Id'):
            if uname == talker:
                chat_id = rid
                break
        if chat_id is None:
            return {}
        cur.execute(
            'SELECT message_local_id, message_create_time, packed_info FROM MessageResourceInfo WHERE chat_id = ?',
            (chat_id,),
        )
        for lid, ts, packed in cur.fetchall():
            if isinstance(packed, str):
                packed = packed.encode('latin-1', 'ignore')
            elif isinstance(packed, memoryview):
                packed = bytes(packed)
            m = HEX32_RE.search(packed or b'')
            if m:
                out[(int(lid or 0), int(ts or 0))] = m.group(0).decode('ascii')
    except Exception:
        pass
    finally:
        try:
            conn.close()
        except Exception:
            pass
    return out


def _load_hardlink_maps(account_dir: pathlib.Path, key: str, salt: str, pw: str) -> dict[str, dict[str, pathlib.Path]]:
    hl_db = account_dir / 'db_storage' / 'hardlink' / 'hardlink.db'
    conn, cur = _open_sub_db(hl_db, key, salt, pw)
    maps: dict[str, dict[str, pathlib.Path]] = {'image': {}, 'file': {}, 'video': {}}
    if not conn:
        return maps
    try:
        dirs = {rid: name for rid, name in cur.execute('SELECT rowid, username FROM dir2id')}
        templates = {
            'image': ('image_hardlink_info_v4', 'attach/{d1}/{d2}/Img/{name}'),
            'file': ('file_hardlink_info_v4', 'file/{d1}/{name}'),
            'video': ('video_hardlink_info_v4', 'video/{d1}/{name}'),
        }
        for kind, (table, tmpl) in templates.items():
            try:
                rows = cur.execute(f'SELECT md5, file_name, dir1, dir2 FROM "{table}"').fetchall()
            except Exception:
                continue
            for md5_val, fname, d1, d2 in rows:
                md5_s = str(md5_val or '').strip().lower()
                name_s = str(fname or '').strip()
                if not md5_s or not name_s:
                    continue
                rel = tmpl.format(d1=dirs.get(d1, ''), d2=dirs.get(d2, ''), name=name_s)
                full = account_dir / 'msg' / rel
                if full.is_file():
                    maps[kind][md5_s] = full
    except Exception:
        pass
    finally:
        try:
            conn.close()
        except Exception:
            pass
    return maps


def _load_voice_blobs(account_dir: pathlib.Path, talker: str, key: str, salt: str, pw: str) -> dict[int, bytes]:
    msg_dir = account_dir / 'db_storage' / 'message'
    if not msg_dir.is_dir():
        return {}
    shards = sorted(p for p in msg_dir.glob('media_*.db'))
    out: dict[int, bytes] = {}
    for shard in shards:
        conn, cur = _open_sub_db(shard, key, salt, pw)
        if not conn:
            continue
        try:
            names = {rid: uname for rid, uname in cur.execute('SELECT rowid, user_name FROM Name2Id')}
            target_cids = [rid for rid, uname in names.items() if uname == talker]
            if not target_cids:
                continue
            for cid in target_cids:
                rows = cur.execute(
                    'SELECT local_id, voice_data FROM VoiceInfo WHERE chat_name_id = ? AND voice_data IS NOT NULL',
                    (cid,),
                ).fetchall()
                for lid, blob in rows:
                    if blob:
                        out[int(lid)] = bytes(blob)
        except Exception:
            pass
        finally:
            try:
                conn.close()
            except Exception:
                pass
    return out


def _month_str(ts: int) -> str:
    try:
        return datetime.fromtimestamp(ts).strftime('%Y-%m')
    except Exception:
        return ''


def _decrypt_image_dat(
    dat_paths: list[pathlib.Path],
    dest_dir: pathlib.Path,
    stem: str,
    aes_key: bytes,
    xor_key: int,
    full_images: bool,
    ffmpeg_path: str | None,
) -> pathlib.Path | None:
    dest_dir.mkdir(parents=True, exist_ok=True)
    for ext in ('.jpg', '.png', '.gif', '.webp'):
        existing = dest_dir / f'{stem}{ext}'
        if existing.is_file() and existing.stat().st_size > 0:
            return existing

    for p in dat_paths:
        if not p.is_file():
            continue
        raw = p.read_bytes()
        # Plain image magic already?
        plain_ext = me.classify(raw)
        if plain_ext:
            out_path = dest_dir / f'{stem}{plain_ext}'
            out_path.write_bytes(raw)
            return out_path
        if raw.startswith(me.V2_MAGIC):
            plain = me.decrypt_v2(raw, aes_key, xor_key)
            ext = me.classify(plain)
            if ext:
                out_path = dest_dir / f'{stem}{ext}'
                out_path.write_bytes(plain)
                return out_path
            if full_images and me.is_wxam(plain) and ffmpeg_path:
                hevc = me.extract_hevc(plain)
                if hevc:
                    res = me.decode_wxam(hevc, dest_dir / stem, ffmpeg_path)
                    if res.get('ok') and res.get('path'):
                        return pathlib.Path(res['path'])
    return None


def main() -> int:
    ap = argparse.ArgumentParser(description='Extract/locate WeChat 4.x local media and voice payloads')
    ap.add_argument('--talker', required=True)
    ap.add_argument('--out', required=True)
    ap.add_argument('--limit', type=int, default=100)
    ap.add_argument('--since', type=int, default=None)
    ap.add_argument('--until', type=int, default=None)
    ap.add_argument('--full-images', action='store_true')
    ap.add_argument('--copy-files', action='store_true')
    ap.add_argument('--types', default='image,file,video,voice')
    ap.add_argument('--json', action='store_true')
    args = ap.parse_args()

    wanted_types = {t.strip().lower() for t in str(args.types or '').split(',') if t.strip()}
    cfg = load_config()
    nt_db = cfg.get('ntDbPath') or ''
    if not nt_db:
        emit({'success': False, 'code': 'NOT_INITIALIZED', 'error': '配置中缺少 ntDbPath'})
        return 1

    key = decrypt_lock(cfg.get('ntKey') or '')
    salt = decrypt_lock(cfg.get('ntSalt') or '')
    pw = decrypt_lock(cfg.get('favPassphrase') or cfg.get('decryptKey') or '')
    wxid = str(cfg.get('wxid') or '')

    nt_db_path = pathlib.Path(nt_db)
    account_dir = nt_db_path.parent.parent.parent
    talker = str(args.talker).strip()
    out_dir = pathlib.Path(args.out).resolve()
    out_dir.mkdir(parents=True, exist_ok=True)
    msg_table = f'Msg_{hashlib.md5(talker.encode()).hexdigest()}'
    talker_hash = hashlib.md5(talker.encode()).hexdigest()

    shards = discover_message_shards(nt_db)
    media_rows: list[tuple[int, int, int, object, object]] = []
    seen_row_keys: set[tuple[int, int, int]] = set()

    for sp in shards:
        conn, cur = _open_sub_db(pathlib.Path(sp), key, salt, pw)
        if not conn:
            continue
        try:
            exists = cur.execute("SELECT COUNT(*) FROM sqlite_master WHERE name=?", (msg_table,)).fetchone()[0]
            if not exists:
                continue
            avail = table_columns(cur, msg_table)
            has_packed = 'packed_info_data' in avail
            sel_packed = ', packed_info_data' if has_packed else ', NULL'
            clauses = ['(local_type IN (3, 34, 43) OR (local_type & 4294967295) = 49)']
            params: list[object] = []
            if args.since is not None and 'create_time' in avail:
                clauses.append('create_time >= ?')
                params.append(int(args.since))
            if args.until is not None and 'create_time' in avail:
                clauses.append('create_time <= ?')
                params.append(int(args.until))
            sql = (
                f'SELECT local_id, create_time, local_type, message_content{sel_packed} '
                f'FROM "{msg_table}" WHERE {" AND ".join(clauses)} '
                f'ORDER BY create_time DESC, local_id DESC LIMIT ?'
            )
            params.append(max(1, int(args.limit)))
            for lid, ts, lt, mc, pid in cur.execute(sql, params).fetchall():
                rkey = (int(lid or 0), int(ts or 0), int(lt or 0))
                if rkey in seen_row_keys:
                    continue
                seen_row_keys.add(rkey)
                media_rows.append((int(lid or 0), int(ts or 0), int(lt or 0), mc, pid))
        except Exception:
            pass
        finally:
            try:
                conn.close()
            except Exception:
                pass

    media_rows.sort(key=lambda r: (r[1], r[0]), reverse=True)
    media_rows = media_rows[: max(1, int(args.limit))]

    has_forward = any((r[2] & 0xFFFFFFFF) == 49 and (r[2] >> 32) == 19 for r in media_rows)
    need_dat = (any(r[2] == 3 for r in media_rows) or has_forward) and ('image' in wanted_types)
    dat_keys = _load_or_calibrate_dat_keys(account_dir, wxid) if need_dat else None
    res_file_ids = _load_resource_file_ids(account_dir, talker, key, salt, pw) if any(r[2] == 3 for r in media_rows) and ('image' in wanted_types) else {}
    need_hardlink = any(r[2] in (3, 43) or (r[2] & 0xFFFFFFFF) == 49 for r in media_rows)
    hl_maps = _load_hardlink_maps(account_dir, key, salt, pw) if need_hardlink else {'image': {}, 'file': {}, 'video': {}}
    need_voice = any(r[2] == 34 for r in media_rows) and ('voice' in wanted_types)
    voice_blobs = _load_voice_blobs(account_dir, talker, key, salt, pw) if need_voice else {}
    ffmpeg_path = me.find_ffmpeg() if args.full_images else None

    manifest_path = out_dir / 'manifest.json'
    manifest: dict[str, dict[str, str]] = {}
    if manifest_path.is_file():
        try:
            loaded = json.loads(manifest_path.read_text(encoding='utf-8'))
            if isinstance(loaded, dict):
                manifest = loaded
        except Exception:
            manifest = {}

    items: list[dict[str, object]] = []
    pending: list[dict[str, object]] = []
    for lid, ts, lt, mc, pid in media_rows:
        rec_key = f'{lid}:{ts}'
        month = _month_str(ts)

        # 1. Image (local_type == 3)
        if lt == 3 and 'image' in wanted_types and dat_keys:
            aes_key, xor_key = dat_keys
            cands: list[pathlib.Path] = []
            matched_by = ''
            fid = res_file_ids.get((lid, ts))
            if fid and month:
                base_dir = account_dir / 'msg' / 'attach' / talker_hash / month / 'Img'
                order = [f'{fid}.dat', f'{fid}_h.dat', f'{fid}_t.dat'] if args.full_images else [f'{fid}_h.dat', f'{fid}_t.dat', f'{fid}.dat']
                for name in order:
                    p = base_dir / name
                    if p.is_file():
                        cands.append(p)
                if cands:
                    matched_by = 'resource+attach'

            if not cands:
                xml_txt = nd._decode_content(mc)
                md5_m = XML_MD5_RE.search(xml_txt or '')
                if md5_m:
                    md5_hex = md5_m.group(1).lower()
                    hl_p = hl_maps['image'].get(md5_hex)
                    if hl_p and hl_p.is_file():
                        stem_p = hl_p.with_name(hl_p.stem.removesuffix('_t').removesuffix('_h') + '_t.dat')
                        if not args.full_images and stem_p.is_file():
                            cands.append(stem_p)
                        cands.append(hl_p)
                        matched_by = 'hardlink'

            out_img = _decrypt_image_dat(
                cands,
                out_dir / 'images',
                f'{lid}_{ts}',
                aes_key,
                xor_key,
                bool(args.full_images),
                ffmpeg_path,
            ) if cands else None

            if out_img:
                manifest[rec_key] = {'kind': 'image', 'path': str(out_img)}
                items.append({
                    'localId': lid,
                    'createTime': ts,
                    'kind': 'image',
                    'path': str(out_img),
                    'matchedBy': matched_by or 'dat',
                })

        # 2. File attachment (local_type appmsg subtype 6)
        elif (lt & 0xFFFFFFFF) == 49 and (lt >> 32) == 6 and 'file' in wanted_types:
            xml_txt = nd._decode_content(mc)
            title_m = XML_TITLE_RE.search(xml_txt or '')
            fname = title_m.group(1).strip() if title_m else ''
            md5_m = XML_MD5_RE.search(xml_txt or '')
            md5_hex = md5_m.group(1).lower() if md5_m else ''
            size_m = XML_SIZE_RE.search(xml_txt or '')
            file_size = int(size_m.group(1)) if size_m else 0
            found_file: pathlib.Path | None = None
            matched_by = ''
            if md5_hex and md5_hex in hl_maps['file']:
                found_file = hl_maps['file'][md5_hex]
                matched_by = 'hardlink'
            elif fname and month:
                p = account_dir / 'msg' / 'file' / month / fname
                if p.is_file():
                    found_file = p
                    matched_by = 'month+name'
            elif fname:
                froot = account_dir / 'msg' / 'file'
                if froot.is_dir():
                    for cand in froot.rglob(fname):
                        if cand.is_file():
                            found_file = cand
                            matched_by = 'name'
                            break
            if found_file and found_file.is_file():
                final_path = found_file
                if args.copy_files:
                    fdest = out_dir / 'files' / found_file.name
                    fdest.parent.mkdir(parents=True, exist_ok=True)
                    if not fdest.is_file():
                        shutil.copy2(found_file, fdest)
                    final_path = fdest
                manifest[rec_key] = {'kind': 'file', 'name': fname or final_path.name, 'path': str(final_path)}
                items.append({
                    'localId': lid,
                    'createTime': ts,
                    'kind': 'file',
                    'name': fname or final_path.name,
                    'path': str(final_path),
                    'matchedBy': matched_by,
                })
            elif fname:
                pending.append({
                    'localId': lid,
                    'createTime': ts,
                    'kind': 'file',
                    'name': fname,
                    'size': file_size,
                    'sourceType': 'direct',
                    'talkerHash': talker_hash,
                    'month': month,
                    'expectedDir': str(account_dir / 'msg' / 'file' / month) if month else str(account_dir / 'msg' / 'file'),
                })

        # 2b. Merged forward chat record (local_type appmsg subtype 19)
        elif (lt & 0xFFFFFFFF) == 49 and (lt >> 32) == 19 and (('file' in wanted_types) or ('image' in wanted_types)):
            xml_txt = nd._decode_content(mc)
            rec_id = extract_record_rec_id(pid)
            fwd = extract_forward_media_entries(xml_txt or '')
            fwd_title = str(fwd.get('title') or '')
            fwd_snippet = str(fwd.get('snippet') or '')
            for entry in fwd.get('entries') or []:
                ekind = str(entry.get('kind') or '')
                eidx = int(entry.get('index') or 0)
                ename = str(entry.get('name') or '').strip()
                esize = int(entry.get('size') or 0)
                emd5 = str(entry.get('md5') or '')

                if ekind == 'file' and 'file' in wanted_types:
                    found_file, matched_by = _find_forward_rec_file(
                        account_dir, talker_hash, month, rec_id, eidx, ename, hl_maps['file'], emd5
                    )
                    if found_file and found_file.is_file():
                        final_path = found_file
                        if args.copy_files:
                            fdest = out_dir / 'files' / found_file.name
                            fdest.parent.mkdir(parents=True, exist_ok=True)
                            if not fdest.is_file():
                                shutil.copy2(found_file, fdest)
                            final_path = fdest
                        manifest[f'{rec_key}:f{eidx}'] = {
                            'kind': 'file',
                            'name': ename or final_path.name,
                            'path': str(final_path),
                        }
                        items.append({
                            'localId': lid,
                            'createTime': ts,
                            'kind': 'file',
                            'name': ename or final_path.name,
                            'path': str(final_path),
                            'matchedBy': matched_by,
                            'fromForward': True,
                            'forwardTitle': fwd_title,
                            'forwardIndex': eidx,
                            'recId': rec_id,
                        })
                    elif ename:
                        exp_dir = (
                            account_dir / 'msg' / 'attach' / talker_hash / month / 'Rec' / rec_id / 'F' / str(eidx)
                            if (rec_id and talker_hash and month)
                            else (account_dir / 'msg' / 'file' / month if month else account_dir / 'msg' / 'file')
                        )
                        pending.append({
                            'localId': lid,
                            'createTime': ts,
                            'kind': 'file',
                            'name': ename,
                            'size': esize,
                            'sourceType': 'forward',
                            'forwardTitle': fwd_title,
                            'forwardSnippet': fwd_snippet,
                            'forwardIndex': eidx,
                            'recId': rec_id,
                            'talkerHash': talker_hash,
                            'month': month,
                            'expectedDir': str(exp_dir),
                        })

                elif ekind == 'image' and 'image' in wanted_types and dat_keys and rec_id:
                    aes_key, xor_key = dat_keys
                    cands = _find_forward_rec_image(
                        account_dir, talker_hash, month, rec_id, eidx, bool(args.full_images)
                    )
                    out_img = _decrypt_image_dat(
                        cands,
                        out_dir / 'images',
                        f'{lid}_{ts}_f{eidx}',
                        aes_key,
                        xor_key,
                        bool(args.full_images),
                        ffmpeg_path,
                    ) if cands else None
                    if out_img:
                        manifest[f'{rec_key}:f{eidx}'] = {'kind': 'image', 'path': str(out_img)}
                        items.append({
                            'localId': lid,
                            'createTime': ts,
                            'kind': 'image',
                            'path': str(out_img),
                            'matchedBy': 'forward_rec_img',
                            'fromForward': True,
                            'forwardTitle': fwd_title,
                            'forwardIndex': eidx,
                            'recId': rec_id,
                        })

        # 3. Video (local_type == 43)
        elif lt == 43 and 'video' in wanted_types:
            xml_txt = nd._decode_content(mc)
            md5_m = XML_MD5_RE.search(xml_txt or '')
            md5_hex = md5_m.group(1).lower() if md5_m else ''
            found_vid = hl_maps['video'].get(md5_hex) if md5_hex else None
            if found_vid and found_vid.is_file():
                manifest[rec_key] = {'kind': 'file', 'name': found_vid.name, 'path': str(found_vid)}
                items.append({
                    'localId': lid,
                    'createTime': ts,
                    'kind': 'video',
                    'name': found_vid.name,
                    'path': str(found_vid),
                    'matchedBy': 'hardlink',
                })

        # 4. Voice (local_type == 34)
        elif lt == 34 and 'voice' in wanted_types:
            native_txt = nd._extract_wx_voice_text(pid)
            blob = voice_blobs.get(lid)
            out_voice: pathlib.Path | None = None
            if blob:
                is_opus = blob.startswith(b'#!OPUS')
                vext = '.opus' if is_opus else '.silk'
                vdest = out_dir / 'voices' / f'{lid}_{ts}{vext}'
                vdest.parent.mkdir(parents=True, exist_ok=True)
                if not vdest.is_file():
                    vdest.write_bytes(blob)
                out_voice = vdest
            if out_voice or native_txt:
                rec_entry = {'kind': 'voice', 'path': str(out_voice) if out_voice else ''}
                if native_txt:
                    rec_entry['name'] = native_txt[:80]
                if out_voice:
                    manifest[rec_key] = rec_entry
                items.append({
                    'localId': lid,
                    'createTime': ts,
                    'kind': 'voice',
                    **({'path': str(out_voice)} if out_voice else {}),
                    **({'transcript': native_txt} if native_txt else {}),
                    'matchedBy': 'media_db' if out_voice else 'packed_info',
                })

    try:
        manifest_path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding='utf-8')
    except Exception:
        pass

    emit({
        'success': True,
        'talker': talker,
        'outDir': str(out_dir),
        'count': len(items),
        'items': items,
        'pendingCount': len(pending),
        'pending': pending,
        'manifestPath': str(manifest_path),
    })
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
