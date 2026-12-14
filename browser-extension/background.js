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
  if (selector) {
    return evaluate(tabId, `(()=>{const e=document.querySelector(${JSON.stringify(selector)});return e?e.innerText:"(未找到)"})()`);
  }
  const plain = await evaluate(tabId, `document.title + "\n" + (document.body?.innerText||"").slice(0,4000)`);
  // QOJ and similar sites render statements in a PDF iframe; body text has only nav.
  const hasPdfIframe = await evaluate(tabId, `!!document.querySelector('iframe[src*="statement"],iframe[id*="statement"],iframe[src$=".pdf"]')`);
  if (!hasPdfIframe || (plain && plain.length > 500)) return plain;
  const expr = `(async () => {
    try {
      const cdn = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/';
      if (!window.pdfjsLib) {
        await new Promise((res, rej) => {
          const s = document.createElement('script'); s.src = cdn + 'pdf.min.js';
          s.onload = res; s.onerror = rej; document.head.appendChild(s);
        });
      }
      pdfjsLib.GlobalWorkerOptions.workerSrc = cdn + 'pdf.worker.min.js';
      const f = document.querySelector('iframe[src*="statement"],iframe[id*="statement"],iframe[src$=".pdf"]');
      const pdf = await pdfjsLib.getDocument(f.src).promise;
      let text = '';
      for (let i = 1; i <= Math.min(pdf.numPages, 8); i++) {
        const tc = await (await pdf.getPage(i)).getTextContent();
        text += tc.items.map(x => x.str).join(' ') + '\n';
      }
      return document.title + '\n[PDF 题面提取]\n' + text.slice(0, 16000);
    } catch (e) {
      return ${JSON.stringify(plain)} + '\n[PDF 提取失败] ' + e.message;
    }
  })()`;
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

      case 'read_html': {
        // Simplified HTML of the main content: strip scripts/styles/nav, keep structure.
        const expr = `(() => {
          const clone = document.body.cloneNode(true);
          clone.querySelectorAll('script,style,noscript,svg,nav,header,footer,iframe').forEach(e => e.remove());
          // Prefer the main article/content area if present
          const main = clone.querySelector('article,[role=main],main,.content,#content,.problem-statement') || clone;
          let html = main.innerHTML
            .replace(/\s+/g, ' ')
            .replace(/<a\b[^>]*>/g, '<a>')
            .replace(/<[^>]+>/g, m => /^<(br|\/p|\/div|\/li|\/h[1-6]|\/tr|\/pre)\b/i.test(m) ? '\n' : m)
            .replace(/&nbsp;/g, ' ').replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&amp;/g,'&');
          return document.title + '\n' + html.slice(0, 20000);
        })()`;
        result = { ok: true, value: await evaluate(params.tabId, expr) };
        break;
      }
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
        // CDP Page.captureScreenshot needs a rendered surface; background tabs have none.
        // Use chrome.tabs.captureVisibleTab: temporarily select the tab, capture, then restore
        // the previously active tab. The browser WINDOW itself is never activated/focused,
        // so the user does not see anything.
        const fmt = params.format || 'jpeg';
        const quality = params.quality || 70;
        const tab = await new Promise((r) => chrome.tabs.get(params.tabId, r));
        if (chrome.runtime.lastError) throw new Error('找不到标签页：' + chrome.runtime.lastError.message);
        const tabInfo = { id: tab.id, url: tab.url, title: tab.title, windowId: tab.windowId, active: tab.active };
        const prev = await new Promise((r) => chrome.tabs.query({ active: true, currentWindow: true }, (t) => r(t[0])));
        await new Promise((r) => chrome.tabs.update(params.tabId, { active: true }, r));
        await new Promise((r) => setTimeout(r, 600));
        let dataUrl;
        let cdpData = null;
        try {
          try {
            dataUrl = await new Promise((resolve, reject) => {
              chrome.tabs.captureVisibleTab(tab.windowId, { format: fmt === 'png' ? 'png' : 'jpeg', quality: fmt === 'png' ? undefined : quality }, (u) => {
                if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
                resolve(u);
              });
            });
          } catch (capErr) {
            // Chrome sometimes fails captureVisibleTab with "image readback failed".
            // Fallback: CDP screenshot on the now-active tab (surface is rendered).
            await cdp(params.tabId, 'Page.enable');
            const r = await Promise.race([
              cdp(params.tabId, 'Page.captureScreenshot', { format: fmt === 'png' ? 'png' : 'jpeg', quality: fmt === 'png' ? undefined : quality, fromSurface: true, captureBeyondViewport: false }),
              new Promise((_, rej) => setTimeout(() => rej(new Error('CDP 截图超时')), 8000)),
            ]);
            cdpData = r.data;
          }
        } finally {
          // Restore the previously active tab (best effort).
          if (prev && prev.id !== params.tabId) {
            await new Promise((r) => chrome.tabs.update(prev.id, { active: true }, r));
          }
        }
        const b64 = cdpData || (String(dataUrl || '').split(',')[1] || '');
        if (!b64) throw new Error('截图失败：后台标签页没有可渲染画面（image readback failed）。请改用 global_screenshot(title="浏览器名") 截取目标窗口。');
        result = { ok: true, data: b64, mime: fmt === 'png' ? 'image/png' : 'image/jpeg', tab: tabInfo };
        break;
      }
      case 'close_tab': await closeTab(params.tabId); result = { ok: true }; break;
      case 'list_tabs': {
        const tabs = await new Promise((r) => chrome.tabs.query({}, r));
        result = { ok: true, tabs: tabs.map((t) => ({ id: t.id, title: t.title, url: t.url, active: t.active })) };
        break;
      }
      case 'find_tab': {
        // Find a tab by URL/title substring; optionally select it as the current bridge tab.
        const tabs = await new Promise((r) => chrome.tabs.query({}, r));
        const q = String(params.query || '').toLowerCase();
        const matches = tabs.filter((t) =>
          String(t.url || '').toLowerCase().includes(q) || String(t.title || '').toLowerCase().includes(q));
        result = { ok: true, count: matches.length,
          tabs: matches.slice(0, 20).map((t) => ({ id: t.id, title: t.title, url: t.url, active: t.active })) };
        break;
      }
      case 'select_tab': {
        const tab = await new Promise((r) => chrome.tabs.get(Number(params.tabId), r));
        if (chrome.runtime.lastError) throw new Error('找不到标签页：' + chrome.runtime.lastError.message);
        result = { ok: true, tab: { id: tab.id, title: tab.title, url: tab.url, windowId: tab.windowId } };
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
