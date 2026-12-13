/* ============================================================
   resample.js — Lanczos3 리샘플링 (워커 전용, 픽셀 루프)
   ------------------------------------------------------------
   캔버스 drawImage 는 크게 키울 때 흐릿하고(쌍선형), 브라우저마다 결과가 다르다.
   증명사진처럼 출력 픽셀이 정해져 있고 작을 때(수십만 화소) 쓰는 정밀한 리샘플러.
   - 분리형(가로 → 세로 두 번), 줄일 때는 필터 폭을 배율만큼 넓혀 모아레를 막는다.
   - 입력은 불투명(알파 255)이라고 본다 — 투명 부분은 미리 배경색으로 채워 둘 것.
   - 큰 입력은 부르는 쪽에서 먼저 절반씩 줄여(pipeline.resizeTo) 2배 안쪽으로 맞춘 뒤 쓰면 빠르다.
   ============================================================ */

const A = 3;   // Lanczos 차수 (3 = 선명함과 울림(ringing)의 균형)

function lanczos(x) {
  if (x === 0) return 1;
  if (x <= -A || x >= A) return 0;
  const px = Math.PI * x;
  return (A * Math.sin(px) * Math.sin(px / A)) / (px * px);
}

/**
 * 한 축의 가중치 표: 출력 칸 i 마다 { start, weights(Float32Array) } (가중치 합 = 1)
 * src = 입력 길이, dst = 출력 길이
 */
function weightsFor(src, dst) {
  const scale = src / dst;
  const fscale = Math.max(1, scale);          // 줄일 때는 필터를 넓힌다
  const support = A * fscale;
  const table = new Array(dst);
  for (let i = 0; i < dst; i++) {
    const center = (i + 0.5) * scale - 0.5;
    const start = Math.max(0, Math.floor(center - support) + 1);
    const end = Math.min(src - 1, Math.ceil(center + support) - 1);
    const n = Math.max(1, end - start + 1);
    const w = new Float32Array(n);
    let sum = 0;
    for (let k = 0; k < n; k++) { w[k] = lanczos((start + k - center) / fscale); sum += w[k]; }
    if (sum !== 0) for (let k = 0; k < n; k++) w[k] /= sum;
    else w[0] = 1;
    table[i] = { start: Math.min(start, src - 1), w };
  }
  return table;
}

/**
 * ImageData(불투명) → w×h ImageData. 알파는 255 로 채운다.
 * @param {ImageData} img
 */
export function lanczosResize(img, w, h) {
  const sw = img.width, sh = img.height, src = img.data;
  if (sw === w && sh === h) return img;
  // 1) 가로: sw×sh → w×sh (RGB 만, Float32)
  const xw = weightsFor(sw, w);
  const mid = new Float32Array(w * sh * 3);
  for (let y = 0; y < sh; y++) {
    const row = y * sw * 4;
    const out = y * w * 3;
    for (let x = 0; x < w; x++) {
      const { start, w: wt } = xw[x];
      let r = 0, g = 0, b = 0;
      for (let k = 0, p = row + start * 4; k < wt.length; k++, p += 4) {
        const f = wt[k];
        r += src[p] * f; g += src[p + 1] * f; b += src[p + 2] * f;
      }
      const o = out + x * 3;
      mid[o] = r; mid[o + 1] = g; mid[o + 2] = b;
    }
  }
  // 2) 세로: w×sh → w×h
  const yw = weightsFor(sh, h);
  const dst = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    const { start, w: wt } = yw[y];
    const out = y * w * 4;
    for (let x = 0; x < w; x++) {
      let r = 0, g = 0, b = 0;
      for (let k = 0, p = (start * w + x) * 3; k < wt.length; k++, p += w * 3) {
        const f = wt[k];
        r += mid[p] * f; g += mid[p + 1] * f; b += mid[p + 2] * f;
      }
      const o = out + x * 4;
      dst[o] = r; dst[o + 1] = g; dst[o + 2] = b; dst[o + 3] = 255;   // Uint8ClampedArray 가 0~255 로 자르고 반올림
    }
  }
  return new ImageData(dst, w, h);
}
