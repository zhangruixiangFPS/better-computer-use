// Focused test for copy_from_file: file reading, truncation, binary rejection,
// and delegation to the same type_text delivery pipeline as computer_type.
import assert from 'node:assert/strict'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { copyFromFile } from './lib/actions.js'
import { setSnapshot } from './lib/snapshot.js'

const dir = await mkdtemp(join(tmpdir(), 'cuf-'))
const textFile = join(dir, 'a.txt')
const binFile = join(dir, 'b.bin')
await writeFile(textFile, 'Hello from file 中文', 'utf8')
await writeFile(binFile, Buffer.from([0x41, 0x00, 0x42]))

const calls = []
const fakeCall = async (tool, payload) => {
  calls.push({ tool, payload })
  return { effect: 'ok' }
}

// Fresh snapshot for focus-mode targeting
setSnapshot({ at: Date.now(), pid: 1, windowId: 2, entries: new Map() })
const cfg = { ttlMs: 30000, backgroundOnly: true }
const opts = { call: fakeCall, backgroundOnly: true }

// 1. Plain text file is read and delivered through type_text
let r = await copyFromFile({ path: textFile }, cfg, opts)
assert.equal(r.ok, true)
assert.equal(r.file, textFile)
assert.equal(r.bytes, Buffer.byteLength('Hello from file 中文', 'utf8'))
assert.equal(r.truncated, false)
assert.equal(calls.length, 1)
assert.equal(calls[0].tool, 'type_text')
assert.equal(calls[0].payload.text, 'Hello from file 中文')
assert.equal(calls[0].payload.delivery_mode, 'background')

// 2. Element mode forwards element binding
calls.length = 0
setSnapshot({ at: Date.now(), pid: 1, windowId: 2, entries: new Map([[3, { token: 'tok3', role: 'AXTextField', label: 'name' }]]) })
r = await copyFromFile({ path: textFile, element: 3 }, cfg, opts)
assert.equal(r.ok, true)
assert.equal(calls[0].payload.element_token, 'tok3')

// 3. maxBytes truncation
calls.length = 0
r = await copyFromFile({ path: textFile, maxBytes: 5 }, cfg, opts)
assert.equal(r.ok, true)
assert.equal(r.truncated, true)
assert.equal(calls[0].payload.text, 'Hello')

// 4. Binary file rejected before delivery
calls.length = 0
await assert.rejects(
  copyFromFile({ path: binFile }, cfg, opts),
  /二进制/,
)
assert.equal(calls.length, 0)

// 5. Missing file rejected
await assert.rejects(
  copyFromFile({ path: join(dir, 'missing.txt') }, cfg, opts),
  /无法读取文件/,
)

console.log('copy_from_file tests passed')
