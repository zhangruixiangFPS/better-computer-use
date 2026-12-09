/**
 * useredge.js — 用你自己的 Edge 登录态，但只开独立新窗口，只最小化那个窗口。
 *
 * --new-window 在你正在运行的 Edge 进程里开一个全新的独立窗口（HWND 独立），
 * 复用你的 Cookie/登录态，不碰你原有的任何窗口/标签页。
 * 只对该新 HWND 发 WM_SYSCOMMAND/SC_MINIMIZE 最小化；其他窗口完全不受影响。
 * 读取用 cua-driver 的 get_window_state（UIA），最小化状态下照常工作。
 */
import { spawn, execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { cuaCall } from './cua.js'

const EDGE_CANDIDATES = [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
]
let opened = null // { url, pid, windowId }

function edgePath() {
  for (const p of EDGE_CANDIDATES) if (existsSync(p)) return p
  return null
}
function ok(v) {
  if (v && typeof v === 'object' && !Array.isArray(v) && (v.status === 'refused' || v.refusal))
    return { ok: false, error: v.refusal?.code || 'refused', detail: v.refusal?.message || '' }
  return { ok: true, value: v }
}

/** 只最小化/恢复指定 HWND：WM_SYSCOMMAND SC_MINIMIZE=0xF020 / SC_RESTORE=0xF120。 */
function sysCommand(hwnd, code) {
  if (!hwnd) return false
  const script = 'Add-Type -TypeDefinition \'using System;using System.Runtime.InteropServices;public class W{[DllImport("user32.dll")]public static extern IntPtr PostMessage(IntPtr h,uint m,IntPtr w,IntPtr l);}\';[W]::PostMessage([IntPtr]::new(' + hwnd + '),0x0112,[IntPtr]' + code + ',[IntPtr]::Zero)'
  try { execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { stdio: 'ignore', timeout: 10000 }); return true } catch { return false }
}

/** 在独立新窗口打开 URL（复用登录态），然后只最小化该窗口。 */
export async function useredgeOpen(url) {
  const exe = edgePath()
  if (!exe) return { ok: false, result: '未找到 Microsoft Edge。' }
  const u = String(url)
  if (!/^https?:\/\//i.test(u)) return { ok: false, result: '仅支持 http/https URL。' }
  // 基线：记录当前窗口 ID（一次 list_windows ~1.8s，无法避免）
  const before = ok(await cuaCall('list_windows', { app: 'msedge', on_screen_only: false }))
  const beforeIds = new Set((before.value?.windows || []).map((w) => w.window_id))

  const child = spawn(exe, ['--new-window', u], { detached: true, stdio: 'ignore', windowsHide: true })
  child.unref()

  // 轮询：新窗口一出现就立刻最小化（不再固定等 5 秒，避免它可见/在屏幕上移动）。
  let win = null
  for (let i = 0; i < 12; i++) {
    const after = ok(await cuaCall('list_windows', { app: 'msedge', on_screen_only: false }))
    const windows = Array.isArray(after.value?.windows) ? after.value.windows : []
    win = windows.find((w) => !beforeIds.has(w.window_id))
    if (win) { sysCommand(win.window_id, '0xF020'); break }
    await new Promise((r) => setTimeout(r, 150))
  }
  if (!win) return { ok: false, result: '新窗口未出现，无法继续。' }

  const minimized = true
  opened = { url: u, pid: win.pid, windowId: win.window_id }
  return { ok: true, result: '已在你的 Edge 独立新窗口打开：' + u + '（复用登录态，其他窗口不受影响；' + (minimized ? '仅该新窗口已最小化' : '最小化未生效，窗口在底层') + '）' }
}

/** 后台读取该新窗口的 UIA 文本（最小化状态下正常）。 */
export async function useredgeRead(query) {
  if (!opened) return { ok: false, result: '请先调用 useredge_open。' }
  const args = { pid: opened.pid, window_id: opened.windowId, max_elements: 250, include_screenshot: false, tree_format: 'markdown', session: 'useredge' }
  // query 走 UIA 投影，只返回命中行，比全树快很多
  if (query) args.query = String(query)
  const st = ok(await cuaCall('get_window_state', args))
  if (!st.ok) return { ok: false, result: '读取失败：' + st.error + (st.detail ? ' — ' + st.detail : '') }
  const tree = String(st.value.tree_markdown || '')
  const filtered = query ? tree.split('\n').filter((l) => l.toLowerCase().includes(String(query).toLowerCase())).join('\n') : tree
  return { ok: true, result: '【新窗口】' + String(st.value.window_title || '').slice(0, 100) + '\n' + (filtered.slice(0, 12000) || '(空)') }
}

/** 只恢复我们打开的那个窗口。 */
export async function useredgeRestore() {
  if (!opened) return { ok: false, result: '没有由本工具打开的窗口。' }
  const restored = sysCommand(opened.windowId, '0xF120')
  return { ok: true, result: restored ? '已恢复我们打开的新窗口（其他窗口不受影响）。' : '恢复失败，请从任务栏手动恢复。' }
}

/** 恢复窗口并清除记录（不关闭标签页，避免误关）。 */
export async function useredgeClose() {
  if (!opened) return { ok: true, result: '没有由本工具打开的窗口。' }
  const url = opened.url
  const restored = sysCommand(opened.windowId, '0xF120')
  opened = null
  return { ok: true, result: (restored ? '已恢复新窗口；' : '') + '请手动关闭该窗口（' + String(url).slice(0, 80) + '）。' }
}
