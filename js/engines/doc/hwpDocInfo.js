/* ============================================================
   hwpDocInfo.js — 한글(HWP 5.0) DocInfo 스트림의 그림 기록(HWPTAG_BIN_DATA) 읽기·확장자 고치기
   ------------------------------------------------------------
   워커 전용, UI 없음. 문서 엔진(compress.js)이 BMP 그림을 PNG·JPG 로 바꿀 때만 쓴다.
   DocInfo = 레코드의 연속. 레코드 헤더 4바이트: 태그 10비트 · 레벨 10비트 · 크기 12비트(0xFFF 면 뒤 4바이트가 크기).
   BIN_DATA(0x012) 레코드: 속성 UINT16(비트 0~3 종류: 0 링크 · 1 임베딩 · 2 스토리지)
     임베딩이면 이어서 BinData ID UINT16 · 확장자(글자 수 UINT16 + UTF-16LE). 그림 스트림 이름 = BIN%04X.확장자
   확장자는 '같은 글자 수'로만 바꾼다(bmp → png·jpg) — 레코드 크기·다른 레코드는 바이트 그대로.
   DocInfo 는 문서 압축 플래그(FileHeader 비트 0)면 raw deflate. 고친 뒤 같은 방식으로 다시 압축한다.
   ============================================================ */

const HWPTAG_BIN_DATA = 0x010 + 2;

/** 레코드 목록 [{ tag, at(내용 시작), size }]. 끝이 정확히 맞지 않으면 null (모르는 구조 → 손대지 않음) */
function records(d) {
  const dv = new DataView(d.buffer, d.byteOffset, d.byteLength);
  const out = [];
  let p = 0;
  while (p + 4 <= d.length) {
    const h = dv.getUint32(p, true);
    let size = h >>> 20;
    p += 4;
    if (size === 0xfff) {
      if (p + 4 > d.length) return null;
      size = dv.getUint32(p, true);
      p += 4;
    }
    out.push({ tag: h & 0x3ff, at: p, size });
    p += size;
  }
  return p === d.length ? out : null;
}

/**
 * DocInfo 를 연다.
 * @param raw        DocInfo 스트림 바이트
 * @param compressed 문서 압축 여부 (FileHeader 비트 0)
 * @returns {{ bins: Map<id, { at, ext }>, setExt(id, ext) → boolean, bytes() → Uint8Array } | null}
 *          레코드 구조가 맞지 않으면 null
 */
export function openDocInfo(raw, compressed, fflate) {
  let data;
  try { data = compressed ? fflate.inflateSync(raw) : raw.slice(); } catch { return null; }
  const recs = records(data);
  if (!recs) return null;
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const bins = new Map();
  for (const r of recs) {
    if (r.tag !== HWPTAG_BIN_DATA || r.size < 6) continue;
    if ((dv.getUint16(r.at, true) & 0xf) !== 1) continue;            // 임베딩만
    const id = dv.getUint16(r.at + 2, true);
    const n = dv.getUint16(r.at + 4, true);
    if (6 + n * 2 > r.size) return null;
    let ext = '';
    for (let k = 0; k < n; k++) ext += String.fromCharCode(dv.getUint16(r.at + 6 + k * 2, true));
    if (bins.has(id)) return null;                                     // 같은 ID 두 번 = 모르는 구조
    bins.set(id, { at: r.at + 6, ext, len: n });
  }
  let changed = 0;
  return {
    bins,
    /** 확장자를 같은 글자 수로 바꾼다. 못 하면 false */
    setExt(id, ext) {
      const b = bins.get(id);
      if (!b || b.len !== ext.length) return false;
      for (let k = 0; k < ext.length; k++) dv.setUint16(b.at + k * 2, ext.charCodeAt(k), true);
      b.ext = ext;
      changed++;
      return true;
    },
    get changed() { return changed; },
    /** 다시 쓸 바이트 (원래 압축이었으면 다시 raw deflate) + 풀어서 확인 */
    bytes() {
      const out = compressed ? fflate.deflateSync(data, { level: 9 }) : data;
      if (compressed) {
        const back = fflate.inflateSync(out);
        if (back.length !== data.length || back.some((v, i) => v !== data[i])) throw new Error('DocInfo re-deflate mismatch');
      }
      return out;
    },
  };
}

/** 'BIN000A.bmp' → { id: 10, ext: 'bmp' } (형식이 다르면 null) */
export function parseBinName(name) {
  const m = /^BIN([0-9A-F]{4})\.([A-Za-z0-9]+)$/i.exec(name || '');
  return m ? { id: parseInt(m[1], 16), ext: m[2] } : null;
}
