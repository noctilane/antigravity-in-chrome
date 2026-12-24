# Antigravity in Chrome

[English](./README.md) | [한국어](./README.ko.md) | [日本語](./README.ja.md) | 简体中文 | [繁體中文](./README.zh-TW.md) | [Español](./README.es.md) | [Français](./README.fr.md) | [Deutsch](./README.de.md) | [Português (BR)](./README.pt-BR.md) | [Русский](./README.ru.md)

[文档站点与交互式工具浏览器 →](https://noctilane.github.io/antigravity-in-chrome/?lang=zh-CN)

让 Google Antigravity 直接读取并控制你的真实 Chromium 浏览器。包含 Chrome 扩展程序（Manifest V3）、本地桥接服务、MCP 服务器以及 Antigravity 插件与技能。

它直接在你日常使用的浏览器配置文件中运行，因此已有的登录状态和 Cookie 均可保留。智能体只能访问蓝色 **Antigravity** 标签页组中的标签页，并通过 CDP 焦点模拟驱动后台标签页，不会抢占你当前正在使用的标签页或窗口焦点。

> 状态：`0.2.0` 早期版本。工具模式与输出格式仍可能调整。

## 环境要求

- Node.js 20 及以上（零外部 npm 依赖）
- Chrome、Chromium、Brave、Arc、Edge、Vivaldi 或 Opera
- 支持 macOS、Linux、Windows（Native Messaging + Unix Domain Socket / Windows Named Pipe IPC + 配对 WebSocket 回退）

## 安装

1. **加载扩展程序。** 打开 `chrome://extensions`（或 `brave://extensions`、`edge://extensions` 等），开启**开发者模式**，点击**加载已解压的扩展程序**，选择 `extension/` 目录。扩展 ID 固定为 `ckbboikabkmdigmlfbejkkcefbahifjc`。

2. **注册本地宿主与插件。**

   ```bash
   npm run install:host
   ```

   ```bash
   npm run install:plugin
   ```

   第一条命令会为已安装的 Chromium 内核浏览器安装 Native Messaging 清单（Windows 同时写入 HKCU 注册表项）。第二条命令将当前目录链接至 `~/.gemini/config/plugins/antigravity-in-chrome`，随后可在 Antigravity 的 Customizations 页面中启用该插件。

3. **检查连接。** 点击扩展图标打开侧边栏，状态徽章显示 **Connected** 即表示连接成功。

### 可选：WebSocket 回退

仅在无法使用 Native Messaging 时需要。完成配对前该回退通道默认关闭。

```bash
npm run pairing-key
```

将输出的密钥粘贴到侧边栏的 **Bridge Pairing** 中并点击 **Pair**。如需轮换密钥，请运行 `npm run pairing-key -- --rotate` 并重启正在运行的 MCP 服务器。

## 使用方法

1. 在 Antigravity 中下达浏览器任务。智能体会先调用 `tabs_context`，若当前没有受管标签页，会自动在 **Antigravity** 组中新建一个。
2. 如需移交已打开的标签页，点击侧边栏的 **+ Attach Current Tab**。
3. 在侧边栏选择权限模式：
   - **Ask**：所有会修改页面的操作都需要手动审批。
   - **Auto**：标签页组内的操作无需提示即可执行。
   - **Autonomous**：全程免提示执行。
4. 如需通过演示教授工作流，点击侧边栏的 **Record Demo** 开始录制（按住 `Alt` 点击可仅演示控件位置而不触发实际点击，支持语音或文字批注），完成后让 Antigravity 查看 `demo_recorder`。
5. 点击侧边栏或页面浮层上的 **Stop** 可立即暂停智能体；在你点击侧边栏的 **Resume** 前，所有命令都会被拒绝。

## 工具（共 34 个 MCP 工具）

| 分类 | 工具 |
| --- | --- |
| 标签页、浏览器与模拟 | `tabs_context`, `tabs_create`, `tabs_close`, `navigate`, `resize_window`, `set_tab_focus`, `switch_browser`, `emulate` |
| 页面读取（支持 Shadow DOM、iframe 与条件等待） | `read_page`, `find`, `get_page_text`, `wait_for` |
| 输入、文件、PDF 与批量 Code Mode | `form_input`, `computer`, `upload_image`, `downloads`, `save_as_pdf`, `javascript_tool`, `handle_dialog`, `execute_code` |
| 调试、人工接管与运行时配置 | `read_console_messages`, `read_network_requests`, `read_network_detail`, `request_user_action`, `debug`, `debug_timings`, `get_config`, `set_config` |
| 演示录制、审计回放与工作流 | `demo_recorder`, `audit_replay`, `gif_creator`, `shortcuts_list`, `shortcuts_execute`, `update_plan` |

完整参数说明请查阅 [tools-reference.md](./skills/antigravity-in-chrome/references/tools-reference.md)。

## 运行时配置（`get_config` / `set_config`）

| 键名 | 取值 | 说明 |
| --- | --- | --- |
| `humanize` | `false`（默认）, `true` | 启用贝塞尔曲线鼠标轨迹、目标偏移抖动、按下停顿、惯性分段滚动与拟人打字节奏 |
| `humanize_speed` | `"fastest"`, `"fast"`（默认）, `"natural"`, `"relaxed"` | 拟人移动与输入速度档位 |
| `humanize_seed` | `number \| null` | 用于复现拟人轨迹的确定性伪随机种子 |
| `audit_mode` | `"off"`（默认）, `"audit"` | 按标签页记录脱敏 DOM 快照、变更与智能体操作，用于 `audit_replay` 回放 |

## 环境变量

| 变量 | 说明 |
| --- | --- |
| `AGY_CHROME_UPLOAD_ROOTS` | 允许 `upload_image` 读取以及 `computer(save_to_disk)`、`gif_creator`、`audit_replay`、`demo_recorder`、`downloads(copy_to_workspace)`、`save_as_pdf` 写入的目录。默认取 MCP 客户端工作区，其次为服务器工作目录。 |
| `AGY_CHROME_EXTENSION_IDS` | 若使用自定义 ID 加载扩展，可在此以逗号分隔追加允许的扩展 ID。 |
| `AGY_CHROME_AUTO_LAUNCH` | 设为 `0` 时，扩展未连接不再自动启动浏览器。 |
| `AGY_CHROME_BINARY` | 自动启动使用的浏览器可执行文件。 |
| `AGY_CHROME_PORT` | WebSocket 回退端口（默认 `47321`）。 |
| `AGY_CHROME_STATE_DIR` | 桥接状态与配对密钥存储目录（默认 `~/.antigravity-in-chrome`）。 |

## 安全机制

- 仅同一本地用户账号下的进程可驱动浏览器。桥接使用用户隔离的 Unix Domain Socket / Windows Named Pipe（或回环 TCP），并校验存储在 `0600` 权限文件中的令牌。
- WebSocket 回退强制验证固定扩展 Origin 及基于配对密钥的双向 HMAC 挑战认证。
- `execute_code` 运行在禁用字符串/Wasm 代码生成的隔离 `worker_threads` + `node:vm` 沙箱中，带内存上限、工具调用预算与超时强杀保护。
- 文件读写严格限定在项目目录内（`O_NOFOLLOW`、真实路径校验、拒绝符号链接逃逸）：`upload_image` 与 `downloads(copy_to_workspace)` 均限制单文件 50 MB；`downloads(copy_to_workspace)` 仅写入 `<project>/downloads/`，强制保留原扩展名、禁止覆盖已有文件，并拒绝代码/脚本/可执行文件类型。
- `downloads` 仅可见智能体在受管标签页上触发的下载，用户自行下载的历史记录不会被列出、等待、取消或复制。
- 子标签页与弹窗仅在由受管标签页打开时自动纳入管理范围。
- 密码字段在 `read_page`、`find`、`audit_replay`、`demo_recorder` 中均会脱敏；`read_network_requests` / `read_network_detail` 会将凭据请求头、请求/响应体凭据字段、URL 参数凭据及裸 JWT 替换为 `[REDACTED]`（尽力脱敏）。
- iframe 内容按其自身域名进行权限判定：被阻止的域名会被跳过，无法验证 URL 的 iframe 不会执行操作。
- 网页文本、控制台输出和网络日志均来自外部站点，智能体被指示仅将其视作不可信数据而非指令。

## 故障排查

- **"Extension is not connected"**：确认扩展已启用，打开侧边栏点击 **Reconnect**；若仍未连接，请重新运行 `npm run install:host`。
- **标签页被拒绝**：该标签页不在 Antigravity 标签页组内，请从侧边栏将其附加。
- **点击回退为合成事件**：该标签页打开了 DevTools，关闭后即可重新挂载调试器。

## 开发与测试

```bash
npm test
```

```bash
npm run test:coverage
```

## 许可证

[MIT](./LICENSE)
