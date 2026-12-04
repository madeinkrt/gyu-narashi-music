// Web Audio の発振器＋音量包絡による合成音源（設計 §7.3、H27 (B)）。サンプル音源・SoundFont は使わない。
// 音色の具体値は可逆な試作条件。S0-P の知見（ピアノ系・ベース系・リード系）を参考に新規に書いた（コードは流用していない）。
import type { AudioPort, Voice, Timbre } from './playback.ts';

interface TimbreDef {
  readonly osc: OscillatorType;
  readonly partial?: { type: OscillatorType; ratio: number; level: number };
  readonly filter?: (f: number) => number;   // ローパスの遮断周波数（基音から）
  readonly attack: number; readonly decay: number; readonly sustain: number; readonly release: number; readonly level: number;
}

export const TIMBRES: Record<Timbre, TimbreDef> = {
  piano: { osc: 'triangle', partial: { type: 'sine', ratio: 2, level: 0.25 }, attack: 0.004, decay: 0.45, sustain: 0.22, release: 0.08, level: 0.35 },
  bass: { osc: 'sawtooth', partial: { type: 'sine', ratio: 1, level: 0.7 }, filter: (f) => Math.min(900, f * 8), attack: 0.008, decay: 0.25, sustain: 0.65, release: 0.05, level: 0.5 },
  lead: { osc: 'square', filter: () => 2400, attack: 0.012, decay: 0.12, sustain: 0.8, release: 0.06, level: 0.2 },
  organ: { osc: 'sine', partial: { type: 'sine', ratio: 3, level: 0.3 }, attack: 0.01, decay: 0.05, sustain: 0.95, release: 0.04, level: 0.3 },
  pluck: { osc: 'sawtooth', filter: (f) => Math.min(3000, f * 6), attack: 0.003, decay: 0.2, sustain: 0.1, release: 0.06, level: 0.25 },
  pad: { osc: 'sawtooth', filter: () => 1500, attack: 0.08, decay: 0.3, sustain: 0.8, release: 0.25, level: 0.18 },
};

const freq = (p: number) => 440 * 2 ** ((p - 69) / 12);

export class WebAudioPort implements AudioPort {
  readonly ctx: AudioContext;
  private readonly bus: GainNode;
  live = 0;            // 生きている発振器の組の数（残留の検出用）

  constructor() {
    this.ctx = new AudioContext({ latencyHint: 'interactive' });
    const comp = this.ctx.createDynamicsCompressor();
    comp.threshold.value = -10; comp.ratio.value = 4;
    this.bus = this.ctx.createGain();
    this.bus.gain.value = 0.9;
    this.bus.connect(comp).connect(this.ctx.destination);
  }

  now(): number { return this.ctx.currentTime; }

  voice(p: { pitch: number; start: number; end: number; gain: number; timbre: Timbre }): Voice {
    const d = TIMBRES[p.timbre];
    const ctx = this.ctx;
    const f = freq(p.pitch);
    const g = ctx.createGain();
    g.gain.value = 0;
    const peak = d.level * p.gain;
    const start = Math.max(p.start, ctx.currentTime);
    let end = Math.max(p.end, start + 0.01);
    g.gain.setValueAtTime(0, start);
    g.gain.linearRampToValueAtTime(peak, start + d.attack);
    g.gain.setTargetAtTime(peak * d.sustain, start + d.attack, d.decay / 3);
    g.gain.setTargetAtTime(0, end, d.release / 3);
    let out: AudioNode = g;
    if (d.filter) {
      const flt = ctx.createBiquadFilter();
      flt.type = 'lowpass'; flt.frequency.value = d.filter(f); flt.Q.value = 0.8;
      flt.connect(g);
      out = flt;
    }
    g.connect(this.bus);
    const oscs: OscillatorNode[] = [];
    const o = ctx.createOscillator(); o.type = d.osc; o.frequency.value = f; o.connect(out); oscs.push(o);
    if (d.partial) {
      const pg = ctx.createGain(); pg.gain.value = d.partial.level;
      const o2 = ctx.createOscillator(); o2.type = d.partial.type; o2.frequency.value = f * d.partial.ratio;
      o2.connect(pg).connect(out); oscs.push(o2);
    }
    let done = false;
    this.live++;
    oscs[0].onended = () => { if (!done) { done = true; this.live--; } try { g.disconnect(); } catch { /* 既に切断 */ } };
    const stopAt = (t: number) => { for (const x of oscs) x.stop(t); };
    for (const x of oscs) x.start(start);
    stopAt(end + d.release * 3);
    const self = this;
    return {
      get done() { return done; },
      retime(newEnd: number) {
        const now = ctx.currentTime;
        end = Math.max(newEnd, now);
        g.gain.cancelScheduledValues(Math.max(now, start + d.attack));
        if (end <= now) { g.gain.setTargetAtTime(0, now, 0.01); stopAt(now + 0.06); return; }
        g.gain.setTargetAtTime(peak * d.sustain, Math.max(now, start + d.attack), d.decay / 3);
        g.gain.setTargetAtTime(0, end, d.release / 3);
        stopAt(end + d.release * 3);
      },
      release(at: number) {
        const t = Math.max(at, ctx.currentTime);
        g.gain.cancelScheduledValues(t);
        g.gain.setTargetAtTime(0, t, 0.01);
        stopAt(t + 0.06);
      },
      cancel() {
        try { for (const x of oscs) x.stop(); } catch { /* 開始前の停止 */ }
        try { g.disconnect(); } catch { /* 既に切断 */ }
        if (!done) { done = true; self.live--; }
      },
    };
  }

  /** 入力時・音高変更時の単音確認（予約表には入れない）。 */
  preview(pitch: number, timbre: Timbre, gain = 0.6, dur = 0.35): void {
    const t = this.ctx.currentTime + 0.005;
    this.voice({ pitch, start: t, end: t + dur, gain, timbre });
  }
}
