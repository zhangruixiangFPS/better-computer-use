// DSH Browser Bridge relay — multi-browser support.
// Tracks one WebSocket connection per browser (edge / chrome), routes tool calls by browser.
import http from 'node:http';
import fs from 'node:fs';
import crypto from 'node:crypto';

const PORT = Number(process.env.DSH_BRIDGE_PORT || 19988);
const HOST = '127.0.0.1';
const TOKEN_FILE = process.env.DSH_BRIDGE_TOKEN_FILE || 'C:/Windows/Temp/dsh-bridge-token';
const DEFAULT_FILE = process.env.DSH_BRIDGE_DEFAULT_FILE || 'C:/Windows/Temp/dsh-bridge-browser';
let token = '';
try { token = fs.readFileSync(TOKEN_FILE, 'utf8').trim(); } catch {}
if (!token) {
  token = crypto.randomBytes(24).toString('base64url');
  try { fs.writeFileSync(TOKEN_FILE, token, { mode: 0o600 }); } catch {}
}
function getDefault() { try { return fs.readFileSync(DEFAULT_FILE, 'utf8').trim() || '' } catch { return '' } }
function setDefault(name) { try { fs.writeFileSync(DEFAULT_FILE, name, 'utf8') } catch {} }

// browser name -> { socket, send, readyState }
const connections = new Map();
const pending = new Map(); // id -> { resolve, browser }
let msgId = 0;

function normalizeBrowser(name) {
  const n = String(name || '').toLowerCase();
  if (n.includes('edge')) return 'edge';
  if (n.includes('chrome')) return 'chrome';
  return n || 'default';
}

function activeBrowsers() {
  return [...connections.entries()].filter(([,c]) => c.readyState === 1).map(([b]) => b);
}

function pickBrowser(requested) {
  const active = activeBrowsers();
  if (!active.length) return { error: '没有浏览器扩展连接：请在 Edge 或 Chrome 安装并启用 DSH Browser Bridge 扩展' };
  if (requested) {
    const b = normalizeBrowser(requested);
    if (b !== 'default' && active.includes(b)) return { browser: b };
    if (b === 'default') {
      const d = getDefault();
      if (d && active.includes(normalizeBrowser(d))) return { browser: normalizeBrowser(d) };
      return { browser: active[0] };
    }
    return { error: `浏览器 "${requested}" 未连接。当前可用：${active.join(', ')}` };
  }
  const d = getDefault();
  if (d && active.includes(normalizeBrowser(d))) return { browser: normalizeBrowser(d) };
  return { browser: active[0] };
}

function sendToExtension(browser, method, params = {}, timeoutMs = 45000) {
  return new Promise((resolve, reject) => {
    const conn = connections.get(browser);
    if (!conn || conn.readyState !== 1) return reject(new Error(`浏览器 ${browser} 扩展未连接`));
    const id = ++msgId;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`浏览器 ${browser} 响应超时`)); }, timeoutMs);
    pending.set(id, { resolve: (m) => { clearTimeout(timer); resolve(m) }, browser });
    conn.send(JSON.stringify({ id, method, params }));
  });
}

function json(res, code, body) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
  res.end(JSON.stringify(body));
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${HOST}:${PORT}`);
  if (req.method === 'GET' && url.pathname === '/status') {
    const browsers = activeBrowsers();
    return json(res, 200, {
      ok: true,
      port: PORT,
      browsers,
      extension: browsers.length > 0,
      default: getDefault(),
      connected: browsers.length,
    });
  }
  if (req.method !== 'POST') return json(res, 404, { ok: false, error: 'not found' });
  let body = '';
  try { for await (const c of req) body += c; } catch { return json(res, 400, { ok: false, error: 'bad body' }); }
  let data = {};
  try { data = JSON.parse(body || '{}'); } catch { return json(res, 400, { ok: false, error: 'invalid json' }); }
  const tok = req.headers['x-dsh-token'] || data.token || '';
  if (tok !== token) return json(res, 403, { ok: false, error: 'unauthorized' });
  const { method, params, browser } = data;
  if (method === 'set_default') {
    const picked = pickBrowser(browser || params?.browser);
    if (picked.error) return json(res, 200, { ok: false, error: picked.error });
    setDefault(picked.browser);
    return json(res, 200, { ok: true, value: '默认浏览器已设为 ' + picked.browser });
  }
  const picked = pickBrowser(browser);
  if (picked.error) return json(res, 200, { ok: false, error: picked.error });
  try {
    const r = await sendToExtension(picked.browser, method, params || {});
    const { id: _id, ...clean } = r || {};
    return json(res, 200, { ...clean, browser: picked.browser });
  } catch (e) {
    return json(res, 200, { ok: false, error: String(e?.message || e), browser: picked.browser });
  }
});

server.on('upgrade', (req, socket) => {
  const url = new URL(req.url, `http://${HOST}:${PORT}`);
  if (url.pathname !== '/extension') { socket.destroy(); return; }
  const key = req.headers['sec-websocket-key'];
  if (!key) { socket.destroy(); return; }
  const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');

  const conn = { readyState: 1, browser: 'unknown', socket, send(text) { writeFrame(socket, text) } };
  let myBrowser = null;
  let wsBuf = Buffer.alloc(0);
  socket.on('data', (buf) => {
    wsBuf = Buffer.concat([wsBuf, buf]);
    while (wsBuf.length >= 2) {
      const b1 = wsBuf[0], b2 = wsBuf[1];
      let len = b2 & 0x7f, pos = 2;
      if (len === 126) { if (wsBuf.length < 4) break; len = wsBuf.readUInt16BE(2); pos = 4; }
      else if (len === 127) { if (wsBuf.length < 10) break; len = Number(wsBuf.readBigUInt64BE(2)); pos = 10; }
      const masked = (b2 & 0x80) !== 0;
      if (masked) pos += 4;
      if (wsBuf.length < pos + len) break;
      let payload = Buffer.from(wsBuf.subarray(pos, pos + len));
      if (masked) { const mask = wsBuf.subarray(pos - 4, pos); for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4]; }
      wsBuf = wsBuf.subarray(pos + len);
      const opcode = b1 & 0x0f;
      if (opcode === 8) { conn.readyState = 0; if (myBrowser) connections.delete(myBrowser); socket.end(); break; }
      if (opcode === 1) {
        let m; try { m = JSON.parse(payload.toString('utf8')); } catch { continue; }
        // Hello from extension: register under its browser name
        if (m.hello === 'dsh-bridge') {
          const b = normalizeBrowser(m.browser || 'default');
          if (myBrowser && myBrowser !== b) connections.delete(myBrowser);
          myBrowser = b;
          conn.browser = b;
          connections.set(b, conn);
          continue;
        }
        const p = pending.get(m.id);
        if (p) { p.resolve(m); pending.delete(m.id); }
      }
    }
  });
  socket.on('error', () => { conn.readyState = 0; if (myBrowser) connections.delete(myBrowser); });
  socket.on('close', () => { conn.readyState = 0; if (myBrowser) connections.delete(myBrowser); });
});

function writeFrame(socket, text) {
  const payload = Buffer.from(text, 'utf8');
  const header = payload.length < 126 ? Buffer.from([0x81, payload.length])
    : Buffer.concat([Buffer.from([0x81, 126]), (() => { const b = Buffer.alloc(2); b.writeUInt16BE(payload.length); return b })()]);
  socket.write(Buffer.concat([header, payload]));
}

server.listen(PORT, HOST, () => {
  console.log(`DSH Bridge relay listening on http://${HOST}:${PORT}`);
  console.log(`Token: ${token}`);
});
