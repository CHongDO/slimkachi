/* ============================================================
   cropBox.js — 증명사진 자르기 틀 (작업실 화면 부품, 메인 스레드)
   ------------------------------------------------------------
   사진 위에 규격 비율로 고정된 틀을 올려 놓고 위치·크기를 고른다.
   - 틀 끌기 = 이동 · 네 모서리 손잡이 = 크기(비율 고정, 맞은편 모서리 고정)
   - 휠·두 손가락 핀치 = 확대·축소 (사진을 확대 = 틀을 작게, 틀 가운데 기준)
   - 키보드(틀에 포커스): 화살표 이동(Shift = 크게), + 확대 · - 축소
   - 회전(90° 단위)·좌우 반전은 보여 주기만 CSS 로 돌리고, 좌표는 '돌린 화면' 기준으로 저장한다
     (엔진 idPhoto.js 가 같은 순서 — 회전 → 반전 → 자르기 — 로 원본 해상도에서 다시 자른다)
   - 머리 길이 안내선: 정수리 범위·턱 범위 띠 (idPhotoSpecs.headGuides). 두 띠는 한 묶음 —
     띠를 끌거나(손 모양 커서) 묶음에 포커스 후 ↑↓ 로 틀 안에서 위아래로만 같이 옮긴다.
     간격은 틀 높이에 비례(머리 길이 기준)라 바꿀 수 없고, 위치는 틀 높이 대비 shift 라 틀을 옮기거나 키워도 같은 상대 자리.
     처음 = 권장 위치(shift 0, 규격의 정수리 위 여백 top). 안내용일 뿐 저장 결과에는 넘기지 않는다.
   좌표 crop = { x, y, w, h } 는 돌린 화면 기준 0~1 비율. 사진 밖으로는 나가지 않는다(배경을 지어내지 않음).
   그림은 작업실이 이미 가진 미리보기 주소를 그대로 쓴다(큰 원본을 따로 디코딩하지 않음).
   ============================================================ */

import { t as tx } from '../../i18n/index.js';
import { icon } from '../../icons.js';

const MIN_FRAC = 0.06;        // 틀 가로의 최소 크기 (화면 가로 대비)
const ZOOM_STEP = 1.08;       // 휠 한 칸·+/- 한 번에 바뀌는 배율
const KEY_STEP = 0.01;        // 화살표 한 번 이동 (화면 대비), Shift 는 5배
const GUIDE_STEP = 0.01;      // 안내선 묶음 ↑↓ 한 번 이동 (틀 높이 대비), Shift 는 5배

export class CropBox {
  /**
   * @param {HTMLElement} root  비어 있는 칸 (.ws-crop)
   * @param {{ onChange: (crop) => void, onGuide?: (shift) => void }} opts
   *   onChange = 틀이 바뀔 때마다 (끄는 중에도) · onGuide = 안내선 묶음을 옮길 때 (틀 높이 대비 shift)
   */
  constructor(root, { onChange, onGuide }) {
    this.root = root;
    this.onChange = onChange;
    this.onGuide = onGuide || (() => {});
    this.shift = 0;            // 안내선 묶음 위치: 권장 위치에서 틀 높이 대비 얼마나 옮겼는지
    this.ratio = 1;            // 틀 가로/세로 (규격 픽셀 비율)
    this.rotate = 0;
    this.flip = false;
    this.crop = null;          // 0~1 비율 (돌린 화면 기준)
    this.nat = null;           // 그림 원래 크기 (회전 전) { w, h }
    this.url = '';
    this.guides = null;
    this.pointers = new Map();
    this.drag = null;
    root.innerHTML = `
      <div class="ws-crop__stage">
        <div class="ws-crop__imgbox"><img class="ws-crop__img" alt="" draggable="false" decoding="async"></div>
        <div class="ws-crop__frame" tabindex="0" role="group" aria-label="${tx('crop.001')}" aria-describedby="ws-crop-help">
          <div class="ws-crop__guides" tabindex="0" role="slider" aria-orientation="vertical" aria-label="${tx('crop.007')}"
            aria-valuemin="0" aria-valuemax="100">
            <span class="ws-crop__band ws-crop__band--crown"><span>${icon('updown', 16)}${tx('crop.002')}</span></span>
            <span class="ws-crop__band ws-crop__band--chin"><span>${icon('updown', 16)}${tx('crop.003')}</span></span>
          </div>
          <span class="ws-crop__mid" aria-hidden="true"></span>
          <span class="ws-crop__h" data-h="nw" aria-hidden="true"></span>
          <span class="ws-crop__h" data-h="ne" aria-hidden="true"></span>
          <span class="ws-crop__h" data-h="sw" aria-hidden="true"></span>
          <span class="ws-crop__h" data-h="se" aria-hidden="true"></span>
        </div>
      </div>
      <p class="ws-crop__noimg muted">${tx('crop.005')}</p>
      <p class="ws-crop__help muted" id="ws-crop-help">${tx('crop.006')}<br>${tx('crop.004')}</p>`;
    this.stage = root.querySelector('.ws-crop__stage');
    this.imgbox = root.querySelector('.ws-crop__imgbox');
    this.img = root.querySelector('.ws-crop__img');
    this.frame = root.querySelector('.ws-crop__frame');
    this.guideEl = root.querySelector('.ws-crop__guides');
    this.bands = {
      crown: root.querySelector('.ws-crop__band--crown'),
      chin: root.querySelector('.ws-crop__band--chin'),
    };
    this.size = { w: 0, h: 0 };   // 화면에 그린 틀 칸(stage) 크기 px

    this.stage.addEventListener('pointerdown', (e) => this.down(e));
    this.stage.addEventListener('pointermove', (e) => this.move(e));
    this.stage.addEventListener('pointerup', (e) => this.up(e));
    this.stage.addEventListener('pointercancel', (e) => this.up(e));
    this.stage.addEventListener('wheel', (e) => this.wheel(e), { passive: false });
    this.frame.addEventListener('keydown', (e) => this.key(e));
    this.guideEl.addEventListener('keydown', (e) => this.guideKey(e));
    this.img.addEventListener('load', () => {
      this.nat = { w: this.img.naturalWidth, h: this.img.naturalHeight };
      this.root.classList.remove('is-noimg');
      this.layout();
    });
    // 그리지 못하는 그림 (미리보기 실패) — 틀 없이 안내만. 엔진은 원본으로 자르므로 틀은 처음 값(가운데)으로 간다
    this.img.addEventListener('error', () => {
      if (!this.url) return;
      this.nat = null;
      this.root.classList.remove('is-loading');
      this.root.classList.add('is-noimg');
    });
    this.ro = new ResizeObserver(() => this.layout());
    this.ro.observe(root);
  }

  /**
   * 그림·틀 설정. url 이 같으면 그림을 다시 불러오지 않는다.
   * @param {{ url, ratio, crop, rotate, flip, guides, guide }} s  guide = 안내선 묶음 shift (없으면 권장 위치 0)
   */
  show(s) {
    this.ratio = s.ratio;
    this.rotate = s.rotate || 0;
    this.flip = !!s.flip;
    this.guides = s.guides || null;
    this.shift = this.clampShift(+s.guide || 0);
    this.crop = s.crop ? { ...s.crop } : null;
    if (s.url !== this.url) {
      this.url = s.url;
      this.nat = null;
      this.root.classList.add('is-loading');
      this.root.classList.remove('is-noimg');
      if (s.url) this.img.src = s.url; else this.img.removeAttribute('src');
      return;   // load 에서 layout
    }
    this.layout();
  }

  /** 그림을 내린다 (파일을 지우거나 다른 탭으로) — 해제한 blob 주소를 붙들고 있지 않게 */
  reset() {
    this.url = '';
    this.nat = null;
    this.crop = null;
    this.shift = 0;
    this.img.removeAttribute('src');
    this.pointers.clear();
    this.drag = null;
    this.root.classList.remove('is-loading', 'is-noimg');
  }

  destroy() { this.ro.disconnect(); this.reset(); }

  /** 돌린 화면의 가로/세로 비 */
  viewAspect() {
    if (!this.nat) return 1;
    return this.rotate % 180 ? this.nat.h / this.nat.w : this.nat.w / this.nat.h;
  }

  layout() {
    if (!this.nat || !this.url) return;
    this.root.classList.remove('is-loading');
    const aspect = this.viewAspect();
    const availW = this.root.clientWidth;
    if (!availW) return;   // 숨어 있음 (보이면 ResizeObserver 가 다시 부른다)
    const maxH = Math.max(200, Math.round(window.innerHeight * 0.62));
    let w = availW, h = w / aspect;
    if (h > maxH) { h = maxH; w = h * aspect; }
    w = Math.round(w); h = Math.round(h);
    this.size = { w, h };
    this.stage.style.width = `${w}px`;
    this.stage.style.height = `${h}px`;
    // 그림 칸은 회전 전 모양으로 두고 가운데에서 돌린다 (돌린 결과가 stage 를 꽉 채운다)
    const bw = this.rotate % 180 ? h : w, bh = this.rotate % 180 ? w : h;
    this.imgbox.style.width = `${bw}px`;
    this.imgbox.style.height = `${bh}px`;
    this.imgbox.style.transform = `translate(-50%, -50%) scaleX(${this.flip ? -1 : 1}) rotate(${this.rotate}deg)`;
    const given = JSON.stringify(this.crop);
    if (!this.crop) this.crop = this.centered();
    this.crop = this.clamp(this.crop);
    // 처음 연 틀(가운데)이나 비율·회전 때문에 고친 틀은 바로 알려서 설정에 남긴다
    if (JSON.stringify(this.crop) !== given) this.emit(); else this.paint();
  }

  /** 가운데 가장 큰 틀의 80% (처음 열 때) */
  centered() {
    const { w: W, h: H } = this.size;
    let fw = W * 0.8, fh = fw / this.ratio;
    if (fh > H * 0.8) { fh = H * 0.8; fw = fh * this.ratio; }
    return { x: (W - fw) / 2 / W, y: (H - fh) / 2 / H, w: fw / W, h: fh / H };
  }

  /** 비율을 다시 맞추고 사진 안으로 (가운데를 지키며) — 규격·회전이 바뀌었을 때 */
  clamp(c) {
    const { w: W, h: H } = this.size;
    let fw = c.w * W;
    const maxW = Math.min(W, H * this.ratio);
    fw = Math.min(maxW, Math.max(W * MIN_FRAC, fw));
    const fh = fw / this.ratio;
    const cx = (c.x + c.w / 2) * W, cy = (c.y + c.h / 2) * H;
    const x = Math.min(Math.max(0, cx - fw / 2), W - fw);
    const y = Math.min(Math.max(0, cy - fh / 2), H - fh);
    return { x: x / W, y: y / H, w: fw / W, h: fh / H };
  }

  paint() {
    const { w: W, h: H } = this.size;
    const c = this.crop;
    const f = this.frame.style;
    f.left = `${c.x * W}px`;
    f.top = `${c.y * H}px`;
    f.width = `${c.w * W}px`;
    f.height = `${c.h * H}px`;
    // 안내선 묶음: 정수리 띠 위 ~ 턱 띠 아래를 한 칸으로, 띠는 그 칸 안 비율 자리 (틀 높이에 비례 = 간격 고정)
    const g = this.guides;
    this.guideEl.hidden = !g;
    if (!g) return;
    const top = g.crown[0], span = Math.max(0.01, g.chin[1] - top);
    this.guideEl.style.top = `${(top + this.shift) * 100}%`;
    this.guideEl.style.height = `${span * 100}%`;
    for (const k of ['crown', 'chin']) {
      const b = this.bands[k];
      b.style.top = `${((g[k][0] - top) / span) * 100}%`;
      b.style.height = `${Math.max(0.5, ((g[k][1] - g[k][0]) / span) * 100)}%`;
    }
    // 화면 읽기: 묶음 맨 위가 틀 위에서 몇 % 인지
    const now = Math.round((top + this.shift) * 100);
    this.guideEl.setAttribute('aria-valuenow', String(now));
    this.guideEl.setAttribute('aria-valuetext', tx('crop.008', { p: now }));
  }

  /** 묶음이 틀 밖으로 나가지 않는 shift 범위로 */
  clampShift(v) {
    const g = this.guides;
    if (!g) return 0;
    const lo = -g.crown[0], hi = 1 - g.chin[1];
    return Math.min(Math.max(lo, v), Math.max(lo, hi));
  }

  setShift(v) {
    const next = this.clampShift(v);
    if (Math.abs(next - this.shift) < 1e-6) return;
    this.shift = next;
    this.paint();
    this.onGuide(Math.round(next * 10000) / 10000);
  }

  guideKey(e) {
    if (!this.nat || !this.guides || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
    e.preventDefault();
    e.stopPropagation();   // 틀 이동(틀의 화살표 키)으로 번지지 않게
    const step = GUIDE_STEP * (e.shiftKey ? 5 : 1);
    this.setShift(this.shift + (e.key === 'ArrowUp' ? -step : step));
  }

  emit() {
    this.paint();
    this.onChange({ ...this.crop });
  }

  /** 틀을 배율 k 로 (가운데 기준). k < 1 = 틀이 작아짐 = 사진 확대 */
  zoom(k, cx, cy) {
    const c = this.crop;
    const { w: W, h: H } = this.size;
    const ox = cx ?? (c.x + c.w / 2) * W, oy = cy ?? (c.y + c.h / 2) * H;
    // 크기는 최소~최대(사진 안에 들어가는 가장 큰 틀) 사이로
    const maxW = Math.min(W, H * this.ratio);
    const fw = Math.min(maxW, Math.max(W * MIN_FRAC, c.w * W * k)), fh = fw / this.ratio;
    // 기준점(가운데 또는 핀치 중심)이 틀 안에서 같은 비율 자리에 남도록
    const rx = (ox - c.x * W) / (c.w * W), ry = (oy - c.y * H) / (c.h * H);
    const x = Math.min(Math.max(0, ox - rx * fw), W - fw);
    const y = Math.min(Math.max(0, oy - ry * fh), H - fh);
    this.crop = { x: x / W, y: y / H, w: fw / W, h: fh / H };
    this.emit();
  }

  local(e) {
    const r = this.stage.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  down(e) {
    if (!this.nat || (e.pointerType === 'mouse' && e.button !== 0)) return;
    e.preventDefault();
    this.stage.setPointerCapture(e.pointerId);
    this.pointers.set(e.pointerId, this.local(e));
    if (this.pointers.size === 2) { this.startPinch(); return; }
    if (this.pointers.size > 2) return;
    const p = this.local(e);
    const h = e.target.closest('.ws-crop__h');
    const band = !h && this.guides && e.target.closest('.ws-crop__band');
    const { w: W, h: H } = this.size;
    const c = this.crop;
    if (band) {
      // 안내선 묶음만 위아래로 (틀은 그대로)
      this.drag = { type: 'guide', py: p.y, s0: this.shift, fh: c.h * H };
      this.root.classList.add('is-guiding');
      this.guideEl.focus({ preventScroll: true, focusVisible: false });
      return;
    }
    if (h) {
      // 맞은편 모서리를 고정점으로
      const d = h.dataset.h;
      const ax = d.includes('w') ? (c.x + c.w) * W : c.x * W;
      const ay = d.includes('n') ? (c.y + c.h) * H : c.y * H;
      this.drag = { type: 'resize', ax, ay, sx: d.includes('w') ? -1 : 1, sy: d.includes('n') ? -1 : 1 };
    } else {
      this.drag = { type: 'move', px: p.x, py: p.y, x0: c.x * W, y0: c.y * H };
    }
    // 키보드로 이어서 조절할 수 있게 포커스는 주되, 마우스·터치로 잡을 때는 포커스 테두리를 그리지 않는다
    this.frame.focus({ preventScroll: true, focusVisible: false });
  }

  startPinch() {
    const [a, b] = [...this.pointers.values()];
    this.drag = { type: 'pinch', d0: Math.hypot(a.x - b.x, a.y - b.y) || 1, w0: this.crop.w, cx: (a.x + b.x) / 2, cy: (a.y + b.y) / 2 };
  }

  move(e) {
    if (!this.pointers.has(e.pointerId) || !this.drag) return;
    const p = this.local(e);
    this.pointers.set(e.pointerId, p);
    const { w: W, h: H } = this.size;
    const d = this.drag;
    const c = this.crop;
    if (d.type === 'guide') {
      this.setShift(d.s0 + (p.y - d.py) / (d.fh || 1));
      return;
    }
    if (d.type === 'move') {
      const fw = c.w * W, fh = c.h * H;
      const x = Math.min(Math.max(0, d.x0 + p.x - d.px), W - fw);
      const y = Math.min(Math.max(0, d.y0 + p.y - d.py), H - fh);
      this.crop = { ...c, x: x / W, y: y / H };
    } else if (d.type === 'resize') {
      // 고정점에서 포인터까지: 가로·세로 중 더 많이 끈 쪽을 따른다(비율 고정)
      const dx = Math.max(0, (p.x - d.ax) * d.sx), dy = Math.max(0, (p.y - d.ay) * d.sy);
      let fw = Math.max(dx, dy * this.ratio);
      // 고정점에서 그 방향으로 남은 공간까지만
      const roomW = d.sx > 0 ? W - d.ax : d.ax, roomH = d.sy > 0 ? H - d.ay : d.ay;
      fw = Math.min(fw, roomW, roomH * this.ratio);
      fw = Math.max(fw, Math.min(W * MIN_FRAC, roomW, roomH * this.ratio));
      const fh = fw / this.ratio;
      const x = d.sx > 0 ? d.ax : d.ax - fw, y = d.sy > 0 ? d.ay : d.ay - fh;
      this.crop = { x: x / W, y: y / H, w: fw / W, h: fh / H };
    } else if (d.type === 'pinch' && this.pointers.size >= 2) {
      const [a, b] = [...this.pointers.values()];
      const dist = Math.hypot(a.x - b.x, a.y - b.y) || 1;
      // 손가락을 벌리면(dist↑) 사진 확대 = 틀 작게
      const target = d.w0 * (d.d0 / dist);
      this.zoom(target / c.w, d.cx, d.cy);
      return;
    }
    this.emit();
  }

  up(e) {
    this.pointers.delete(e.pointerId);
    if (this.pointers.size === 1 && this.drag && this.drag.type === 'pinch') {
      // 한 손가락이 남으면 그 손가락으로 이어서 이동
      const p = [...this.pointers.values()][0];
      const { w: W, h: H } = this.size;
      this.drag = { type: 'move', px: p.x, py: p.y, x0: this.crop.x * W, y0: this.crop.y * H };
      return;
    }
    if (!this.pointers.size) { this.drag = null; this.root.classList.remove('is-guiding'); }
  }

  wheel(e) {
    if (!this.nat) return;
    e.preventDefault();
    const p = this.local(e);
    this.zoom(e.deltaY < 0 ? 1 / ZOOM_STEP : ZOOM_STEP, p.x, p.y);
  }

  key(e) {
    if (!this.nat) return;
    const step = KEY_STEP * (e.shiftKey ? 5 : 1);
    const c = this.crop;
    let next = null;
    if (e.key === 'ArrowLeft') next = { ...c, x: c.x - step };
    else if (e.key === 'ArrowRight') next = { ...c, x: c.x + step };
    else if (e.key === 'ArrowUp') next = { ...c, y: c.y - step };
    else if (e.key === 'ArrowDown') next = { ...c, y: c.y + step };
    else if (e.key === '+' || e.key === '=') { e.preventDefault(); this.zoom(1 / ZOOM_STEP); return; }
    else if (e.key === '-' || e.key === '_') { e.preventDefault(); this.zoom(ZOOM_STEP); return; }
    if (!next) return;
    e.preventDefault();
    // 이동은 크기를 그대로 두고 사진 안으로만
    next.x = Math.min(Math.max(0, next.x), 1 - c.w);
    next.y = Math.min(Math.max(0, next.y), 1 - c.h);
    this.crop = next;
    this.emit();
  }
}
