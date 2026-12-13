// DSH Browser Bridge — background service worker.
// Connects to the local relay via WebSocket, and executes CDP commands via chrome.debugger.
// Design mirrors opencode's Browse extension: agent never steals focus; uses background tabs.

const RELAY_PORT = 19988;
const RELAY_URL = `ws://127.0.0.1:${RELAY_PORT}/extension`;
// Identify this browser by UA (Edge has Edg/ token, Chrome has Chrome/ only).
const BROWSER_NAME = /Edg\//i.test(navigator.userAgent) ? 'edge'
  : /Chrome\//i.test(navigator.userAgent) ? 'chrome' : 'default';
let socket = null;
let reconnectTimer = null;
const attached = new Set(); // tabIds we are debugging

function log(...args) { console.log('[dsh-bridge]', ...args); }

// ---- CDP via chrome.debugger ----
function cdp(tabId, method, params = {}) {
  return new Promise((resolve, reject) => {
    if (!attached.has(tabId)) {
      chrome.debugger.attach({ tabId }, '1.3', () => {
        if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
        attached.add(tabId);
        chrome.debugger.sendCommand({ tabId }, method, params, (result) => {
          if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
          resolve(result);
        });
      });
      return;
    }
    chrome.debugger.sendCommand({ tabId }, method, params, (result) => {
      if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
      resolve(result);
    });
  });
}

async function createBackgroundTab(url) {
  // Create tab WITHOUT activating it (opencode style: background tab).
  const tab = await new Promise((resolve, reject) => {
    chrome.tabs.create({ url, active: false }, (t) => {
      if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
      resolve(t);
    });
  });
  return tab;
}

async function closeTab(tabId) {
  if (attached.has(tabId)) {
    await new Promise((r) => chrome.debugger.detach({ tabId }, r));
    attached.delete(tabId);
  }
  await new Promise((r) => chrome.tabs.remove(tabId, r));
}

async function evaluate(tabId, expression) {
  const r = await cdp(tabId, 'Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true,
  });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.text || 'JS exception');
  return r.result?.value;
}

async function navigate(tabId, url) {
  await cdp(tabId, 'Page.enable');
  await cdp(tabId, 'Page.navigate', { url });
  await new Promise((r) => setTimeout(r, 1500));
  return evaluate(tabId, 'document.title + "\\n" + location.href');
}

async function readText(tabId, selector) {
  const expr = selector
    ? `(()=>{const e=document.querySelector(${JSON.stringify(selector)});return e?e.innerText:"(未找到)"})()`
    : `document.title + "\\n" + (document.body?.innerText||"").slice(0,4000)`;
  return evaluate(tabId, expr);
}

// ---- relay protocol ----
function send(msg) {
  if (socket && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(msg));
}

async function handleRequest(msg) {
  const { id, method, params = {} } = msg;
  try {
    let result;
    switch (method) {
      case 'ping': result = { ok: true, pong: true }; break;
      case 'open_tab': {
        const tab = await createBackgroundTab(params.url);
        result = { ok: true, tabId: tab.id, url: params.url };
        break;
      }
      case 'navigate': result = { ok: true, value: await navigate(params.tabId, params.url) }; break;
      case 'read': result = { ok: true, value: await readText(params.tabId, params.selector) }; break;
      case 'eval': result = { ok: true, value: await evaluate(params.tabId, params.expression) }; break;
      case 'click': {
        // Guard: never click a file input or upload trigger — that would open the OS file dialog.
        const expr = `(()=>{
          const sel = ${JSON.stringify(params.selector)};
          const e = document.querySelector(sel);
          if (!e) return { clicked:false, error:'未找到元素: '+sel };
          const isFile = e.tagName === 'INPUT' && e.type === 'file';
          const aria = (e.getAttribute('aria-label')||'') + ' ' + (e.textContent||'') + ' ' + (e.title||'');
          const looksUpload = /上传|选择文件|upload|choose file|browse/i.test(aria);
          if (isFile || (e.tagName === 'BUTTON' && looksUpload))
            return { clicked:false, error:'FILE_UPLOAD_BLOCKED: 这是文件上传控件，点击会弹出系统窗口。请改用 bridge_upload(selector, files) 直接设置文件。' };
          e.click();
          return { clicked:true };
        })()`;
        const r = await evaluate(params.tabId, expr);
        if (r && r.clicked === false) result = { ok: false, error: r.error };
        else result = { ok: true, value: '已点击' };
        break;
      }
      case 'upload': {
        // Set files on a file input WITHOUT opening the OS file dialog.
        // Uses CDP DOM.setFileInputFiles (works in background, no focus steal).
        const tabId = params.tabId;
        await cdp(tabId, 'DOM.enable');
        const { root } = await cdp(tabId, 'DOM.getDocument');
        let nodeId = 0;
        if (params.selector) {
          nodeId = (await cdp(tabId, 'DOM.querySelector', { nodeId: root.nodeId, selector: params.selector })).nodeId;
        } else {
          // Auto-find any file input (including hidden ones) via JS query + CDP.
          const idx = await evaluate(tabId, `(()=>{const els=[...document.querySelectorAll('input[type=file]')];if(!els.length)return -1;els.forEach((e,i)=>e.setAttribute('data-dsh-upload-'+i,'1'));return 0})()`);
          if (idx === -1) throw new Error('页面上没有找到文件上传框（input[type=file]）');
          nodeId = (await cdp(tabId, 'DOM.querySelector', { nodeId: root.nodeId, selector: 'input[type=file]' })).nodeId;
        }
        if (!nodeId) throw new Error('未找到文件输入框' + (params.selector ? ': ' + params.selector : ''));
        await cdp(tabId, 'DOM.setFileInputFiles', { files: params.files, nodeId });
        result = { ok: true, value: '已设置 ' + params.files.length + ' 个文件（未打开系统窗口）' };
        break;
      }
      case 'screenshot': {
        // Pure CDP screenshot: never touch chrome.tabs (update/get/captureVisibleTab all
        // can hang depending on window focus). The tab is already debugger-attached by
        // every other bridge tool. A hard timeout guarantees we always answer the relay.
        const fmt = params.format || 'jpeg';
        const quality = params.quality || 70;
        const withTimeout = (p, ms, label) => Promise.race([
          p, new Promise((_, rej) => setTimeout(() => rej(new Error(label + ' 超时')), ms)),
        ]);
        // Screenshots need a rendered surface: the background tab must be REALLY
        // activated (await the callback) before capture. Use captureVisibleTab (the
        // API built for this) with a hard timeout, fall back to CDP surface shot.
        const imgOpts = { format: fmt === 'png' ? 'png' : 'jpeg', ...(fmt === 'png' ? {} : { quality }) };
        let prevId = null;
        let windowId = null;
        try {
          const prev = await withTimeout(new Promise((r) => chrome.tabs.query({ active: true, currentWindow: true }, (t) => r(t && t[0] || null))), 3000, 'query tab');
          prevId = prev && prev.id;
          const info = await withTimeout(new Promise((r) => chrome.tabs.get(params.tabId, (t) => r(t || null))), 3000, 'get tab');
          windowId = info && info.windowId;
        } catch {}
        // Await real activation, then let it paint.
        try {
          await withTimeout(new Promise((resolve, reject) => {
            chrome.tabs.update(params.tabId, { active: true }, () => {
              if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
              resolve();
            });
          }), 5000, 'activate tab');
          await new Promise((r) => setTimeout(r, 700));
        } catch {}
        let b64 = '';
        try {
          // Primary: captureVisibleTab on the now-active tab.
          if (windowId) {
            const u = await withTimeout(new Promise((resolve, reject) => {
              chrome.tabs.captureVisibleTab(windowId, imgOpts, (url) => {
                if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
                resolve(url);
              });
            }), 15000, 'captureVisibleTab');
            b64 = String(u).split(',')[1] || '';
          }
        } catch (capErr) {
          b64 = '';
        }
        if (!b64) {
          // Fallback: CDP surface screenshot on the activated tab.
          try {
            const r = await withTimeout(
              cdp(params.tabId, 'Page.captureScreenshot', { ...imgOpts, fromSurface: true, captureBeyondViewport: false }),
              15000, 'CDP 截图',
            );
            b64 = r.data || '';
          } catch (e) { /* handled below */ }
        }
        // Restore previously active tab.
        if (prevId && prevId !== params.tabId) {
          try { chrome.tabs.update(prevId, { active: true }, () => {}); } catch {}
        }
        if (!b64) throw new Error('截图失败：标签无渲染 surface（captureVisibleTab 与 CDP 均失败）');
        result = { ok: true, data: b64, mime: fmt === 'png' ? 'image/png' : 'image/jpeg' };
        break;
      }
      case 'close_tab': await closeTab(params.tabId); result = { ok: true }; break;
      case 'list_tabs': {
        const tabs = await new Promise((r) => chrome.tabs.query({}, r));
        result = { ok: true, tabs: tabs.map((t) => ({ id: t.id, title: t.title, url: t.url, active: t.active })) };
        break;
      }
      default: result = { ok: false, error: 'unknown_method: ' + method };
    }
    send({ id, ...result });
  } catch (e) {
    send({ id, ok: false, error: String(e?.message || e) });
  }
}

function connect() {
  try {
    socket = new WebSocket(RELAY_URL);
    socket.onopen = () => { log('connected to relay as', BROWSER_NAME); send({ hello: 'dsh-bridge', version: 2, browser: BROWSER_NAME }); };
    socket.onmessage = (e) => {
      let msg;
      try { msg = JSON.parse(e.data); } catch { return; }
      if (msg.method) handleRequest(msg);
    };
    socket.onclose = () => {
      log('relay disconnected, retry in 2s');
      clearTimeout(reconnectTimer);
      reconnectTimer = setTimeout(connect, 2000);
    };
    socket.onerror = () => { try { socket.close(); } catch {} };
  } catch (e) {
    log('connect error', String(e));
    clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(connect, 2000);
  }
}
connect();

// MV3 service workers are killed after ~30s idle, which drops WebSockets.
// A 20s alarm keeps the worker (and thus the WS connection) alive.
chrome.alarms.create('keepalive', { periodInMinutes: 20/60 });
chrome.alarms.onAlarm.addListener((a) => {
  if (a.name !== 'keepalive') return;
  if (!socket || socket.readyState !== WebSocket.OPEN) connect();
});

chrome.debugger.onDetach.addListener((source) => {
  attached.delete(source.tabId);
});
