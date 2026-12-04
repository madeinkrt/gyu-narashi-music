// 束の持ち出し用の最小の zip（無圧縮 STORE のみ）。外部ライブラリを使わない。
// 取り込みは STORE の項目だけを受け付ける（圧縮された zip は理由を示して断る）。
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(b: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < b.length; i++) c = CRC_TABLE[(c ^ b[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

const enc = new TextEncoder();
const dec = new TextDecoder('utf-8', { fatal: true });

/** 固定の日時（1980-01-01 00:00）で書く：同じ内容からは同じバイト列になる。 */
export function zipStore(files: Readonly<Record<string, Uint8Array>>): Uint8Array {
  const names = Object.keys(files);
  const parts: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  for (const name of names) {
    const data = files[name];
    const nb = enc.encode(name);
    const crc = crc32(data);
    const lh = new Uint8Array(30 + nb.length);
    const v = new DataView(lh.buffer);
    v.setUint32(0, 0x04034b50, true); v.setUint16(4, 20, true); v.setUint16(6, 0x0800, true); v.setUint16(8, 0, true);
    v.setUint16(10, 0, true); v.setUint16(12, 0x21, true); v.setUint32(14, crc, true);
    v.setUint32(18, data.length, true); v.setUint32(22, data.length, true); v.setUint16(26, nb.length, true); v.setUint16(28, 0, true);
    lh.set(nb, 30);
    const ch = new Uint8Array(46 + nb.length);
    const w = new DataView(ch.buffer);
    w.setUint32(0, 0x02014b50, true); w.setUint16(4, 20, true); w.setUint16(6, 20, true); w.setUint16(8, 0x0800, true);
    w.setUint16(10, 0, true); w.setUint16(12, 0, true); w.setUint16(14, 0x21, true); w.setUint32(16, crc, true);
    w.setUint32(20, data.length, true); w.setUint32(24, data.length, true); w.setUint16(28, nb.length, true);
    w.setUint32(42, offset, true);
    ch.set(nb, 46);
    parts.push(lh, data);
    central.push(ch);
    offset += lh.length + data.length;
  }
  const cdSize = central.reduce((s, c) => s + c.length, 0);
  const end = new Uint8Array(22);
  const e = new DataView(end.buffer);
  e.setUint32(0, 0x06054b50, true); e.setUint16(8, names.length, true); e.setUint16(10, names.length, true);
  e.setUint32(12, cdSize, true); e.setUint32(16, offset, true);
  const all = [...parts, ...central, end];
  const out = new Uint8Array(all.reduce((s, c) => s + c.length, 0));
  let o = 0;
  for (const c of all) { out.set(c, o); o += c.length; }
  return out;
}

export interface UnzipResult { readonly ok: boolean; readonly files: Record<string, Uint8Array>; readonly error: string | null }

export function unzipStore(b: Uint8Array): UnzipResult {
  const fail = (error: string): UnzipResult => ({ ok: false, files: {}, error });
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let eocd = -1;
  for (let i = b.length - 22; i >= Math.max(0, b.length - 22 - 0xffff); i--) if (v.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) return fail('zip の終端レコードが見つからない');
  const count = v.getUint16(eocd + 10, true);
  let p = v.getUint32(eocd + 16, true);
  const files: Record<string, Uint8Array> = {};
  for (let i = 0; i < count; i++) {
    if (p + 46 > b.length || v.getUint32(p, true) !== 0x02014b50) return fail('中央ディレクトリが壊れている');
    const method = v.getUint16(p + 10, true);
    const crc = v.getUint32(p + 16, true);
    const csize = v.getUint32(p + 20, true);
    const usize = v.getUint32(p + 24, true);
    const nlen = v.getUint16(p + 28, true), xlen = v.getUint16(p + 30, true), clen = v.getUint16(p + 32, true);
    const lho = v.getUint32(p + 42, true);
    let name: string;
    try { name = dec.decode(b.subarray(p + 46, p + 46 + nlen)); } catch { return fail('項目名が UTF-8 でない'); }
    p += 46 + nlen + xlen + clen;
    if (name.endsWith('/')) continue;
    if (method !== 0) return fail(`圧縮された項目（${name}、方式 ${method}）は扱えない。本アプリが書き出した束を使う`);
    if (csize !== usize) return fail(`項目の長さが不正（${name}）`);
    if (lho + 30 > b.length || v.getUint32(lho, true) !== 0x04034b50) return fail(`ローカルヘッダが壊れている（${name}）`);
    const ln = v.getUint16(lho + 26, true), lx = v.getUint16(lho + 28, true);
    const s = lho + 30 + ln + lx;
    if (s + csize > b.length) return fail(`項目がファイルの外にはみ出す（${name}）`);
    const data = b.slice(s, s + csize);
    if (crc32(data) !== crc) return fail(`CRC が一致しない（${name}）`);
    files[name] = data;
  }
  return { ok: true, files, error: null };
}
