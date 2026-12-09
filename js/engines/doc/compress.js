/* ============================================================
   compress.js — 문서 용량 줄이기 엔진 (HWP·HWPX·DOCX·PPTX·XLSX, 워커 전용, UI 없음)
   ------------------------------------------------------------
   원리: 문서 안에 든 사진(JPG·PNG)만 꺼내 같은 형식으로 다시 압축하고 제자리에 넣는다.
     · 글자·표·서식·구조·다른 항목은 건드리지 않는다. 형식 변환(HWP→PDF 등)도 하지 않는다.
     · 사진 압축은 사진 엔진(compressImage, 자동 화질 탐색)을 그대로 쓴다. 형식은 원본과 같게(format 'same').
       해상도는 모드별 긴 변 상한으로만 줄인다 — 문서는 표시 크기를 따로 저장하므로 보이는 크기는 그대로.
     · 결과 사진이 원본보다 작을 때만 바꾼다. EMF·WMF·SVG 같은 벡터 그림·GIF 등은 그대로.
     · BMP 는 한글(HWP 5.0)에서만 PNG(무손실)·JPG(화질 기준 통과)로 바꾼다 — 둘 중 작은 것, JPG 는 PNG 보다 5% 이상
       작을 때만, 투명한 BMP 는 PNG 만. 스트림 이름(BIN0007.bmp → .png/.jpg)과 DocInfo 의 BIN_DATA 확장자를
       같은 글자 수로 함께 고친다. 둘 중 하나라도 못 고치면 그 그림은 건너뛴다(깨진 문서를 만들지 않는 게 먼저).
       HWPX·DOCX·PPTX·XLSX 의 BMP 는 그대로(준비 중).
     · 회전 정보가 있는 JPG·CMYK JPG 는 그대로 둔다(뷰어마다 다르게 보일 수 있어서).
     · 사진은 한 장씩 처리하고 바로 놓아준다(메모리).
     · 문서 전체가 거의 안 줄면(3% 미만) 원본 유지.
   compressDoc(file, { mode }, ctx) → result (+ images 통계, 가장 큰 사진 전후 비교용 Blob)
   ============================================================ */

import { openDoc, photoType, isBmp } from './open.js';
import { patchZip } from './zip.js';
import { writeCfb, canRename, findEntry } from './cfb.js';
import { openDocInfo, parseBinName } from './hwpDocInfo.js';
import { compressImage } from '../imageCompress.js';
import { stripMetadata } from '../../shared/image/metadata.js';
import { decodeImage, detectAlpha, targetFor, searchQuality } from '../../shared/image/pipeline.js';
import { optimisePng } from '../../shared/image/codecs.js';
import { t as tx } from '../../i18n/index.js';

const MAX_EDGE = { size: 2000, balanced: 2560, quality: 0 };   // 0 = 줄이지 않음
const MIN_GAIN = 0.03;
const MIME = {
  hwp: 'application/x-hwp', hwpx: 'application/hwp+zip',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};
const IMG_MIME = { jpeg: 'image/jpeg', png: 'image/png', bmp: 'image/bmp' };
const MIN_LOSSY_GAIN = 0.05;   // JPG 는 PNG(무손실)보다 5% 이상 작을 때만 (사진 엔진과 같은 규칙)

/** JPEG 성분 수 (SOF). 4 = CMYK */
function jpegComponents(b) {
  let p = 2;
  while (p + 9 < b.length) {
    if (b[p] !== 0xff) return 0;
    const m = b[p + 1];
    if (m === 0xd8 || (m >= 0xd0 && m <= 0xd7) || m === 0x01) { p += 2; continue; }
    if (m === 0xd9 || m === 0xda) return 0;
    const len = (b[p + 2] << 8) | b[p + 3];
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return b[p + 9];
    p += 2 + len;
  }
  return 0;
}

/** 사진 한 장을 같은 형식으로 줄인다. 못 줄이면 null */
async function shrink(bytes, mode, ctx) {
  const t = photoType(bytes);
  if (!t) return null;
  if (t === 'jpeg') {
    if (stripMetadata('jpeg', bytes).orientation !== 1) return null;
    if (jpegComponents(bytes) === 4) return null;
  }
  const r = await compressImage(new Blob([bytes], { type: IMG_MIME[t] }), { mode, format: 'same', maxDim: MAX_EDGE[mode] ?? 2000 }, ctx);
  if (!r.bytes || r.bytes.length >= bytes.length) return null;
  return { bytes: r.bytes, type: t, width: r.width, height: r.height, origWidth: r.origWidth, origHeight: r.origHeight };
}

/**
 * BMP 의 투명 여부를 파일 헤더·픽셀로 직접 본다.
 *   'opaque' 투명 없음 (24비트 이하, 알파 칸 없음, 알파 값이 전부 최대)
 *   'zero'   알파 값이 전부 0 — 윈도우 BMP 는 알파 칸을 안 쓰고 0 으로 채운 경우가 많다 → 투명 없음으로 본다
 *            (브라우저는 알파 칸을 지정한 BMP 를 통째로 투명하게 풀어 버리므로 fillAlpha 로 채운 복사본을 푼다)
 *   'alpha'  실제로 투명한 곳이 있음 → PNG 만
 *   null     모르는 구조(압축 BMP 안의 JPEG·PNG 등) → 건드리지 않음
 * { state, mask, off, n } — fillAlpha 가 쓸 위치 정보 */
export function bmpAlpha(b) {
  if (b.length < 54) return null;
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const dib = dv.getUint32(14, true);
  if (dib === 12) return { state: 'opaque' };                         // OS/2 헤더: 알파 없음
  if (dib < 40 || 14 + dib > b.length) return null;
  const w = dv.getInt32(18, true), h = Math.abs(dv.getInt32(22, true));
  const bpp = dv.getUint16(28, true), comp = dv.getUint32(30, true);
  if (comp === 4 || comp === 5) return null;                         // BMP 안에 JPEG·PNG
  if (bpp !== 16 && bpp !== 32) return { state: 'opaque' };
  let mask = 0;
  if (comp === 0) mask = bpp === 32 ? 0xff000000 : 0;
  else if (comp === 3 || comp === 6) {
    const at = dib >= 56 ? 14 + 52 : comp === 6 ? 14 + dib + 12 : 0;
    mask = at && at + 4 <= b.length ? dv.getUint32(at, true) : 0;
  } else return null;
  if (!mask) return { state: 'opaque' };
  if (bpp === 16) return { state: 'alpha' };                         // 드묾 — 안전하게 PNG 만
  const off = dv.getUint32(10, true);
  const n = w * h;
  if (!(w > 0) || off + n * 4 > b.length) return null;
  let zero = true, full = true;
  for (let i = 0; i < n && (zero || full); i++) {
    const a = (dv.getUint32(off + i * 4, true) & mask) >>> 0;
    if (a !== 0) zero = false;
    if (a !== mask >>> 0) full = false;
  }
  return { state: zero ? 'zero' : full ? 'opaque' : 'alpha', mask: mask >>> 0, off, n };
}

/** 알파 값이 전부 0 인 32비트 BMP 의 복사본에서 알파를 최대로 채운다 (원본 바이트는 그대로) */
function fillAlpha(b, { mask, off, n }) {
  const c = b.slice();
  const dv = new DataView(c.buffer, c.byteOffset, c.byteLength);
  for (let i = 0; i < n; i++) dv.setUint32(off + i * 4, (dv.getUint32(off + i * 4, true) | mask) >>> 0, true);
  return c;
}

/**
 * BMP 한 장을 PNG·JPG 로. 못 줄이면 null.
 * PNG = 무손실(oxipng), JPG = 사진 엔진과 같은 화질 기준 품질 탐색(통과 못 하면 후보 아님). 해상도는 모드별 긴 변 상한까지만.
 */
async function shrinkBmp(bytes, mode) {
  const alpha = bmpAlpha(bytes);
  if (!alpha) return null;
  const input = alpha.state === 'zero' ? fillAlpha(bytes, alpha) : bytes;
  const { img, origWidth, origHeight } = await decodeImage(input, 'bmp', MAX_EDGE[mode] ?? 2000);
  const decodedAlpha = detectAlpha(img.data);
  // 투명 없음으로 봤는데 투명하게 풀렸거나(색이 사라졌을 수 있음), 투명이 있는데 브라우저가 알파를 버렸다면
  // (32비트 BI_RGB — 투명을 지킬 수 없음) 그 그림은 건너뛴다
  if ((alpha.state === 'alpha') !== decodedAlpha) return null;
  const level = img.width * img.height > 4_000_000 ? 1 : 2;
  const png = await optimisePng(img, level);
  let jpg = null;
  if (!decodedAlpha) {
    const { target, scale } = targetFor(mode, img);
    const r = await searchQuality('jpeg', img, mode, target, true, scale);
    if (r) jpg = r.bytes;
  }
  const useJpg = jpg && jpg.length <= png.length * (1 - MIN_LOSSY_GAIN);
  return {
    bytes: useJpg ? jpg : png, type: useJpg ? 'jpeg' : 'png', ext: useJpg ? 'jpg' : 'png',
    width: img.width, height: img.height, origWidth, origHeight,
  };
}

export async function compressDoc(file, options, ctx) {
  const mode = MAX_EDGE[options.mode] !== undefined ? options.mode : 'size';
  const src = new Uint8Array(await file.arrayBuffer());
  ctx.progress(tx('doc.001'), 0.03);
  const doc = await openDoc(src, file.name);
  const ext = doc.ext;
  const list = doc.images;
  const quiet = { progress: () => {}, thumb: () => {} };
  const repl = new Map();
  const renames = new Map();
  let compressed = 0, photos = 0, best = null;
  // 한글(HWP 5.0) BMP: DocInfo 를 처음 만날 때 한 번 연다 (null = 구조를 몰라 BMP 는 건드리지 않음)
  let docInfo, docInfoEntry = null;
  const bmpKeys = [];
  const bmp = { png: 0, jpg: 0 };
  const getDocInfo = () => {
    if (docInfo === undefined) {
      docInfoEntry = findEntry(doc.cfb, 'DocInfo');
      docInfo = docInfoEntry ? openDocInfo(doc.cfb.data(docInfoEntry.index), doc.compressed, doc.fflate) : null;
    }
    return docInfo;
  };

  for (let i = 0; i < list.length; i++) {
    const im = list[i];
    ctx.progress(tx('doc.002', { p: i + 1, listCount: list.length }), 0.05 + 0.88 * (i / Math.max(1, list.length)));
    let data, deflated = false;
    if (doc.container === 'zip') data = doc.read(im.key);
    else ({ data, deflated } = doc.readHwp(im.key));
    if (doc.container === 'cfb' && isBmp(data) && /\.bmp$/i.test(im.name)) {
      // 이름 BIN%04X.bmp · DocInfo 에 같은 ID 의 'bmp' 기록 · 이름을 바꿔도 트리 순서 그대로 — 셋 다 맞을 때만
      const id = parseBinName(im.name);
      const info = getDocInfo();
      const rec = id && info && info.bins.get(id.id);
      const newName = (e) => im.name.slice(0, -3) + e;
      if (!rec || rec.ext.toLowerCase() !== 'bmp' || !canRename(doc.cfb, im.key, newName('png')) || !canRename(doc.cfb, im.key, newName('jpg'))) continue;
      photos++;
      let r = null;
      try { r = await shrinkBmp(data, mode); } catch (err) { console.warn('BMP 하나를 건너뜀:', im.name, err && err.message); }
      if (!r) continue;
      const stored = deflated ? doc.fflate.deflateSync(r.bytes, { level: 9 }) : r.bytes;
      if (stored.length >= doc.cfb.entries[im.key].size) continue;   // 원본 BMP 보다 작을 때만
      if (!info.setExt(id.id, r.ext)) continue;
      repl.set(im.key, stored);
      renames.set(im.key, newName(r.ext));
      bmpKeys.push(im.key);
      bmp[r.ext]++;
      compressed++;
      if (!best || data.length > best.before.length) best = { name: im.name, before: data, after: r.bytes, srcType: 'bmp', ...r };
      data = null;
      continue;
    }
    if (!photoType(data)) continue;
    photos++;
    let r = null;
    try { r = await shrink(data, mode, quiet); } catch (err) { console.warn('사진 하나를 건너뜀:', im.name, err && err.message); }
    if (!r) continue;
    compressed++;
    if (doc.container === 'zip') repl.set(im.key, r.bytes);
    else repl.set(im.key, deflated ? doc.fflate.deflateSync(r.bytes, { level: 9 }) : r.bytes);
    // 결과 화면 비교용: 원본이 가장 큰 사진 하나만 기억
    if (!best || data.length > best.before.length) best = { name: im.name, before: data, after: r.bytes, srcType: r.type, ...r };
    data = null;   // 한 장씩 놓아준다
  }

  ctx.progress(tx('doc.003'), 0.95);
  // BMP 를 바꿨다면 DocInfo 확장자도 함께. 다시 압축해 확인이 안 되면 BMP 변경 전체를 되돌린다.
  if (bmpKeys.length) {
    try { repl.set(docInfoEntry.index, docInfo.bytes()); }
    catch (err) {
      console.warn('DocInfo 를 다시 쓰지 못해 BMP 변경을 되돌림:', err && err.message);
      for (const k of bmpKeys) { repl.delete(k); renames.delete(k); }
      compressed -= bmpKeys.length;
      bmp.png = bmp.jpg = 0;
      if (best && best.srcType === 'bmp') best = null;
    }
  }
  let out = src;
  if (repl.size) {
    out = doc.container === 'zip'
      ? patchZip(src, doc.zip, repl, doc.fflate, { store: ext === 'hwpx' ? ['mimetype'] : [] })
      : writeCfb(doc.cfb, repl, renames);
  }

  const bmpCount = bmp.png + bmp.jpg;
  const images = { total: list.length, photos, compressed, ...(bmpCount ? { bmp } : {}) };
  const compare = best ? {
    name: best.name,
    before: new Blob([best.before], { type: IMG_MIME[best.srcType] }),
    after: new Blob([best.after], { type: IMG_MIME[best.type] }),
    beforeSize: best.before.length, afterSize: best.after.length,
    width: best.width, height: best.height, origWidth: best.origWidth, origHeight: best.origHeight,
  } : null;

  if (!repl.size || out.length > src.length * (1 - MIN_GAIN)) {
    return {
      kind: 'original', size: src.length, mime: MIME[ext], ext, images, compare: null,
      note: tx('doc.004'),
    };
  }
  return {
    kind: 'lossy', bytes: out, size: out.length, mime: MIME[ext], ext, images, compare,
    note: tx('doc.005', { compressed }) + (bmpCount ? ' · ' + tx('doc.006', { n: bmpCount, png: bmp.png, jpg: bmp.jpg }) : ''),
  };
}
