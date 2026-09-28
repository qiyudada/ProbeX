# VS Code Extension

扩展位于 `app/vscode-extension/`，核心定位是把 CLI 的能力以更顺手的图形方式暴露出来。
它是可选集成层——CLI 和桌面端不依赖它。

> **布局尚未对齐。** CLI 与 MCP 已把运行时产物写到 `<project>/output/`，
> 扩展仍写在 `<dataDir>/logs`。两边同步之前，用扩展和用 CLI 产出的日志会落在不同目录。

## Commands

| Command Palette Entry | Description |
| --- | --- |
| `probeX: Open Webview Serial Terminal` | 打开 Webview 串口终端 |
| `probeX: List Ports` | 列出串口 |
| `probeX: Doctor Current Port` | 诊断当前串口 |
| `probeX: Send AT Command` | 发送 AT 命令 |
| `probeX: Send HEX Bytes` | 发送 HEX |
| `probeX: Send File (Firmware / FOTA)` | 上传文件/固件（raw / XMODEM / YMODEM / ZMODEM） |
| `probeX: Run Script` | 在 Webview 串口会话中运行脚本 |
| `probeX: Capture Logs` | 抓日志 |
| `probeX: Scan Log Failure Patterns` | 扫描失败模式 |
| `probeX: Pack Log Context` | 打包上下文 |
| `probeX: Observe` | 按 observe 规格跑断言 |
| `probeX: Export Webview Log` | 导出 Webview 当前日志 |
| `probeX: Export Log to AI Plugin` | 发送日志到 AI 插件工作流 |
| `probeX: AT Command Panel` | AT 快捷命令面板 |
| `probeX: SMS PDU Codec` | 短信 PDU 面板 |
| `probeX: Search Skill KB` | 搜索本地知识库 |
| `probeX: Open Quick Command File` | 打开快捷命令文件 |
| `probeX: Open Data Directory` | 打开数据目录 |
| `probeX: Open Logs Folder` | 打开日志目录 |
| `probeX: Edit Highlight Rules` | 编辑高亮规则 |
| `probeX: Open SSH Tool` | SSH 工具 |
| `probeX: Open Telnet Tool` | Telnet 工具 |
| `probeX: Open RDP Tool` | RDP 工具 |
| `probeX: Open FTP Tool` | FTP 工具 |
| `probeX: Open SFTP Tool` | SFTP 工具 |
| `probeX: Open Remote Tool` | 打开远程工具统一入口 |
| `probeX: Check Desktop App` | 检查桌面端状态 |
| `probeX: Export Config (Backup)` | 导出配置备份 |
| `probeX: Import Config` | 导入配置 |
| `probeX: Send Selection to Desktop App` | 把选中内容发给桌面端 |
| `probeX: Send Current File to Desktop App` | 把当前文件发给桌面端 |
| `probeX: Send Workspace Context to Desktop App` | 把工作区上下文发给桌面端 |

## Webview Terminal Capabilities

- 基于 `xterm.js`
- 支持中文 IME 输入
- 支持 `Tab` 补全、`Ctrl+C` 中断、`Backspace`、ANSI 全屏程序
- 支持最近串口、快捷 AT 按钮、脚本发送、日志导出
- 通过 `probex.webviewHighlightRules` 自定义关键词高亮

## Settings

| Key | Default | Description |
| --- | --- | --- |
| `probex.projectRoot` | `""` | 项目根目录，用于定位 `.probeX/`，空字符串表示自动探测 |
| `probex.dataDir` | `""` | 数据根目录，空字符串表示项目根的 `.probeX/`，无项目根时回退到 `~/.probeX` |
| `probex.pythonPath` | `python` | Python 可执行文件 |
| `probex.useInstalledCli` | `false` | 是否直接使用已安装的 `probex` 命令 |
| `probex.activateVenv` | `true` | 运行命令前是否自动激活 `.venv` |
| `probex.defaultPort` | `COM3` | 默认串口，Linux 工作区通常建议手动改成 `/dev/ttyUSB0` 等实际设备名 |
| `probex.defaultBaudrate` | `115200` | 默认波特率 |
| `probex.defaultBytesize` | `8` | 默认数据位 |
| `probex.defaultParity` | `N` | 默认校验位 |
| `probex.defaultStopbits` | `1` | 默认停止位 |
| `probex.defaultLineEnding` | `crlf` | 默认换行 |
| `probex.defaultXonxoff` | `false` | 默认软件流控 |
| `probex.defaultRtscts` | `false` | 默认 RTS/CTS |
| `probex.defaultDsrdtr` | `false` | 默认 DSR/DTR |
| `probex.defaultDtr` | unset | 打开串口后 DTR 电平 |
| `probex.defaultRts` | unset | 打开串口后 RTS 电平 |
| `probex.defaultQuickFile` | `quick-at.md` | 快捷命令文件名，相对路径位于 `<dataDir>/commands/` |
| `probex.defaultLogDir` | `logs` | 日志目录，相对路径位于 `<dataDir>/logs`，绝对路径原样使用 |
| `probex.trackReportDir` | `""` | track 报告输出目录，留空用默认位置 |
| `probex.trackWindowSize` | `10` | track 上下文窗口行数 |
| `probex.webviewHighlightRules` | 见下 | Webview 高亮规则，默认覆盖 ERROR/FATAL/timeout/登录提示符等 |
| `probex.webviewFontFamily` | `""` | Webview 终端字体 |
| `probex.webviewFontSize` | `0` | Webview 终端字号，`0` 表示跟随 VS Code |
| `probex.webviewScrollback` | `20000` | Webview 历史行数上限 |
| `probex.webviewImeSafeMode` | `true` | 中文输入安全模式 |
| `probex.recentSerialLimit` | `10` | 最近串口记录数 |
| `probex.scriptLineDelay` | `200` | 脚本逐行发送延迟，单位毫秒 |
| `probex.aiApiKey` | `""` | AI 插件工作流使用的 API key |
| `probex.defaultAiPlugin` | `copilot` | 默认 AI 插件 |
| `probex.appHost` | `127.0.0.1` | 桌面端 API 主机 |
| `probex.appPort` | `38471` | 桌面端 API 端口 |
| `probex.appToken` | `""` | 桌面端 API token |

### Highlight Rules

`probex.webviewHighlightRules` 是一个规则数组，两种写法：

- `style`：用预设语义色，如 `danger`、`warning`、`success`
- `foreground` / `background`：手工指定颜色

规则还支持 `bold`、`caseSensitive`、`wholeWord`。默认规则集：

```json
[
  { "text": "ERROR", "style": "danger", "caseSensitive": false, "wholeWord": true },
  { "text": "FATAL", "foreground": "#ffffff", "background": "#cc334d", "bold": true }
]
```

在 VS Code 设置里直接编辑，或运行 `probeX: Edit Highlight Rules`。

## Build

```bash
npm --prefix app/vscode-extension run compile
```
