/**
 * headless.js — 无窗口浏览器（headless Edge/Chrome），直接 CDP，零干扰、快。
 *
 * - 启动 --headless=new 浏览器，没有任何窗口（cua-driver list_windows = 0）
 * - 用 WebSocket CDP 直接通讯，不经 cua-driver（每次调用省 ~1.8s）
 * - 持久化 profile（C:/Windows/Temp/dsh-headless-profile），登录态跨会话保留
 * - 支持 navigate / read / click / type / eval
 */
import { spawn, execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

const BROWSER_CANDIDATES = [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
]
const PROFILE = process.env.DSH_HEADLESS_DIR || 'C:/Windows/Temp/dsh-headless-profile'
let proc = null
let ws = null
let msgId = 0
const pending = new Map()
let endpoint = null

function browserPath() {
  for (const p of BROWSER_CANDIDATES) if (fs.existsSync(p)) return p
  return null
}
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)) }

async function ensureBrowser() {
  if (ws && ws.readyState === 1) return { ok: true }
  const exe = browserPath()
  if (!exe) return { ok: false, error: '未找到 Edge 或 Chrome。' }
  fs.mkdirSync(PROFILE, { recursive: true })
  const port = 9460 + (process.pid % 100)
  proc = spawn(exe, [
    '--headless=new', `--remote-debugging-port=${port}`,
    `--user-data-dir=${PROFILE}`,
    '--no-first-run', '--disable-gpu', '--disable-extensions',
    '--disable-background-networking', 'about:blank',
  ], { detached: true, stdio: 'ignore', windowsHide: true })
  proc.unref()
  endpoint = `http://127.0.0.1:${port}`
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(endpoint + '/json/version')
      if (r.ok) { await r.json(); break }
    } catch {}
    await sleep(250)
  }
  const tabs = await (await fetch(endpoint + '/json/list')).json()
  const page = tabs.find((t) => t.type === 'page')
  if (!page) return { ok: false, error: '未找到浏览器页面目标。' }
  ws = new WebSocket(page.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => {
    ws.onopen = resolve
    ws.onerror = reject
    setTimeout(() => reject(new Error('WebSocket 连接超时')), 10000)
  })
  ws.onmessage = (e) => {
    let m
    try { m = JSON.parse(e.data) } catch { return }
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id) }
  }
  await cmd('Page.enable')
  await cmd('Runtime.enable')
  return { ok: true }
}

function cmd(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++msgId
    const timer = setTimeout(() => { pending.delete(id); reject(new Error('CDP 超时: ' + method)) }, 20000)
    pending.set(id, (m) => { clearTimeout(timer); resolve(m) })
    try { ws.send(JSON.stringify({ id, method, params })) }
    catch (e) { clearTimeout(timer); pending.delete(id); reject(e) }
  })
}

async function evaluate(expression) {
  const r = await cmd('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
  if (r.error) throw new Error(r.error.message)
  if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.text)
  return r.result?.result?.value
}

/** 无窗口打开网页。 */
export async function headlessNavigate(url) {
  const e = await ensureBrowser()
  if (!e.ok) return { ok: false, result: '无窗口浏览器启动失败：' + e.error }
  const u = String(url)
  if (!/^https?:\/\//i.test(u)) return { ok: false, result: '仅支持 http/https URL。' }
  try {
    await cmd('Page.navigate', { url: u })
    await sleep(2000)
    const info = await evaluate('document.title + "\\n" + location.href')
    return { ok: true, result: '已在无窗口浏览器打开：' + u + '\n' + String(info || '') }
  } catch (err) { return { ok: false, result: '打开失败：' + err.message } }
}

/** 读取页面文本（可选 JS 选择器）。 */
export async function headlessRead(selector) {
  const e = await ensureBrowser()
  if (!e.ok) return { ok: false, result: '无窗口浏览器启动失败：' + e.error }
  try {
    const expr = selector
      ? '(()=>{const e=document.querySelector(' + JSON.stringify(String(selector)) + ');return e?e.innerText:"(未找到元素)"})()'
      : 'document.title + "\\n" + (document.body?.innerText||"").slice(0,12000)'
    const text = await evaluate(expr)
    return { ok: true, result: String(text || '(空)') }
  } catch (err) { return { ok: false, result: '读取失败：' + err.message } }
}

/** 在页面执行 JS（登录填表、点击等）。 */
export async function headlessEval(expression) {
  const e = await ensureBrowser()
  if (!e.ok) return { ok: false, result: '无窗口浏览器启动失败：' + e.error }
  try {
    const v = await evaluate(String(expression))
    return { ok: true, result: typeof v === 'string' ? v : JSON.stringify(v ?? null) }
  } catch (err) { return { ok: false, result: '执行失败：' + err.message } }
}

/** 关闭无窗口浏览器。 */

/**
 * 有头登录：用【与 headless 相同的持久化 profile】开一个可见 Edge 窗口，
 * 用户在里面手动登录一次，登录态写入 profile，之后 headless_* 全部免登录。
 * 注意：会先关闭当前 headless 实例（同一 profile 不能同时被两个 Edge 使用）。
 */
export async function headlessLogin(url) {
  // 关闭 headless 实例释放 profile
  if (ws) { try { ws.close() } catch {} ws = null }
  if (proc) { try { process.kill(proc.pid, 'SIGTERM') } catch {} proc = null }
  await sleep(800)
  const exe = browserPath()
  if (!exe) return { ok: false, result: '未找到 Microsoft Edge。' }
  fs.mkdirSync(PROFILE, { recursive: true })
  const u = String(url || 'https://www.luogu.com.cn/auth/login')
  // 有头启动：用户能看到并手动登录；窗口会闪现（这是一次性登录步骤）
  const child = spawn(exe, [
    '--new-window', '--user-data-dir=' + PROFILE,
    '--no-first-run', '--no-default-browser-check', u,
  ], { detached: true, stdio: 'ignore', windowsHide: true })
  child.unref()
  return { ok: true, result: '已用独立的登录 profile 打开 Edge 窗口（' + u + '）。请在该窗口完成登录，然后调用 headless_login_done 关闭窗口并启用无窗口模式。' }
}

/** 登录完成后调用：关闭有头窗口，headless 下次启动即复用登录态。 */
export async function headlessLoginDone() {
  // 关闭所有使用登录 profile 的 Edge 进程（通过 profile 路径识别）
  let closed = 0
  try {
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      "Get-CimInstance Win32_Process -Filter \"Name='msedge.exe'\" | Where-Object { $_.CommandLine -like '*dsh-headless-profile*' -and $_.CommandLine -notlike '*--type=*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue; $_.ProcessId }"
    ], { encoding: 'utf8', timeout: 10000 })
    closed = (out.match(/\d+/g) || []).length
  } catch {}
  await sleep(600)
  return { ok: true, result: '已关闭登录窗口（' + closed + ' 个进程）。登录态已保存在 profile，现在可用 headless_* 工具免登录访问。' }
}

export async function headlessClose() {
  if (ws) { try { ws.close() } catch {} ws = null }
  if (proc) { try { process.kill(proc.pid, 'SIGTERM') } catch {} proc = null }
  return { ok: true, result: '已关闭无窗口浏览器（登录态已保存在隔离 profile）。' }
}
