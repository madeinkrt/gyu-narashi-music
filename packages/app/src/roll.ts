// ピアノロール（Canvas 2D）と指操作の判定（設計 §6.1・§6.7）。データは直接変更せず、確定は呼び出し側のコマンドへ渡す。
import type { PlayNote } from './model.ts';
import type { ManagedNote } from '../../core/src/index.ts';
import type { Timeline } from './timeline.ts';
import { inScale } from './scale.ts';
import type { ScaleMode, ScaleSetting } from './scale.ts';

export const KEY_W = 34;           // 左の鍵盤列
export const DRAG_THR = 8;         // ドラッグ判定の移動量（S0-P の仮値）
export const HIT_MIN = 44;         // 当たり判定の最小寸法（設計 §6.1 の目安 44dp。CSS px と dp は同一視しない）
export const HANDLE_W = 28;        // 長さつまみの幅（S0-P の仮値）

export interface RollModel {
  timeline: Timeline;
  source: readonly PlayNote[];
  managed: readonly ManagedNote[];
  managedChannel: number | null;
  selected: string | null;
  cursor: number;
  pending: { pitch: number } | null;
  pendingLen: number;
  scaleMode: ScaleMode;
  scale: ScaleSetting;
  playTick: number | null;
  loopEnd: number;
  preview: { id: string; tick: number; pitch: number; dur: number } | null;   // ドラッグ中の仮表示
}

export interface RollActions {
  tapRuler(tick: number): void;
  tapNote(id: string): void;
  /** 空白のタップ：行の音高と、タップした横位置の tick（スナップ前）。 */
  tapEmpty(pitch: number, tick: number): void;
  /** 左の鍵盤列のタップ：その行の音の試聴だけ（S0-P L1528）。 */
  tapKeys(pitch: number): void;
  dragMove(id: string, dTick: number, dPitch: number, final: boolean, clientX: number, clientY: number): void;
  dragResize(id: string, dTick: number, final: boolean, clientX: number, clientY: number): void;
  dragCancel(reason: string): void;
  log(ev: string, data: Record<string, unknown>): void;
}

const inR = (r: { x: number; y: number; w: number; h: number }, x: number, y: number): boolean => x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h;

const SRC_COLORS = ['#5b8def', '#ef9a4d', '#c77dde', '#4dd0e1', '#e57373', '#aed581'];

export class Roll {
  ppt = 0.55;            // px / tick
  rowH = 18;
  scrollX = 0;
  scrollY = 0;
  private ctx: CanvasRenderingContext2D;
  private rctx: CanvasRenderingContext2D;
  private w = 0; private h = 0;
  private pointers = new Map<number, { x: number; y: number; sx: number; sy: number }>();
  private gesture: null | { kind: 'pending' | 'scroll' | 'move' | 'resize' | 'pinch'; id?: string; sx: number; sy: number; scrollX: number; scrollY: number;
    onHandle: boolean; onSelBody: boolean; pinch?: { dx: number; dy: number; ppt: number; rowH: number; mx: number; my: number } } = null;
  /** ルーラーの指操作（タップ＝カーソル、閾値以上のドラッグ＝横スクロール。S0-P ではルーラーもロールの一部で同じ判定 L1490・L1527）。 */
  private rulerG: null | { id: number; sx: number; scrollX: number; scrolling: boolean } = null;

  private readonly canvas: HTMLCanvasElement;
  private readonly ruler: HTMLCanvasElement;
  model: RollModel;
  private readonly act: RollActions;
  constructor(canvas: HTMLCanvasElement, ruler: HTMLCanvasElement, model: RollModel, act: RollActions) {
    this.canvas = canvas; this.ruler = ruler; this.model = model; this.act = act;
    this.ctx = canvas.getContext('2d') as CanvasRenderingContext2D;
    this.rctx = ruler.getContext('2d') as CanvasRenderingContext2D;
    canvas.addEventListener('pointerdown', (e) => this.down(e));
    canvas.addEventListener('pointermove', (e) => this.move(e));
    canvas.addEventListener('pointerup', (e) => this.up(e));
    canvas.addEventListener('pointercancel', (e) => this.cancel(e));
    canvas.addEventListener('wheel', (e) => this.wheel(e), { passive: false });
    ruler.addEventListener('pointerdown', (e) => {
      try { ruler.setPointerCapture(e.pointerId); } catch { /* 合成イベント等 */ }
      const r = ruler.getBoundingClientRect();
      this.rulerG = { id: e.pointerId, sx: e.clientX - r.left, scrollX: this.scrollX, scrolling: false };
    });
    ruler.addEventListener('pointermove', (e) => {
      const g = this.rulerG;
      if (!g || g.id !== e.pointerId) return;
      const r = ruler.getBoundingClientRect();
      const dx = e.clientX - r.left - g.sx;
      if (!g.scrolling && Math.abs(dx) >= DRAG_THR) g.scrolling = true;
      if (g.scrolling) { this.scrollX = Math.max(0, g.scrollX - dx); this.draw(); }
    });
    ruler.addEventListener('pointerup', (e) => {
      const g = this.rulerG;
      this.rulerG = null;
      if (!g || g.id !== e.pointerId || g.scrolling) return;
      if (g.sx < KEY_W) return;
      this.act.tapRuler(this.xToTick(g.sx));
    });
    ruler.addEventListener('pointercancel', () => { this.rulerG = null; });
  }

  resize(): void {
    const dpr = window.devicePixelRatio || 1;
    const r = this.canvas.getBoundingClientRect();
    this.w = r.width; this.h = r.height;
    this.canvas.width = Math.round(r.width * dpr); this.canvas.height = Math.round(r.height * dpr);
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const rr = this.ruler.getBoundingClientRect();
    this.ruler.width = Math.round(rr.width * dpr); this.ruler.height = Math.round(24 * dpr);
    this.rctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  /** 1小節が画面幅に収まる程度から始め、音のある高さへ縦位置を合わせる。 */
  fit(): void {
    const tl = this.model.timeline;
    const bar = (tl.barStarts(tl.ppq * 8)[1] ?? tl.ppq * 4);
    this.ppt = Math.max(0.05, (this.w - KEY_W) / (bar * 1.15));
    const ps = [...this.model.source, ...this.model.managed].map((n) => n.pitch);
    const mid = ps.length ? (Math.max(...ps) + Math.min(...ps)) / 2 : 66;
    this.scrollY = Math.max(0, (127 - mid) * this.rowH - this.h / 2);
    this.scrollX = 0;
  }

  tickToX(t: number): number { return KEY_W + t * this.ppt - this.scrollX; }
  xToTick(x: number): number { return Math.max(0, (x - KEY_W + this.scrollX) / this.ppt); }
  pitchToY(p: number): number { return (127 - p) * this.rowH - this.scrollY; }
  yToPitch(y: number): number { return Math.max(0, Math.min(127, 127 - Math.floor((y + this.scrollY) / this.rowH))); }

  /** 画面上の矩形（管理ノート）。 */
  noteRect(n: { tick: number; dur: number; pitch: number }): { x: number; y: number; w: number; h: number } {
    return { x: this.tickToX(n.tick), y: this.pitchToY(n.pitch), w: Math.max(2, n.dur * this.ppt), h: this.rowH };
  }

  handleRect(n: ManagedNote): { x: number; y: number; w: number; h: number } {
    const r = this.noteRect(n);
    const h = Math.max(HIT_MIN, r.h);
    return { x: r.x + r.w, y: r.y + r.h / 2 - h / 2, w: HANDLE_W, h };
  }

  /** 広げた当たり判定（見た目の矩形を中心に、最小 44px 四方）。S0-P expRect L1347-1350。 */
  expRect(r: { x: number; y: number; w: number; h: number }): { x: number; y: number; w: number; h: number } {
    const w = Math.max(r.w, HIT_MIN), h = Math.max(r.h, HIT_MIN);
    return { x: r.x + r.w / 2 - w / 2, y: r.y + r.h / 2 - h / 2, w, h };
  }

  /** 当たり判定（S0-P hitNote L1427-1441）：見た目の矩形の中を最優先（重なりは短いノート）、無ければ広げた判定の中で、
   *  ノートの中心線（横の線分）への距離が最も近いノート。 */
  hitNote(x: number, y: number): ManagedNote | null {
    let inside: ManagedNote | null = null;
    for (const n of this.model.managed) {
      const r = this.noteRect(n);
      if (inR(r, x, y) && (!inside || n.dur < inside.dur)) inside = n;
    }
    if (inside) return inside;
    let best: ManagedNote | null = null, bd = Infinity;
    for (const n of this.model.managed) {
      const r = this.noteRect(n);
      if (!inR(this.expRect(r), x, y)) continue;
      const cx = Math.max(r.x, Math.min(r.x + r.w, x)), cy = r.y + r.h / 2;
      const d = Math.hypot(cx - x, cy - y);
      if (d < bd) { bd = d; best = n; }
    }
    return best;
  }

  private local(e: PointerEvent): { x: number; y: number } {
    const r = this.canvas.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  private down(e: PointerEvent): void {
    try { this.canvas.setPointerCapture(e.pointerId); } catch { /* 合成イベント等 */ }
    const p = this.local(e);
    this.pointers.set(e.pointerId, { x: p.x, y: p.y, sx: p.x, sy: p.y });
    if (this.pointers.size === 2) {
      // 順1：2本指＝ピンチ。編集は起きない（進行中のドラッグは取り消す）
      if (this.gesture && (this.gesture.kind === 'move' || this.gesture.kind === 'resize')) this.act.dragCancel('pinch');
      const [a, b] = [...this.pointers.values()];
      this.gesture = { kind: 'pinch', sx: p.x, sy: p.y, scrollX: this.scrollX, scrollY: this.scrollY, onHandle: false, onSelBody: false,
        pinch: { dx: Math.abs(a.x - b.x), dy: Math.abs(a.y - b.y), ppt: this.ppt, rowH: this.rowH, mx: (a.x + b.x) / 2, my: (a.y + b.y) / 2 } };
      return;
    }
    if (this.pointers.size > 2) return;
    const sel = this.model.managed.find((n) => n.id === this.model.selected) ?? null;
    let onHandle = false, onSelBody = false;
    if (sel) {
      // 順2：選択中ノートのつまみ、順3：選択中ノートの広げた矩形（S0-P L1469-1470）
      onHandle = inR(this.handleRect(sel), p.x, p.y);
      if (!onHandle) onSelBody = inR(this.expRect(this.noteRect(sel)), p.x, p.y);
    }
    this.gesture = { kind: 'pending', id: sel?.id, sx: p.x, sy: p.y, scrollX: this.scrollX, scrollY: this.scrollY, onHandle, onSelBody };
  }

  private move(e: PointerEvent): void {
    const pt = this.pointers.get(e.pointerId);
    if (!pt || !this.gesture) return;
    const p = this.local(e);
    pt.x = p.x; pt.y = p.y;
    const g = this.gesture;
    if (g.kind === 'pinch' && g.pinch && this.pointers.size >= 2) {
      const [a, b] = [...this.pointers.values()];
      const dx = Math.abs(a.x - b.x), dy = Math.abs(a.y - b.y);
      // 動きの大きい軸だけ拡縮し、開始時の2指の中点の位置を保つ（S0-P L1480-1486）
      const pc = g.pinch;
      if (Math.abs(dx - pc.dx) >= Math.abs(dy - pc.dy)) {
        const anchor = (pc.mx - KEY_W + g.scrollX) / pc.ppt;
        this.ppt = Math.max(0.02, Math.min(8, pc.ppt * (dx + 1) / (pc.dx + 1)));
        this.rowH = pc.rowH;
        this.scrollX = Math.max(0, anchor * this.ppt - (pc.mx - KEY_W));
      } else {
        const anchor = (pc.my + g.scrollY) / pc.rowH;
        this.rowH = Math.max(8, Math.min(48, pc.rowH * (dy + 1) / (pc.dy + 1)));
        this.ppt = pc.ppt;
        this.scrollY = Math.max(0, Math.min(Math.max(0, 128 * this.rowH - this.h), anchor * this.rowH - pc.my));
      }
      this.draw();
      return;
    }
    const dx = p.x - g.sx, dy = p.y - g.sy;
    if (g.kind === 'pending' && Math.hypot(dx, dy) >= DRAG_THR) {
      // 順2〜4
      g.kind = g.onHandle ? 'resize' : g.onSelBody ? 'move' : 'scroll';
      this.act.log('gesture', { kind: g.kind });
    }
    if (g.kind === 'scroll') {
      this.scrollX = Math.max(0, g.scrollX - dx);
      this.scrollY = Math.max(0, Math.min(128 * this.rowH - this.h, g.scrollY - dy));
      this.draw();
    } else if (g.kind === 'move' && g.id) {
      this.act.dragMove(g.id, dx / this.ppt, -Math.round(dy / this.rowH), false, e.clientX, e.clientY);
    } else if (g.kind === 'resize' && g.id) {
      this.act.dragResize(g.id, dx / this.ppt, false, e.clientX, e.clientY);
    }
  }

  private up(e: PointerEvent): void {
    const p = this.local(e);
    const g = this.gesture;
    this.pointers.delete(e.pointerId);
    if (!g) return;
    if (g.kind === 'pinch') { if (this.pointers.size === 0) this.gesture = null; return; }
    const dx = p.x - g.sx, dy = p.y - g.sy;
    if (g.kind === 'pending') {
      // タップは指を置いた位置で判定する（S0-P L1510 onTap(x0, y0)）。ルーラーは別の canvas（順5）。
      // 順6：鍵盤列＝試聴、順7：ノート＝選択、順8：空白＝タブ・方式に応じる
      if (g.sx < KEY_W) this.act.tapKeys(this.yToPitch(g.sy));
      else {
        const hit = this.hitNote(g.sx, g.sy);
        if (hit) this.act.tapNote(hit.id);
        else this.act.tapEmpty(this.yToPitch(g.sy), this.xToTick(g.sx));
      }
    } else if (g.kind === 'move' && g.id) this.act.dragMove(g.id, dx / this.ppt, -Math.round(dy / this.rowH), true, e.clientX, e.clientY);
    else if (g.kind === 'resize' && g.id) this.act.dragResize(g.id, dx / this.ppt, true, e.clientX, e.clientY);
    this.gesture = null;
  }

  private cancel(e: PointerEvent): void {
    this.pointers.delete(e.pointerId);
    const g = this.gesture;
    this.act.log('pointercancel', { kind: g?.kind ?? null, x: Math.round(e.clientX), y: Math.round(e.clientY) });
    if (g && (g.kind === 'move' || g.kind === 'resize')) this.act.dragCancel('pointercancel');
    this.gesture = null;
  }

  private wheel(e: WheelEvent): void {
    e.preventDefault();
    if (e.ctrlKey) this.ppt = Math.max(0.02, Math.min(8, this.ppt * (e.deltaY < 0 ? 1.15 : 1 / 1.15)));
    else if (e.shiftKey) this.scrollX = Math.max(0, this.scrollX + e.deltaY);
    else { this.scrollX = Math.max(0, this.scrollX + e.deltaX); this.scrollY = Math.max(0, Math.min(128 * this.rowH - this.h, this.scrollY + e.deltaY)); }
    this.draw();
  }

  /** ticks 分の長さが画面幅に収まる拡縮にして先頭へ（S0-P fitBars L1334：［全体］［1小節］）。 */
  fitTicks(ticks: number): void {
    this.ppt = Math.max(0.02, Math.min(8, (this.w - KEY_W) / Math.max(1, ticks)));
    this.scrollX = 0;
  }

  /** 指定 tick が見えるようにする（再生位置・カーソル追従）。 */
  reveal(tick: number): void {
    const x = this.tickToX(tick);
    if (x < KEY_W + 10 || x > this.w - 20) { this.scrollX = Math.max(0, tick * this.ppt - (this.w - KEY_W) * 0.25); }
  }

  /** 指定の音高の行が見えるようにする。 */
  revealPitch(p: number): void {
    const y = this.pitchToY(p);
    if (y < 0 || y + this.rowH > this.h) this.scrollY = Math.max(0, Math.min(128 * this.rowH - this.h, (127 - p) * this.rowH - this.h / 2));
  }

  draw(): void {
    const c = this.ctx, m = this.model, tl = m.timeline;
    const W = this.w, H = this.h;
    c.clearRect(0, 0, W, H);
    // 行（スケール内／外の濃淡）
    const pTop = this.yToPitch(0), pBot = this.yToPitch(H);
    for (let p = pBot; p <= pTop; p++) {
      const y = this.pitchToY(p);
      const black = [1, 3, 6, 8, 10].includes(p % 12);
      let fill = black ? '#191b21' : '#1f222a';
      if (m.scaleMode !== 'off') fill = inScale(p, m.scale) ? '#21302a' : '#17181d';
      c.fillStyle = fill; c.fillRect(KEY_W, y, W - KEY_W, this.rowH);
      c.fillStyle = '#262a33'; c.fillRect(KEY_W, y + this.rowH - 1, W - KEY_W, 1);
    }
    // 小節・拍の線（拍子を反映）
    const endT = this.xToTick(W);
    const bars = tl.barStarts(Math.max(endT, m.loopEnd));
    for (const [i, b] of bars.entries()) {
      const next = bars[i + 1] ?? b + tl.ppq * 4;
      const bl = tl.beatLen(b);
      for (let t = b; t < next; t += bl) {
        const x = this.tickToX(t);
        if (x < KEY_W || x > W) continue;
        c.fillStyle = t === b ? '#4a5060' : '#2c303a';
        c.fillRect(x, 0, 1, H);
      }
    }
    const le = this.tickToX(m.loopEnd);
    if (le > KEY_W && le < W) { c.fillStyle = '#ffb74d88'; c.fillRect(le, 0, 2, H); }
    // 伴奏（薄い下絵。選択・編集の対象にしない）
    c.globalAlpha = 0.28;
    for (const n of m.source) {
      const r = this.noteRect(n);
      if (r.x > W || r.x + r.w < KEY_W || r.y > H || r.y + r.h < 0) continue;
      c.fillStyle = SRC_COLORS[(n.channel - 1) % SRC_COLORS.length];
      c.fillRect(r.x, r.y + 1, r.w, r.h - 2);
    }
    c.globalAlpha = 1;
    // メロディ（管理トラック）
    for (const n of m.managed) {
      const pv = m.preview && m.preview.id === n.id ? m.preview : null;
      const r = this.noteRect(pv ?? n);
      const sel = n.id === m.selected;
      c.fillStyle = sel ? '#b9f6ca' : '#7bd88f';
      c.fillRect(r.x, r.y + 1, r.w, r.h - 2);
      c.strokeStyle = '#0b3d1a'; c.strokeRect(r.x + 0.5, r.y + 1.5, r.w - 1, r.h - 3);
      if (sel) {
        const hr = this.handleRect(pv ? { ...n, ...pv } as ManagedNote : n);
        c.fillStyle = '#4fc3f7aa'; c.fillRect(hr.x + 2, hr.y + hr.h / 2 - 12, hr.w - 4, 24);
        c.fillStyle = '#0d2633'; c.fillRect(hr.x + 11, hr.y + hr.h / 2 - 6, 2, 12); c.fillRect(hr.x + 15, hr.y + hr.h / 2 - 6, 2, 12);
      }
    }
    // 未確定ノート（モデル外の一時状態）
    if (m.pending) {
      const r = this.noteRect({ tick: m.cursor, dur: m.pendingLen, pitch: m.pending.pitch });
      c.setLineDash([4, 3]); c.strokeStyle = '#ffb74d'; c.lineWidth = 2;
      c.strokeRect(r.x + 1, r.y + 1, r.w - 2, r.h - 2); c.setLineDash([]); c.lineWidth = 1;
    }
    // 入力カーソル
    const cx = this.tickToX(m.cursor);
    if (cx >= KEY_W) { c.fillStyle = '#ffb74d'; c.fillRect(cx - 1, 0, 2, H); }
    // 再生位置
    if (m.playTick !== null) { const px = this.tickToX(m.playTick); if (px >= KEY_W) { c.fillStyle = '#ff6b6b'; c.fillRect(px - 1, 0, 2, H); } }
    // 鍵盤列
    for (let p = pBot; p <= pTop; p++) {
      const y = this.pitchToY(p);
      const black = [1, 3, 6, 8, 10].includes(p % 12);
      c.fillStyle = black ? '#0e1014' : '#cfd3dc';
      if (m.scaleMode !== 'off' && inScale(p, m.scale)) c.fillStyle = black ? '#1f4d2b' : '#bfe8c8';
      c.fillRect(0, y, KEY_W - 2, this.rowH - 1);
      if (p % 12 === 0) { c.fillStyle = '#333'; c.font = '10px sans-serif'; c.fillText(`C${p / 12 - 1}`, 2, y + this.rowH - 4); }
    }
    this.drawRuler();
  }

  private drawRuler(): void {
    const c = this.rctx, m = this.model, tl = m.timeline;
    const W = this.ruler.getBoundingClientRect().width;
    c.clearRect(0, 0, W, 24);
    c.fillStyle = '#1b1e25'; c.fillRect(0, 0, W, 24);
    const bars = tl.barStarts(Math.max(this.xToTick(W), m.loopEnd));
    c.font = '11px sans-serif';
    for (const [i, b] of bars.entries()) {
      const x = this.tickToX(b);
      if (x < KEY_W - 1 || x > W) continue;
      c.fillStyle = '#8a90a0'; c.fillRect(x, 10, 1, 14);
      const ts = tl.timeSigAt(b);
      const prev = i > 0 ? tl.timeSigAt(bars[i - 1]) : null;
      c.fillText(`${i + 1}` + (!prev || prev.num !== ts.num || prev.den !== ts.den ? ` ${ts.num}/${ts.den}` : ''), x + 3, 11);
    }
    const cx = this.tickToX(m.cursor);
    if (cx >= KEY_W) { c.fillStyle = '#ffb74d'; c.beginPath(); c.moveTo(cx - 5, 14); c.lineTo(cx + 5, 14); c.lineTo(cx, 24); c.fill(); }
    c.fillStyle = '#15171c'; c.fillRect(0, 0, KEY_W, 24);
  }
}
