// Static verification for background tab screenshot + tabId forwarding.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const base = new URL('./', import.meta.url)
const bg = readFileSync(new URL('browser-extension/background.js', base), 'utf8')
const index = readFileSync(new URL('index.js', base), 'utf8')
const bridge = readFileSync(new URL('lib/bridge.js', base), 'utf8')

// Extension: background screenshot path uses fromSurface:false first (no activation).
assert.match(bg, /Page\.captureScreenshot', \{ \.\.\.shotParams, fromSurface: false/)
// Fallback only activates if needed, and restores afterwards.
assert.match(bg, /activated = true/)
assert.match(bg, /chrome\.tabs\.update\(prev\.id, \{ active: true \}/)
// Result exposes whether activation happened.
assert.match(bg, /result = \{ ok: true, data: b64, mime:/)
assert.match(bg, /activated \}/)

// Tool layer forwards tabId to bridgeScreenshot.
assert.match(index, /bridgeScreenshot\(args\.format, args\.quality, args\.browser, args\.tabId\)/)
// Bridge result tells the model whether the tab was activated.
assert.match(bridge, /纯后台截图，目标标签页未激活/)

console.log('background screenshot static tests passed')
