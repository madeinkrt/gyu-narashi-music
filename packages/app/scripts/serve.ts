// 配信用の静的サーバ。127.0.0.1 だけで待ち受け、指定したビルド済みフォルダ（dist）の中のファイルだけを返す。
// 使い方：node scripts/serve.ts <distDir> <port> <accessLog>
// Tailscale Serve（HTTP、tailnet 内限定）からこのポートへ転送する。ソース・原本 MIDI・ログは配信ルートに置かない。
import { createServer } from 'node:http';
import { appendFileSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { extname, join, normalize, resolve, sep } from 'node:path';

const [root0, port0, accessLog] = process.argv.slice(2);
if (!root0 || !port0 || !accessLog) { console.error('usage: serve.ts <distDir> <port> <accessLog>'); process.exit(2); }
const root = resolve(root0);
const port = Number(port0);
const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.webmanifest': 'application/manifest+json', '.png': 'image/png',
};

const server = createServer((req, res) => {
  const t = new Date().toISOString();
  let status = 200;
  try {
    const url = new URL(req.url ?? '/', 'http://x');
    let rel = decodeURIComponent(url.pathname);
    if (rel.endsWith('/')) rel += 'index.html';
    const p = normalize(join(root, rel));
    if (!(p === root || p.startsWith(root + sep)) || req.method !== 'GET' && req.method !== 'HEAD') { status = 404; }
    else {
      let st;
      try { st = statSync(p); } catch { st = null; }
      if (!st || !st.isFile()) status = 404;
      else {
        const body = readFileSync(p);
        res.writeHead(200, { 'Content-Type': TYPES[extname(p)] ?? 'application/octet-stream', 'Content-Length': body.length,
          'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff' });
        res.end(req.method === 'HEAD' ? undefined : body);
      }
    }
  } catch { status = 400; }
  if (status !== 200) { res.writeHead(status, { 'Content-Type': 'text/plain' }); res.end(String(status)); }
  try { appendFileSync(accessLog, `${t}\t${req.socket.remoteAddress}\t${req.method}\t${req.url}\t${status}\n`); } catch { /* ログの失敗は配信を止めない */ }
});
server.listen(port, '127.0.0.1', () => {
  writeFileSync(accessLog + '.start.json', JSON.stringify({ pid: process.pid, port, root, startedAt: new Date().toISOString(), argv: process.argv }) + '\n');
  console.log(`serving ${root} on http://127.0.0.1:${port}/ pid=${process.pid}`);
});
