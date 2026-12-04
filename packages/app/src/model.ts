// スナップショット（核の Project）から、表示・再生用の読み取り専用の写しを作る。モデルは書き換えない。
import type { Project, ManagedNote } from '../../core/src/index.ts';

/** 再生・表示が扱う1音。id は管理ノートなら核の ID（n<k>）、原本なら s<トラック>:<順>（表示・予約用の写しの名前で、核の ID ではない）。 */
export interface PlayNote {
  readonly id: string;
  readonly source: boolean;
  readonly track: string;        // 'source:<i>' または管理トラックの trackId
  readonly channel: number;      // 1〜16
  readonly tick: number;
  readonly dur: number;
  readonly pitch: number;
  readonly vel: number;
}

export interface EventSummary { readonly label: string; readonly count: number; readonly tracks: number[]; readonly use: string }

const META_NAMES: Record<number, string> = {
  0x00: 'シーケンス番号', 0x01: 'テキスト', 0x02: '著作権', 0x03: 'トラック名', 0x04: '楽器名', 0x05: '歌詞', 0x06: 'マーカー',
  0x07: 'キューポイント', 0x20: 'チャンネル接頭辞', 0x21: 'ポート', 0x2f: 'トラック終端', 0x51: 'テンポ', 0x54: 'SMPTE オフセット',
  0x58: '拍子', 0x59: '調号', 0x7f: 'シーケンサ固有',
};

/** 原本トラックのノートオン・オフを対にする（9n vel0 はオフとして扱う。同音高の重なりは先入れ先出し）。 */
export function sourceNotes(p: Project): PlayNote[] {
  const out: PlayNote[] = [];
  for (const t of p.source.tracks) {
    const open = new Map<string, { tick: number; vel: number; order: number }[]>();
    for (const e of t.events) {
      if (e.kind !== 'channel' || e.channel === null) continue;
      const hi = e.status & 0xf0;
      const key = `${e.channel}:${e.data[0]}`;
      if (hi === 0x90 && e.data[1] > 0) {
        const l = open.get(key) ?? [];
        l.push({ tick: e.tick, vel: e.data[1], order: e.order });
        open.set(key, l);
      } else if (hi === 0x80 || (hi === 0x90 && e.data[1] === 0)) {
        const l = open.get(key);
        const on = l?.shift();
        if (on) out.push({ id: `s${t.trackIndex}:${on.order}`, source: true, track: `source:${t.trackIndex}`, channel: e.channel,
          tick: on.tick, dur: Math.max(1, e.tick - on.tick), pitch: e.data[0], vel: on.vel });
      }
    }
  }
  return out.sort((a, b) => a.tick - b.tick || a.pitch - b.pitch);
}

export function managedNotes(p: Project): PlayNote[] {
  const out: PlayNote[] = [];
  for (const t of p.managed) for (const n of t.notes) {
    out.push({ id: n.id, source: false, track: t.trackId, channel: t.channel, tick: n.tick, dur: n.dur, pitch: n.pitch, vel: n.vel });
  }
  return out;
}

/** チャンネルごとのプログラム（原本で最初に現れたプログラムチェンジ、管理トラックは設定値）。曲中の切替は解釈しない。 */
export function channelPrograms(p: Project): Map<number, number | null> {
  const m = new Map<number, number | null>();
  for (const t of p.source.tracks) for (const e of t.events) {
    if (e.kind === 'channel' && e.channel !== null) {
      if ((e.status & 0xf0) === 0xc0 && !m.has(e.channel)) m.set(e.channel, e.data[0]);
      else if (!m.has(e.channel) && (e.status & 0xf0) === 0x90) m.set(e.channel, null);
    }
  }
  for (const t of p.managed) if (!m.has(t.channel) || m.get(t.channel) === null) m.set(t.channel, t.program);
  return m;
}

/**
 * 原本のイベントを種別ごとに数え、再生での扱いを付ける（設計 §7.3「再生で解釈していないイベント」の一覧）。
 * 再生が解釈するのは H27 (B) の範囲：ノートオン・オフ（ベロシティを含む）、テンポ、チャンネルの最初のプログラム（音色の選択）。
 */
export function eventInventory(p: Project): EventSummary[] {
  const acc = new Map<string, { count: number; tracks: Set<number>; use: string }>();
  const add = (label: string, track: number, use: string) => {
    const a = acc.get(label) ?? { count: 0, tracks: new Set<number>(), use };
    a.count++; a.tracks.add(track); acc.set(label, a);
  };
  for (const t of p.source.tracks) {
    const firstProg = new Set<number>();
    for (const e of t.events) {
      if (e.kind === 'channel') {
        const hi = e.status & 0xf0;
        const ch = e.channel as number;
        if (ch === 10 && (hi === 0x80 || hi === 0x90)) add('ノート（ch10・打楽器）', t.trackIndex, '解釈しない（打楽器は H27 の範囲外）');
        else if (hi === 0x90 && e.data[1] > 0) add('ノートオン', t.trackIndex, '解釈する（音高・時刻・ベロシティ→音量）');
        else if (hi === 0x80 || hi === 0x90) add('ノートオフ', t.trackIndex, '解釈する');
        else if (hi === 0xc0) {
          if (!firstProg.has(ch)) { firstProg.add(ch); add('プログラムチェンジ（チャンネルの最初）', t.trackIndex, '解釈する（音色の系統の選択のみ）'); }
          else add('プログラムチェンジ（曲中の切替）', t.trackIndex, '解釈しない');
        } else if (hi === 0xb0) add(`コントロールチェンジ CC${e.data[0]}`, t.trackIndex, '解釈しない');
        else if (hi === 0xe0) add('ピッチベンド', t.trackIndex, '解釈しない');
        else if (hi === 0xa0 || hi === 0xd0) add('アフタータッチ', t.trackIndex, '解釈しない');
      } else if (e.kind === 'sysex') add('SysEx', t.trackIndex, '解釈しない');
      else {
        const mt = e.metaType as number;
        const name = META_NAMES[mt] ?? `メタ 0x${mt.toString(16).padStart(2, '0')}`;
        const use = mt === 0x51 ? '解釈する（tick→秒）'
          : mt === 0x58 ? '再生では解釈しない（表示：小節・拍・ルーラーに使用）'
          : mt === 0x59 ? '再生では解釈しない（表示：スケール支援の初期提案に使用）'
          : mt === 0x03 ? '再生では解釈しない（表示に使用）'
          : mt === 0x2f ? '再生では解釈しない（構造。ループ長の算出に使用）'
          : '解釈しない';
        add(name, t.trackIndex, use);
      }
    }
  }
  return [...acc.entries()].map(([label, a]) => ({ label, count: a.count, tracks: [...a.tracks].sort((x, y) => x - y), use: a.use }));
}

export type ChangeKind = 'add' | 'delete' | 'pitch' | 'tick' | 'dur' | 'vel';

/** 2つのスナップショットの管理ノートの差（ID 単位）。編集・取り消し・やり直しのどれでも同じ方法で予約の更新に使う。 */
export function diffManaged(a: Project | null, b: Project): Map<string, Set<ChangeKind>> {
  const before = new Map<string, ManagedNote>();
  if (a) for (const t of a.managed) for (const n of t.notes) before.set(n.id, n);
  const after = new Map<string, ManagedNote>();
  for (const t of b.managed) for (const n of t.notes) after.set(n.id, n);
  const out = new Map<string, Set<ChangeKind>>();
  for (const [id, n] of before) {
    const m = after.get(id);
    if (!m) { out.set(id, new Set(['delete'])); continue; }
    const k = new Set<ChangeKind>();
    if (m.pitch !== n.pitch) k.add('pitch');
    if (m.tick !== n.tick) k.add('tick');
    if (m.dur !== n.dur) k.add('dur');
    if (m.vel !== n.vel) k.add('vel'); // ベロシティ編集（再生の予約を作り直す対象）
    if (k.size) out.set(id, k);
  }
  for (const id of after.keys()) if (!before.has(id)) out.set(id, new Set(['add']));
  return out;
}

export function managedEnd(p: Project): number {
  let end = 0;
  for (const t of p.managed) for (const n of t.notes) end = Math.max(end, n.tick + n.dur);
  return end;
}
