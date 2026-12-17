/**
 * dsh-computer-use —— Computer Use 插件：给 harness-desktop 增加"虚拟鼠标真人操作"。
 *
 * 工具集（Hermes 风格，模型友好）：
 *   screen_observe          看屏幕：AX 编号树 + 坐标 / 原生直读 / 视觉观察者
 *   screen_zoom             区域截图直读（≤500px JPEG，细节放大看）
 *   computer_click          点击（element 编号 或 x/y 坐标）
 *   computer_double_click   双击
 *   computer_right_click    右键
 *   computer_type           文本输入
 *   computer_key            按键 / 快捷键
 *   computer_scroll         滚动
 *   computer_drag           拖拽
 *   computer_wait           等待 / 轮询间隔
 *   app_list                列出应用
 *   app_launch              启动应用
 *
 * 视觉能力（原生接入）：
 *   - mode="native"：截图经 attachments 持久化后以图片块返回，主对话模型
 *     （如 deepseek-v4-flash-vision-exp）直接看图 —— 零外部 API、零额外 key。
 *   - mode="vision"：DeepSeek 视觉观察者（ctx.llm）结构化描述截图（免 ZHIPU key），
 *     不可用时回退 GLM 免费模型。
 *   - ax：零成本 AX 树；AX 树为空时自动降级 native → vision → ax。
 *
 * 安全设计（P1 已内建，P3 深化）：
 *   - 观察快照 TTL：过期后拒绝动作，必须重新观察（element_token 引擎侧双重校验）
 *   - 动作一律要求先 screen_observe（无快照直接拒绝，杜绝盲操作）
 */
import z from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'

import { screenObserve, screenZoom } from './lib/observe.js'
import { stealthNavigate, stealthType, stealthClick, stealthRead, stealthClose } from './lib/stealth.js'
import { useredgeOpen, useredgeRead, useredgeClose, useredgeRestore } from './lib/useredge.js'
import { headlessNavigate, headlessRead, headlessEval, headlessClose, headlessLogin, headlessLoginDone } from './lib/headless.js'
import { bridgeStatus, bridgeBrowsers, bridgeSetDefault, bridgeOpen, bridgeNavigate, bridgeRead, bridgeFullRead, bridgeEval, bridgeClick, bridgeUpload, bridgeScreenshot, bridgeSetEditor, bridgeFind, bridgeWaitFor, bridgeTabs, bridgeSelectTab, bridgeClose } from './lib/bridge.js'
import {
  click, doubleClick, rightClick, typeText, copyFromFile, key, scroll, drag, wait, listApps, launchApp,
} from './lib/actions.js'
import { guard } from './lib/guard.js'
import { globalWindows, globalScreenshot } from './lib/globalshot.js'
import { cuaCall, CUA_SESSION } from './lib/cua.js'

export const name = 'dsh-computer-use'

export const inject = ['tools', 'approval']

/** 插件配置。 */
export const Config = z.object({
  /** 观察快照的有效期（毫秒）。 */
  ttlMs: z.number().default(30000),
  /** screen_observe 最多返回多少编号元素。 */
  maxElements: z.number().default(500),
  /** 区域限制：允许操作的应用名白名单（空 = 不限制）。 */
  allowedApps: z.array(z.string()).default([]),
  /** 虚拟光标主题 id（空 = 不设置，用引擎默认）。 */
  cursorTheme: z.string().default('com.dsh.computeruse.rainbow'),
  /** 原生直读截图策略：auto（PNG 超限额时自动降级 zoom JPEG）/ full（始终原图 PNG）/ compact（始终 ≤500px JPEG）。 */
  nativeImage: z.union(['auto', 'full', 'compact']).default('auto'),
  /** Mode D 观察者 provider 路由。 */
  visionProvider: z.string().default('deepseek-official'),
  /** Mode D 观察者模型（需声明 image 输入）。 */
  visionModel: z.string().default('deepseek-v4-flash-vision-exp'),
  /** 仅后台操作：默认 true，任何动作都不抢占前台焦点；需要前置时逐次传 foreground:true。 */
  backgroundOnly: z.boolean().default(true),
})

/** 统一输出 schema：ok + result 文本。 */
const OUT = (extra = {}) => ({
  schema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      ok: { type: 'boolean', required: true },
      result: { type: 'string', required: true },
      ...extra,
    },
  },
  render: (_args, value) => [{ type: 'text', text: value.result }],
})

/** 图片块输出 schema 段（native 直读工具共用）。 */
const IMAGE_FIELD = {
  image: {
    type: 'object',
    additionalProperties: false,
    properties: {
      attachmentId: { type: 'string', required: true },
      mediaType: { type: 'string', enum: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'], required: true },
      bytes: { type: 'integer', required: true },
      width: { oneOf: [{ type: 'integer' }, { type: 'null' }] },
      height: { oneOf: [{ type: 'integer' }, { type: 'null' }] },
      name: { type: 'string' },
    },
  },
}

/** render：值含 image 时追加图片块（主模型原生直读）。 */
export function renderWithImage(_args, value) {
  if (!value.image) return [{ type: 'text', text: value.result }]
  const a = value.image
  // Emit the same envelope DSH's built-in read_image uses, so the Web UI can
  // recognize the adjacent image block and render it as a gallery.
  const envelope = '<path>' + String(a.name || 'screenshot') + '</path> <type>image</type> <content> ' + a.mediaType + ' image, ' + (a.width || '?') + 'x' + (a.height || '?') + ' px, ' + a.bytes + ' bytes </content>'
  return [
    { type: 'text', text: envelope },
    { type: 'image', attachment: {
        attachmentId: a.attachmentId, mediaType: a.mediaType, bytes: a.bytes,
        width: a.width, height: a.height,
        ...a.name === undefined ? {} : { name: a.name },
      } },
  ]
}

/** 统一的坐标/编号参数块（坐标 = 窗口本地截图像素）。 */
const FOREGROUND_PARAM = {
  foreground: {
    type: 'boolean',
    description: '可选：仅本次操作允许短暂前置窗口（默认 false 全程后台不抢焦点）。仅在驱动报告后台不可达时需要。',
  },
}

const TARGET_PARAMS = {
  element: {
    type: 'integer',
    description: 'screen_observe 输出的元素编号（如 5）。与 x/y 二选一，优先。',
  },
  x: {
    type: 'integer',
    description: '窗口本地截图像素 x（screen_observe 的截图坐标系，模型所见即所点）。与 element 二选一。',
  },
  y: {
    type: 'integer',
    description: '窗口本地截图像素 y。',
  },
}

export function apply(ctx, config) {
  const cfg = {
    ttlMs: config.ttlMs,
    maxElements: config.maxElements,
    allowedApps: Array.isArray(config.allowedApps) ? config.allowedApps : [],
    cursorTheme: config.cursorTheme,
    nativeImage: config.nativeImage || 'auto',
    visionProvider: config.visionProvider || 'deepseek-official',
    visionModel: config.visionModel || 'deepseek-v4-flash-vision-exp',
    backgroundOnly: config.backgroundOnly !== false,
  }

  // 初始化虚拟光标：声明统一会话 + 应用主题（异步，不阻塞插件加载）
  cuaCall('start_session', { session: CUA_SESSION }).catch(() => undefined)
  if (cfg.cursorTheme) {
    cuaCall('set_agent_cursor_theme', { session: CUA_SESSION, theme_id: cfg.cursorTheme })
      .catch(() => undefined)
  }

  /** 统一包装：先过安全护栏，再执行实现（exec 透传给需要 route 的实现）。 */
  const wrap = (toolName, impl) => async (args, exec) => {
    try {
      const g = await guard(ctx, cfg, toolName, args, exec)
      if (!g.ok) return { ok: false, result: `✗ ${g.reason}` }
      return await impl(args, cfg, exec)
    } catch (err) {
      return { ok: false, result: `✗ ${err.message}` }
    }
  }

  ctx.tools.register(defineTool({
    name: 'screen_observe',
    description:
      '观察屏幕：对目标窗口生成"编号 + 控件 + 坐标"的界面树（AX 语义，零视觉 token 成本）。' +
      '操作电脑前必须先调用本工具取得快照；之后用 computer_click(element=[编号]) 或 computer_click(x=,y=) 操作（坐标为窗口本地截图像素）。' +
      'mode 选择：ax（默认，零成本树）/ vision（DeepSeek 视觉观察者结构化描述，免 ZHIPU key）/ native（截图直读，当前对话模型直接看图，需模型支持图片输入）。' +
      'AX 树无法解析（游戏/Canvas/Electron）时自动降级：native（若当前模型支持图片）→ vision → ax。' +
      '快照默认 30 秒过期，过期后需重新观察。',
    parameters: {
      window: {
        type: 'string',
        description: '可选：目标窗口，传应用名、进程 PID、窗口 ID 或标题子串（如 "访达"）。优先使用准确的应用名。缺省选最前窗口。',
      },
      mode: {
        type: 'string',
        enum: ['ax', 'vision', 'native'],
        description: 'ax（默认）= 零成本的界面树；vision = 视觉观察者描述；native = 截图直读（模型直接看图）。',
      },
      query: {
        type: 'string',
        description: '可选：按控件标签过滤界面树（如 "提交"）。',
      },
      maxElements: {
        type: 'integer',
        description: '可选：最多返回多少个编号元素（防上下文爆炸）。',
      },
    },
    output: { ...OUT({
      window: { type: 'object', additionalProperties: false, properties: {
        pid: { type: 'integer' }, windowId: { type: 'integer' },
        app: { type: 'string' }, title: { type: 'string' },
      } },
      elementCount: { type: 'integer' },
      mode: { type: 'string' },
      elements: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            index: { type: 'integer' }, role: { type: 'string' },
            label: { type: 'string' },
            x: { oneOf: [{ type: 'integer' }, { type: 'null' }] },
            y: { oneOf: [{ type: 'integer' }, { type: 'null' }] },
          },
        },
      },
      screenshotFile: { oneOf: [{ type: 'string' }, { type: 'null' }] },
      ...IMAGE_FIELD,
    }), render: renderWithImage },
    execute: wrap('screen_observe', (args, cfg2, exec) => screenObserve(ctx, args, cfg2, exec)),
  }))

  ctx.tools.register(defineTool({
    name: 'screen_zoom',
    description:
      '区域截图直读：裁剪窗口某块区域（截图像素坐标）为 ≤500px JPEG 并以图片返回，当前对话模型直接看图。' +
      '用于"放大某块区域细看"（小字、图标、图表），图片 token 远小于整窗截图。' +
      '坐标范围可用 screen_observe 的结果里的窗口截图尺寸（截图像素）估算；返回的图片即所见区域，' +
      '之后 computer_click(x=,y=) 的坐标仍指整窗截图像素 —— 若需要点击 zoom 图内坐标，请先看参照。',
    parameters: {
      pid: { type: 'integer', description: '可选：目标窗口所属进程 pid（screen_observe 输出）；缺省按 window_id 解析。' },
      window_id: { type: 'integer', required: true, description: '目标窗口 id（screen_observe 或 app_list 输出）。' },
      x1: { type: 'integer', description: '可选：区域左边界（整窗截图像素），默认 0。' },
      y1: { type: 'integer', description: '可选：区域上边界，默认 0。' },
      x2: { type: 'integer', description: '可选：区域右边界，默认窗口截图宽。' },
      y2: { type: 'integer', description: '可选：区域下边界，默认窗口截图高。' },
    },
    output: { ...OUT(IMAGE_FIELD), render: renderWithImage },
    execute: wrap('screen_zoom', (args, cfg2, exec) => screenZoom(ctx, args, cfg2, exec)),
  }))

  ctx.tools.register(defineTool({
    name: 'computer_click',
    description: '点击：传 element 编号或 x/y 坐标（截图像素）。',
    parameters: { ...TARGET_PARAMS, ...FOREGROUND_PARAM, count: { type: 'integer', description: '可选：点击次数，默认 1。' } },
    output: OUT(),
    execute: wrap('computer_click', (args, cfg2, exec) => click(args, cfg2, { foreground: args.foreground === true, backgroundOnly: cfg2.backgroundOnly, agent: exec?.agent, signal: exec?.signal })),
  }))

  ctx.tools.register(defineTool({
    name: 'computer_double_click',
    description: '双击：element 编号或 x/y。',
    parameters: { ...TARGET_PARAMS, ...FOREGROUND_PARAM },
    output: OUT(),
    execute: wrap('computer_double_click', (args, cfg2, exec) => doubleClick(args, cfg2, { foreground: args.foreground === true, backgroundOnly: cfg2.backgroundOnly, agent: exec?.agent, signal: exec?.signal })),
  }))

  ctx.tools.register(defineTool({
    name: 'computer_right_click',
    description: '右键：element 编号或 x/y。',
    parameters: { ...TARGET_PARAMS, ...FOREGROUND_PARAM },
    output: OUT(),
    execute: wrap('computer_right_click', (args, cfg2, exec) => rightClick(args, cfg2, { foreground: args.foreground === true, backgroundOnly: cfg2.backgroundOnly, agent: exec?.agent, signal: exec?.signal })),
  }))

  ctx.tools.register(defineTool({
    name: 'computer_type',
    description: '输入文本到焦点或指定元素。密码框禁用。',
    parameters: {
      text: { type: 'string', required: true, description: '要输入的文本。' },
      element: TARGET_PARAMS.element,
      ...FOREGROUND_PARAM,
    },
    output: OUT(),
    execute: wrap('computer_type', (args, cfg2, exec) => typeText(args, cfg2, {
      approval: ctx.approval,
      agent: exec?.agent,
      signal: exec?.signal,
      foreground: args.foreground === true,
      backgroundOnly: cfg2.backgroundOnly,
    })),
  }))

  ctx.tools.register(defineTool({
    name: 'copy_from_file',
    description:
      '直接将本地文本文件的内容粘贴到所选位置（与 computer_type 相同的输入管线）。' +
      '先读取 path 指定的文件，再把内容输入到 element 对应的元素或当前焦点。' +
      '必须先 screen_observe 建立快照；密码框与危险目标受同一安全护栏约束。' +
      '二进制文件（含 NUL 字节）会被拒绝；可用 maxBytes 限制粘贴长度。',
    parameters: {
      path: {
        type: 'string',
        required: true,
        description: '本地文本文件路径。支持绝对路径、~ 开头（用户主目录）或相对当前工作目录的路径。',
      },
      element: {
        type: 'integer',
        description: '可选：screen_observe 输出的元素编号；不传则输入到当前焦点。',
      },
      maxBytes: {
        type: 'integer',
        description: '可选：最多粘贴的 UTF-8 字节数，超出部分截断；不传则不限制。',
      },
      ...FOREGROUND_PARAM,
    },
    output: OUT({
      file: { type: 'string' },
      bytes: { type: 'integer' },
      truncated: { type: 'boolean' },
    }),
    execute: wrap('copy_from_file', (args, cfg2, exec) => copyFromFile(args, cfg2, {
      approval: ctx.approval,
      agent: exec?.agent,
      signal: exec?.signal,
      foreground: args.foreground === true,
      backgroundOnly: cfg2.backgroundOnly,
    })),
  }))

  ctx.tools.register(defineTool({
    name: 'computer_key',
    description: '按键/快捷键，如 return、ctrl+c。',
    parameters: {
      key: { type: 'string', required: true, description: '按键名或组合（示例: return / cmd+c / shift+tab / cmd+shift+p）。' },
      ...FOREGROUND_PARAM,
    },
    output: OUT(),
    execute: wrap('computer_key', (args, cfg2, exec) => key(args, cfg2, {
      approval: ctx.approval,
      agent: exec?.agent,
      signal: exec?.signal,
      foreground: args.foreground === true,
      backgroundOnly: cfg2.backgroundOnly,
    })),
  }))

  ctx.tools.register(defineTool({
    name: 'computer_scroll',
    description: '滚动：up/down/left/right。',
    parameters: {
      direction: { type: 'string', enum: ['up', 'down', 'left', 'right'], description: '滚动方向，默认 down。' },
      amount: { type: 'integer', description: '可选：滚动格数，默认 3。' },
      element: TARGET_PARAMS.element,
      ...FOREGROUND_PARAM,
    },
    output: OUT(),
    execute: wrap('computer_scroll', (args, cfg2, exec) => scroll(args, cfg2, { foreground: args.foreground === true, backgroundOnly: cfg2.backgroundOnly, agent: exec?.agent, signal: exec?.signal })),
  }))

  ctx.tools.register(defineTool({
    name: 'computer_drag',
    description: '拖拽：窗口本地截图坐标。',
    parameters: {
      from_x: { type: 'integer', required: true, description: '起点 x（截图像素）。' },
      from_y: { type: 'integer', required: true, description: '起点 y。' },
      to_x: { type: 'integer', required: true, description: '终点 x。' },
      to_y: { type: 'integer', required: true, description: '终点 y。' },
      duration_ms: { type: 'integer', description: '可选：拖拽耗时毫秒，默认 500。' },
      ...FOREGROUND_PARAM,
    },
    output: OUT(),
    execute: wrap('computer_drag', (args, cfg2, exec) => drag(args, cfg2, { foreground: args.foreground === true, backgroundOnly: cfg2.backgroundOnly, agent: exec?.agent, signal: exec?.signal })),
  }))

  ctx.tools.register(defineTool({
    name: 'computer_wait',
    description: '等待毫秒。',
    parameters: {
      ms: { type: 'integer', required: true, description: '等待毫秒数（1-60000）。' },
    },
    output: OUT(),
    execute: wrap('computer_wait', (args) => wait(args)),
  }))

  ctx.tools.register(defineTool({
    name: 'app_list',
    description: '列出运行中的应用。',
    parameters: {},
    output: OUT({ apps: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          name: { type: 'string' }, pid: { type: 'integer' }, active: { type: 'boolean' },
        },
      },
    } }),
    execute: wrap('app_list', () => listApps()),
  }))

  ctx.tools.register(defineTool({
    name: 'app_launch',
    description: '启动应用（后台，可选前置）。',
    parameters: {
      name: {
        type: 'string',
        description: '应用显示名（如 "备忘录"）。与 bundle_id 二选一。',
      },
      bundle_id: {
        type: 'string',
        description: '应用 bundle id（如 com.apple.Notes）。优先于 name。',
      },
      bring_to_front: {
        type: 'boolean',
        description: '可选：启动后是否前置到前台（默认 false，后台启动）。',
      },
      creates_new_instance: {
        type: 'boolean',
        description: '可选：强制启动新实例（open -n），用于并发多会话隔离。',
      },
    },
    output: OUT({ pid: { oneOf: [{ type: 'integer' }, { type: 'null' }] } }),
    execute: wrap('app_launch', (args) => launchApp(args)),
  }))

  // ---- 隐形浏览器工具（独立 Edge，Z 序底层，不抢焦点，CDP 通道）----
  ctx.tools.register(defineTool({
    name: 'stealth_navigate',
    description: '隔离 Edge 无痕打开 URL（窗口最小化，不抢焦点；无登录态）。',
    parameters: { url: { type: 'string', required: true, description: '目标 URL（http/https）。' }, browser: { type: 'string', description: '可选：edge 或 chrome；不传用默认浏览器。' } },
    output: OUT(),
    execute: wrap('stealth_navigate', async (args) => stealthNavigate(args.url)),
  }))
  ctx.tools.register(defineTool({
    name: 'stealth_type',
    description: '隔离浏览器输入文本（URL 直接导航）。',
    parameters: { text: { type: 'string', required: true }, query: { type: 'string', description: '可选：目标输入框语义关键词。' } },
    output: OUT(),
    execute: wrap('stealth_type', async (args) => stealthType(args.text, args.query)),
  }))
  ctx.tools.register(defineTool({
    name: 'stealth_click',
    description: '隔离浏览器点击页面元素。',
    parameters: { query: { type: 'string', description: '可选：目标元素语义关键词。' } },
    output: OUT(),
    execute: wrap('stealth_click', async (args) => stealthClick(args.query)),
  }))
  ctx.tools.register(defineTool({
    name: 'stealth_read',
    description: '读取隔离浏览器页面文本。',
    parameters: { query: { type: 'string', description: '可选：只返回匹配内容。' } },
    output: OUT(),
    execute: wrap('stealth_read', async (args) => stealthRead(args.query)),
  }))
  ctx.tools.register(defineTool({
    name: 'stealth_close',
    description: '关闭隔离浏览器。',
    parameters: {},
    output: OUT(),
    execute: wrap('stealth_close', async () => stealthClose()),
  }))

  // ---- 用户 Edge 工具（复用登录态，新标签页，最小干扰）----
  ctx.tools.register(defineTool({
    name: 'useredge_open',
    description: '你自己的 Edge 开独立窗口打开 URL（复用登录态；仅该窗口最小化）。',
    parameters: { url: { type: 'string', required: true, description: '目标 URL（http/https）。' } },
    output: OUT(),
    execute: wrap('useredge_open', async (args) => useredgeOpen(args.url)),
  }))
  ctx.tools.register(defineTool({
    name: 'useredge_read',
    description: '后台读取该独立窗口的页面内容。',
    parameters: { query: { type: 'string', description: '可选：只返回包含该关键词的行。' } },
    output: OUT(),
    execute: wrap('useredge_read', async (args) => useredgeRead(args.query)),
  }))
  ctx.tools.register(defineTool({
    name: 'useredge_close',
    description: '恢复窗口并清除记录。',
    parameters: {},
    output: OUT(),
    execute: wrap('useredge_close', async () => useredgeClose()),
  }))

  ctx.tools.register(defineTool({
    name: 'useredge_restore',
    description: '恢复独立窗口。',
    parameters: {},
    output: OUT(),
    execute: wrap('useredge_restore', async () => useredgeRestore()),
  }))

  // ---- 无窗口浏览器工具（headless，零窗口零干扰，登录态持久化）----
  ctx.tools.register(defineTool({
    name: 'headless_navigate',
    description: '无窗口浏览器打开 URL（零窗口零干扰；无登录态）。',
    parameters: { url: { type: 'string', required: true, description: '目标 URL（http/https）。' } },
    output: OUT(),
    execute: wrap('headless_navigate', async (args) => headlessNavigate(args.url)),
  }))
  ctx.tools.register(defineTool({
    name: 'headless_read',
    description: '读取无窗口浏览器页面文本。',
    parameters: { selector: { type: 'string', description: '可选：CSS 选择器，只返回该元素的文本。' } },
    output: OUT(),
    execute: wrap('headless_read', async (args) => headlessRead(args.selector)),
  }))
  ctx.tools.register(defineTool({
    name: 'headless_eval',
    description: '在无窗口浏览器执行 JS。',
    parameters: { expression: { type: 'string', required: true, description: 'JavaScript 表达式。' } },
    output: OUT(),
    execute: wrap('headless_eval', async (args) => headlessEval(args.expression)),
  }))
  ctx.tools.register(defineTool({
    name: 'headless_close',
    description: '关闭无窗口浏览器。',
    parameters: {},
    output: OUT(),
    execute: wrap('headless_close', async () => headlessClose()),
  }))

  ctx.tools.register(defineTool({
    name: 'headless_login',
    description: '一次性登录：开可见窗口让你手动登录，登录态保存到隔离 profile。',
    parameters: { url: { type: 'string', description: '可选：登录页 URL，默认洛谷登录页。' } },
    output: OUT(),
    execute: wrap('headless_login', async (args) => headlessLogin(args.url)),
  }))
  ctx.tools.register(defineTool({
    name: 'headless_login_done',
    description: '登录完成后调用，关闭登录窗口。',
    parameters: {},
    output: OUT(),
    execute: wrap('headless_login_done', async () => headlessLoginDone()),
  }))
  // ---- 浏览器扩展桥接工具（opencode 风格：后台标签页、复用你的登录态、不抢焦点）----
  ctx.tools.register(defineTool({
    name: 'bridge_browsers',
    description: '列出当前已连接的浏览器（edge/chrome）和默认浏览器。',
    parameters: {}, output: OUT(),
    execute: wrap('bridge_browsers', async () => bridgeBrowsers()),
  }))
  ctx.tools.register(defineTool({
    name: 'bridge_set_default',
    description: '设置默认浏览器（edge 或 chrome）。之后所有 bridge 工具默认使用它。',
    parameters: { browser: { type: 'string', required: true, enum: ['edge','chrome'], description: '默认浏览器。' } }, output: OUT(),
    execute: wrap('bridge_set_default', async (a) => bridgeSetDefault(a.browser)),
  }))
  ctx.tools.register(defineTool({
    name: 'bridge_tabs',
    description: '列出当前浏览器的所有标签页（标题、URL、id、是否激活）。要截图或操作特定标签页时先用这个找到 id。',
    parameters: { browser: { type: 'string', description: '可选：edge 或 chrome。' } }, output: OUT(),
    execute: wrap('bridge_tabs', async (a) => bridgeTabs(a.browser)),
  }))
  ctx.tools.register(defineTool({
    name: 'bridge_select_tab',
    description:
      '选中一个后台标签页作为当前操作目标（后续 bridge_read/click/eval/screenshot 都作用于它）。' +
      '首选传 tabId（bridge_tabs 输出的 id），零歧义、无需截图；也可传 query 按 URL/标题关键词匹配，多个匹配时返回列表让你消歧。' +
      '注意：bridge 的所有操作都针对已选中的后台标签页，不要在截图里点标签栏来切页。',
    parameters: {
      query: { type: 'string', description: '按 URL/标题关键词匹配（与 tabId 二选一，传了 tabId 则忽略）。' },
      tabId: { type: 'integer', description: '要选中的标签页 id（来自 bridge_tabs）。按 id 直选最快最准。' },
      browser: { type: 'string', description: '可选：edge 或 chrome。' },
    },
    output: OUT(),
    execute: wrap('bridge_select_tab', async (a) => bridgeSelectTab(a.query, a.browser, a.tabId)),
  }))
  ctx.tools.register(defineTool({
    name: 'bridge_status',
    description: '检查浏览器扩展是否连接。一次会话确认一次即可，后续调用正常时不必重复检查。',
    parameters: {}, output: OUT(),
    execute: wrap('bridge_status', async () => bridgeStatus()),
  }))
  ctx.tools.register(defineTool({
    name: 'bridge_open',
    description: '在浏览器后台标签页打开 URL（复用登录态，不抢焦点）。浏览器任务首选。',
    parameters: { url: { type: 'string', required: true, description: '目标 URL。' }, browser: { type: 'string', description: '可选：edge 或 chrome。' } }, output: OUT(),
    execute: wrap('bridge_open', async (args) => bridgeOpen(args.url, args.browser)),
  }))
  ctx.tools.register(defineTool({
    name: 'bridge_navigate',
    description: '后台标签页导航到 URL。',
    parameters: { url: { type: 'string', required: true }, browser: { type: 'string', description: '可选：edge 或 chrome。' } }, output: OUT(),
    execute: wrap('bridge_navigate', async (args) => bridgeNavigate(args.url, args.browser)),
  }))
  ctx.tools.register(defineTool({
    name: 'bridge_read',
    description: '读取当前后台标签页正文。PDF 题面（QOJ 等）自动用 pdf.js 提取。',
    parameters: { selector: { type: 'string' } }, output: OUT(),
    execute: wrap('bridge_read', async (args) => bridgeRead(args.selector, args.browser)),
  }))
  ctx.tools.register(defineTool({
    name: 'bridge_full_read',
    description: '读取简化正文 HTML（去脚本样式）。PDF 题面读不到，请用 bridge_read。',
    parameters: { browser: { type: 'string', description: '可选：edge 或 chrome。' } }, output: OUT(),
    execute: wrap('bridge_full_read', async (args) => bridgeFullRead(args.browser)),
  }))
  ctx.tools.register(defineTool({
    name: 'bridge_eval',
    description: '在后台标签页执行 JS。仅用于找不到控件、需要诊断状态或提取结构化内容，不要为常见控件反复检查 DOM。',
    parameters: { expression: { type: 'string', required: true }, browser: { type: 'string', description: '可选：edge 或 chrome。' } }, output: OUT(),
    execute: wrap('bridge_eval', async (args) => bridgeEval(args.expression, args.browser)),
  }))
  ctx.tools.register(defineTool({
    name: 'bridge_click',
    description: '点击后台标签页元素（CSS 选择器）。',
    parameters: { selector: { type: 'string', required: true }, browser: { type: 'string', description: '可选：edge 或 chrome。' } }, output: OUT(),
    execute: wrap('bridge_click', async (args) => bridgeClick(args.selector, args.browser)),
  }))
  ctx.tools.register(defineTool({
    name: 'bridge_close',
    description: '关闭当前后台标签页。',
    parameters: {}, output: OUT(),
    execute: wrap('bridge_close', async (a) => bridgeClose(a.browser)),
  }))
  ctx.tools.register(defineTool({
    name: 'bridge_upload',
    description: '给文件输入框直接设置本地文件（不弹系统窗口）。上传时【不要点上传按钮】，直接用这个；不传 selector 自动查找。',
    parameters: {
      selector: { type: 'string', description: '可选：文件输入框 CSS 选择器；不传则自动查找页面第一个文件输入框。' },
      files: { type: 'array', items: { type: 'string' }, required: true, description: '本地文件绝对路径数组。' },
      browser: { type: 'string', description: '可选：edge 或 chrome。' },
    },
    output: OUT(),
    execute: wrap('bridge_upload', async (args) => bridgeUpload(args.selector, args.files, args.browser)),
  }))
  // 截图：保存为附件并返回图片块（模型直接看图）
  ctx.tools.register(defineTool({
    name: 'bridge_screenshot',
    description: '截取指定后台标签页图（可传 tabId；不传用当前标签页）。后台截图：目标标签页保持未激活，不切换、不抢焦点（极少数情况下会临时激活再恢复，结果会标注）。失败会给出原因和回退建议；截整个窗口请用 global_screenshot。',
    parameters: {
      format: { type: 'string', enum: ['jpeg', 'png'], description: '可选：默认 jpeg。' },
      quality: { type: 'integer', description: '可选：jpeg 质量 1-100，默认 70。' },
      browser: { type: 'string', description: '可选：edge 或 chrome。' },
      tabId: { type: 'integer', description: '可选：目标标签页 id（bridge_tabs 可查）；不传用当前标签页。' },
    },
    output: { ...OUT({ ...IMAGE_FIELD }), render: renderWithImage, presentationMeta: (_a, v) => v.image ? { path: String(v.image.name || 'screenshot') } : {} },
    execute: wrap('bridge_screenshot', async (args) => {
      const shot = await bridgeScreenshot(args.format, args.quality, args.browser, args.tabId)
      if (!shot.ok) return { ok: false, result: shot.result }
      const attachments = ctx.get?.('attachments')
      if (!attachments) return { ok: false, result: '当前环境未挂载 attachments，无法返回图片。' }
      const data = Buffer.from(shot.data, 'base64')
      const ref = await attachments.saveImage({ data, mediaType: shot.mime, name: 'bridge-shot.' + (shot.mime === 'image/png' ? 'png' : 'jpg') })
      return { ok: true, result: '已截取后台标签页画面。', image: {
        attachmentId: ref.attachmentId, mediaType: ref.mediaType, bytes: ref.bytes,
        width: ref.width, height: ref.height, name: ref.name,
      } }
    }),
  }))
  // ---- 全局窗口工具 ----
  ctx.tools.register(defineTool({
    name: 'global_windows',
    description: '列出当前所有可见窗口（应用名、pid、窗口 id、标题），用于 global_screenshot 选择目标。',
    parameters: {}, output: OUT(),
    execute: wrap('global_windows', async () => globalWindows()),
  }))
  ctx.tools.register(defineTool({
    name: 'global_screenshot',
    description: '截取任意窗口截图（不激活、不抢焦点），以图片返回。可传 title/pid+windowId/windowIndex；默认截最前窗口。',
    parameters: {
      pid: { type: 'integer', description: '可选：目标窗口所属进程 pid。' },
      windowId: { type: 'integer', description: '可选：目标窗口 id。' },
      title: { type: 'string', description: '可选：按窗口标题/应用名关键词查找。' },
      windowIndex: { type: 'integer', description: '可选：global_windows 列表中的序号，默认 0（最前窗口）。' },
      maxDimension: { type: 'integer', description: '可选：截图长边像素上限，默认 1280。' },
    },
    output: { ...OUT({ ...IMAGE_FIELD }), render: renderWithImage, presentationMeta: (_a, v) => v.image ? { path: String(v.image.name || 'screenshot') } : {} },
    execute: wrap('global_screenshot', async (args) => {
      const shot = await globalScreenshot(args)
      if (!shot.ok) return { ok: false, result: shot.result }
      const attachments = ctx.get?.('attachments')
      if (!attachments) return { ok: false, result: '当前环境未挂载 attachments，无法返回图片。' }
      const data = Buffer.from(shot.data, 'base64')
      const ref = await attachments.saveImage({ data, mediaType: shot.mime, name: 'window-shot.' + (shot.mime === 'image/png' ? 'png' : 'jpg') })
      return { ok: true, result: '已截图窗口：' + String(shot.windowTitle || '').slice(0, 80), image: {
        attachmentId: ref.attachmentId, mediaType: ref.mediaType, bytes: ref.bytes,
        width: ref.width ?? shot.width, height: ref.height ?? shot.height, name: ref.name,
      } }
    }),
  }))
  ctx.tools.register(defineTool({
    name: 'bridge_set_editor',
    description: '设置代码编辑器内容（CodeMirror/Monaco/Ace/textarea），不用点击/剪贴板，写完自动校验。填代码时【首选】，不要用页面脚本模拟粘贴；已确认成功后不要重复读取全文。',
    parameters: {
      text: { type: 'string', required: true, description: '要写入的完整文本（代码）。' },
      selector: { type: 'string', description: '可选：编辑器 CSS 选择器，不传自动探测。' },
      browser: { type: 'string', description: '可选：edge 或 chrome。' },
    },
    output: OUT(),
    execute: wrap('bridge_set_editor', async (a) => bridgeSetEditor(a.text, { selector:a.selector, browser:a.browser })),
  }))
  ctx.tools.register(defineTool({
    name: 'bridge_find',
    description: '按名称/按钮文字找控件，返回选择器、匹配数量、可见/禁用状态、页面标题。按文字操作控件时【首选】这个，只有找不到或有歧义才用 bridge_eval 检查 DOM。',
    parameters: {
      query: { type: 'string', required: true, description: '控件名称关键词（支持中文）。' },
      browser: { type: 'string', description: '可选：edge 或 chrome。' },
    },
    output: OUT(),
    execute: wrap('bridge_find', async (a) => bridgeFind(a.query, { browser:a.browser })),
  }))
  ctx.tools.register(defineTool({
    name: 'bridge_wait_for',
    description: '等待页面出现指定文字或一组终态（如 Accepted/Wrong Answer/Compilation Error），返回最终状态和记录链接。提交后等评测用这个，超时也返回最后状态。',
    parameters: {
      text: { type: 'string', required: true, description: '要等待出现的文字。' },
      states: { type: 'array', items: { type: 'string' }, description: '可选：等待一组终态（如 Accepted/Wrong Answer），命中任一即返回。' },
      timeoutMs: { type: 'integer', description: '可选：超时毫秒，默认 60000。' },
      intervalMs: { type: 'integer', description: '可选：轮询间隔毫秒，默认 2000。' },
      browser: { type: 'string', description: '可选：edge 或 chrome。' },
    },
    output: OUT(),
    execute: wrap('bridge_wait_for', async (a) => bridgeWaitFor(a.states && a.states.length ? a.states : a.text, { timeoutMs:a.timeoutMs, intervalMs:a.intervalMs, browser:a.browser })),
  }))
  ctx.logger?.info('dsh-computer-use: 19 tools registered (12 base + 5 stealth + 4 headless incl login)')
}

export default { name, inject, Config, apply }
