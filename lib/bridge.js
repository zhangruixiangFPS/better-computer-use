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

/** 截取后台标签页图（CDP，不抢焦点）。返回 base64 数据。 */
export async function bridgeScreenshot(format, quality, browser) {
  if (!currentTab) return { ok: false, result: '请先调用 bridge_open。' }
  const r = await call('screenshot', { tabId: currentTab, format: format || 'jpeg', quality: quality || 70 }, browser)
  if (!r.ok) return { ok: false, result: '截图失败：' + r.error }
  return { ok: true, data: r.data, mime: r.mime }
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

/** 读取后台标签页文本。 */
export async function bridgeRead(selector, browser) {
  if (!currentTab) return { ok: false, result: '请先调用 bridge_open。' }
  const r = await call('read', { tabId: currentTab, selector }, browser)
  return { ok: r.ok, result: text(r) }
}

/** 在后台标签页执行 JS。 */
/** 读取简化后的正文 HTML（去脚本/样式/导航，保留结构）。 */
export async function bridgeFullRead(browser) {
  if (!currentTab) return { ok: false, result: '请先调用 bridge_open。' }
  const r = await call('read_html', { tabId: currentTab }, browser)
  return { ok: r.ok, result: r.ok ? String(r.value || '') : ('读取失败：' + r.error) }
}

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
