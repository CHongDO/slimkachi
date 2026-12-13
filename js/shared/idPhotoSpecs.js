/* ============================================================
   idPhotoSpecs.js — 증명사진 규격 (화면·워커 공용, DOM 없음 — 노드로 시험 가능)
   ------------------------------------------------------------
   ★ 규격을 더하거나 고칠 때는 이 파일만. 화면 목록·엔진 픽셀·안내선이 모두 여기서 나온다.
     id       설정에 저장되는 이름 (바꾸지 말 것 — 바꾸면 저장된 설정과 어긋남)
     label    사전 키 (ko·en·ja 세 사전에 같은 키)
     cm       [가로, 세로] cm
     dpi      저장 해상도. 픽셀 = round(cm ÷ 2.54 × dpi) — 아래 px 는 확인용으로 같이 적어 둔다
     official 정부 공식 규격인지 (true 면 3단계 보정을 켤 때 '반려될 수 있음' 안내)
     head     머리 길이 안내선(cm). min~max = 정수리~턱 길이 범위.
              top = 정수리 위 여백 범위 — 공식 규격에는 없는 '안내용' 값이다(틀 안 위치를 잡는 데만 씀).
              official 이 false 인 규격의 head 는 여권 비율을 따른 '권장' 값.
   ============================================================ */

export const CM_PER_INCH = 2.54;

/** cm → 픽셀 (dpi 기준, 반올림) */
export const cmToPx = (cm, dpi) => Math.round((cm / CM_PER_INCH) * dpi);
/** 픽셀 → cm (dpi 기준) */
export const pxToCm = (px, dpi) => (px / dpi) * CM_PER_INCH;

export const ID_SPECS = [
  // 여권·주민등록증·운전면허: 3.5×4.5cm, 머리 길이(정수리~턱) 3.2~3.6cm
  { id: 'passport', label: 'idp.001', cm: [3.5, 4.5], dpi: 300, px: [413, 531], official: true,
    head: { min: 3.2, max: 3.6, top: [0.3, 0.5] } },
  // 이력서·반명함: 3×4cm (공식 규격 아님 — 머리 안내는 여권 비율을 따른 권장 값)
  { id: 'resume', label: 'idp.002', cm: [3, 4], dpi: 300, px: [354, 472], official: false,
    head: { min: 2.85, max: 3.2, top: [0.27, 0.45] } },
  // 명함판: 5×7cm (상반신이 들어가는 크기 — 머리가 차지하는 비율이 작다)
  { id: 'card', label: 'idp.003', cm: [5, 7], dpi: 300, px: [591, 827], official: false,
    head: { min: 3.2, max: 3.8, top: [0.6, 1.0] } },
];

/** 직접 입력 기본값과 허용 범위 */
export const CUSTOM = {
  id: 'custom', label: 'idp.004',
  dpi: 300, minDpi: 72, maxDpi: 1200,
  minPx: 50, maxPx: 6000,          // 한 변 픽셀 범위 (너무 작으면 사진이 안 되고, 너무 크면 메모리)
};

/** 인화용 배치: 4×6인치 사진 용지 (300dpi → 1800×1200px). 방향은 더 많이 들어가는 쪽으로 자동. */
export const PRINT = {
  inch: [6, 4], dpi: 300,          // 가로 6인치 × 세로 4인치 (세로 방향이면 서로 바꿈)
  margin: 24,                      // 용지 가장자리 여백 px (≈2mm, 인화소가 가장자리를 조금 잘라도 사진이 남게)
  gap: 16,                         // 사진 사이 간격 px (≈1.4mm, 자르기선이 이 안에 들어간다)
  line: 1,                         // 자르기선 두께 px
};

/** 인화 용지(PRINT.dpi)에 붙일 때의 사진 픽셀 — 인쇄했을 때 같은 cm 가 되게 (규격 dpi 가 다르면 다시 맞춘다) */
export function sheetPx(w, h, dpi, p = PRINT) {
  if (!dpi || dpi === p.dpi) return { w, h };
  return { w: Math.round((w * p.dpi) / dpi), h: Math.round((h * p.dpi) / dpi) };
}

export const specById = (id) => ID_SPECS.find((s) => s.id === id) || null;

/**
 * 설정 → 실제 출력 규격 { w, h, dpi, cm:[w,h], official, head|null, id }.
 * s = { spec, unit: 'cm'|'px', cw, ch, pw, ph, dpi } (직접 입력 칸은 문자열일 수 있음). 잘못된 값이면 null.
 */
export function resolveSpec(s) {
  const preset = specById(s.spec);
  if (preset) {
    const w = cmToPx(preset.cm[0], preset.dpi), h = cmToPx(preset.cm[1], preset.dpi);
    return { id: preset.id, w, h, dpi: preset.dpi, cm: preset.cm, official: preset.official, head: preset.head };
  }
  const dpi = Math.round(Number(s.dpi));
  if (!(dpi >= CUSTOM.minDpi && dpi <= CUSTOM.maxDpi)) return null;
  let w, h;
  if (s.unit === 'px') { w = Math.round(Number(s.pw)); h = Math.round(Number(s.ph)); }
  else { w = cmToPx(Number(s.cw), dpi); h = cmToPx(Number(s.ch), dpi); }
  if (!(w >= CUSTOM.minPx && h >= CUSTOM.minPx && w <= CUSTOM.maxPx && h <= CUSTOM.maxPx)) return null;
  return { id: 'custom', w, h, dpi, cm: [pxToCm(w, dpi), pxToCm(h, dpi)], official: false, head: null };
}

/**
 * 머리 안내선 위치 (틀 높이 대비 0~1). head 가 없으면 null.
 *  crown = [정수리 선 범위 위, 아래] · chin = [턱 선 범위 위, 아래]
 */
export function headGuides(spec) {
  if (!spec || !spec.head) return null;
  const H = spec.cm[1];
  const { min, max, top } = spec.head;
  const crown = [top[0] / H, top[1] / H];
  const chin = [Math.min(1, (top[0] + min) / H), Math.min(1, (top[1] + max) / H)];
  return { crown, chin };
}

/**
 * 인화용 배치: w×h 사진을 4×6인치 용지에 가장 많이. 같으면 가로 용지(1800×1200).
 * @returns {{ W, H, cols, rows, count, x0, y0, step:[dx,dy], cells:[{x,y}] } | null}  하나도 안 들어가면 null
 */
export function printLayout(w, h, p = PRINT) {
  const long = Math.round(p.inch[0] * p.dpi), short = Math.round(p.inch[1] * p.dpi);
  const fit = (W, H) => {
    const cols = Math.floor((W - 2 * p.margin + p.gap) / (w + p.gap));
    const rows = Math.floor((H - 2 * p.margin + p.gap) / (h + p.gap));
    return { W, H, cols: Math.max(0, cols), rows: Math.max(0, rows) };
  };
  const a = fit(long, short), b = fit(short, long);
  const best = b.cols * b.rows > a.cols * a.rows ? b : a;
  const count = best.cols * best.rows;
  if (!count) return null;
  // 가운데 정렬 (남는 여백은 위아래·양옆에 반씩)
  const usedW = best.cols * w + (best.cols - 1) * p.gap;
  const usedH = best.rows * h + (best.rows - 1) * p.gap;
  const x0 = Math.floor((best.W - usedW) / 2), y0 = Math.floor((best.H - usedH) / 2);
  const cells = [];
  for (let r = 0; r < best.rows; r++) {
    for (let c = 0; c < best.cols; c++) cells.push({ x: x0 + c * (w + p.gap), y: y0 + r * (h + p.gap) });
  }
  return { ...best, count, x0, y0, step: [w + p.gap, h + p.gap], cells };
}

/** 파일 이름에 붙이는 규격 표시: 3.5x4.5 (cm, 소수 한 자리까지) 또는 413x531px */
export function specTag(spec) {
  if (spec.id !== 'custom') return `${+spec.cm[0].toFixed(1)}x${+spec.cm[1].toFixed(1)}`;
  return `${spec.w}x${spec.h}px`;
}
