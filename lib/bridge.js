/**
 * bridge.js — DSH Browser Bridge 工具实现。
 *
 * 通过本地 relay (127.0.0.1:19988) 与浏览器扩展通讯，
 * 在你自己的浏览器里开【后台标签页】，复用你的登录态，不抢焦点、不显示操作过程。
 * 这是 opencode Browse 同类方案：chrome.debugger + CDP + 后台标签页。
 */
import { spawn, execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

const RELAY_PORT = Number(process.env.DSH_BRIDGE_PORT || 19988)
const RELAY_URL = `http://127.0.0.1:${RELAY_PORT}`
const TOKEN_FILE = process.env.DSH_BRIDGE_TOKEN_FILE || 'C:/Windows/Temp/dsh-bridge-token'
const EXTRA_DIR = process.env.DSH_BRIDGE_DIR || 'C:/Windows/Temp/dsh-browser-bridge'
const NODE = process.env.DSH_NODE_EXECUTABLE || 'node'

let currentTab = null
let relayStarted = false

function token() {
  try { return fs.readFileSync(TOKEN_FILE, 'utf8').trim() } catch { return '' }
}

/** 确保 relay 在跑；未跑则启动（用当前 Node 运行时）。 */
function ensureRelay() {
  try {
    const r = execFileSync(process.execPath, ['-e', `fetch('${RELAY_URL}/status').then(r=>r.text()).then(t=>process.stdout.write(t)).catch(()=>process.exit(1))`], { encoding: 'utf8', timeout: 3000 })
    if (JSON.parse(r).ok) return { ok: true }
  } catch {}
  // 写 relay server 脚本（随插件分发）
  const serverSrc = path.join(EXTRA_DIR, 'server.mjs')
  try {
    fs.mkdirSync(EXTRA_DIR, { recursive: true })
    const bundled = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Z]:)/, '$1')), 'relay-server.mjs')
    if (fs.existsSync(bundled)) fs.copyFileSync(bundled, serverSrc)
  } catch {}
  if (!fs.existsSync(serverSrc)) return { ok: false, error: 'relay 脚本缺失：请把插件内的 relay-server.mjs 放到 ' + serverSrc }
  try {
    const child = spawn(NODE, [serverSrc], { detached: true, stdio: 'ignore', windowsHide: true, env: { ...process.env, DSH_BRIDGE_PORT: String(RELAY_PORT), DSH_BRIDGE_TOKEN_FILE: TOKEN_FILE } })
    child.unref()
    relayStarted = true
    const deadline = Date.now() + 6000
    while (Date.now() < deadline) {
      try {
        const r = execFileSync(process.execPath, ['-e', `fetch('${RELAY_URL}/status').then(r=>r.text()).then(t=>process.stdout.write(t)).catch(()=>process.exit(1))`], { encoding: 'utf8', timeout: 2000 })
        if (JSON.parse(r).ok) return { ok: true }
      } catch {}
      execFileSync('powershell.exe', ['-NoProfile', '-Command', 'Start-Sleep -Milliseconds 300'], { stdio: 'ignore' })
    }
    return { ok: false, error: 'relay 启动超时' }
  } catch (e) { return { ok: false, error: String(e.message || e) } }
}


/** 快速检查扩展是否已连接（未连接时立即可用指引，而不是等 40 秒超时）。 */
async function extensionReady() {
  try {
    const r = await (await fetch(RELAY_URL + '/status', { signal: AbortSignal.timeout(3000) })).json()
    return !!r.extension
  } catch { return false }
}
const EXT_HINT = '浏览器扩展未连接。请在 Edge 打开 edge://extensions → 开发者模式 → 加载解压缩的扩展，选择插件目录内的 browser-extension 文件夹（详细步骤见 INSTALL.md）。';

async function call(method, params = {}, browser) {
  const e = ensureRelay()
  if (!e.ok) return { ok: false, error: e.error }
  if (!await extensionReady()) return { ok: false, error: EXT_HINT }
  try {
    const res = await fetch(RELAY_URL + '/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ method, params, token: token(), browser }),
      signal: AbortSignal.timeout(40000),
    })
    return await res.json()
  } catch (err) { return { ok: false, error: String(err.message || err) } }
}

function text(r) {
  if (r.ok && r.value !== undefined) return String(r.value)
  if (r.ok) return '完成'
  return '失败：' + (r.error || '未知错误')
}

/** 检查扩展是否连接。 */
/** 列出已连接的浏览器。 */
export async function bridgeBrowsers() {
  try {
    const r = await (await fetch(RELAY_URL + '/status', { signal: AbortSignal.timeout(5000) })).json()
    const list = Array.isArray(r.browsers) ? r.browsers : []
    return { ok: true, result: list.length ? ('已连接浏览器: ' + list.join(', ') + '；默认: ' + (r.default || list[0])) : '没有浏览器扩展连接。' }
  } catch (e) { return { ok: false, result: '查询失败: ' + e.message } }
}

/** 设置默认浏览器。 */
export async function bridgeSetDefault(browser) {
  const r = await call('set_default', { browser: String(browser) }, browser)
  return { ok: r.ok, result: r.ok ? ('默认浏览器已设为 ' + browser) : ('失败: ' + r.error) }
}

/** 选中标签页：优先用 tabId 直选（bridge_tabs 输出的 id），否则按 URL/标题关键词查找。 */
export async function bridgeSelectTab(query, browser, tabId) {
  // 路径 A：直接按 id 选中——最快、零歧义，无需截图或猜关键词。
  if (tabId !== undefined && tabId !== null && tabId !== '') {
    const sel = await call('select_tab', { tabId: Number(tabId) }, browser)
    if (!sel.ok) return { ok: false, result: '按 id 选中失败：' + sel.error }
    currentTab = Number(tabId)
    const t = sel.tab || {}
    return { ok: true, result: '已选中标签页 [id=' + currentTab + ']：' + (t.title || '') + '\nURL: ' + (t.url || '') }
  }
  // 路径 B：按 URL/标题关键词查找（可传纯数字 id 字符串兼容旧用法）。
  const r = await call('find_tab', { query: String(query || '') }, browser)
  if (!r.ok) return { ok: false, result: '查找失败：' + r.error }
  if (!r.count) return { ok: false, result: '未找到匹配“' + query + '”的标签页。用 bridge_tabs 查看全部标签页及其 id。' }
  if (r.count === 1) {
    const t = r.tabs[0]
    const sel = await call('select_tab', { tabId: t.id }, browser)
    if (sel.ok) currentTab = t.id
    return { ok: true, result: '已选中标签页：' + (t.title || '') + '\nURL: ' + (t.url || '') + (sel.ok ? '' : '\n(设为当前标签失败: ' + sel.error + ')') }
  }
  const lines = (r.tabs || []).map((t, i) => (i + 1) + '. ' + (t.title || '') + ' — ' + (t.url || '') + ' [id=' + t.id + ']')
  return { ok: false, result: '找到 ' + r.count + ' 个匹配标签页，请用 tabId 参数直选，或提供更精确的 query：\n' + lines.join('\n') }
}

/** 列出当前浏览器所有标签页（用于截图/选择目标）。 */
export async function bridgeTabs(browser) {
  const r = await call('list_tabs', {}, browser)
  if (!r.ok) return { ok: false, result: '列标签失败：' + r.error }
  const lines = (r.tabs || []).map((t) => (t.active ? '* ' : '  ') + (t.title || '') + ' — ' + (t.url || '') + ' [id=' + t.id + ']')
  return { ok: true, result: lines.slice(0, 40).join('\n') || '(无标签页)' }
}

/** 截取指定标签页；不传 tabId 用当前标签页。失败给明确原因和回退建议。 */
export async function bridgeScreenshot(format, quality, browser, tabId) {
  const tid = tabId || currentTab
  if (!tid) return { ok: false, result: '没有目标标签页。请先 bridge_open / bridge_select_tab，或用 bridge_tabs 查看后用 tabId 参数。' }
  const r = await call('screenshot', { tabId: tid, format: format || 'jpeg', quality: quality || 70 }, browser)
  if (!r.ok) {
    const reason = String(r.error || '')
    const advice = /readback|empty|aborted|timeout/i.test(reason)
      ? '后台标签页没有可渲染画面。回退方案：先 bridge_status 确认目标浏览器，再用 global_screenshot(title="Edge"/"Chrome") 截取目标窗口，并说明这是窗口截图而非标签页截图。'
      : '请检查标签页是否仍存在（bridge_tabs），或换一个浏览器（browser 参数）。'
    return { ok: false, result: '截图失败：' + reason + '\n建议：' + advice }
  }
  const t = r.tab || {}
  const activated = r.activated ? '\n（注意：本次截图临时激活了该标签页并已恢复，非纯后台）' : '\n（纯后台截图，目标标签页未激活、未切换）'
  return { ok: true, data: r.data, mime: r.mime, result: '已截取标签页：' + (t.title || '') + '\nURL: ' + (t.url || '') + '\nid: ' + (t.id || tid) + activated }
}

export async function bridgeStatus() {
  const e = ensureRelay()
  if (!e.ok) return { ok: false, result: 'relay 不可用：' + e.error }
  try {
    const r = await (await fetch(RELAY_URL + '/status', { signal: AbortSignal.timeout(5000) })).json()
    return { ok: true, result: r.extension ? '扩展已连接' : '扩展未连接：请在 Edge 加载扩展' }
  } catch (err) { return { ok: false, result: '状态查询失败：' + err.message } }
}

/** 在后台标签页打开 URL（复用你的登录态）。 */
export async function bridgeOpen(url, browser) {
  const u = String(url)
  if (!/^https?:\/\//i.test(u)) return { ok: false, result: '仅支持 http/https URL。' }
  const r = await call('open_tab', { url: u }, browser)
  if (!r.ok) return { ok: false, result: '打开失败：' + r.error }
  currentTab = r.tabId
  return { ok: true, result: '已后台打开：' + u }
}

/** 导航当前后台标签页。 */
export async function bridgeNavigate(url, browser) {
  if (!currentTab) return { ok: false, result: '请先调用 bridge_open。' }
  const r = await call('navigate', { tabId: currentTab, url: String(url) }, browser)
  return { ok: r.ok, result: text(r) }
}

/** 内部：通过 eval 执行表达式（所有扩展版本都支持）。 */
async function ev(expression, browser) {
  return call('eval', { tabId: currentTab, expression }, browser)
}

/** 页面元信息（URL/标题），用于结果里带回操作目标。 */
async function pageMeta(browser) {
  const r = await ev('JSON.stringify({url:location.href,title:document.title})', browser)
  try { return JSON.parse(r.value || '{}') } catch { return {} }
}

/**
 * 读取后台标签页正文。
 * - 先读 DOM 文本；若正文里有 PDF iframe（如 QOJ 题面），在页面上下文用 pdf.js 自动提取；
 * - 任何失败都返回明确状态和下一步建议，绝不返回空白。
 */
export async function bridgeRead(selector, browser) {
  if (!currentTab) return { ok: false, result: '请先调用 bridge_open。' }
  const meta = await pageMeta(browser)
  const head = '【页面】' + (meta.title || '') + '\n【URL】' + (meta.url || '') + '\n'

  if (selector) {
    const r = await call('read', { tabId: currentTab, selector }, browser)
    if (!r.ok) return { ok: false, result: head + '读取失败：' + r.error }
    return { ok: true, result: head + (String(r.value) || '(选择器未匹配到内容)') }
  }

  // 1) DOM text (use extension read method; universally supported)
  const dom = await call('read', { tabId: currentTab }, browser)
  const plain = dom.ok ? String(dom.value || '') : ''

  // 2) Detect PDF iframe / PDF viewer page
  const struct = await ev(`JSON.stringify({
    iframes:[...document.querySelectorAll('iframe')].map(f=>({src:f.src,id:f.id})),
    isPdfViewer: location.href.toLowerCase().includes('.pdf') || document.contentType === 'application/pdf',
    bodyLen:(document.body?.innerText||'').length
  })`, browser)
  let info = {}
  try { info = JSON.parse(struct.value || '{}') } catch {}
  const pdfFrame = (info.iframes || []).find(f => /statement|\.pdf|download/i.test(f.src || ''))

  if (!pdfFrame && !info.isPdfViewer) {
    if (!dom.ok) return { ok: false, result: head + 'DOM 读取失败：' + dom.error }
    if (!plain.trim()) return { ok: false, result: head + '页面正文为空（DOM 无文本，也没有发现 PDF iframe）。可尝试 bridge_full_read 或 bridge_screenshot。' }
    return { ok: true, result: head + plain }
  }

  // 3) PDF: extract with pdf.js inside the page (no extension update needed)
  const pdfUrl = info.isPdfViewer ? meta.url : pdfFrame.src
  const expr = `(async () => {
    try {
      const cdn='https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/';
      if(!window.pdfjsLib){
        await new Promise((res,rej)=>{const s=document.createElement('script');s.src=cdn+'pdf.min.js';s.onload=res;s.onerror=rej;document.head.appendChild(s)});
      }
      pdfjsLib.GlobalWorkerOptions.workerSrc=cdn+'pdf.worker.min.js';
      const pdf=await pdfjsLib.getDocument(${JSON.stringify(pdfUrl)}).promise;
      let text='';
      for(let i=1;i<=pdf.numPages;i++){
        const tc=await(await pdf.getPage(i)).getTextContent();
        text+='[第'+i+'页]\\n'+tc.items.map(x=>x.str).join(' ')+'\\n';
      }
      return JSON.stringify({ok:true,text:text.slice(0,24000)});
    }catch(e){return JSON.stringify({ok:false,error:String(e&&e.message||e)})}
  })()`;
  const ex = await ev(expr, browser)
  let out = {}
  try { out = JSON.parse(ex.value || '{}') } catch { out = { ok:false, error: 'pdf.js 返回值解析失败: ' + String(ex.value||'').slice(0,200) } }
  if (ex.ok === false || out.ok === false) {
    return { ok: false, result: head + 'PDF 提取失败：' + (out.error || ex.error || '未知错误') + '\nPDF 地址：' + pdfUrl + '\n可改用 global_screenshot(title="Edge"/"Chrome") 看画面，或 bridge_eval 手动处理。' }
  }
  if (!out.text || !out.text.trim()) return { ok: false, result: head + 'PDF 已打开但没有可提取的文本（可能是扫描版图片）。PDF 地址：' + pdfUrl + '。请用 global_screenshot 看画面。' }
  return { ok: true, result: head + '[PDF 题面提取]\n' + out.text }
}

/** 读取简化后的正文 HTML；旧扩展不支持 read_html 时自动回退到 bridge_read。 */
export async function bridgeFullRead(browser) {
  if (!currentTab) return { ok: false, result: '请先调用 bridge_open。' }
  const meta = await pageMeta(browser)
  const r = await call('read_html', { tabId: currentTab }, browser)
  if (!r.ok && /unknown_method/i.test(String(r.error || ''))) {
    const fb = await bridgeRead(undefined, browser)
    return { ok: fb.ok, result: '【页面】' + (meta.title || '') + '\n【URL】' + (meta.url || '') + '\n[read_html 不被当前扩展支持，已回退到正文读取]\n' + fb.result }
  }
  if (!r.ok) return { ok: false, result: '【页面】' + (meta.title || '') + '\n【URL】' + (meta.url || '') + '\n读取失败：' + r.error }
  const val = String(r.value || '')
  if (!val.trim()) return { ok: false, result: '【页面】' + (meta.title || '') + '\n【URL】' + (meta.url || '') + '\n简化 HTML 为空。若正文在 PDF iframe 中，请用 bridge_read。' }
  return { ok: true, result: '【页面】' + (meta.title || '') + '\n【URL】' + (meta.url || '') + '\n' + val }
}

/** 在后台标签页执行 JS。 */

export async function bridgeEval(expression, browser) {
  if (!currentTab) return { ok: false, result: '请先调用 bridge_open。' }
  const r = await call('eval', { tabId: currentTab, expression: String(expression) }, browser)
  return { ok: r.ok, result: text(r) }
}

/** 点击元素。 */
export async function bridgeClick(selector, browser) {
  if (!currentTab) return { ok: false, result: '请先调用 bridge_open。' }
  const r = await call('click', { tabId: currentTab, selector: String(selector) }, browser)
  return { ok: r.ok, result: text(r) }
}


/**
 * 可靠替换代码编辑器内容（CodeMirror 5/6、Monaco、Ace、普通 textarea）。
 * 不依赖鼠标点击/剪贴板，直接通过编辑器 API 或原生 setter 设置文本并派发 input 事件。
 * @param {string} text 要写入的完整文本
 * @param {object} opts { selector?, browser?, mode? }
 */
export async function bridgeSetEditor(text, opts = {}) {
  if (!currentTab) return { ok: false, result: '请先调用 bridge_open。' }
  const browser = opts.browser
  const sel = opts.selector || ''
  const str = String(text)
  const expr = `(() => {
    const want = ${JSON.stringify(str)};
    const sel = ${JSON.stringify(sel)};
    const out = [];
    const fire = (el) => { try { el.dispatchEvent(new Event('input',{bubbles:true})); el.dispatchEvent(new Event('change',{bubbles:true})); } catch(e){} };
    const roots = sel ? [...document.querySelectorAll(sel)] : [];
    const all = [...document.querySelectorAll('textarea, [contenteditable=true], .cm-content, .CodeMirror, .monaco-editor, .ace_editor')];
    const candidates = [...new Set([...roots, ...all])];
    for (const el of candidates) {
      try {
        // CodeMirror 5
        if (el.CodeMirror && typeof el.CodeMirror.setValue === 'function') { el.CodeMirror.setValue(want); out.push('CodeMirror5'); continue }
        // CodeMirror 6 content DOM -> use view from cmView or editor shell
        const cm6 = el.cmView?.view || el.__cmView?.view || (el.editorView && el.editorView);
        if (cm6 && typeof cm6.dispatch === 'function') {
          cm6.dispatch({ changes: { from:0, to: cm6.state.doc.length, insert: want } });
          out.push('CodeMirror6'); continue;
        }
        // Monaco
        if (window.monaco && window.monaco.editor) {
          const models = window.monaco.editor.getModels ? window.monaco.editor.getModels() : [];
          if (models.length) { models[0].setValue(want); out.push('Monaco'); continue }
        }
        // Ace
        if (el.env && el.env.editor && typeof el.env.editor.setValue === 'function') { el.env.editor.setValue(want); out.push('Ace'); continue }
        if (el.tagName === 'TEXTAREA') {
          const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value')?.set;
          setter ? setter.call(el, want) : (el.value = want);
          fire(el); out.push('textarea'); continue;
        }
        if (el.isContentEditable) {
          el.textContent = want; fire(el); out.push('contenteditable'); continue;
        }
      } catch(e) { out.push('ERR:'+String(e&&e.message||e)) }
    }
    // verify: find the element whose text/value equals want
    let verified = false;
    for (const el of candidates) {
      const v = el.CodeMirror?.getValue?.() || el.value || el.textContent || '';
      if (v === want || (v||'').includes(want.slice(0,40))) { verified = true; break }
    }
    return JSON.stringify({ok: verified, methods: out, count: candidates.length});
  })()`;
  const r = await ev(expr, browser)
  let res = {}
  try { res = JSON.parse(r.value || '{}') } catch { res = { ok:false, error: String(r.value||r.error||'').slice(0,300) } }
  if (!r.ok || !res.ok) return { ok:false, result: '设置编辑器内容失败：' + (res.error || JSON.stringify(res.methods||[])) + '。可传 selector 指定编辑器。' }
  return { ok:true, result: '已设置编辑器内容（' + (res.methods||[]).join(',') + '），已校验文本匹配。' }
}

/** 按可访问名称/角色/文本定位页面控件，返回 CSS 选择器与元素信息。 */
export async function bridgeFind(query, opts = {}) {
  if (!currentTab) return { ok: false, result: '请先调用 bridge_open。' }
  const browser = opts.browser
  const q = String(query || '').toLowerCase()
  if (!q) return { ok: false, result: '请提供要查找的名称/文本。' }
  const expr = `(() => {
    const q = ${JSON.stringify(q)};
    const els = [...document.querySelectorAll('button,a,input,[role=button],[tabindex],[title],[aria-label]')];
    const hits = [];
    for (const e of els) {
      const name = (e.getAttribute('aria-label')||e.getAttribute('title')||e.innerText||e.value||'').trim();
      if (!name.toLowerCase().includes(q)) continue;
      let sel = e.tagName.toLowerCase();
      if (e.id) sel += '#' + e.id;
      else { const cls=(e.className||'').toString().split(/\s+/).filter(Boolean).slice(0,2).join('.'); if(cls) sel+='.'+cls }
      const rect = e.getBoundingClientRect();
      const visible = rect.width>0 && rect.height>0 && getComputedStyle(e).visibility!=='hidden';
      hits.push({ tag:e.tagName, name:name.slice(0,80), selector:sel, id:e.id||'', role:e.getAttribute('role')||'', disabled:!!e.disabled, visible });
    }
    return JSON.stringify({count:hits.length, hits:hits.slice(0,20), page:location.href, title:document.title});
  })()`;
  const r = await ev(expr, browser)
  let res = {}
  try { res = JSON.parse(r.value || '{}') } catch { return { ok:false, result:'查找失败：'+String(r.error||r.value||'').slice(0,200) } }
  if (!res.count) return { ok: false, result: '未找到匹配“' + q + '”的控件。页面：' + (res.title || '') + ' ' + (res.page || '') }
  const lines = (res.hits || []).map((h) => h.tag + (h.id ? ' #'+h.id : '') + '  "' + h.name + '"  selector=' + h.selector + (h.disabled ? ' [禁用]' : '') + (h.visible ? '' : ' [不可见]'))
  return { ok: true, result: '找到 ' + res.count + ' 个匹配控件（页面：' + (res.title || '') + '）：\n' + lines.join('\n') + '\n页面URL：' + (res.page || '') + (res.count > 1 ? '\n注意：结果不唯一，请先消歧，不要猜选择器。' : '') }
}

/** 等待页面出现指定文本/条件，然后返回当前正文（适合等评测完成）。 */
export async function bridgeWaitFor(textOrExpr, opts = {}) {
  if (!currentTab) return { ok: false, result: '请先调用 bridge_open。' }
  const browser = opts.browser
  const timeout = Number(opts.timeoutMs || 60000)
  const interval = Number(opts.intervalMs || 1500)
  // Accept a single needle or an array of final states (e.g. Accepted/Wrong Answer/Compilation Error)
  const needles = (Array.isArray(textOrExpr) ? textOrExpr : [textOrExpr]).map((x) => String(x || '')).filter(Boolean)
  if (!needles.length) return { ok: false, result: '请提供要等待的文字或状态列表。' }
  const deadline = Date.now() + timeout
  let last = ''
  while (Date.now() < deadline) {
    const r = await ev('document.body ? document.body.innerText.slice(0,8000) : ""', browser)
    last = r.ok ? String(r.value || '') : ''
    const hit = needles.find((n) => last.includes(n))
    if (hit) {
      const meta = await pageMeta(browser)
      // Extract common OJ record id/link from the page
      const rec = await ev('(location.href.match(/\/record\/\d+/)||[])[0]||(document.body.innerText.match(/R\d{6,}/)||[])[0]||""', browser)
      const link = rec.ok && rec.value ? (String(rec.value).startsWith('http') ? String(rec.value) : 'https://www.luogu.com.cn/record/' + String(rec.value).replace(/^[A-Za-z]/, '')) : ''
      return { ok: true, result: '【等待命中】' + hit + '\n【页面】' + (meta.title || '') + '\n【URL】' + (meta.url || '') + (link ? '\n【记录链接】' + link : '') + '\n' + last }
    }
    await new Promise((r) => setTimeout(r, interval))
  }
  return { ok: false, result: '等待超时（' + timeout + 'ms），未出现：' + needles.join(' / ') + '。最后页面状态：\n' + last.slice(0, 1000) }
}

/** 关闭后台标签页。 */

/** 上传文件到后台标签页的文件输入框（CDP 直接设置，不弹系统文件窗口）。 */
export async function bridgeUpload(selector, files, browser) {
  if (!currentTab) return { ok: false, result: '请先调用 bridge_open。' }
  const arr = Array.isArray(files) ? files : [files]
  if (!arr.length) return { ok: false, result: '没有文件。' }
  const r = await call('upload', { tabId: currentTab, ...(selector ? { selector } : {}), files: arr }, browser)
  return { ok: r.ok, result: text(r) }
}

export async function bridgeClose(browser) {
  if (!currentTab) return { ok: true, result: '没有打开的后台标签页。' }
  const r = await call('close_tab', { tabId: currentTab }, browser)
  currentTab = null
  return { ok: r.ok, result: r.ok ? '已关闭后台标签页。' : '关闭失败：' + r.error }
}
