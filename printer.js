// 와이파이 프린터 찾기 + 드라이버 없이 인쇄 (IPP / RAW 9100)
'use strict';

const net = require('net');
const os = require('os');
const http = require('http');
const fs = require('fs');
const path = require('path');

// ---------- 프린터 찾기: 같은 네트워크(/24)의 631(IPP)·9100(RAW) 포트 검사 ----------
function probe(host, port, timeout = 600) {
  return new Promise((resolve) => {
    const s = net.connect({ host, port });
    const done = (ok) => { s.destroy(); resolve(ok); };
    s.setTimeout(timeout, () => done(false));
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
  });
}

// 검사할 네트워크 목록 (예: '192.168.0'). extra로 직접 지정 가능
function subnets(extra = []) {
  const out = new Set();
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family === 'IPv4' && !a.internal && !a.address.startsWith('169.254.')) out.add(a.address.split('.').slice(0, 3).join('.'));
    }
  }
  for (const e of extra) {
    const m = /^(\d{1,3}\.\d{1,3}\.\d{1,3})(?:\.\d{1,3})?$/.exec(String(e).trim());
    if (!m || !isPrivate(m[1] + '.1')) throw new Error('네트워크 주소는 192.168.0 처럼 앞 세 자리를 입력하세요');
    out.add(m[1]);
  }
  return [...out];
}

function describe(host, info, raw) {
  return {
    host,
    name: (info && (info['printer-info'] || info['printer-make-and-model'] || info['printer-name'])) || `프린터 ${host}`,
    model: (info && info['printer-make-and-model']) || '',
    ipp: !!info,
    raw: !!raw,
    state: info ? ({ 3: '대기 중', 4: '인쇄 중', 5: '멈춤' }[info['printer-state']] || '') : '',
  };
}

async function scan(extra = []) {
  const hosts = [];
  for (const net24 of subnets(extra)) for (let i = 1; i < 255; i++) hosts.push(`${net24}.${i}`);

  const found = new Map();
  const queue = hosts.slice();
  const worker = async () => {
    while (queue.length) {
      const host = queue.shift();
      const [ipp, raw] = await Promise.all([probe(host, 631), probe(host, 9100)]);
      if (ipp || raw) found.set(host, { host, ipp, raw });
    }
  };
  await Promise.all(Array.from({ length: 64 }, worker));

  const printers = [];
  for (const p of found.values()) {
    let info = null;
    if (p.ipp) info = await getAttributes(p.host).catch(() => null);
    // 631만 열려 있고 IPP 응답이 없으면 프린터가 아닐 수 있음(예: 다른 CUPS 서버)
    if (p.ipp && !info && !p.raw) continue;
    printers.push(describe(p.host, info, p.raw));
  }
  return printers.sort((a, b) => a.host.localeCompare(b.host, undefined, { numeric: true }));
}

// ---------- IPP 인코딩/디코딩 ----------
function attr(tag, name, value) {
  const n = Buffer.from(name, 'utf8');
  const v = Buffer.isBuffer(value) ? value : Buffer.from(String(value), 'utf8');
  const b = Buffer.alloc(1 + 2 + n.length + 2 + v.length);
  let o = b.writeUInt8(tag, 0);
  o = b.writeUInt16BE(n.length, o); o += n.copy(b, o);
  o = b.writeUInt16BE(v.length, o); v.copy(b, o);
  return b;
}
const int32 = (n) => { const b = Buffer.alloc(4); b.writeInt32BE(n); return b; };

let reqId = 1;
function ippRequest(op, uri, extraOp = [], jobAttrs = []) {
  const head = Buffer.alloc(8);
  head.writeUInt8(2, 0); head.writeUInt8(0, 1); // IPP 2.0
  head.writeUInt16BE(op, 2);
  head.writeInt32BE(reqId++, 4);
  const parts = [
    head,
    Buffer.from([0x01]), // operation-attributes
    attr(0x47, 'attributes-charset', 'utf-8'),
    attr(0x48, 'attributes-natural-language', 'ko'),
    attr(0x45, 'printer-uri', uri),
    attr(0x42, 'requesting-user-name', 'wifi-dongle'),
    ...extraOp,
  ];
  if (jobAttrs.length) parts.push(Buffer.from([0x02]), ...jobAttrs); // job-attributes
  parts.push(Buffer.from([0x03])); // end
  return Buffer.concat(parts);
}

function parseIpp(buf) {
  const result = { status: buf.readUInt16BE(2), attrs: {} };
  let o = 8;
  let last = null;
  while (o < buf.length) {
    const tag = buf[o++];
    if (tag === 0x03) break;
    if (tag < 0x10) continue; // 그룹 구분자
    const nl = buf.readUInt16BE(o); o += 2;
    const name = buf.toString('utf8', o, o + nl); o += nl;
    const vl = buf.readUInt16BE(o); o += 2;
    const raw = buf.subarray(o, o + vl); o += vl;
    let val;
    if (tag === 0x21 || tag === 0x23) val = raw.length === 4 ? raw.readInt32BE(0) : null; // integer / enum
    else if (tag === 0x22) val = raw[0] === 1;
    else val = raw.toString('utf8');
    const key = nl ? name : last;
    if (!key) continue;
    last = key;
    if (key in result.attrs) {
      if (!Array.isArray(result.attrs[key])) result.attrs[key] = [result.attrs[key]];
      result.attrs[key].push(val);
    } else result.attrs[key] = val;
  }
  return result;
}

function postIpp(host, ippPath, body, timeout = 8000) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host, port: 631, path: ippPath, method: 'POST', headers: { 'Content-Type': 'application/ipp', 'Content-Length': body.length } },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          if (res.statusCode !== 200 || buf.length < 8) return reject(new Error(`HTTP ${res.statusCode}`));
          resolve(parseIpp(buf));
        });
      }
    );
    req.setTimeout(timeout, () => req.destroy(new Error('응답 시간 초과')));
    req.on('error', reject);
    req.end(body);
  });
}

const IPP_PATHS = ['/ipp/print', '/ipp', '/ipp/printer', '/'];

async function getAttributes(host) {
  const want = ['printer-name', 'printer-info', 'printer-make-and-model', 'printer-state', 'document-format-supported'];
  const extra = want.map((w, i) => attr(i === 0 ? 0x44 : 0x44, i === 0 ? 'requested-attributes' : '', w));
  for (const p of IPP_PATHS) {
    try {
      const r = await postIpp(host, p, ippRequest(0x000b, `ipp://${host}:631${p}`, extra), 3000);
      if (r.status < 0x0100) return { ...r.attrs, __path: p };
    } catch {}
  }
  return null;
}

// ---------- 인쇄 ----------
// 집/사무실 네트워크 주소만 허용 (외부로 데이터가 나가지 않도록)
function isPrivate(host) {
  if (!net.isIPv4(host)) return false;
  const [a, b] = host.split('.').map(Number);
  if (a === 127 || a === 0 || a >= 224) return false;
  // 이 PC와 같은 네트워크 대역이면 허용
  if (subnets().includes(host.split('.').slice(0, 3).join('.'))) return true;
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
}

const FORMAT = {
  '.pdf': 'application/pdf', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png',
  '.txt': 'text/plain', '.ps': 'application/postscript', '.pwg': 'image/pwg-raster', '.urf': 'image/urf',
};

function pickFormat(file, supported) {
  const want = FORMAT[path.extname(file).toLowerCase()] || 'application/octet-stream';
  const list = Array.isArray(supported) ? supported : supported ? [supported] : [];
  if (!list.length || list.includes(want)) return want;
  if (list.includes('application/octet-stream')) return 'application/octet-stream';
  return want; // 프린터가 지원 목록에 없다고 해도 일단 시도
}

async function printIpp(host, file, { copies = 1, ippPath = '/ipp/print' } = {}) {
  const info = await getAttributes(host);
  const pth = (info && info.__path) || ippPath;
  const format = pickFormat(file, info && info['document-format-supported']);
  const header = ippRequest(
    0x0002,
    `ipp://${host}:631${pth}`,
    [attr(0x42, 'job-name', path.basename(file)), attr(0x49, 'document-format', format)],
    copies > 1 ? [attr(0x21, 'copies', int32(copies))] : []
  );
  const data = fs.readFileSync(file);
  const r = await postIpp(host, pth, Buffer.concat([header, data]), 60000);
  if (r.status >= 0x0100) {
    const msg = {
      0x040a: '이 파일 형식은 프린터가 지원하지 않아요 (PDF나 JPG로 바꿔 보세요)',
      0x0507: '프린터가 이 문서를 처리하지 못했어요',
      0x0506: '프린터가 바빠요. 잠시 후 다시 시도하세요',
    }[r.status];
    throw new Error(msg || `프린터 오류 코드 0x${r.status.toString(16)}`);
  }
  return { jobId: r.attrs['job-id'] || null, format };
}

function printRaw(host, file, { copies = 1 } = {}) {
  return new Promise((resolve, reject) => {
    const s = net.connect({ host, port: 9100 });
    s.setTimeout(30000, () => s.destroy(new Error('응답 시간 초과')));
    s.once('error', reject);
    s.once('connect', async () => {
      for (let i = 0; i < copies; i++) {
        await new Promise((res, rej) => {
          const r = fs.createReadStream(file);
          r.on('error', rej);
          r.on('end', res);
          r.pipe(s, { end: false });
        });
      }
      s.end(() => resolve({ jobId: null, format: 'raw' }));
    });
  });
}

async function print(file, { host, protocol = 'ipp', copies = 1, ippPath } = {}) {
  if (!isPrivate(host)) throw new Error('같은 와이파이 안의 프린터 주소(예: 192.168.0.20)만 쓸 수 있어요');
  copies = Math.min(Math.max(1, Number(copies) || 1), 99);
  if (protocol === 'raw') return printRaw(host, file, { copies });
  return printIpp(host, file, { copies, ippPath });
}

module.exports = { scan, print, getAttributes, probe, isPrivate, subnets, describe };
