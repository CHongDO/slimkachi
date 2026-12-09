#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
check_hwp.py — 한글(HWP 5.0) 문서의 그림 기록이 서로 맞는지 확인하는 도구 (개발용, 사이트와 무관)

  python tools/check_hwp.py 문서.hwp                 # 한 파일 검사
  python tools/check_hwp.py 원본.hwp 결과.hwp        # 결과 검사 + 원본과 비교(BinData 크기표, 나머지 스트림 바이트 비교)

확인하는 것
  1. 스트림 목록 (BinData/* 는 저장 크기·압축 여부·실제 형식·가로×세로)
  2. DocInfo 의 HWPTAG_BIN_DATA 레코드마다 ID·종류·확장자
  3. 레코드 확장자 = 스트림 이름 BIN%04X.확장자 인지, 스트림 실제 내용 형식과 맞는지
  4. (비교 시) BinData 말고 다른 스트림이 바이트까지 같은지, DocInfo 는 확장자 글자 말고 같은지

필요: pip install olefile
종료 코드: 문제 없으면 0, 불일치가 있으면 1
"""
import struct
import sys
import zlib

try:
    import olefile
except ImportError:
    sys.exit('olefile 이 필요합니다: pip install olefile')

HWPTAG_BEGIN = 0x010
HWPTAG_BIN_DATA = HWPTAG_BEGIN + 2
BIN_TYPE = {0: 'LINK', 1: 'EMBEDDING', 2: 'STORAGE'}
# 확장자 → 실제 형식 이름
EXT_FORMAT = {'bmp': 'bmp', 'jpg': 'jpeg', 'jpeg': 'jpeg', 'png': 'png', 'gif': 'gif',
              'tif': 'tiff', 'tiff': 'tiff', 'wmf': 'wmf', 'emf': 'emf'}


def inflate(raw):
    try:
        return zlib.decompress(raw, -15)
    except zlib.error:
        return None


def sniff(b):
    if b[:2] == b'BM':
        return 'bmp'
    if b[:3] == b'\xff\xd8\xff':
        return 'jpeg'
    if b[:8] == b'\x89PNG\r\n\x1a\n':
        return 'png'
    if b[:4] in (b'GIF8',):
        return 'gif'
    if b[:4] in (b'II*\x00', b'MM\x00*'):
        return 'tiff'
    if b[:4] == b'\xd7\xcd\xc6\x9a' or b[:4] == b'\x01\x00\x09\x00':
        return 'wmf'
    if b[:4] == b'\x01\x00\x00\x00' and b[40:44] == b' EMF':
        return 'emf'
    return '?'


def dims(b, fmt):
    try:
        if fmt == 'bmp':
            w, h = struct.unpack('<ii', b[18:26])
            bpp = struct.unpack('<H', b[28:30])[0]
            return f'{w}×{abs(h)} {bpp}bit'
        if fmt == 'png':
            w, h = struct.unpack('>II', b[16:24])
            return f'{w}×{h}'
        if fmt == 'jpeg':
            p = 2
            while p + 9 < len(b):
                if b[p] != 0xff:
                    return ''
                m = b[p + 1]
                if m in (0xd8, 0x01) or 0xd0 <= m <= 0xd7:
                    p += 2
                    continue
                ln = struct.unpack('>H', b[p + 2:p + 4])[0]
                if 0xc0 <= m <= 0xcf and m not in (0xc4, 0xc8, 0xcc):
                    h, w = struct.unpack('>HH', b[p + 5:p + 9])
                    return f'{w}×{h}'
                p += 2 + ln
    except struct.error:
        pass
    return ''


def read_stream(ole, path):
    return ole.openstream(path).read()


def doc_compressed(ole):
    fh = read_stream(ole, 'FileHeader')
    return bool(struct.unpack('<I', fh[36:40])[0] & 1)


def records(data):
    """DocInfo 레코드 (tag, level, payload 시작, 크기)"""
    p = 0
    out = []
    while p + 4 <= len(data):
        h = struct.unpack('<I', data[p:p + 4])[0]
        tag, level, size = h & 0x3ff, (h >> 10) & 0x3ff, h >> 20
        p += 4
        if size == 0xfff:
            size = struct.unpack('<I', data[p:p + 4])[0]
            p += 4
        out.append((tag, level, p, size))
        p += size
    if p != len(data):
        raise ValueError(f'DocInfo 레코드 끝이 맞지 않음 ({p} != {len(data)})')
    return out


def bin_records(docinfo):
    out = []
    for tag, level, p, size in records(docinfo):
        if tag != HWPTAG_BIN_DATA:
            continue
        rec = docinfo[p:p + size]
        prop = struct.unpack('<H', rec[0:2])[0]
        typ = prop & 0xf
        comp = (prop >> 4) & 0x3
        item = {'type': BIN_TYPE.get(typ, str(typ)), 'comp': ('기본', '압축', '압축 안 함', '?')[comp], 'id': None, 'ext': None}
        if typ in (1, 2):
            item['id'] = struct.unpack('<H', rec[2:4])[0]
        if typ == 1:
            n = struct.unpack('<H', rec[4:6])[0]
            item['ext'] = rec[6:6 + n * 2].decode('utf-16-le')
        out.append(item)
    return out


def load(path):
    ole = olefile.OleFileIO(path)
    comp = doc_compressed(ole)
    streams = {}
    for parts in ole.listdir(streams=True, storages=False):
        name = '/'.join(parts)
        streams[name] = read_stream(ole, name)
    raw_di = streams.get('DocInfo')
    docinfo = (inflate(raw_di) if comp else raw_di) if raw_di is not None else None
    ole.close()
    return {'compressed': comp, 'streams': streams, 'docinfo': docinfo}


def bin_info(raw):
    inf = inflate(raw)
    if inf is not None and sniff(inf) != '?':
        return True, inf
    return False, raw


def check(path):
    print(f'\n=== {path}')
    d = load(path)
    print(f'문서 압축: {"예" if d["compressed"] else "아니오"}  · 스트림 {len(d["streams"])}개')
    problems = 0
    bins = {}
    print('\n[스트림]')
    for name, raw in sorted(d['streams'].items()):
        if name.startswith('BinData/'):
            deflated, data = bin_info(raw)
            fmt = sniff(data)
            bins[name.split('/', 1)[1]] = (fmt, deflated)
            print(f'  {name:28} {len(raw):>12,} B  {"압축" if deflated else "    "}  {fmt:5} {dims(data, fmt)}')
        else:
            print(f'  {name:28} {len(raw):>12,} B')

    print('\n[DocInfo BIN_DATA]')
    if d['docinfo'] is None:
        print('  DocInfo 를 읽지 못함')
        return 1
    try:
        items = bin_records(d['docinfo'])
    except ValueError as e:
        print('  ✗', e)
        return 1
    used = set()
    for it in items:
        if it['type'] != 'EMBEDDING':
            print(f'  {it["type"]:9} id={it["id"]}  (스트림 확인 안 함)')
            continue
        want = f'BIN{it["id"]:04X}.{it["ext"]}'
        hit = next((n for n in bins if n.lower() == want.lower()), None)
        msg = []
        if hit is None:
            msg.append(f'스트림 없음({want})')
        else:
            used.add(hit)
            if hit != want:
                msg.append(f'대소문자 다름({hit})')
            fmt = bins[hit][0]
            if EXT_FORMAT.get(it['ext'].lower()) not in (None, fmt):
                msg.append(f'내용 형식 {fmt} ≠ 확장자 {it["ext"]}')
        ok = not msg or msg == [f'대소문자 다름({hit})']
        if not ok:
            problems += 1
        print(f'  {"OK" if ok else "✗ "}  id={it["id"]:<4} ext={it["ext"]:5} 압축={it["comp"]:6} → {hit or want}  {" · ".join(msg)}')
    for n in sorted(set(bins) - used):
        print(f'  ?   레코드 없는 스트림: BinData/{n}')
    print(f'\n결과: {"문제 없음" if not problems else f"불일치 {problems}건"}')
    return 1 if problems else 0


def compare(a_path, b_path):
    a, b = load(a_path), load(b_path)
    print('\n=== 원본 ↔ 결과 비교')
    bad = 0
    an = {k for k in a['streams'] if not k.startswith('BinData/')}
    bn = {k for k in b['streams'] if not k.startswith('BinData/')}
    if an != bn:
        print('  ✗ BinData 밖 스트림 목록이 다름:', sorted(an ^ bn))
        bad += 1
    for k in sorted(an & bn):
        if k == 'DocInfo':
            continue
        if a['streams'][k] != b['streams'][k]:
            print(f'  ✗ {k} 바이트가 다름')
            bad += 1
    # DocInfo: 레코드 수와, 바뀐 바이트가 BIN_DATA 확장자 글자뿐인지
    da, db = a['docinfo'], b['docinfo']
    if len(da) != len(db):
        print(f'  ✗ DocInfo(풀었을 때) 길이 다름 {len(da)} → {len(db)}')
        bad += 1
    else:
        diff = [i for i in range(len(da)) if da[i] != db[i]]
        allowed = set()
        for tag, level, p, size in records(db):
            if tag == HWPTAG_BIN_DATA:
                rec = db[p:p + size]
                if struct.unpack('<H', rec[0:2])[0] & 0xf == 1:
                    n = struct.unpack('<H', rec[4:6])[0]
                    allowed.update(range(p + 6, p + 6 + n * 2))
        stray = [i for i in diff if i not in allowed]
        print(f'  DocInfo: 다른 바이트 {len(diff)}개, 확장자 칸 밖 {len(stray)}개')
        if stray:
            bad += 1
    print('  BinData 밖 스트림:', '모두 같음' if not bad else f'다른 곳 {bad}건')

    # BinData 크기 표 (번호 기준으로 짝짓기)
    def by_id(d):
        out = {}
        for k, v in d['streams'].items():
            if k.startswith('BinData/'):
                n = k.split('/', 1)[1]
                out[n.split('.')[0].upper()] = (n, v)
        return out
    ia, ib = by_id(a), by_id(b)
    print(f'\n  {"원본":18} {"원본 크기":>14}   {"결과":18} {"결과 크기":>14}  {"감소":>7}')
    ta = tb = 0
    for key in sorted(set(ia) | set(ib)):
        na, va = ia.get(key, ('-', b''))
        nb, vb = ib.get(key, ('-', b''))
        ta += len(va)
        tb += len(vb)
        red = f'{(1 - len(vb) / len(va)) * 100:6.1f}%' if va else ''
        print(f'  {na:18} {len(va):>14,}   {nb:18} {len(vb):>14,}  {red}')
    print(f'  {"합계":18} {ta:>14,}   {"":18} {tb:>14,}  {(1 - tb / ta) * 100 if ta else 0:6.1f}%')
    import os
    sa, sb = os.path.getsize(a_path), os.path.getsize(b_path)
    print(f'  파일 전체: {sa:,} B → {sb:,} B ({(1 - sb / sa) * 100:.1f}% 감소)')
    return 1 if bad else 0


def main():
    if len(sys.argv) not in (2, 3):
        sys.exit(__doc__)
    if hasattr(sys.stdout, 'reconfigure'):
        sys.stdout.reconfigure(encoding='utf-8')
    rc = check(sys.argv[-1])
    if len(sys.argv) == 3:
        rc |= compare(sys.argv[1], sys.argv[2])
    sys.exit(rc)


if __name__ == '__main__':
    main()
