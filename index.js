/**
 * dsh-computer-use — 浏览器桥接（opencode 风格）。
 * 仅保留 bridge_* 工具：后台标签页、复用登录态、不抢焦点。
 */
import z from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'
import {
  bridgeStatus, bridgeOpen, bridgeNavigate, bridgeRead,
  bridgeEval, bridgeClick, bridgeUpload, bridgeClose,
} from './lib/bridge.js'

export const name = 'dsh-computer-use'
export const inject = ['tools']

export const Config = z.object({})

const OUT = () => ({
  schema: {
    type: 'object', additionalProperties: false,
    properties: {
      ok: { type: 'boolean', required: true },
      result: { type: 'string', required: true },
    },
  },
  render: (_a, v) => [{ type: 'text', text: v.result }],
})

export function apply(ctx, config) {
  const reg = (name, description, parameters, impl) =>
    ctx.tools.register(defineTool({
      name, description, parameters, output: OUT(),
      execute: async (args) => {
        try { return await impl(args) }
        catch (e) { return { ok: false, result: '✗ ' + (e?.message || e) } }
      },
    }))

  reg('bridge_status', '检查浏览器桥接：relay 和扩展是否已连接。', {},
    async () => bridgeStatus())

  reg('bridge_open', '在你的浏览器开后台标签页打开 URL。复用你的登录态，不激活、不抢焦点、不显示操作过程。需先装 DSH Browser Bridge 扩展。',
    { url: { type: 'string', required: true, description: '目标 URL（http/https）。' } },
    async (a) => bridgeOpen(a.url))

  reg('bridge_navigate', '在当前后台标签页导航到 URL。',
    { url: { type: 'string', required: true } },
    async (a) => bridgeNavigate(a.url))

  reg('bridge_read', '读取当前后台标签页文本。传 selector 只读某个 CSS 元素的文本。',
    { selector: { type: 'string', description: '可选 CSS 选择器。' } },
    async (a) => bridgeRead(a.selector))

  reg('bridge_eval', '在后台标签页执行 JavaScript 表达式并返回结果（用于登录填表、提取结构化内容）。',
    { expression: { type: 'string', required: true } },
    async (a) => bridgeEval(a.expression))

  reg('bridge_click', '点击后台标签页的元素（CSS 选择器）。',
    { selector: { type: 'string', required: true } },
    async (a) => bridgeClick(a.selector))

  reg('bridge_upload', '给后台标签页的文件输入框直接设置本地文件（CDP，不弹出系统文件选择窗口）。',
    {
      selector: { type: 'string', description: '可选：文件输入框 CSS 选择器，默认 input[type=file]。' },
      files: { type: 'array', items: { type: 'string' }, required: true, description: '本地文件绝对路径数组。' },
    },
    async (a) => bridgeUpload(a.selector, a.files))

  reg('bridge_close', '关闭当前后台标签页。', {},
    async () => bridgeClose())

  ctx.logger?.info('dsh-computer-use: 8 bridge tools registered')
}

export default { name, inject, Config, apply }
