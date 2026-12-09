/**
 * useredge.js — 用你自己的 Edge（复用登录态）在后台打开/读取网页，最小干扰。
 *
 * 原理：msedge.exe --new-tab <url> 会在你正在运行的 Edge 中开一个新标签页，
 * 复用你的 Cookie/登录态，不修改已有标签页；窗口保持在底层不抢焦点。
 * 读取用 cua-driver 的 get_window_state（UIA 树），纯后台、不激活窗口。
 */
import { spawn, execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { cuaCall } from './cua.js'

const EDGE_CANDIDATES = [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
]
let openedTab = null // { url, windowId, pid }

/** Win32 ShowWindow：SW_MINIMIZE=6 / SW_RESTORE=9。用 PowerShell 调用 user32.dll，无需外部依赖。 */
function showWindow(hwnd, cmd) {
  if (!hwnd) return false
  const script = 'Add-Type -TypeDefinition \'using System;using System.Runtime.InteropServices;public class W{[DllImport(\"user32.dll\")]public static extern bool ShowWindow(IntPtr h,int c);}\';[W]::ShowWindow([IntPtr]::new(' + hwnd + '),' + cmd + ')'
  try { execFileSync('powershell.exe', ['-NoProfile','-NonInteractive','-Command', script], { stdio: 'ignore', timeout: 10000 }); return true } catch { return false }
}

function edgePath() {
  for (const p of EDGE_CANDIDATES) if (existsSync(p)) return p
  return null
}
function ok(v) {
  if (v && typeof v === 'object' && !Array.isArray(v) && (v.status === 'refused' || v.refusal))
    return { ok: false, error: v.refusal?.code || 'refused', detail: v.refusal?.message || '' }
  return { ok: true, value: v }
}

/** 在主 Edge 的新标签页中打开 URL（复用登录态）。 */
export async function useredgeOpen(url) {
  const exe = edgePath()
  if (!exe) return { ok: false, result: '未找到 Microsoft Edge。' }
  const u = String(url)
  if (!/^https?:\/\//i.test(u)) return { ok: false, result: '仅支持 http/https URL。' }
  const child = spawn(exe, ['--new-tab', u], { detached: true, stdio: 'ignore', windowsHide: true })
  child.unref()
  await new Promise((r) => setTimeout(r, 2500))

  // 找到主 Edge 窗口（pid 与 --new-tab 无关，取用户主进程：窗口标题含 Edge 且 pid 最多窗口者）
  const wins = ok(await cuaCall('list_windows', { app: 'msedge', on_screen_only: true }))
  const windows = Array.isArray(wins.value?.windows) ? wins.value.windows : []
  // 选择窗口数最多的 pid（用户主 Edge 通常有几十个标签）
  const byPid = new Map()
  for (const w of windows) byPid.set(w.pid, (byPid.get(w.pid) || 0) + 1)
  let mainPid = null, max = 0
  for (const [pid, count] of byPid) if (count > max) { max = count; mainPid = pid }
  const win = windows.find((w) => w.pid === mainPid)
  openedTab = { url: u, pid: mainPid, windowId: win?.window_id }
  const minimized = showWindow(win?.window_id, 6) // 最小化主窗口，全程不打扰
  return { ok: true, result: '已在你的 Edge 新标签页打开并最小化窗口：' + u + '（复用你的登录态，未改动原有标签页；' + (minimized ? '窗口已最小化' : '窗口保持底层') + '）' }
}

/** 后台读取当前 Edge 活动标签页的 UIA 文本。 */
export async function useredgeRead(query) {
  const wins = ok(await cuaCall('list_windows', { app: 'msedge', on_screen_only: true }))
  const windows = Array.isArray(wins.value?.windows) ? wins.value.windows : []
  const win = (openedTab?.windowId && windows.find((w) => w.window_id === openedTab.windowId))
    || windows.find((w) => w.pid === openedTab?.pid) || windows[0]
  if (!win) return { ok: false, result: '未找到 Edge 窗口。' }
  const args = { pid: win.pid, window_id: win.window_id, max_elements: 500, include_screenshot: false }
  if (query) args.query = String(query)
  const st = ok(await cuaCall('get_window_state', args))
  if (!st.ok) return { ok: false, result: '读取失败：' + st.error + (st.detail ? ' — ' + st.detail : '') }
  const tree = String(st.value.tree_markdown || '')
  const filtered = query ? tree.split('\n').filter((l) => l.toLowerCase().includes(String(query).toLowerCase())).join('\n') : tree
  return { ok: true, result: '【窗口】' + String(win.title || '').slice(0, 100) + '\n' + (filtered.slice(0, 12000) || '(空)') }
}

/** 关闭我们打开的新标签页（尽力而为：Ctrl+W 到活动标签）。 */
export async function useredgeClose() {
  if (!openedTab) return { ok: true, result: '没有由本工具打开的标签页。' }
  const url = openedTab.url
  const hwnd = openedTab.windowId
  const restored = showWindow(hwnd, 9) // 恢复窗口
  openedTab = null
  return { ok: true, result: '已恢复 Edge 窗口' + (restored ? '' : '（恢复失败，请手动恢复）') + '；请手动关闭刚打开的标签页（' + String(url).slice(0, 80) + '）。' }
}

/** 显式恢复 Edge 窗口（不关闭标签页）。 */
export async function useredgeRestore() {
  const wins = ok(await cuaCall('list_windows', { app: 'msedge', on_screen_only: false }))
  const windows = Array.isArray(wins.value?.windows) ? wins.value.windows : []
  const win = (openedTab?.windowId && windows.find((w) => w.window_id === openedTab.windowId)) || windows[0]
  if (!win) return { ok: false, result: '未找到 Edge 窗口。' }
  const restored = showWindow(win.window_id, 9)
  return { ok: true, result: restored ? '已恢复 Edge 窗口。' : '恢复失败，请点击任务栏图标恢复。' }
}
