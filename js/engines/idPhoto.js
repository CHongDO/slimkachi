/* ============================================================
   idPhoto.js — 증명사진 만들기 엔진 (UI 없음, 워커 안에서만 import)
   ------------------------------------------------------------
   makeIdPhoto(file, options, ctx)
     options = {
       crop:   { x, y, w, h }   회전·반전을 적용한 화면 기준 0~1 비율 (cropBox.js 가 만든 값)
       rotate: 0|90|180|270      시계 방향 회전 (사진 자체의 EXIF 회전은 디코딩 때 이미 반영됨)
       flip:   boolean           좌우 반전 (회전 뒤에)
       out:    { w, h, dpi }     규격 픽셀·인쇄 해상도 (idPhotoSpecs.resolveSpec)
       targetBytes: number       0 이면 용량 목표 없음. 해상도는 규격으로 고정이라 품질만 맞춘다
       layout: boolean           인화용 4×6인치 배치 파일도 만들기
       bg:     '#rrggbb'         투명 부분·인화 용지 바탕색 (theme.css --jpg-fill-default)
       cut:    '#rrggbb'         자르기선 색 (theme.css --idphoto-cutline)
     }
   흐름: 디코딩(EXIF 회전 반영) → 회전·반전·자르기 → 절반씩 축소(2배 안쪽까지) → Lanczos3 로 규격 픽셀
         (원본이 규격보다 작으면 확대 — 증명사진은 규격이 목적이라 '업스케일 금지'의 예외, upscaled 로 알림)
         → JPG(화질 기준을 통과하는 가장 낮은 품질, 고정 품질 없음) → JFIF 에 dpi 기록
   result = { kind: 'idphoto', parts: [{ bytes, role: 'photo'|'sheet', width, height, size, count? }], ... }
   파일은 이 워커 안에서만 다뤄지며 어디로도 전송되지 않습니다.
   ============================================================ */

import { detectType, setJpegDpi } from '../shared/image/metadata.js';
import { encode } from '../shared/image/codecs.js';
import {
  QUALITY_RANGE, targetFor, decodeSource, closeSource, resizeTo, searchQuality, fitUnder, score, passes, parseColor,
} from '../shared/image/pipeline.js';
import { lanczosResize } from '../shared/image/resample.js';
import { printLayout, sheetPx, PRINT } from '../shared/idPhotoSpecs.js';
import { t as tx } from '../i18n/index.js';

const MODE = 'quality';        // 목표 용량이 없을 때 저장 화질 기준 (작은 사진이라 4:4:4 · 높은 기준)
const TARGET_MODE = 'size';    // 목표 용량을 맞출 때 화질 하한 (사진 크기 조절의 목표 용량과 같은 기준)
const ROT = new Set([0, 90, 180, 270]);

export async function makeIdPhoto(file, o, ctx) {
  const out = o.out || {};
  const OW = Math.round(out.w), OH = Math.round(out.h), dpi = Math.round(out.dpi) || 300;
  if (!(OW > 0 && OH > 0)) throw new Error(tx('idp.020'));
  const rotate = ROT.has(o.rotate) ? o.rotate : 0;
  const bg = parseColor(o.bg);
  const src = new Uint8Array(await file.arrayBuffer());
  const type = detectType(src);
  if (type === 'svg' || type === 'psd') throw Object.assign(new Error(tx('thumb.001')), { notice: true });

  ctx.progress(tx('cmp.003'), 0.04);
  const source = await decodeSource(src, type);
  let cropped;
  let cw, ch;
  try {
    // 회전한 화면 기준 크기
    const SW = source.width, SH = source.height;
    const VW = rotate % 180 ? SH : SW, VH = rotate % 180 ? SW : SH;
    const c = clampCrop(o.crop, VW, VH, OW / OH);
    cw = c.w; ch = c.h;
    ctx.progress(tx('idp.021'), 0.1);
    cropped = await cropView(source, { VW, VH, rotate, flip: !!o.flip, crop: c, bg });
  } finally {
    closeSource(source);
  }

  // 규격 픽셀로: 크게 줄일 때는 절반씩 먼저(계단 방지·빠름), 마지막은 Lanczos3 (확대도 같은 방법)
  ctx.progress(tx('idp.022', { w: OW, h: OH }), 0.2);
  let k = 0;
  while (cw / 2 ** (k + 1) >= OW * 2 && ch / 2 ** (k + 1) >= OH * 2) k++;
  const mid = k ? await resizeTo(cropped, Math.round(cw / 2 ** k), Math.round(ch / 2 ** k)) : await bitmapData(cropped, cw, ch);
  if (cropped.close) cropped.close();
  const img = lanczosResize(mid, OW, OH);
  const upscaled = cw < OW || ch < OH;

  // 저장 (JPG)
  const enc = o.targetBytes > 0 ? await encodeTarget(img, Math.floor(o.targetBytes), ctx) : await encodeBest(img, ctx);
  const photo = setJpegDpi(enc.bytes, dpi);
  const parts = [{ bytes: photo, role: 'photo', width: OW, height: OH, size: photo.length }];

  // 인화용 배치 (4×6인치, 300dpi) — 같은 사진을 같은 품질로 (품질을 따로 고정하지 않고 위에서 찾은 값을 쓴다)
  // 규격 dpi 가 용지 dpi 와 다르면(직접 입력) 인쇄 cm 가 같도록 용지용 픽셀로 다시 맞춘다
  let sheet = null;
  if (o.layout) {
    ctx.progress(tx('idp.023'), 0.94);
    const sp = sheetPx(OW, OH, dpi);
    const L = printLayout(sp.w, sp.h);
    if (L) {
      const tile = sp.w === OW && sp.h === OH ? img : lanczosResize(img, sp.w, sp.h);
      const data = composeSheet(tile, L, bg, parseColor(o.cut));
      const bytes = setJpegDpi(await encode('jpeg', data, enc.quality, enc.mode), PRINT.dpi);
      parts.push({ bytes, role: 'sheet', width: L.W, height: L.H, size: bytes.length, count: L.count });
      sheet = { width: L.W, height: L.H, count: L.count };
    } else {
      sheet = { count: 0 };
    }
  }

  return {
    kind: 'idphoto', parts,
    size: photo.length, mime: 'image/jpeg', ext: 'jpg',
    width: OW, height: OH, dpi, crop: { width: cw, height: ch }, upscaled,
    quality: enc.quality, ssim: enc.ssim, targetBytes: o.targetBytes > 0 ? Math.floor(o.targetBytes) : 0,
    overTarget: !!enc.overTarget, warn: enc.warn || '', note: enc.note || '', sheet,
  };
}

/** 자르기 틀(0~1 비율)을 화면 픽셀로 — 사진 안쪽으로 맞추고, 규격 비율은 다시 맞춘다 */
export function clampCrop(crop, VW, VH, ratio) {
  const c = crop && crop.w > 0 && crop.h > 0 ? crop : centerCrop(VW, VH, ratio);
  let w = Math.round(c.w * VW), h = Math.round(w / ratio);
  if (h > VH) { h = VH; w = Math.round(h * ratio); }
  if (w > VW) { w = VW; h = Math.round(w / ratio); }
  w = Math.max(1, w); h = Math.max(1, h);
  const x = Math.min(Math.max(0, Math.round(c.x * VW)), VW - w);
  const y = Math.min(Math.max(0, Math.round(c.y * VH)), VH - h);
  return { x, y, w, h };
}
/** 틀이 없으면 가운데 가장 큰 틀 (비율 기준) */
export function centerCrop(VW, VH, ratio) {
  let w = VW, h = VW / ratio;
  if (h > VH) { h = VH; w = VH * ratio; }
  return { x: (VW - w) / 2 / VW, y: (VH - h) / 2 / VH, w: w / VW, h: h / VH };
}

/** 회전·반전한 화면에서 crop 부분만 그린다 (전체를 돌린 큰 그림을 만들지 않고 잘린 칸만) → ImageBitmap */
async function cropView(source, { VW, VH, rotate, flip, crop, bg }) {
  const bmp = source instanceof ImageData ? await createImageBitmap(source) : source;
  try {
    const canvas = new OffscreenCanvas(crop.w, crop.h);
    const g = canvas.getContext('2d');
    g.fillStyle = `rgb(${bg[0]},${bg[1]},${bg[2]})`;   // 투명 부분은 바탕색 (JPG 로 저장)
    g.fillRect(0, 0, crop.w, crop.h);
    g.imageSmoothingEnabled = false;                     // 90° 단위·정수 이동이라 보간이 필요 없다
    // 점 하나가 거치는 순서: 회전 → 좌우 반전 → 자르기 위치만큼 이동 (캔버스는 나중에 부른 것이 먼저 적용)
    g.translate(-crop.x, -crop.y);
    if (flip) { g.translate(VW, 0); g.scale(-1, 1); }
    if (rotate === 90) { g.translate(VW, 0); g.rotate(Math.PI / 2); }
    else if (rotate === 180) { g.translate(VW, VH); g.rotate(Math.PI); }
    else if (rotate === 270) { g.translate(0, VH); g.rotate(-Math.PI / 2); }
    g.drawImage(bmp, 0, 0);
    return canvas.transferToImageBitmap();
  } finally {
    if (bmp !== source) bmp.close();
  }
}

async function bitmapData(bmp, w, h) {
  const c = new OffscreenCanvas(w, h);
  const g = c.getContext('2d', { willReadFrequently: true });
  g.drawImage(bmp, 0, 0);
  return g.getImageData(0, 0, w, h);
}

/** 목표 용량 없음: 화질 기준(MODE)을 통과하는 가장 낮은 품질 */
async function encodeBest(img, ctx) {
  const { target, scale } = targetFor(MODE, img);
  const report = (label, f) => ctx.progress(label, 0.3 + 0.6 * f);
  const found = await searchQuality('jpeg', img, MODE, target, true, scale, report);
  if (found) return { bytes: found.bytes, quality: found.quality, ssim: found.ssim, mode: MODE };
  const q = QUALITY_RANGE.jpeg[1];
  const bytes = await encode('jpeg', img, q, MODE);
  const s = await score('jpeg', img, bytes, true, scale);
  return { bytes, quality: q, ssim: s.mean, mode: MODE };
}

/**
 * 목표 용량: 해상도는 규격으로 고정 → 목표 이하가 되는 가장 높은 품질을 찾고, 화질 하한(TARGET_MODE)을 넘으면 채택.
 * 하한을 못 넘으면 억지로 맞추지 않는다(화질 하한 우선): 하한을 통과하는 가장 작은 품질로 저장 + '목표보다 큼' 안내.
 */
async function encodeTarget(img, T, ctx) {
  const { target, scale } = targetFor(TARGET_MODE, img);
  ctx.progress(tx('idp.024'), 0.35);
  const fit = await fitUnder('jpeg', img, T, TARGET_MODE, { report: (q) => ctx.progress(tx('pipe.002', { q }), 0.5) });
  if (fit) {
    const s = await score('jpeg', img, fit.bytes, true, scale);
    if (passes(s, target)) return { bytes: fit.bytes, quality: fit.q, ssim: s.mean, mode: TARGET_MODE };
  }
  const report = (label, f) => ctx.progress(label, 0.6 + 0.3 * f);
  const found = await searchQuality('jpeg', img, TARGET_MODE, target, true, scale, report);
  const q = found ? found.quality : QUALITY_RANGE.jpeg[1];
  const bytes = found ? found.bytes : await encode('jpeg', img, q, TARGET_MODE);
  const ssim = found ? found.ssim : (await score('jpeg', img, bytes, true, scale)).mean;
  // 하한에서 멈춘 결과가 목표 이하라면(드물게 품질 탐색 경로 차이) 그대로 목표 이하 결과
  if (bytes.length <= T) return { bytes, quality: q, ssim, mode: TARGET_MODE };
  return { bytes, quality: q, ssim, mode: TARGET_MODE, overTarget: true, warn: tx('rsz.018'), note: tx('idp.025') };
}

/** 4×6인치 용지: 바탕 → 자르기선(사진 테두리 바로 바깥, 용지 끝까지) → 사진 */
function composeSheet(img, L, bg, cut) {
  const c = new OffscreenCanvas(L.W, L.H);
  const g = c.getContext('2d', { willReadFrequently: true });
  g.fillStyle = `rgb(${bg[0]},${bg[1]},${bg[2]})`;
  g.fillRect(0, 0, L.W, L.H);
  g.fillStyle = `rgb(${cut[0]},${cut[1]},${cut[2]})`;
  const t = PRINT.line;
  const w = img.width, h = img.height;
  for (let col = 0; col < L.cols; col++) {
    const x = L.x0 + col * L.step[0];
    g.fillRect(x - t, 0, t, L.H);
    g.fillRect(x + w, 0, t, L.H);
  }
  for (let row = 0; row < L.rows; row++) {
    const y = L.y0 + row * L.step[1];
    g.fillRect(0, y - t, L.W, t);
    g.fillRect(0, y + h, L.W, t);
  }
  for (const cell of L.cells) g.putImageData(img, cell.x, cell.y);
  return g.getImageData(0, 0, L.W, L.H);
}
