# Configuration

## CLI `.env` Settings

执行：

```bash
probex settings-init
```

会生成 `.env` 模板。当前支持的配置项如下：

| Key | Type | Default | Description | 生效 |
| --- | --- | --- | --- | --- |
| `SERIAL_DEFAULT_PORT` | `str` | `""` | 默认串口 | ✅ |
| `SERIAL_DEFAULT_BAUDRATE` | `int` | `115200` | 默认波特率 | ✅ |
| `SERIAL_DEFAULT_BYTESIZE` | `int` | `8` | 默认数据位 | ✅ |
| `SERIAL_DEFAULT_PARITY` | `str` | `N` | 默认校验位 | ✅ |
| `SERIAL_DEFAULT_STOPBITS` | `float` | `1.0` | 默认停止位 | ✅ |
| `SERIAL_DEFAULT_TIMEOUT` | `float` | `0.2` | 默认读超时 | ✅ |
| `SERIAL_DEFAULT_LINE_ENDING` | `str` | `crlf` | 默认换行 | ✅ |
| `SERIAL_DEFAULT_XONXOFF` | `bool` | `false` | 默认软件流控 | ✅ |
| `SERIAL_DEFAULT_RTSCTS` | `bool` | `false` | 默认 RTS/CTS | ✅ |
| `SERIAL_DEFAULT_DSRDTR` | `bool` | `false` | 默认 DSR/DTR | ✅ |
| `SERIAL_DEFAULT_DTR` | `bool` | `false` | 默认 DTR 电平 | ✅ |
| `SERIAL_DEFAULT_RTS` | `bool` | `false` | 默认 RTS 电平 | ✅ |
| `LOG_DIR` | `str` | `""` | 默认日志目录；留空即用 `output/logs` | ✅ |
| `LOG_MAX_BYTES` | `int` | `0` | 日志轮转阈值，`0` 表示不轮转 | ❌ |
| `LOG_ENABLED` | `bool` | `true` | 是否默认启用日志文件 | ✅ |
| `DISPLAY_TIMESTAMP` | `bool` | `false` | 终端中显示 RX 时间戳 | ❌ |
| `SHOW_TX` | `bool` | `false` | 是否显示 `[TX]` 记录 | ❌ |
| `COLOR_COMMANDS` | `bool` | `true` | 是否高亮 Linux 命令 | ❌ |
| `LOCAL_ECHO` | `bool` | `true` | 本地回显偏好值 | ❌ |
| `RAW_INPUT` | `bool` | `false` | 是否逐键发送 | ❌ |

说明：

- 只有在 `.env` 文件真实存在时，CLI 才会读取这些覆盖值
- 标记 ❌ 的键目前**定义了但没有任何命令读取**，写进 `.env` 不会生效；这些行为请直接用
  命令行开关（如 `--rx-timestamp`、`--show-tx`、`--no-color-commands`）控制
- 其余键也只作用于读取了它们的命令；命令行显式传入的参数永远优先于 `.env`
- `LOG_DIR` 留空时，日志落到工作区的 `output/logs`；填相对路径则相对于当前目录

## 环境变量

| 环境变量 | 作用 |
| --- | --- |
| `PROBEX_WORKSPACE_DIR` | 覆盖配置与知识库根目录（CLI 与 MCP） |
| `PROBEX_OUTPUT_DIR` | 覆盖运行时产物根目录（CLI 与 MCP） |
| `PROBEX_CAPTURE_DIR` | 只覆盖 capture 包目录，优先级高于 `PROBEX_OUTPUT_DIR` |
| `PROBEX_SKILL_ROOT` | `skill-search` / `skill_search` 只搜索指定目录；留空使用 workspace 语料 |
| `PROBEX_SSH_USER` | SSH 默认用户名 |
| `PROBEX_SSH_PASSWORD` | SSH 默认密码 |
| `PROBEX_SSH_KEY_FILE` | SSH 默认私钥路径 |
| `PROBEX_SSH_PORT` | SSH 默认端口 |

目录定位规则见 [README 的「Workspace 目录」](../README.md#workspace-目录)。

### 从 AI Serial 改名（0.1.15）

产品改名为 probeX，环境变量前缀随之从 `AI_SERIAL_` 换成 `PROBEX_`，**没有做旧名回退**——
旧变量会被静默忽略。改过名的对照：

| 旧 | 新 |
| --- | --- |
| `AI_SERIAL_WORKSPACE_DIR` | `PROBEX_WORKSPACE_DIR` |
| `AI_SERIAL_OUTPUT_DIR` | `PROBEX_OUTPUT_DIR` |
| `AI_SERIAL_CAPTURE_DIR` | `PROBEX_CAPTURE_DIR` |
| `AI_SERIAL_SKILL_ROOT` | `PROBEX_SKILL_ROOT` |
| `AI_SERIAL_SSH_USER` / `_PASSWORD` / `_KEY_FILE` / `_PORT` | `PROBEX_SSH_*` |
| `AI_SERIAL_CLI_PATH` | `PROBEX_CLI_PATH` |
| `AI_SERIAL_API_TOKEN` | `PROBEX_API_TOKEN` |
| `AI_SERIAL_APP_PORT` | `PROBEX_APP_PORT` |
| `AI_SERIAL_PYTHON_PATH` | `PROBEX_PYTHON_PATH` |

`observe` 注入给 verify 脚本的那组（`PROBEX_LOG_PATH` / `_CONFIG` / `_SESSION` /
`_PORT` / `_BAUDRATE`）同理，自己写过 verify 脚本的要注意。

MCP 的 `.mcp.json` 里服务键从 `"ai-serial"` 改成 `"probex"`、命令从
`ai-serial-mcp` 改成 `probex-mcp`，需要重新生成一次（桌面端「MCP」面板可写）。

无项目根时的全局工作区目录从 `~/.ai-serial-debug-tool` 改成 `~/.probeX`。CLI 和 MCP
启动时不会自动迁移旧目录；需要时请先核对，再手动复制 `commands/`、`knowledge/`、
`tools/`，避免覆盖已有内容。

## VS Code Settings

VS Code 扩展的配置项见 [vscode-extension.md](vscode-extension.md#settings)。
