/**
 * globalshot.js — 截取任意窗口的图（不激活窗口、不抢焦点）。
 * 用 cua-driver 的 get_window_state(include_accessibility_tree:false, include_screenshot:true)
 * 拿到 PNG base64，交给插件存为附件返回图片块。
 */
import { spawn, execFileSync } from 'node:child_process'

function bin() {
  const candidates = [
    process.env.CUA_DRIVER_BIN,
    'C:/Users/学生机/AppData/Roaming/npm/cua-driver.exe',
    'cua-driver',
  ].filter(Boolean)
  for (const p of candidates) {
    try { execFileSync(p, ['--version'], { stdio: 'ignore', timeout: 5000 }); return p } catch {}
  }
  return 'cua-driver'
}

function call(tool, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin(), ['call', tool], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    let out = '', err = ''
    child.stdout.on('data', (d) => { out += d })
    child.stderr.on('data', (d) => { err += d })
    child.on('error', reject)
    child.on('close', () => {
      try { resolve(JSON.parse(out)) }
      catch { reject(new Error(String(err || out).slice(0, 500))) }
    })
    child.stdin.end(JSON.stringify(args))
  })
}

/** 列出可见窗口。 */
export async function globalWindows() {
  try {
    const r = await call('list_windows', { on_screen_only: true })
    const wins = Array.isArray(r.windows) ? r.windows : []
    const lines = wins.slice(0, 60).map((w, i) =>
      `${i}: ${w.app_name || ''} pid=${w.pid} id=${w.window_id} ${String(w.title || '').slice(0, 80)}`)
    return { ok: true, result: lines.join('\n') || '(无可见窗口)' }
  } catch (e) { return { ok: false, result: '列窗口失败：' + e.message } }
}

/**
 * 截取任意窗口。
 * @param {object} args - { pid?, windowId?, title?, maxDimension? }
 */
export async function globalScreenshot(args = {}) {
  try {
    let pid = args.pid, windowId = args.windowId
    if (!pid || !windowId) {
      const r = await call('list_windows', { on_screen_only: true })
      const wins = Array.isArray(r.windows) ? r.windows : []
      let win
      if (args.title) {
        const q = String(args.title).toLowerCase()
        win = wins.find((w) => String(w.title || '').toLowerCase().includes(q))
          || wins.find((w) => String(w.app_name || '').toLowerCase().includes(q))
        if (!win) return { ok: false, result: '未找到标题匹配 "' + args.title + '" 的窗口。' }
      } else {
        win = wins[Number(args.windowIndex || 0)] || wins[0]
      }
      if (!win) return { ok: false, result: '没有可见窗口。' }
      pid = win.pid; windowId = win.window_id
    }
    const s = await call('get_window_state', {
      pid: Number(pid),
      window_id: Number(windowId),
      include_accessibility_tree: false,
      include_screenshot: true,
      max_image_dimension: Number(args.maxDimension || 1280),
      session: 'global-screenshot',
    })
    if (!s.screenshot_png_b64) return { ok: false, result: '截图失败：' + (s.status === 'refused' ? JSON.stringify(s.refusal) : '未返回图片数据') }
    return {
      ok: true,
      data: s.screenshot_png_b64,
      mime: s.screenshot_mime_type === 'image/jpeg' ? 'image/jpeg' : 'image/png',
      windowTitle: s.window_title || '',
      width: s.screenshot_width,
      height: s.screenshot_height,
    }
  } catch (e) { return { ok: false, result: '截图失败：' + e.message } }
}
