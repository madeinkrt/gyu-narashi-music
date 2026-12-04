// ビルド：tsc で型検査と JS の出力（.ts の import を .js に書き換え）を行い、配信用の dist/ にビルド済み資産だけを集める。
// 使い方（packages/app で）：node scripts/build.ts [--out <dir>] [--b2-probe]
//   --out：出力先（既定は dist/。検証用ビルドは本番の dist に書かずに同じ手順で別の場所へ出す）。
//   --b2-probe：B2 の実測用に manifest・アイコン・試験用サービスワーカーを加える（本番の dist には含めない。旧来の実測用）。
// F03：本番の dist に manifest・アイコン・サービスワーカー（sw.js）を含める。
//   sw.js は全資産の一覧と SHA-256 を埋め込み、ビルドごとに別のキャッシュ（midi-s0-<ビルド ID>-<一覧の短縮ハッシュ>）へ事前キャッシュする。
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';

const here = dirname(fileURLToPath(import.meta.url));
const app = join(here, '..');
const probe = process.argv.includes('--b2-probe');
const oi = process.argv.indexOf('--out');
const out = oi > 0 && process.argv[oi + 1] ? resolve(process.argv[oi + 1]) : join(app, probe ? 'dist-b2probe' : 'dist');
const tmp = join(app, 'build');

for (const d of [out, tmp]) if (existsSync(d)) rmSync(d, { recursive: true, force: true });
const tsc = join(app, 'node_modules', 'typescript', 'bin', 'tsc');
execFileSync(process.execPath, [tsc, '-p', join(app, 'tsconfig.json')], { stdio: 'inherit' });

mkdirSync(out, { recursive: true });
cpSync(join(tmp, 'js'), join(out, 'js'), { recursive: true });
cpSync(join(app, 'style.css'), join(out, 'style.css'));

function walk(d: string): string[] {
  return readdirSync(d).flatMap((f) => { const p = join(d, f); return statSync(p).isDirectory() ? walk(p) : [p]; });
}
// ビルド ID：JS と CSS の内容の SHA-256（先頭12桁）
const h = createHash('sha256');
for (const f of walk(out).sort()) { h.update(relative(out, f).replace(/\\/g, '/')); h.update(readFileSync(f)); }
const buildId = h.digest('hex').slice(0, 12);
const mainJs = join(out, 'js', 'app', 'src', 'main.js');
writeFileSync(mainJs, `const __BUILD_ID__ = ${JSON.stringify(buildId)};\n` + readFileSync(mainJs, 'utf8'));

let html = readFileSync(join(app, 'index.html'), 'utf8');
if (probe) {
  html = html.replace('<!--MANIFEST-->', '<link rel="manifest" href="manifest.webmanifest">');
  cpSync(join(app, 'manifest.webmanifest'), join(out, 'manifest.webmanifest'));
  for (const s of [192, 512]) writeFileSync(join(out, `icon-${s}.png`), png(s));
  // 試験用の最小のサービスワーカー（登録できるかの実測だけに使う。キャッシュはしない）
  writeFileSync(join(out, 'sw-probe.js'), "self.addEventListener('install',()=>self.skipWaiting());self.addEventListener('fetch',()=>{});\n");
} else {
  // 本番：manifest・アイコン（単色、外部素材なし）・サービスワーカー
  html = html.replace('<!--MANIFEST-->', '<link rel="manifest" href="manifest.webmanifest">\n<link rel="icon" href="icon-192.png">\n<meta name="theme-color" content="#15171c">');
  cpSync(join(app, 'manifest.webmanifest'), join(out, 'manifest.webmanifest'));
  for (const s of [192, 512]) writeFileSync(join(out, `icon-${s}.png`), png(s));
}
writeFileSync(join(out, 'index.html'), html);
rmSync(tmp, { recursive: true, force: true });
if (!probe) {
  const assets = walk(out).sort().map((f) => relative(out, f).replace(/\\/g, '/'));
  const list = assets.map((f) => ({ path: f, sha256: createHash('sha256').update(readFileSync(join(out, f))).digest('hex') }));
  const listHash = createHash('sha256').update(JSON.stringify(list)).digest('hex').slice(0, 8);
  writeFileSync(join(out, 'sw.js'), swSource(buildId, listHash, list));
}

// 一覧
const files = walk(out).sort().map((f) => ({ path: relative(out, f).replace(/\\/g, '/'), size: statSync(f).size,
  sha256: createHash('sha256').update(readFileSync(f)).digest('hex') }));
writeFileSync(join(out, 'build-manifest.json'), JSON.stringify({ buildId, probe, files }, null, 1) + '\n');
console.log(JSON.stringify({ out: relative(app, out), buildId, files: files.length }));

/**
 * サービスワーカー（オフライン起動・インストール用）。外部へは何も送らない。
 * - install：このビルドの全資産（./ と一覧）を事前キャッシュ（ネットワークから取り直す）。待機して、画面の［更新］で有効化する（旧版の画面に新版の資産を混ぜない）。
 * - activate：同じ接頭辞の古いビルドのキャッシュを消し、ページを制御する。
 * - fetch：同一オリジンの GET はこのビルドのキャッシュから返す（画面遷移は検索文字列 ?db= 等を無視して index.html）。キャッシュに無いものだけネットワーク。
 */
function swSource(id: string, listHash: string, list: { path: string; sha256: string }[]): string {
  return `// MIDI ツール S0 のサービスワーカー（ビルド ${id}）。自動生成（packages/app/scripts/build.ts）。
const BUILD = ${JSON.stringify(id)};
const CACHE = 'midi-s0-' + BUILD + '-' + ${JSON.stringify(listHash)};
const ASSETS = ${JSON.stringify(list)};
self.addEventListener('install', (ev) => {
  ev.waitUntil(caches.open(CACHE).then((c) => c.addAll(['./', ...ASSETS.map((a) => a.path)].map((u) => new Request(u, { cache: 'reload' })))));
});
self.addEventListener('activate', (ev) => {
  ev.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k.startsWith('midi-s0-') && k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('message', (ev) => {
  if (ev.data && ev.data.type === 'skip-waiting') self.skipWaiting();
  if (ev.data && ev.data.type === 'version' && ev.source) ev.source.postMessage({ type: 'version', build: BUILD, cache: CACHE });
});
self.addEventListener('fetch', (ev) => {
  const req = ev.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== self.location.origin) return;
  ev.respondWith(caches.open(CACHE).then((c) => c.match(req, { ignoreSearch: req.mode === 'navigate' })
    .then((hit) => hit || (req.mode === 'navigate' ? c.match('./') : undefined))).then((hit) => hit || fetch(req)));
});
`;
}

/** 単色の PNG（アイコン。外部素材を使わない）。 */
function png(size: number): Buffer {
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (b: Buffer) => { let c = 0xffffffff; for (const x of b) c = crcTable[(c ^ x) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (t: string, d: Buffer) => { const l = Buffer.alloc(4); l.writeUInt32BE(d.length); const td = Buffer.concat([Buffer.from(t), d]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([l, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4); ihdr[8] = 8; ihdr[9] = 2;
  const row = Buffer.alloc(1 + size * 3); for (let x = 0; x < size; x++) { row[1 + x * 3] = 0x4f; row[2 + x * 3] = 0xc3; row[3 + x * 3] = 0xf7; }
  const raw = Buffer.concat(Array.from({ length: size }, () => row));
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
