# DSH Browser Bridge 扩展安装说明（一次性）

这个扩展让 agent 在你**自己的浏览器**里开**后台标签页**，复用你的登录态，不抢焦点、不显示操作过程。类似 opencode 的 Browse。

## 安装步骤（约 1 分钟）

1. 打开你的日常 Edge：`edge://extensions`
2. 打开左下角 **开发者模式**
3. 点 **加载解压缩的扩展**
4. 选择这个目录：
   `C:\Users\学生机\Documents\deepseek-harness\default-workspace\dsh-browser-ext\extension`
5. 扩展出现后确认已启用

（Chrome 同理：`chrome://extensions`）

## 验证

在 dsh 里调用 `bridge_status`，应返回"浏览器扩展已连接，可正常使用"。

## 用法

```
bridge_open("https://www.luogu.com.cn/discuss/1451100")   # 后台标签页打开
bridge_read()                                              # 读内容（用你的登录态）
bridge_eval("document.title")                              # 执行 JS
bridge_click("button.xxx")                                 # 点击
bridge_close()                                             # 关闭
```

relay 会在首次调用时自动启动（127.0.0.1:19988），后台标签页不会激活、不抢焦点。
