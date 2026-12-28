"""NT 读取的两个入口共用的东西：分片发现、密钥派生、列探测。

为什么要单独一个模块：`nt_decrypt.py`（messages / sessions / CLI 那条路）和
`export_chat_html.py`（导出那条路）**各自实现过同名函数，而它们并不相同**。
差异不会报错，只在边界处让两条路给出不同结果：

* `discover_message_shards` 的**契约**不同——`nt_decrypt` 版在 glob 不到分片时返回
  `[配置的那个库]`（永不返回空），导出器版返回空表、由调用点
  `if not shards: shards = [db_path]` 自己补。补偿写在调用点意味着**任何新调用方
  忘了它就会静默拿到零个分片**。
* `derive_database_key` 两份的代码逐字相同，只有 docstring 不同——纯重复。
* `table_columns` 也逐字相同（两份都是我加的）。

所以这里只留一份实现，**契约取更安全的那一版**（下面的 docstring 各自写明）。
导入本模块不需要 sqlcipher3：这几个函数都不连数据库。
"""

from __future__ import annotations

import html
import pathlib
from pathlib import Path
import re

# 与 message_*.db 同目录、但不是消息分片的派生库。
SHARD_EXCLUDED = {'message_fts.db', 'message_resource.db'}

# 消息行的"锚点"列：任意一列在场，一行才谈得上身份与顺序。
#
# **两处语义，顺序只对其中一处有意义**：
#   * 身份/模式检查——`nt_decrypt` 用它判断"这个分片是不是根本没有消息表该有的列"，
#     这一处是集合语义，顺序无关。
#   * `ORDER BY`——两个读取入口都按这个顺序排：`create_time` 优先。这一处顺序**就是
#     行为**：把 `local_id` 排到前面会让会话顺序变成另一回事，而且没有任何报错。
#
# 收在这里是因为它原本有三份：`nt_decrypt` 一份具名、同文件里 `ORDER BY` 又写了一份
# 字面量、`export_chat_html` 再写一份。三份一致时看不出问题，谁改了一处的顺序，
# 另一处就静默按别的顺序排消息——正是 `nt_common` 存在的理由那类分叉。
MESSAGE_ANCHOR_COLUMNS = ('create_time', 'local_id', 'server_id')


def discover_message_shards(db_path):
    """配置库旁边的每一个 NT 消息分片。

    **永不返回空表**：glob 不到任何分片时返回 `[db_path]` 本身。调用方不必自己
    兜底——两份实现里原本只有一份保证这一点，而导出器是在调用点补的。
    """
    path = Path(db_path)
    if not path.parent.is_dir():
        return [str(path)]
    shards = sorted(str(p) for p in path.parent.glob('message_*.db')
                    if p.name.lower() not in SHARD_EXCLUDED)
    return shards or [str(path)]


_KEY_MAP_CACHE = {'mtime': None, 'map': {}}


def scan_key_map():
    """配置里的「盐 → 该库 enc_key」映射；没有/解不开就返回空 dict。

    缓存在进程内，按配置文件 mtime 失效——`derive_database_key` 每个库都会调，
    每次都读盘+解密会明显拖慢查询。
    """
    import json
    import os
    try:
        from _utils import load_config, decrypt_lock
        cfg_path = pathlib.Path(os.path.expanduser('~')) / '.weflow-cli' / 'config.json'
        mtime = cfg_path.stat().st_mtime_ns if cfg_path.exists() else None
        if _KEY_MAP_CACHE['mtime'] == mtime:
            return _KEY_MAP_CACHE['map']
        # 同一条语句里就解密（仓库约定：加密键不能先把密文当变量拿出去，见 encrypted_config_test）
        raw_enc = (load_config() or {}).get('dbKeyMap') or ''
        mapping = {}
        if raw_enc:
            try:
                decoded = decrypt_lock(raw_enc) if raw_enc.startswith('lock:') else raw_enc
                parsed = json.loads(decoded)
                if isinstance(parsed, dict):
                    mapping = {str(k).lower(): str(v).lower() for k, v in parsed.items()}
            except Exception:
                mapping = {}
        _KEY_MAP_CACHE['mtime'] = mtime
        _KEY_MAP_CACHE['map'] = mapping
        return mapping
    except Exception:
        return {}


#: 微信 4.x 的派生参数。**只在这里定义一次**——审计 OPT-1 数过：同一套
#: `PBKDF2-HMAC-SHA512 / 256000 轮 / 32 字节` 曾在 scripts/ 下重复 4–6 份，
#: 微信一改轮数就得改 N 处，漏一处是静默解不开。
PBKDF2_ROUNDS = 256000
DERIVED_KEY_BYTES = 32


def derive_key_from_salt(salt, passphrase_hex):
    """给定盐与 hex 口令，派生 hex key。canonical 实现，别处一律调它。

    `salt` 收 bytes 或 hex 字符串（调用方手里是哪种就传哪种，省掉一次易错的转换）。
    口令不是合法 hex 时抛 ValueError——由调用方决定是降级还是报错。
    """
    import hashlib
    salt_bytes = bytes.fromhex(salt) if isinstance(salt, str) else salt
    raw = bytes.fromhex(passphrase_hex)
    return hashlib.pbkdf2_hmac('sha512', raw, salt_bytes,
                               PBKDF2_ROUNDS, DERIVED_KEY_BYTES).hex()


def derive_database_key(path, fallback_key, fallback_salt, passphrase=''):
    """每分片的 SQLCipher 密钥（微信 4.1.12.26+）。

    顺序：
      1. **配置里的 dbKeyMap**：按该库自己的 salt 精确命中 —— 这是 `dbkey --scan`
         扫出来的，不依赖 passphrase，也不依赖客户端行为
      2. passphrase 与**该库自己的** 16 字节文件头 salt 做 PBKDF2-HMAC-SHA512
      3. 都没命中 → 原样返回配置里那一对（老安装的分片 0 就是这么开的）

    第 1 条不命中时行为与从前完全一致，所以老配置不受影响。
    """
    import hashlib

    try:
        with open(path, 'rb') as fh:
            salt = fh.read(16)
    except OSError:
        return fallback_key, fallback_salt
    if len(salt) != 16:
        return fallback_key, fallback_salt

    salt_hex = salt.hex()
    mapped = scan_key_map().get(salt_hex)
    if mapped:
        return mapped, salt_hex

    if not passphrase:
        return fallback_key, fallback_salt
    try:
        return derive_key_from_salt(salt, passphrase), salt_hex
    except ValueError:
        return fallback_key, fallback_salt


def table_columns(cursor, table):
    """`table` 的列名，取不到就返回空集合。

    消息表的列在不同微信版本之间会增删，所以读之前要问一句——直接按位置取字段的话，
    少一列会让后面每个字段都错位，而且不报错。
    """
    try:
        rows = cursor.execute('PRAGMA table_info("%s")' % table).fetchall()
    except Exception:
        return set()
    return {row[1] for row in rows}


#: zstd frame magic。`message_content` 在 4.x 里**可能被压缩**（issue #12）。
ZSTD_MAGIC = bytes([0x28, 0xB5, 0x2F, 0xFD])


# 解压上限：zstd 帧头会声明 content size，`decompress(data)` 按它分配内存 ——
# 一条损坏/恶意的 BLOB（消息正文来自别人）可以声明巨大尺寸把进程撑爆。
# 4 MB 远大于任何真实消息正文（最长实测是引用整篇公众号文章的 1.2 万字），
# 超过就按"解不出来"处理，交给调用方的回退路径。
MAX_DECODED_BYTES = 4 * 1024 * 1024


def decompress_bounded(data):
    """解 zstd 帧，**带上限**。超过 `MAX_DECODED_BYTES` 抛 `ZstdError`（由调用方回退）。

    为什么要单独一个函数：`decode_content` 被 10 个脚本共用（get_messages /
    search_messages / msg_index / annual_report / extract_todos / promises /
    on_this_day / semantic_search / mcp_bridge / nt_decrypt），
    在这里加一次上限，全部受益；散在各调用点等于没加。
    """
    import zstandard
    data = bytes(data)
    # `max_output_size` 有个坑（实测）：**帧头声明了 content size 时它被忽略**
    # （zstandard 文档原文：Ignored if the frame declares its content size）。
    # 而"声明巨大尺寸"正是炸弹的形态，所以先读帧头声明的尺寸自己挡一道；
    # 只有未声明尺寸（`-1`，流式写的帧）才靠 max_output_size 兜。
    declared = zstandard.frame_content_size(data)
    if declared is not None and declared > MAX_DECODED_BYTES:
        raise ValueError('zstd frame declares %d bytes (limit %d)' % (declared, MAX_DECODED_BYTES))
    return zstandard.ZstdDecompressor().decompress(data, max_output_size=MAX_DECODED_BYTES)


def decode_content(value):
    """`message_content` → 文本。**所有读消息的脚本都该走这里。**

    三种形态都要接：`str`（老格式，直接返回）、zstd frame（4.x 压缩后存的）、
    以及普通 bytes。解不出就回空串——调用方拿到的永远是字符串，不需要自己判断类型。

    为什么要一个公共函数：这条规则以前散在五个脚本里，其中四个写的是
    `if not isinstance(content, str): continue`，于是**压缩正文被整条跳过**——
    消息不进索引、不进待办、不进年度统计，而且不报错（issue #12 同源）。
    """
    if isinstance(value, str):
        return value
    if not value:
        return ''
    try:
        data = bytes(value)
    except Exception:
        return ''
    if data[:4] == ZSTD_MAGIC:
        try:
            import zstandard
            return decompress_bounded(data).decode('utf-8', 'ignore')
        except Exception:
            # 声称是 zstd 但内容坏了：回退成按字节解码，不抛也不丢整条消息。
            return data.decode('utf-8', 'ignore')
    return data.decode('utf-8', 'ignore')


def connect_readonly(db_path, key_raw):
    """**只读**打开一个微信加密库，返回 `(conn, cursor)`。所有读微信库的脚本都该走这里。

    为什么必须只读：`sqlcipher.connect(path)` 默认**读写**，即使只 SELECT，也会在 WAL 库旁
    建 `-wal`/`-shm`；微信客户端看到这些多出来的文件会判"数据库损坏"并重建库
    （2026-11-03 真实事故，见 PROJECT_STATE）。2026-12-09 整体审核抓到 17 个脚本仍裸 connect。

    实现委托 `nt_decrypt.connect_readonly`（成熟方案：无 `-wal` → `mode=ro&immutable=1` 读原库；
    有 `-wal` → 读共享缓存副本，不碰原库也不丢 WAL 内容）。**惰性 import** 避免循环依赖
    （nt_decrypt 顶部 import nt_common）。

    `key_raw` 形如 `x'<key_hex><salt_hex>'`（与 `PRAGMA key = "..."` 的内层一致）。
    """
    import nt_decrypt
    return nt_decrypt.connect_readonly(db_path, key_raw)


# ============================================================================
# 合并转发聊天记录（AppMsg type=19 / <recorditem>）单真源解析与渲染
# 与 TS 侧 `src/core/appMsgFormat.ts` 保持相同常量，避免 3.x / 4.x 口径分叉。
# ============================================================================
MAX_FORWARD_DEPTH = 12
MAX_FORWARD_NODES = 2000
FORWARD_MAX_ITEMS = 30
FORWARD_ITEM_CLIP = 1000
FORWARD_CLIP = 4000

FORWARD_DATATYPE_LABELS = {
    '2': '[图片]',
    '3': '[语音]',
    '4': '[视频]',
    '5': '[链接]',
    '6': '[位置]',
    '8': '[文件]',
    '17': '[聊天记录]',
    '19': '[小程序]',
}

_FORWARD_DATATYPE_KINDS = {
    '1': 'text',
    '2': 'image',
    '3': 'voice',
    '4': 'video',
    '5': 'link',
    '6': 'location',
    '8': 'file',
    '17': 'record',
    '19': 'miniprogram',
}

_CTRL_CHARS_RE = re.compile(r'[\x00-\x08\x0b\x0c\x0e-\x1f]')
_FORWARD_PLACEHOLDERS = ('null', 'undefined', '0')
_CDATA_RE = re.compile(r'<!\[CDATA\[([\s\S]*?)\]\]>')


def sanitize_control_chars(text: str) -> str:
    """清理微信 FTS/XML 偶发的 ASCII 控制字符（如 `\\x08` / `\\b`），保留换行与制表符。"""
    cleaned = _CTRL_CHARS_RE.sub(' ', str(text or ''))
    cleaned = re.sub(r'[ \t\r\f\v]+', ' ', cleaned)
    lines = [ln.strip() for ln in cleaned.split('\n')]
    return '\n'.join(ln for ln in lines if ln != '').strip()


def _strip_cdata(value: str) -> str:
    return _CDATA_RE.sub(lambda m: m.group(1), value or '')


def xml_balanced_blocks(text: str, tag: str, include_attrs: bool = False):
    """按配对标签层级切出顶层块；跳过 `<tag />` 自闭合标签。

    当 `include_attrs=True` 时 yield `(attrs_str, inner_str)`；否则 yield `inner_str`。
    """
    src = text or ''
    open_re = re.compile(r'<%s(\s[^>]*)?>' % re.escape(tag))
    close = '</%s>' % tag
    pos = 0
    while True:
        m = open_re.search(src, pos)
        if not m:
            return
        attrs = m.group(1) or ''
        # 跳过自闭合标签 `<tag .../>`
        if attrs.rstrip().endswith('/'):
            pos = m.end()
            continue
        depth = 1
        i = m.end()
        while depth and i < len(src):
            nxt_open = open_re.search(src, i)
            nxt_close = src.find(close, i)
            if nxt_close < 0:
                return
            if nxt_open and nxt_open.start() < nxt_close:
                n_attrs = nxt_open.group(1) or ''
                if not n_attrs.rstrip().endswith('/'):
                    depth += 1
                i = nxt_open.end()
            else:
                depth -= 1
                i = nxt_close + len(close)
                if depth == 0:
                    inner = src[m.end():nxt_close]
                    yield (attrs, inner) if include_attrs else inner
        pos = i


def _forward_tag_text(block: str, *tags: str) -> str:
    for tag in tags:
        m = re.search(
            r'<%s(?:\s[^>/]*)?>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?</%s>' % (re.escape(tag), re.escape(tag)),
            block or '',
        )
        if m:
            raw = html.unescape(m.group(1).strip())
            plain = re.sub(r'<[^>]+>', ' ', raw)
            cleaned = sanitize_control_chars(plain)
            if cleaned:
                return cleaned
    return ''


def _extract_record_inner(raw: str) -> str:
    text = str(raw or '')
    if not text:
        return ''
    record = next(iter(xml_balanced_blocks(text, 'recorditem')), None)
    if record is None and ('&lt;recorditem' in text or '&lt;recordinfo' in text):
        unescaped = html.unescape(_strip_cdata(text))
        record = next(iter(xml_balanced_blocks(unescaped, 'recorditem')), None)
        if record is None and '<recordinfo' in unescaped:
            return unescaped
    if record is None:
        return ''
    inner = _strip_cdata(record)
    if any(tok in inner for tok in ('&lt;recordinfo', '&lt;datalist', '&lt;dataitem', '&lt;recorditem')):
        inner = html.unescape(inner)
    return inner


def parse_forward_items(raw: str, depth: int = 0, state: dict | None = None) -> tuple[list[dict], str | None]:
    """递归解析微信合并转发 `<recorditem>` 子消息列表。

    返回 `(items, truncated_reason)`；触发深度（>12）或节点数（>2000）护栏时显式返回原因，
    绝不静默丢弃数据。
    """
    state = state if state is not None else {'nodes': 0, 'truncated': None}
    if not raw:
        return [], state['truncated']
    if depth > MAX_FORWARD_DEPTH:
        state['truncated'] = state['truncated'] or 'depth'
        return [], state['truncated']

    record_inner = _extract_record_inner(raw)
    if not record_inner:
        return [], state['truncated']

    items: list[dict] = []
    for attrs, item_xml in xml_balanced_blocks(record_inner, 'dataitem', include_attrs=True):
        if state['nodes'] >= MAX_FORWARD_NODES:
            state['truncated'] = state['truncated'] or 'nodes'
            break
        state['nodes'] += 1

        dt_match = re.search(r'datatype\s*=\s*["\']?(\d+)["\']?', attrs or '')
        datatype = dt_match.group(1) if dt_match else '1'
        kind = _FORWARD_DATATYPE_KINDS.get(datatype, 'other')

        title = _forward_tag_text(item_xml, 'datatitle', 'title')[:200]
        desc = _forward_tag_text(item_xml, 'datadesc', 'desc', 'description')[:FORWARD_ITEM_CLIP]
        source = _forward_tag_text(item_xml, 'sourcename')[:60]
        src_time = _forward_tag_text(item_xml, 'sourcetime')[:40]
        link = _forward_tag_text(item_xml, 'link')[:500] if datatype == '5' else ''
        file_ext = _forward_tag_text(item_xml, 'datafmt')[:20] if datatype == '8' else ''
        file_size = _forward_tag_text(item_xml, 'datasize')[:32] if datatype == '8' else ''

        # 检查嵌套转发：先在 item_xml 中还原可能的转义标签再递归
        nested_items: list[dict] = []
        if datatype == '17' or '<recorditem' in item_xml or '&lt;recorditem' in item_xml:
            nested_src = html.unescape(_strip_cdata(item_xml)) if '&lt;recorditem' in item_xml else item_xml
            if '<recorditem' in nested_src or '<recordinfo' in nested_src:
                nested_items, _ = parse_forward_items(nested_src, depth + 1, state)

        entry: dict = {
            'type': kind,
            'datatype': datatype,
            'title': title,
            'desc': desc,
            'source': source,
            'time': src_time,
        }
        if link:
            entry['link'] = link
        if file_ext:
            entry['fileExt'] = file_ext
        if file_size:
            entry['fileSize'] = file_size
        if nested_items:
            entry['items'] = nested_items
        if state['truncated'] and depth == 0:
            entry['truncated'] = state['truncated']

        has_media_label = datatype in FORWARD_DATATYPE_LABELS
        if title or desc or nested_items or has_media_label:
            items.append(entry)

    return items, state['truncated']


def format_forward_item_text(item: dict) -> str:
    """单条合并转发子消息 → 可读文本。"""
    datatype = str(item.get('datatype') or '1')
    title = sanitize_control_chars(str(item.get('title') or ''))
    desc = sanitize_control_chars(str(item.get('desc') or ''))
    link = sanitize_control_chars(str(item.get('link') or ''))
    nested = item.get('items')

    if isinstance(nested, list) and nested:
        return '[聊天记录] %s（%d条）' % (title or '合并转发', len(nested))
    if datatype == '8':
        return '[文件] %s' % title if title else '[文件]'
    if datatype == '5':
        base = '[链接] %s' % title if title else ('[链接] %s' % desc if desc else '[链接]')
        return '%s (%s)' % (base, link) if link else base
    label = FORWARD_DATATYPE_LABELS.get(datatype)
    if label:
        detail = title or desc
        return '%s %s' % (label, detail) if detail else label
    return desc or title or '[消息]'


def _render_forward_lines(items: list[dict], indent: int = 0, remaining_budget: list[int] | None = None) -> tuple[list[str], int]:
    """渲染合并转发条目列表，返回 `(lines, omitted_count)`。"""
    if remaining_budget is None:
        remaining_budget = [FORWARD_MAX_ITEMS]
    lines: list[str] = []
    omitted = 0
    prefix = '  ' * indent
    for it in items:
        if remaining_budget[0] <= 0:
            omitted += 1
            continue
        remaining_budget[0] -= 1
        src = sanitize_control_chars(str(it.get('source') or ''))
        ts = sanitize_control_chars(str(it.get('time') or ''))
        body = format_forward_item_text(it)
        head_parts = []
        if ts:
            head_parts.append('[%s]' % ts)
        if src:
            head_parts.append(src)
        head = ' '.join(head_parts)
        line = '%s%s: %s' % (prefix, head, body) if head else '%s%s' % (prefix, body)
        lines.append(line)
        nested = it.get('items')
        if isinstance(nested, list) and nested:
            sub_lines, sub_omitted = _render_forward_lines(nested, indent + 1, remaining_budget)
            lines.extend(sub_lines)
            omitted += sub_omitted
    return lines, omitted


def format_forward_display(
    title: str,
    raw_xml: str,
    des: str = '',
    max_items: int = FORWARD_MAX_ITEMS,
    max_chars: int = FORWARD_CLIP,
) -> str:
    """将合并转发 AppMsg (type=19) 渲染为完整可读文本。"""
    clean_title = sanitize_control_chars(title or '')
    if clean_title.lower() in _FORWARD_PLACEHOLDERS:
        clean_title = ''
    clean_des = sanitize_control_chars(des or '')
    if clean_des.lower() in _FORWARD_PLACEHOLDERS:
        clean_des = ''

    items, truncated = parse_forward_items(raw_xml)
    if items:
        header = '[聊天记录] %s（共 %d 条）' % (clean_title or '合并转发', len(items))
        budget = [max_items]
        body_lines, omitted = _render_forward_lines(items, 0, budget)
        kept_lines = [header]
        used = len(header)
        for idx, line in enumerate(body_lines):
            add = len(line) + 1
            if used + add > max_chars and len(kept_lines) > 1:
                omitted += len(body_lines) - idx
                break
            kept_lines.append(line)
            used += add
        if omitted > 0:
            kept_lines.append('…（其余 %d 条已省略）' % omitted)
        elif truncated:
            kept_lines.append('…（已达安全护栏：%s）' % truncated)
        result = '\n'.join(kept_lines)
        if len(result) > max_chars:
            return result[:max_chars] + '…'
        return result

    if clean_des:
        text = '[聊天记录] %s\n%s' % (clean_title, clean_des) if clean_title else '[聊天记录]\n%s' % clean_des
        return text if len(text) <= max_chars else text[:max_chars] + '…'
    return '[聊天记录] %s' % clean_title if clean_title else '[聊天记录]'


_REC_ID_HEX16_RE = re.compile(rb'[0-9a-f]{16}')


def extract_record_rec_id(packed_info: object) -> str:
    """从 WeChat 4.x 合并转发消息的 `packed_info_data` 中提取 16 位十六进制 `Rec/<rec_id>` 目录 ID。"""
    if packed_info is None:
        return ''
    if isinstance(packed_info, memoryview):
        raw = packed_info.tobytes()
    elif isinstance(packed_info, (bytes, bytearray)):
        raw = bytes(packed_info)
    elif isinstance(packed_info, str):
        raw = packed_info.encode('latin-1', 'ignore')
    else:
        return ''
    m = _REC_ID_HEX16_RE.search(raw)
    return m.group(0).decode('ascii') if m else ''


def _parse_int_safe(val: str) -> int:
    s = (val or '').strip()
    if not s:
        return 0
    try:
        return max(0, int(s))
    except ValueError:
        return 0


def extract_forward_media_entries(raw: str) -> dict:
    """提取合并转发 `AppMsg (type=19)` 外层标题/摘要及带 0-based 原始索引的媒体条目。

    保持 `parse_forward_items` 不变以兼容既有文本展开调用方；此处返回的 `index`
    严格对应微信 4.x 磁盘缓存路径 `Rec/<rec_id>/F/<index>/` 与 `Img/<index>`。
    """
    src = str(raw or '')
    if not src:
        return {'title': '', 'snippet': '', 'entries': []}

    outer = re.sub(r'<recorditem[\s\S]*?</recorditem>', '', src, flags=re.I)
    fwd_title = _forward_tag_text(outer, 'title')[:120]
    if fwd_title.lower() in _FORWARD_PLACEHOLDERS:
        fwd_title = ''
    raw_des = ''
    des_m = re.search(r'<des(?:\s[^>/]*)?>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?</des>', outer, flags=re.I)
    if des_m:
        raw_des = html.unescape(des_m.group(1) or '')
    des_lines = [sanitize_control_chars(ln) for ln in raw_des.replace('\r', '').split('\n')]
    des_lines = [ln for ln in des_lines if ln]
    fwd_snippet = des_lines[0][:120] if des_lines else ''

    record_inner = _extract_record_inner(src)
    if not record_inner:
        return {'title': fwd_title, 'snippet': fwd_snippet, 'entries': []}

    if not fwd_title:
        inner_head = re.sub(r'<datalist[\s\S]*?</datalist>', '', record_inner, flags=re.I)
        fwd_title = _forward_tag_text(inner_head, 'title')[:120]
        if fwd_title.lower() in _FORWARD_PLACEHOLDERS:
            fwd_title = ''
    if not fwd_snippet:
        inner_head = re.sub(r'<datalist[\s\S]*?</datalist>', '', record_inner, flags=re.I)
        desc_m = re.search(r'<desc(?:\s[^>/]*)?>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?</desc>', inner_head, flags=re.I)
        if desc_m:
            d_lines = [sanitize_control_chars(ln) for ln in html.unescape(desc_m.group(1) or '').replace('\r', '').split('\n')]
            d_lines = [ln for ln in d_lines if ln]
            if d_lines:
                fwd_snippet = d_lines[0][:120]

    kind_map = {'2': 'image', '4': 'video', '8': 'file'}
    entries: list[dict] = []
    for idx, (attrs, item_xml) in enumerate(xml_balanced_blocks(record_inner, 'dataitem', include_attrs=True)):
        dt_match = re.search(r'datatype\s*=\s*["\']?(\d+)["\']?', attrs or '')
        datatype = dt_match.group(1) if dt_match else '1'
        kind = kind_map.get(datatype)
        if not kind:
            continue
        name = _forward_tag_text(item_xml, 'datatitle', 'title')[:260]
        ext = _forward_tag_text(item_xml, 'datafmt')[:24]
        size = _parse_int_safe(_forward_tag_text(item_xml, 'datasize', 'fullsize'))
        md5_val = _forward_tag_text(item_xml, 'fullmd5', 'dataid').lower()
        if not re.fullmatch(r'[0-9a-f]{32}', md5_val):
            did_m = re.search(r'\bdataid\s*=\s*["\']([0-9a-fA-F]{32})["\']', attrs or '')
            md5_val = did_m.group(1).lower() if did_m else ''
        source = _forward_tag_text(item_xml, 'sourcename')[:60]
        src_time = _forward_tag_text(item_xml, 'sourcetime')[:40]
        entries.append({
            'index': idx,
            'datatype': datatype,
            'kind': kind,
            'name': name,
            'size': size,
            'ext': ext,
            'md5': md5_val,
            'source': source,
            'time': src_time,
        })

    return {'title': fwd_title, 'snippet': fwd_snippet, 'entries': entries}
