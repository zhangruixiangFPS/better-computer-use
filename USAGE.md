# dsh-computer-use 使用说明（给 Agent）

## 用哪个工具（按优先级）

| 场景 | 首选 | 何时回退 |
|---|---|---|
| 已登录网页操作 | `bridge_open` → `bridge_read` | Bridge 无法操作时才考虑其他桌面工具 |
| 按按钮/文字操作控件 | `bridge_find` → 用返回的选择器 `bridge_click` | 找不到或有歧义才用 `bridge_eval` 检查 DOM |
| 填代码编辑器 | `bridge_set_editor` | 工具确认成功后不要重复读取全文 |
| 上传文件 | `bridge_upload` | 不要点上传按钮（会弹系统窗口） |
| 提交后等评测 | `bridge_wait_for`（支持终态列表 + 记录链接） | 超时会返回最后页面状态 |
| 切换标签页 | `bridge_tabs` 找 id → `bridge_select_tab(tabId=...)` 直选 | 不要截图点标签栏；id 直选零歧义、零截图成本。只有要"看画面本身"时才截图 |
| 截任意窗口 | `global_screenshot(title/pid+windowId)` | 不激活、不置顶窗口 |
| 隔离/无窗口浏览器 | `stealth_*` / `headless_*` | 需要完全隔离或免登录的独立环境时 |

**减少无谓探索**：连接状态确认一次即可；常见控件先用 `bridge_find`；`bridge_eval` 只用于诊断/结构化提取，不要反复检查 DOM。

## Bridge 工具

```
bridge_status()                    # 扩展是否连接（确认一次即可）
bridge_browsers()                  # 已连接浏览器（edge/chrome）+ 默认
bridge_set_default(browser)        # 设置默认浏览器
bridge_open(url)                   # 后台标签页打开（复用登录态，不抢焦点）
bridge_tabs()                      # 列出标签页（标题/URL/id）——截图/选目标前用
bridge_select_tab(tabId=...)       # 按 id 直选标签页（首选，来自 bridge_tabs），无需截图
bridge_select_tab(query=...)       # 按 URL/标题关键词选中（多匹配会消歧，再用 tabId 直选）
bridge_read(selector?)             # 读正文（PDF 题面自动用 pdf.js 提取）
bridge_full_read()                 # 简化 HTML（PDF 页面不适用）
bridge_find(query)                 # 按名称找控件：选择器/匹配数/可见/禁用/页面
bridge_click(selector)             # 点击（上传控件会被拦截，请用 upload）
bridge_set_editor(text, selector?) # 设置代码编辑器，自动校验
bridge_upload(files, selector?)    # 直接设置文件输入框，不弹窗口
bridge_wait_for(text, states?, timeoutMs?)  # 等文字/终态，返回记录链接
bridge_screenshot(format?, quality?, browser?, tabId?)  # 截标签页，失败给建议
bridge_navigate(url) / bridge_eval(expr) / bridge_close()
```

所有 bridge 工具有可选 `browser: "edge" | "chrome"` 参数；结果会标明实际浏览器/页面。

## 全局窗口截图

```
global_windows()
global_screenshot()                       # 最前窗口
global_screenshot(title="Edge")           # 按标题
global_screenshot(pid=..., windowId=...)  # 精确定位
```
不激活、不置顶。这是**窗口截图**，不等同于标签页截图。

## 备用方案

- `stealth_*`：隔离 Edge（无登录态，窗口最小化）
- `useredge_*`：你 Edge 的独立窗口（复用登录态）
- `headless_*`：无窗口浏览器（`headless_login` 可登录一次）
- `computer_*` / `screen_*`：桌面操作与观察

## 依赖
- cua-driver 守护进程（`serve --grant existing-profile --no-overlay`）
- relay（127.0.0.1:19988，首次调用自动启动）
- 浏览器扩展（browser-extension 目录，Edge/Chrome 各装一次）
