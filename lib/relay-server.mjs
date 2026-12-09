// DSH Browser Bridge relay — local HTTP API + WebSocket to browser extension.
// Uses only Node built-ins (WebSocket is global in Node 22+).
import http from 'node:http';
import fs from 'node:fs';
import crypto from 'node:crypto';

const PORT = Number(process.env.DSH_BRIDGE_PORT || 19988);
const HOST = '127.0.0.1';
const TOKEN_FILE = process.env.DSH_BRIDGE_TOKEN_FILE || 'C:/Windows/Temp/dsh-bridge-token';
let token = '';
try { token = fs.readFileSync(TOKEN_FILE, 'utf8').trim(); } catch {}
if (!token) {
  token = crypto.randomBytes(24).toString('base64url');
  try { fs.writeFileSync(TOKEN_FILE, token, { mode: 0o600 }); } catch {}
}

let extSocket = null;
const pending = new Map();
let msgId = 0;

function sendToExtension(method, params = {}, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    if (!extSocket || extSocket.readyState !== WebSocket.OPEN) {
      return reject(new Error('浏览器扩展未连接：请在 Edge/Chrome 中安装并启用 DSH Browser Bridge 扩展'));
    }
    const id = ++msgId;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error('扩展响应超时')); }, timeoutMs);
    pending.set(id, (m) => { clearTimeout(timer); resolve(m); });
    extSocket.send(JSON.stringify({ id, method, params }));
  });
}

function json(res, code, body) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
  res.end(JSON.stringify(body));
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${HOST}:${PORT}`);
  if (req.method === 'GET' && url.pathname === '/status') {
    return json(res, 200, { ok: true, extension: extSocket?.readyState === WebSocket.OPEN, port: PORT });
  }
  if (req.method !== 'POST') return json(res, 404, { ok: false, error: 'not found' });
  // Auth via token (header or body)
  let body = '';
  try { for await (const c of req) body += c; } catch { return json(res, 400, { ok: false, error: 'bad body' }); }
  let data = {};
  try { data = JSON.parse(body || '{}'); } catch { return json(res, 400, { ok: false, error: 'invalid json' }); }
  const tok = req.headers['x-dsh-token'] || data.token || '';
  if (tok !== token) return json(res, 403, { ok: false, error: 'unauthorized' });
  const { method, params } = data;
  try {
    const r = await sendToExtension(method, params || {});
    const { id: _id, ...clean } = r || {};
    return json(res, 200, clean);
  } catch (e) {
    return json(res, 200, { ok: false, error: String(e?.message || e) });
  }
});

// WebSocket upgrade for extension
server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, `http://${HOST}:${PORT}`);
  if (url.pathname !== '/extension') { socket.destroy(); return; }
  const key = req.headers['sec-websocket-key'];
  if (!key) { socket.destroy(); return; }
  const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
  // Minimal WS frame parsing on this raw socket
  extSocket = {
    readyState: 1,
    send(text) { writeFrame(socket, text); },
    close() { socket.end(); },
  };
  let wsBuf = Buffer.alloc(0);
  socket.on('data', (buf) => {
    // Accumulate across TCP packets — WebSocket frames can be split arbitrarily.
    wsBuf = Buffer.concat([wsBuf, buf]);
    while (wsBuf.length >= 2) {
      const b1 = wsBuf[0], b2 = wsBuf[1];
      let len = b2 & 0x7f, pos = 2;
      if (len === 126) { if (wsBuf.length < 4) break; len = wsBuf.readUInt16BE(2); pos = 4; }
      else if (len === 127) { if (wsBuf.length < 10) break; len = Number(wsBuf.readBigUInt64BE(2)); pos = 10; }
      const masked = (b2 & 0x80) !== 0;
      if (masked) pos += 4;
      if (wsBuf.length < pos + len) break; // incomplete frame, wait for more data
      let payload = Buffer.from(wsBuf.subarray(pos, pos + len));
      if (masked) { const mask = wsBuf.subarray(pos - 4, pos); for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4]; }
      wsBuf = wsBuf.subarray(pos + len);
      const opcode = b1 & 0x0f;
      if (opcode === 8) { extSocket = null; socket.end(); break; } // close
      if (opcode === 1) {
        let m; try { m = JSON.parse(payload.toString('utf8')); } catch { continue; }
        if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
      }
    }
  });
  socket.on('error', () => { extSocket = null; }); // 防止 ECONNRESET 崩进程
  socket.on('close', () => { extSocket = null; });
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
