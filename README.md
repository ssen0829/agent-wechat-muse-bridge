# Agent WeChat × Muse 群聊桥接

需要 Node.js 22+、已登录的 Agent WeChat Hub，以及一个专供桥接使用的 Muse 网页会话。

```powershell
Copy-Item .env.example .env
npm ci
npx playwright install chromium
```

- `WECHAT_TOKEN` 使用 Hub 导出的 Bearer 令牌，需要 `read` 和 `send` 权限。桌面版可在设置中导出 CLI 密钥。
- `WECHAT_ACCOUNT` 填 `wx accounts list` 返回的账户 ID。`GROUP_WHITELIST` 填 `wx groups list` 返回的群 ID，多个群用英文逗号隔开。
- 在 Muse 网页创建专用会话，复制地址栏完整链接到 `MUSE_SESSION_URL`。首次使用 `HEADLESS=false` 执行 `npm start`，在弹出的 Chromium 窗口手动登录并打开这个会话。服务最多等待 10 分钟，检测到指定地址和输入框后再开始监听微信。
- Chromium 通过 `MUSE_USER_DATA_DIR` 保存登录状态，默认位于项目内的 `muse-user-data`。退出后可改为 `HEADLESS=true`，用原目录再次启动。登录过期时切回有头模式。运行期间请让该会话专供桥接使用。
- 桥接对比主对话区域的可见文本，排除提问和固定界面文案。新文本稳定达到 `MUSE_IDLE_MS` 毫秒且未检测到停止按钮时回传，默认 3000 毫秒。
- `MUSE_TIMEOUT_MS` 默认 45000，`QUEUE_LIMIT` 默认 32 条等待事件。所有白名单群共用一个 Muse 会话的上下文。队列按到达顺序处理，满时将新事件的 ID 记入日志并丢弃。
- `QUOTE_REPLIES` 默认开启。有原消息的 `serverId` 时会引用原消息，否则发普通文本。长回复按 UTF-8 大小分段。

桥接处理白名单内所有成员（包括当前登录账号）的文字和引用回复文字。正文去掉首尾空白后，必须以 `TRIGGER_PREFIX` 开头，默认是 `/muse`，例如 `/muse 1+1等于几`。桥接移除前缀后发送剩余正文，空指令会跳过。桥接自己的回复如果以触发前缀开头，会加上显示标记防止循环。

首次启动读取当前事件尾部，运行期间断线从内存游标重连。队列和游标随进程重启清空。Muse 单轮超时后继续处理队列。桥接跳过来源为 local_send 的事件。发送结果以 Hub 的 `accepted` 状态为准。

[Agent WeChat HTTP API](https://github.com/thisnick/agent-wechat) · [Muse 连接参考](https://github.com/wong2/muse-in-wechat)



## 通用机器人账号

家庭号继续用原来的 .env 和 npm start。通用号使用独立配置，两者可同时运行。

1. 在 Agent WeChat 中接入第二个账号，取得该账号 ID、微信 wxid 和有 read/send 权限的令牌。
2. 执行 Copy-Item .env.general.example .env.general，填入第二个账号的配置。GENERAL_GROUP_SESSIONS 是群 ID 到 Muse 专用会话链接的 JSON 映射，每个群填不同链接，并与家庭号的会话分开。
3. 运行 npm run start:general。第一次在某个群真正 @ 通用号时，会打开该群对应的浏览器标签页。保持 HEADLESS=false，必要时在该窗口登录并打开配置的会话链接。通用号的各群共用浏览器登录状态，各自复用对应的会话页面。

只处理已配置群的真实提及。群消息按账号和群保存最近 30 条在 group-memory，重启可读回。不同群的 Muse 页面独立，通用号目前串行处理。群记忆从启用后开始累积。

通用号也可以双击 Start-General-Tray.vbs 或运行 npm run start:general:tray 启动通用号托盘。托盘菜单可查看日志、重启或退出，日志目录为 tray-logs-general。家庭号与通用号使用独立托盘实例、日志和浏览器目录。

首次为通用号配置时，把 HEADLESS=false，创建 .env.general 后启动 Start-General-Tray.vbs。第一次有群消息触发时，通用号会打开对应 Muse 专用会话页。必要时在这个浏览器窗口登录 Muse，并确认群对应的会话可用。之后将 .env.general 中的 HEADLESS 改为 true，在通用号托盘菜单选择 Restart bridge，浏览器会隐藏运行。

目前没有创建 .env.general，因为第二个 Agent WeChat 账号的令牌、账号 ID、个人 wxid、群 ID 和 Muse 会话链接需要你自己的配置。填写 .env.general 后再启动通用号托盘。
