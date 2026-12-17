// Static verification for bridgeSelectTab tabId support.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const bridge = readFileSync(new URL('./lib/bridge.js', import.meta.url), 'utf8')
const index = readFileSync(new URL('./index.js', import.meta.url), 'utf8')

// bridgeSelectTab accepts a third argument tabId and uses select_tab directly.
assert.match(bridge, /export async function bridgeSelectTab\(query, browser, tabId\)/)
assert.match(bridge, /call\('select_tab', \{ tabId: Number\(tabId\) \}/)
// Tool registration exposes the tabId parameter and forwards it.
assert.match(index, /tabId: \{ type: 'integer'/)
assert.match(index, /bridgeSelectTab\(a\.query, a\.browser, a\.tabId\)/)
// Description steers the model away from screenshots.
assert.match(index, /不要在截图里点标签栏来切页/)

console.log('bridge_select_tab static tests passed')
