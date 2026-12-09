/**
 * stealth.js — 隐形浏览器通道。
 *
 * 使用独立 Edge 实例（隔离 user-data-dir + remote-debugging-port），
 * 窗口位于 Z 序底层（z_index 0），不激活、不抢焦点、不显示虚拟光标。
 * 通过 cua-driver 的 browser_* 工具（CDP）操作页面：导航/输入/点击/读取全部不可见。
 * 绝不触碰用户自己的 Edge 标签页。
 */
import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { existsSync, rmSync, mkdirSync, readFileSync } from 'node:fs'
import { cuaCall, CUA_SESSION } from './cua.js'

const EDGE_CANDIDATES = [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
]
const SESSION = CUA_SESSION + '-stealth'
let state = null // { pid, windowId, target_id, tab_id }

function edgePath() {
  for (const p of EDGE_CANDIDATES) if (existsSync(p)) return p
  return null
}

function ok(v) {
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    if (v.status === 'refused' || v.refusal) return { ok: false, error: v.refusal?.code || 'refused', detail: v.refusal?.message || v.hint || '' }
  }
  return { ok: true, value: v }
}

/** 启动隔离 Edge（若尚未启动）。窗口出现在 Z 序底层，不激活。 */
async function ensureEdge() {
  if (state) return { ok: true, ...state }
  const exe = edgePath()
  if (!exe) return { ok: false, error: 'edge_not_found', detail: '未找到 Microsoft Edge。' }
  // 确保 stealth 会话已启动（cuaCall 的自愈只针对基础 session，不会恢复本会话）。
  try { await cuaCall('start_session', { session: SESSION }) } catch { /* 已存在则忽略 */ }
  // 使用纯 ASCII 路径：中文用户名会让 cua-driver 的路径编码出错（EPERM）。
  const asciiBase = process.env.DSH_STEALTH_DIR || 'C:/Windows/Temp'
  const profile = join(asciiBase, 'dsh-stealth-edge-' + process.pid)
  rmSync(profile, { recursive: true, force: true })
  mkdirSync(profile, { recursive: true })
  const port = 9400 + (process.pid % 500)
  const child = spawn(exe, [
    '--remote-debugging-port=' + port,
    '--user-data-dir=' + profile,
    '--no-first-run', '--no-default-browser-check',
    '--disable-extensions', '--disable-background-networking',
    'about:blank',
  ], { detached: true, stdio: 'ignore', windowsHide: true })
  child.unref()
  const pid = child.pid

  // 等待窗口出现
  let windowId = null
  for (let i = 0; i < 40; i++) {
    const wins = ok(await cuaCall('list_windows', { pid }))
    const w = (wins.value?.windows || [])[0]
    if (w?.window_id) { windowId = w.window_id; break }
    await new Promise((r) => setTimeout(r, 300))
  }
  if (!windowId) return { ok: false, error: 'edge_window_timeout', detail: '隔离 Edge 窗口未出现。' }

  // 立即移到屏幕外：窗口最小化、绝不在顶层/遮挡用户；CDP 在最小化状态下照常工作。
  try {
    await cuaCall('set_window_frame', {
      pid, window_id: windowId, x: -32000, y: -32000,
      width: 800, height: 600, session: SESSION,
    })
  } catch { /* 最佳努力：即使失败，窗口 z_index 也在底层 */ }

  // 附加 CDP（守护进程需带 --grant existing-profile）
  const prep = ok(await cuaCall('browser_prepare', {
    pid, window_id: windowId, session: SESSION,
    strategy: { kind: 'existing_profile' }, delivery_mode: 'background',
  }))
  if (!prep.ok) return { ok: false, error: prep.error, detail: prep.detail }
  const bind = ok(await cuaCall('get_browser_state', { pid, window_id: windowId, session: SESSION }))
  if (!bind.ok) return { ok: false, error: bind.error, detail: bind.detail }
  const tabs = Array.isArray(bind.value.tabs) ? bind.value.tabs : []
  const tab = tabs.find((t) => t.active) || tabs[0]
  if (!bind.value.target_id || !tab) return { ok: false, error: 'no_tab', detail: '未找到浏览器标签页。' }
  state = { pid, windowId, target_id: bind.value.target_id, tab_id: tab.tab_id, session: SESSION }
  return { ok: true, ...state }
}

/** 重新绑定（导航后 target/tab 可能变化）。 */
async function rebind() {
  if (!state) return ensureEdge()
  const b = ok(await cuaCall('get_browser_state', { pid: state.pid, window_id: state.windowId, session: SESSION }))
  if (!b.ok || !b.value.target_id) { state = null; return ensureEdge() }
  const tabs = Array.isArray(b.value.tabs) ? b.value.tabs : []
  const tab = tabs.find((t) => t.active) || tabs[0]
  state.target_id = b.value.target_id
  state.tab_id = tab?.tab_id
  return { ok: true, ...state }
}

/** 隐形导航。 */
export async function stealthNavigate(url) {
  const b = await ensureEdge()
  if (!b.ok) return { ok: false, result: '隐形浏览器不可用：' + b.error + (b.detail ? ' — ' + b.detail : '') }
  const r = ok(await cuaCall('browser_navigate', {
    session: b.session, target_id: b.target_id, tab_id: b.tab_id, url: String(url),
  }))
  if (!r.ok) return { ok: false, result: '隐形导航失败：' + r.error + (r.detail ? ' — ' + r.detail : '') }
  await rebind()
  return { ok: true, result: '已在隔离 Edge 中隐形打开：' + String(url) }
}

/** 隐形输入（URL 导航；其他文本找可编辑 ref 注入）。 */
export async function stealthType(text, query) {
  const s = String(text)
  if (/^https?:\/\//i.test(s)) return stealthNavigate(s)
  const b = await ensureEdge()
  if (!b.ok) return { ok: false, result: '隐形浏览器不可用：' + b.error + (b.detail ? ' — ' + b.detail : '') }
  const args = { session: b.session, target_id: b.target_id, tab_id: b.tab_id, snapshot_format: 'semantic_v2' }
  if (query) args.query = String(query)
  const snap = ok(await cuaCall('get_browser_state', args))
  if (!snap.ok) return { ok: false, result: '隐形输入失败：' + snap.error + (snap.detail ? ' — ' + snap.detail : '') }
  const refs = Array.isArray(snap.value.refs) ? snap.value.refs : []
  const edit = refs.find((r) => (r.actions || []).some((a) => ['type', 'set_value', 'insert_text'].includes(a)))
    || refs.find((r) => ['textbox', 'edit', 'searchbox'].includes(r.role))
  if (!edit) return { ok: false, result: '隐形输入失败：当前页面未找到可编辑元素。' }
  const r = ok(await cuaCall('browser_type', {
    session: b.session, target_id: b.target_id, tab_id: b.tab_id, ref: edit.ref, text: s,
  }))
  if (!r.ok) return { ok: false, result: '隐形输入失败：' + r.error + (r.detail ? ' — ' + r.detail : '') }
  return { ok: true, result: '已隐形输入：' + s + '（元素 ' + edit.ref + '）' }
}

/** 隐形点击页面元素。 */
export async function stealthClick(query) {
  const b = await ensureEdge()
  if (!b.ok) return { ok: false, result: '隐形浏览器不可用：' + b.error + (b.detail ? ' — ' + b.detail : '') }
  const args = { session: b.session, target_id: b.target_id, tab_id: b.tab_id, snapshot_format: 'semantic_v2' }
  if (query) args.query = String(query)
  const snap = ok(await cuaCall('get_browser_state', args))
  if (!snap.ok) return { ok: false, result: '隐形点击失败：' + snap.error + (snap.detail ? ' — ' + snap.detail : '') }
  const refs = Array.isArray(snap.value.refs) ? snap.value.refs : []
  const hit = refs.find((r) => (r.actions || []).includes('click')) || refs[0]
  if (!hit) return { ok: false, result: '隐形点击失败：未找到可点击元素。' }
  const r = ok(await cuaCall('browser_click', {
    session: b.session, target_id: b.target_id, tab_id: b.tab_id, ref: hit.ref,
  }))
  if (!r.ok) return { ok: false, result: '隐形点击失败：' + r.error + (r.detail ? ' — ' + r.detail : '') }
  return { ok: true, result: '已隐形点击：' + (hit.name || hit.ref) }
}

/** 隐形读取页面语义内容。 */
export async function stealthRead(query) {
  const b = await ensureEdge()
  if (!b.ok) return { ok: false, result: '隐形浏览器不可用：' + b.error + (b.detail ? ' — ' + b.detail : '') }
  const args = { session: b.session, target_id: b.target_id, tab_id: b.tab_id, snapshot_format: 'semantic_v2' }
  if (query) args.query = String(query)
  const snap = ok(await cuaCall('get_browser_state', args))
  if (!snap.ok) return { ok: false, result: '隐形读取失败：' + snap.error + (snap.detail ? ' — ' + snap.detail : '') }
  return { ok: true, result: '【页面】' + (snap.value.page?.url || '') + '\n【元素数】' + (snap.value.refs || []).length + '\n' + ((snap.value.outline || '').slice(0, 12000) || '(页面为空)') }
}

/** 结束会话时关闭隔离 Edge。 */
export async function stealthClose() {
  if (!state) return { ok: true, result: '无隐形浏览器会话。' }
  try { await cuaCall('end_session', { session: SESSION }) } catch {}
  const pid = state.pid
  state = null
  try { process.kill(pid, 'SIGTERM') } catch {}
  return { ok: true, result: '已关闭隔离 Edge。' }
}
