from __future__ import annotations

import pathlib
import sys
import tempfile
import unittest

SCRIPT_DIR = pathlib.Path(__file__).resolve().parent.parent / 'scripts'
sys.path.insert(0, str(SCRIPT_DIR))

from nt_common import extract_forward_media_entries, extract_record_rec_id  # noqa: E402
import wx_media  # noqa: E402


SYNTHETIC_FORWARD_XML = (
    '<msg><appmsg>'
    '<title>项目组聊天记录</title>'
    '<des>alice: 请先看这份格式说明&#x0A;alice: [文件] sample (1).docx&#x0A;alice: 按上面来</des>'
    '<type>19</type>'
    '<recorditem><![CDATA[<recordinfo><title>项目组聊天记录</title>'
    '<datalist count="4">'
    '<dataitem datatype="1" dataid="aaa"><datadesc>请先看这份格式说明</datadesc><sourcename>alice</sourcename><sourcetime>2026-12-01 09:00:00</sourcetime></dataitem>'
    '<dataitem datatype="8" dataid="0123456789abcdef0123456789abcdef">'
    '<datatitle>sample&#x20;(1).docx</datatitle><datasize>12345</datasize><datafmt>docx</datafmt>'
    '<sourcename>alice</sourcename><sourcetime>2026-12-01 09:00:01</sourcetime></dataitem>'
    '<dataitem datatype="2" dataid="bbb"><datatitle>diagram.png</datatitle><datasize>4096</datasize><datafmt>png</datafmt></dataitem>'
    '<dataitem datatype="1" dataid="ccc"><datadesc>按上面来</datadesc><sourcename>alice</sourcename></dataitem>'
    '</datalist></recordinfo>]]></recorditem>'
    '</appmsg></msg>'
)


class WxMediaForwardTest(unittest.TestCase):
    def test_extract_record_rec_id(self) -> None:
        packed = bytes.fromhex('08820210014a120a10') + b'a1b2c3d4e5f60718' + bytes.fromhex('5800')
        self.assertEqual(extract_record_rec_id(packed), 'a1b2c3d4e5f60718')
        self.assertEqual(extract_record_rec_id(memoryview(packed)), 'a1b2c3d4e5f60718')
        self.assertEqual(extract_record_rec_id(b'\x08\x01\x10\x02'), '')
        self.assertEqual(extract_record_rec_id(None), '')

    def test_extract_forward_media_entries_preserves_zero_based_index(self) -> None:
        res = extract_forward_media_entries(SYNTHETIC_FORWARD_XML)
        self.assertEqual(res['title'], '项目组聊天记录')
        self.assertIn('格式说明', res['snippet'])
        entries = res['entries']
        self.assertEqual(len(entries), 2)
        self.assertEqual(entries[0]['index'], 1)
        self.assertEqual(entries[0]['kind'], 'file')
        self.assertEqual(entries[0]['name'], 'sample (1).docx')
        self.assertEqual(entries[0]['size'], 12345)
        self.assertEqual(entries[0]['ext'], 'docx')
        self.assertEqual(entries[0]['md5'], '0123456789abcdef0123456789abcdef')
        self.assertEqual(entries[1]['index'], 2)
        self.assertEqual(entries[1]['kind'], 'image')

    def test_find_forward_rec_file_exact_dir_scan_and_miss(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            acct = pathlib.Path(tmp)
            talker_hash = '0' * 32
            rec_id = 'a1b2c3d4e5f60718'
            target = acct / 'msg' / 'attach' / talker_hash / '2026-12' / 'Rec' / rec_id / 'F' / '1' / 'sample (1).docx'
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(b'PK\x03\x04dummy')

            # Exact hit
            found, how = wx_media._find_forward_rec_file(acct, talker_hash, '2026-12', rec_id, 1, 'sample (1).docx', {})
            self.assertEqual(found, target)
            self.assertEqual(how, 'forward_rec')

            # Sanitized filename inside F/1/
            found_dir, how_dir = wx_media._find_forward_rec_file(acct, talker_hash, '2026-12', rec_id, 1, 'different.docx', {})
            self.assertEqual(found_dir, target)
            self.assertEqual(how_dir, 'forward_rec_dir')

            # Month-boundary skew fallback
            found_scan, how_scan = wx_media._find_forward_rec_file(acct, talker_hash, '2026-11', rec_id, 1, 'sample (1).docx', {})
            self.assertEqual(found_scan, target)
            self.assertEqual(how_scan, 'forward_rec_scan')

            # Missing index returns None
            missing, miss_how = wx_media._find_forward_rec_file(acct, talker_hash, '2026-12', rec_id, 5, 'nope.docx', {})
            self.assertIsNone(missing)
            self.assertEqual(miss_how, '')

            # Cross-month msg/file/<other_month>/<filename> fallback
            cross_file = acct / 'msg' / 'file' / '2026-10' / 'archived.pdf'
            cross_file.parent.mkdir(parents=True, exist_ok=True)
            cross_file.write_bytes(b'%PDF-1.4')
            found_cross, how_cross = wx_media._find_forward_rec_file(acct, talker_hash, '2026-12', rec_id, 9, 'archived.pdf', {})
            self.assertEqual(found_cross, cross_file)
            self.assertEqual(how_cross, 'file_name')

    def test_find_forward_rec_file_ignores_tmp(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            acct = pathlib.Path(tmp)
            talker_hash = '1' * 32
            rec_id = 'f0e1d2c3b4a59687'
            tmp_file = acct / 'msg' / 'attach' / talker_hash / '2026-12' / 'Rec' / rec_id / 'F' / '0' / 'report.docx.tmp'
            tmp_file.parent.mkdir(parents=True, exist_ok=True)
            tmp_file.write_bytes(b'partial')

            found, how = wx_media._find_forward_rec_file(acct, talker_hash, '2026-12', rec_id, 0, 'report.docx', {})
            self.assertIsNone(found)
            self.assertEqual(how, '')

    def test_find_forward_rec_image_ordering(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            acct = pathlib.Path(tmp)
            talker_hash = '2' * 32
            rec_id = '1122334455667788'
            img_dir = acct / 'msg' / 'attach' / talker_hash / '2026-12' / 'Rec' / rec_id / 'Img'
            img_dir.mkdir(parents=True, exist_ok=True)
            full_p = img_dir / '3'
            thumb_p = img_dir / '3_t'
            full_p.write_bytes(b'full')
            thumb_p.write_bytes(b'thumb')

            self.assertEqual(
                wx_media._find_forward_rec_image(acct, talker_hash, '2026-12', rec_id, 3, full_images=False),
                [thumb_p, full_p],
            )
            self.assertEqual(
                wx_media._find_forward_rec_image(acct, talker_hash, '2026-12', rec_id, 3, full_images=True),
                [full_p, thumb_p],
            )


if __name__ == '__main__':
    unittest.main()
