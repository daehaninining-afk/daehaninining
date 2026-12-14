#!/usr/bin/env node
// 와이파이 프린터 연결 앱 (PC 전용)
// 랜선으로 공유기에 연결된 PC에서, 같은 공유기의 와이파이 프린터를 찾아 드라이버 없이 인쇄합니다.
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { exec } = require('child_process');
const printer = require('./printer');

const PORT = Number(process.env.PORT) || 8080;
const PRINT_DIR = path.join(__dirname, 'prints');
const PUBLIC_DIR = path.join(__dirname, 'public');
const MAX_UPLOAD = 500 * 1024 * 1024;

fs.mkdirSync(PRINT_DIR, { recursive: true });

function safeName(raw) {
  let name = path.basename(String(raw || '')).replace(/[\u0000-\u001f<>:"/\\|?*]/g, '_').trim();
  if (!name || name === '.' || name === '..') name = 'file';
  return name.slice(0, 200);
}

function uniqueName(name) {
  const ext = path.extname(name);
  const base = name.slice(0, name.length - ext.length);
  let c = name;
  for (let i = 1; fs.existsSync(path.join(PRINT_DIR, c)); i++) c = `${base} (${i})${ext}`;
  return c;
}

function fileOf(name) {
  const p = path.join(PRINT_DIR, safeName(name));
  return path.dirname(p) === PRINT_DIR && fs.existsSync(p) ? p : null;
}

function listFiles() {
  return fs.readdirSync(PRINT_DIR, { withFileTypes: true })
    .filter((d) => d.isFile() && !d.name.startsWith('.'))
    .map((d) => { const st = fs.statSync(path.join(PRINT_DIR, d.name)); return { name: d.name, size: st.size, mtime: st.mtimeMs }; })
    .sort((a, b) => b.mtime - a.mtime);
}

function networkInfo() {
  const out = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const a of list || []) if (a.family === 'IPv4' && !a.internal) out.push({ name, address: a.address });
  }
  return out;
}

function send(res, status, body, type = 'application/json; charset=utf-8') {
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}

function readJson(req) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => { size += c.length; if (size < 65536) chunks.push(c); });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { resolve(null); } });
  });
}

async function handle(req, res) {
  // 이 PC에서만 쓰도록 다른 기기의 접속은 막습니다
  const host = String(req.headers.host || '').split(':')[0];
  if (!['localhost', '127.0.0.1'].includes(host)) return send(res, 403, { error: 'PC에서만 사용할 수 있어요' });

  const url = new URL(req.url, 'http://x');
  const p = decodeURIComponent(url.pathname);

  if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
    return send(res, 200, fs.readFileSync(path.join(PUBLIC_DIR, 'index.html')), 'text/html; charset=utf-8');
  }

  if (p === '/api/network') return send(res, 200, { interfaces: networkInfo() });

  if (p === '/api/files' && req.method === 'GET') return send(res, 200, { files: listFiles() });

  if (p === '/api/upload' && req.method === 'POST') {
    if (Number(req.headers['content-length'] || 0) > MAX_UPLOAD) return send(res, 413, { error: '파일이 너무 커요 (최대 500MB)' });
    const name = safeName(decodeURIComponent(req.headers['x-file-name'] || 'file'));
    const tmp = path.join(PRINT_DIR, `.up-${crypto.randomBytes(6).toString('hex')}`);
    const out = fs.createWriteStream(tmp);
    let failed = false;
    const fail = (s, m) => { if (failed) return; failed = true; out.destroy(); fs.rm(tmp, { force: true }, () => {}); if (!res.headersSent) send(res, s, { error: m }); };
    req.on('aborted', () => fail(400, '업로드가 중단됐어요'));
    out.on('error', () => fail(500, '저장에 실패했어요'));
    out.on('finish', () => {
      if (failed) return;
      const finalName = uniqueName(name);
      fs.renameSync(tmp, path.join(PRINT_DIR, finalName));
      send(res, 200, { ok: true, name: finalName });
    });
    req.pipe(out);
    return;
  }

  if (p.startsWith('/files/') && req.method === 'DELETE') {
    const f = fileOf(p.slice(7));
    if (!f) return send(res, 404, { error: '파일이 없어요' });
    fs.rmSync(f);
    return send(res, 200, { ok: true });
  }

  if (p === '/api/printers/scan') {
    const extra = (url.searchParams.get('subnet') || '').trim();
    try {
      return send(res, 200, { printers: await printer.scan(extra ? [extra] : []), subnets: printer.subnets(extra ? [extra] : []) });
    } catch (e) {
      return send(res, 400, { error: e.message });
    }
  }

  if (p === '/api/printers/check') {
    const h = url.searchParams.get('host') || '';
    if (!printer.isPrivate(h)) return send(res, 400, { error: '프린터 IP 주소를 입력하세요 (예: 192.168.0.20)' });
    const [ipp, raw] = await Promise.all([printer.probe(h, 631, 2000), printer.probe(h, 9100, 2000)]);
    const info = ipp ? await printer.getAttributes(h).catch(() => null) : null;
    if (!info && !raw) return send(res, 404, { error: `${h} 에서 프린터를 찾지 못했어요` });
    return send(res, 200, { printer: printer.describe(h, info, raw) });
  }

  if (p === '/api/print' && req.method === 'POST') {
    const opt = await readJson(req);
    if (!opt) return send(res, 400, { error: '잘못된 요청' });
    const f = fileOf(opt.name);
    if (!f) return send(res, 404, { error: '파일이 없어요' });
    try {
      const r = await printer.print(f, { host: opt.host, protocol: opt.protocol, copies: opt.copies });
      console.log(`  🖨  ${path.basename(f)} → ${opt.host} (${opt.protocol || 'ipp'}, ${opt.copies || 1}부)`);
      return send(res, 200, { ok: true, ...r });
    } catch (e) {
      return send(res, 502, { error: e.message || '인쇄에 실패했어요' });
    }
  }

  send(res, 404, { error: 'not found' });
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((err) => { console.error(err); if (!res.headersSent) send(res, 500, { error: '오류가 났어요' }); });
});
server.requestTimeout = 0;

server.listen(PORT, '127.0.0.1', () => {
  const url = `http://localhost:${PORT}`;
  console.log('\n  🖨  와이파이 프린터 앱이 켜졌어요!');
  console.log(`  브라우저에서 열기: ${url}\n`);
  const nets = networkInfo();
  if (!nets.length) console.log('  ⚠️  이 PC가 어떤 네트워크에도 연결돼 있지 않아요. 랜선을 공유기에 꽂아 주세요.\n');
  else nets.forEach((n) => console.log(`  네트워크: ${n.name} ${n.address}`));
  if (!process.env.NO_OPEN) {
    const cmd = process.platform === 'win32' ? `start "" "${url}"` : process.platform === 'darwin' ? `open ${url}` : `xdg-open ${url}`;
    exec(cmd, () => {});
  }
});
