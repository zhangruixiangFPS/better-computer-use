# dsh-computer-use 使用说明（给 Agent 读）

这套工具让 Agent 操作你的浏览器和桌面。**核心是 bridge_* 系列**（opencode 风格：后台标签页 + 你的登录态 + 不抢焦点）。

## 一、浏览器任务（首选 bridge_*）

前置条件：你日常 Edge/Chrome 装了 DSH Browser Bridge 扩展，`bridge_status` 显示"扩展已连接"。

```
bridge_open(url)          # 后台标签页打开（复用登录态，不抢焦点、不显示过程）
bridge_read()             # 读正文：纯文本；若正文在 PDF iframe 会自动用 pdf.js 提取
bridge_full_read()        # 读简化后的正文 HTML（保留结构，适合文档；PDF 页面不适用）
bridge_eval(expression)   # 在页面执行 JS（登录填表、提取结构化内容）
bridge_click(selector)    # 点击元素（文件上传控件会被拦截，请用 bridge_upload）
bridge_upload(files=[...])# 上传文件：直接设置文件输入框，不弹系统窗口；不传 selector 自动找
bridge_screenshot()       # 截后台标签页图（不稳定！失败改用 global_screenshot）
bridge_navigate(url)      # 当前后台标签页导航
bridge_close()            # 关闭后台标签页
bridge_browsers()         # 列出已连接的浏览器（edge/chrome）
bridge_set_default(browser)  # 设置默认浏览器
```

所有 bridge 工具都可传 `browser: "edge" | "chrome"`，不传用默认。

### 已知限制（重要）
- **PDF 题面**：QOJ 等网站题面在 PDF iframe 里，`bridge_read` 会自动提取；`bridge_full_read` 读不到（它只读 DOM）。
- **bridge_screenshot 不稳定**：后台标签页可能没有渲染画面，常报 `image readback failed` 或超时。要截图看网页，用 `global_screenshot(title="Edge"/"Chrome")` 直接截窗口。
- **文件上传不要点按钮**：点上传按钮会弹系统文件窗口，工具会拦截。直接用 `bridge_upload`。

## 二、任意窗口截图（global_*）

```
global_windows()                          # 列出所有可见窗口（应用名/pid/id/标题）
global_screenshot()                       # 截最前窗口
global_screenshot(title="Edge")           # 按标题找窗口
global_screenshot(pid=..., windowId=...)  # 精确定位
```
不激活窗口、不抢焦点。最大值 `maxDimension` 默认 1280。

## 三、备用方案（一般不用，但保留）

- `stealth_*`：全新隔离 Edge（无登录态，窗口最小化）——需要完全隔离时用
- `useredge_*`：你的 Edge 独立窗口——需要可见窗口时用
- `headless_*`：真正无窗口浏览器（无登录态，可用 headless_login 登录一次）
- `computer_*`：桌面 AX/截图操作——需要操作非浏览器桌面应用时用
- `screen_*`：桌面观察/放大

## 四、依赖

- cua-driver 守护进程：`cua-driver serve --grant existing-profile --no-overlay`（开机自启已注册）
- relay：`dsh-browser-ext/relay/server.mjs`，首次调用自动启动（127.0.0.1:19988）
- 扩展：`browser-extension/` 目录，在 Edge/Chrome 扩展页"加载解压缩的扩展"
