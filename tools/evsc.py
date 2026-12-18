"""
Read and rewrite EVSC scenario scripts (adv/scenario/*.evsc.bytes; the m_Script of the TextAsset in the asset file).

Format (EVSC4.00, little endian), found by comparing the Japanese and English versions of the same scenario:
    0   "EVSC4.00"
    8   9 x uint32: header size (44), number of 8-byte words, string table start, string table size,
        file size, 0, file size, 0, 2048
    44  words, 8 bytes each: [type (1 byte)][ff ff ff][value (uint32)]
        type 0 starts an instruction (value bytes: opcode, 0, number of arguments, 0); the arguments follow.
        type 1 is a number, type 3 a string (value = offset in the string table)
    string table: UTF-8 strings ending with a 0 byte, each padded with 0 bytes to a multiple of 4
Text: instruction 31 (6 arguments): argument 0 the speaker name, argument 1 the line ("$n" is a line break).
"<name></name>" is the player's name.
Replacing the Japanese strings of a scenario with the English ones by rebuild() gives the official English file byte for byte.
"""
import struct

MESSAGE = (31, 6)


def parse(b):
    if b[:8] != b'EVSC4.00':
        raise ValueError('not EVSC4.00')
    hdr = list(struct.unpack('<9I', b[8:44]))
    words = [b[i:i + 8] for i in range(hdr[0], hdr[2], 8)]
    if len(words) != hdr[1] or any(len(w) != 8 for w in words):
        raise ValueError('unexpected EVSC layout')
    return hdr, words, b[hdr[2]:hdr[2] + hdr[3]]


def _is_operand(w):
    return w[1:4] == b'\xff\xff\xff'


def strings(b):
    """[(word index, (opcode, number of arguments), argument position, text)] for every string argument"""
    hdr, words, tbl = parse(b)
    out = []
    op = None
    pos = 0
    for i, w in enumerate(words):
        if not _is_operand(w):
            continue
        if w[0] == 0:
            op = (w[4], w[6])
            pos = 0
            continue
        if w[0] == 3:
            off = struct.unpack('<I', w[4:])[0]
            out.append((i, op, pos, tbl[off:tbl.index(b'\0', off)].decode('utf-8')))
        pos += 1
    return out


def messages(b):
    """{word index: text} of the speaker names and lines (instruction 31)"""
    return {i: s for i, op, pos, s in strings(b) if op == MESSAGE and pos in (0, 1)}


def rebuild(b, repl):
    """repl: {word index: new text} for string arguments. Returns the new EVSC bytes.
    A table entry whose references are all replaced by the same text takes the new text in place; the rest keep their order"""
    hdr, words, tbl = parse(b)
    entries = []
    pos = 0
    while pos < len(tbl):
        end = tbl.index(b'\0', pos)
        entries.append((pos, tbl[pos:end]))
        pos = (end + 1 + 3) & ~3
    refs = {i: struct.unpack('<I', w[4:])[0] for i, w in enumerate(words) if _is_operand(w) and w[0] == 3}
    by_off = {}
    for i, off in refs.items():
        by_off.setdefault(off, set()).add(repl.get(i))
    new = bytearray()

    def add(s):
        o = len(new)
        new.extend(s + b'\0')
        while len(new) % 4:
            new.append(0)
        return o
    newoff = {}
    for off, s in entries:
        r = by_off.get(off, {None})
        newoff[off] = add(next(iter(r)).encode('utf-8') if len(r) == 1 and None not in r else s)
    words = list(words)
    for i, off in refs.items():
        o = add(repl[i].encode('utf-8')) if i in repl and len(by_off[off]) > 1 else newoff[off]
        words[i] = words[i][:4] + struct.pack('<I', o)
    code = b''.join(words)
    hdr[2] = hdr[0] + len(code)
    hdr[3] = len(new)
    hdr[4] = hdr[6] = hdr[2] + len(new)
    return b[:8] + struct.pack('<9I', *hdr) + code + bytes(new)


def pad_speakers(b, pad):
    """EVSC bytes with pad added before each speaker name (argument 0 of instruction 31). Empty names and names already
    starting with pad stay as they are. Returns b itself when nothing is added"""
    repl = {i: pad + s for i, op, pos, s in strings(b) if op == MESSAGE and pos == 0 and s and not s.startswith(pad)}
    return rebuild(b, repl) if repl else b


def asset_script(data):
    """EVSC bytes of an asset file (bytes, gzip or not)"""
    import gzip
    import UnityPy
    if data[:2] == b'\x1f\x8b':
        data = gzip.decompress(data)
    for o in UnityPy.load(data).objects:
        if o.type.name == 'TextAsset':
            s = o.read_typetree()['m_Script']
            return s.encode('utf-8', 'surrogateescape') if isinstance(s, str) else s
    return None
