#!/usr/bin/env python3
"""Optional offline voice transcription for `.silk` / `.opus` / `.wav` audio files.

Never fails if optional ASR dependencies (`pilk`, `faster_whisper` / `whisper`) are missing:
instead emits `{ ok: false, missingDeps: [...], installHint: "...", results: {} }`.
Uses content SHA1 cache under `--cache-dir` so already-transcribed audio returns instantly.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import pathlib
import shutil
import subprocess
import sys
import tempfile

try:
    sys.stdout.reconfigure(encoding='utf-8', errors='replace')
    sys.stderr.reconfigure(encoding='utf-8', errors='replace')
except Exception:
    pass


def _sha1_file(p: pathlib.Path) -> str:
    h = hashlib.sha1()
    with p.open('rb') as f:
        while True:
            chunk = f.read(65536)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def _decode_to_wav(src: pathlib.Path, wav_out: pathlib.Path) -> tuple[bool, str]:
    ext = src.suffix.lower()
    raw = src.read_bytes()
    is_silk = ext == '.silk' or b'#!SILK_V3' in raw[:16]
    if is_silk:
        try:
            import pilk  # type: ignore
            # Strip 1-byte length prefix if present before #!SILK_V3
            silk_data = raw[1:] if len(raw) > 10 and raw[1:10] == b'#!SILK_V3' else raw
            tmp_silk = wav_out.with_suffix('.silk')
            tmp_pcm = wav_out.with_suffix('.pcm')
            tmp_silk.write_bytes(silk_data)
            pilk.decode(str(tmp_silk), str(tmp_pcm), 16000)
            import wave
            with wave.open(str(wav_out), 'wb') as wf:
                wf.setnchannels(1)
                wf.setsampwidth(2)
                wf.setframerate(16000)
                wf.writeframes(tmp_pcm.read_bytes())
            return True, ''
        except ImportError:
            return False, 'missing:pilk'
        except Exception as exc:
            return False, f'pilk error: {str(exc)[:120]}'

    ffmpeg = shutil.which('ffmpeg')
    if not ffmpeg:
        return False, 'missing:ffmpeg'
    kwargs = {'capture_output': True, 'timeout': 30}
    if os.name == 'nt':
        kwargs['creationflags'] = 0x08000000
    res = subprocess.run(
        [ffmpeg, '-y', '-hide_banner', '-loglevel', 'error', '-i', str(src), '-ar', '16000', '-ac', '1', str(wav_out)],
        **kwargs,
    )
    if res.returncode == 0 and wav_out.is_file():
        return True, ''
    return False, (res.stderr.decode('utf-8', 'replace') or 'ffmpeg decode failed')[:120]


def main() -> int:
    ap = argparse.ArgumentParser(description='Offline ASR helper for chat voice payloads')
    ap.add_argument('--files', required=True, help='JSON array of audio file paths')
    ap.add_argument('--cache-dir', required=True)
    ap.add_argument('--model', default='small')
    args = ap.parse_args()

    try:
        file_list = [pathlib.Path(p) for p in json.loads(args.files)]
    except Exception as exc:
        print(json.dumps({'ok': False, 'error': f'invalid --files json: {exc}', 'results': {}}, ensure_ascii=False))
        return 1

    cache_dir = pathlib.Path(args.cache_dir)
    cache_dir.mkdir(parents=True, exist_ok=True)
    results: dict[str, str] = {}
    pending: list[tuple[pathlib.Path, pathlib.Path]] = []

    for fp in file_list:
        if not fp.is_file():
            continue
        digest = _sha1_file(fp)
        cfile = cache_dir / f'{digest}.{args.model}.txt'
        if cfile.is_file():
            results[str(fp)] = cfile.read_text(encoding='utf-8').strip()
        else:
            pending.append((fp, cfile))

    if not pending:
        print(json.dumps({'ok': True, 'results': results, 'missingDeps': []}, ensure_ascii=False))
        return 0

    backend = None
    model_obj = None
    try:
        from faster_whisper import WhisperModel  # type: ignore
        model_obj = WhisperModel(args.model, device='cpu', compute_type='int8', local_files_only=True)
        backend = 'faster_whisper'
    except ImportError:
        backend = None
    except Exception:
        # Try without local_files_only only if model dir passed explicitly
        try:
            if os.path.isdir(args.model):
                from faster_whisper import WhisperModel  # type: ignore
                model_obj = WhisperModel(args.model, device='cpu', compute_type='int8')
                backend = 'faster_whisper'
        except Exception:
            backend = None

    if backend is None:
        print(json.dumps({
            'ok': False,
            'missingDeps': ['faster-whisper', 'pilk'],
            'installHint': '当前仅支持读取微信/企微自带原生转文字结果；如需离线 ASR 兜底可安装: pip install pilk faster-whisper',
            'results': results,
        }, ensure_ascii=False))
        return 0

    missing: set[str] = set()
    with tempfile.TemporaryDirectory(prefix='wx-asr-') as tmp:
        for idx, (fp, cfile) in enumerate(pending):
            wav = pathlib.Path(tmp) / f'v_{idx}.wav'
            ok, err = _decode_to_wav(fp, wav)
            if not ok:
                if err.startswith('missing:'):
                    missing.add(err.split(':', 1)[1])
                continue
            segs, _info = model_obj.transcribe(str(wav), beam_size=1)
            txt = ''.join(s.text for s in segs).strip()
            if txt:
                cfile.write_text(txt, encoding='utf-8')
                results[str(fp)] = txt

    print(json.dumps({
        'ok': len(missing) == 0,
        'missingDeps': sorted(missing),
        'results': results,
    }, ensure_ascii=False))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
