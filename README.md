# probeX

面向模块调试场景的串口工具集。给工程师和 AI Agent **同一份可追溯的证据**：交互式终端、
日志采集、失败模式扫描、上下文打包，外加一套 SSH/Telnet/RDP/FTP/SFTP 远程辅助工具。
适合 Quectel 模块、嵌入式 Linux、AT 命令验证和长时间日志抓取。

## Why it exists

串口调试的痛点不是"打开串口"，而是**拿到的日志不可信、不好用**。多数工具把一大堆字节
丢到屏幕上就算完事；这个项目多做三件事：

- **采集是证据，不是字符串。** 每次采集先落盘，带上 `raw_sha256`、来源、波特率和
  `trust_warnings`。丢字节、时间停顿、提前中止都**内联标注在正文里**，不会伪装成一份
  干净的日志。→ [溯源](docs/mcp-server.md#溯源provenance)
- **省 token 不省可信度。** 原始日志经 L1–L4 逐层变窄，折叠重复行时保留次数和行号范围，
  随时可以按行号取回原文。默认交付 L2，实测压到原始体积的 28%。→ [日志纯度管线](docs/mcp-server.md#日志纯度管线)
- **不动你的设备。** 打开串口后默认把 `DTR/RTS` 拉低。很多模块的 debug UART 对控制线
  变化敏感，`pyserial` 的默认行为可能让设备误进 AT 模式或复位。

另外内置失败模式扫描（Kernel Panic / Reboot Loop / AT Timeout 等）、本地知识库搜索
（不联网、不耗 token）和 SMS PDU 编解码。

## Installation

```bash
python -m pip install -e .

# 需要 SSH / SFTP 时带上可选依赖
python -m pip install -e ".[ssh]"
```

需要 Python 3.10+，Windows 或 Linux。桌面端开发或打包另需 Node.js。

## Quick start

```bash
# 1. 看有哪些串口
probex list

# 2. 打开交互式终端
probex monitor /dev/ttyUSB0 --baud 115200

# 3. 发一条 AT 命令
probex send /dev/ttyUSB0 "AT+CSQ"

# 4. 采集 60 秒日志，默认落到 output/logs/
probex capture /dev/ttyUSB0 --duration 60

# 5. 扫描失败模式并打包成 AI 可用的上下文
probex scan output/logs/capture_*.log
probex export-to-ai output/logs/capture_*.log
```

桌面端：

```bash
# 装成系统应用，从应用列表点 probeX 图标启动（用户级，不需要 sudo）
./system-script/linux/install-linux-app.sh

# 开发模式：每次从源码起，改完即刻生效
./system-script/linux/run-linux-app.sh
cd app/desktop && npm run start:linux     # 或手动进入 app/desktop
cd app/desktop && npm run api             # 无头启动本地 HTTP API
```

`install-linux-app.sh` 另支持 `--system`（构建 .deb 交给 apt，装到 `/opt`）和
`--uninstall`。注意安装后工作区落在 `~/.probeX/`，不再跟随仓库里的
`.probeX/`；详见 [docs/development.md](docs/development.md#安装到系统linux)。

更新版本号（`app/desktop/package.json` 是唯一来源，Python 侧自动同步）：

```bash
./system-script/linux/bump-version.sh            # 查看当前版本
./system-script/linux/bump-version.sh patch      # 递增 patch/minor/major
./system-script/linux/bump-version.sh --check    # 检查版本是否一致
```

让 AI 助手直接调用工具收发串口、跑断言、检索知识库：

```bash
python -m src.mcp_server
```

## Workspace 目录

数据按"要不要入库"分成项目根下的两个平级目录，项目根不留散落的运行时文件：

```text
.probeX/                      配置与参考材料（提交，属于你）
  commands/quick-at.md        快捷 AT 命令
  knowledge/                  本地知识库，放你自己的补充材料
  tools/                      外部程序清单（ssh/sftp/rdp 等用哪个可执行文件）

output/                       运行时产物（已 gitignore）
  logs/  sessions/           日志与会话报告
  captures/<capture_id>/     capture 包（raw.bin / lines.jsonl / meta.json）
  backups/  reports/
```

定位顺序：`PROBEX_WORKSPACE_DIR` / `PROBEX_OUTPUT_DIR` 显式指定 → 项目根的
`.probeX/` 与 `output/` →（找不到项目根时）`~/.probeX/`。项目根靠
`src/cli.py` 这个标记定位，所以把工具装到别处、在无关目录里用时
不会到处生成目录。

`--output` / `--log-dir` 显式给的路径原样使用（相对当前目录）；只有**没给**的时候才落到
`output/` 下的默认位置。旧的 `.probeX/logs` 等目录会在启动时自动搬到 `output/`，
只在目标缺失时复制，不覆盖已有内容。

### 知识库分层

知识库分两层，通用内容和你的本地内容各归其位：

| 层 | 位置 | 谁负责 |
|---|---|---|
| 内置语料（只读） | `src/data/knowledge/` | 随版本升级，**不要手改** |
| 工作区语料（可写） | `.probeX/knowledge/`、`.probeX/commands/` | 你自己维护，跟着项目提交 |

搜索按 `knowledge/` → `commands/` → 内置语料的顺序取文件，**相对路径相同的文件前一层
覆盖后一层**。想让内置错误码表加几行，把 `error-codes.md` 复制到 `.probeX/knowledge/`
再改即可，其余文件照旧跟随版本更新。

外部程序清单（`.probeX/tools/` 与 `src/data/tools/`）遵循同一套覆盖规则：同名的
工作区清单替换内置清单，所以可以把某个工具钉到厂商自带的版本，而不用 fork 仓库。

### 外部工具清单

有几个能力不是本工具自己实现的，而是转手给机器上已有的第三方程序（SSH/SFTP、ZMODEM
发送、RDP 客户端、Windows 设备枚举）。它们统一用 TOML 清单声明，代码里按**能力名**取用：

```bash
probex tools            # 装没装、解析到哪个可执行文件、缺了怎么装
probex tools --json     # 机器可读，扩展/桌面端复用
```

加一个自己的第三方工具，就是往 `.probeX/tools/` 放一个 `<名字>.toml`（目录不存在就
`mkdir -p .probeX/tools`），不需要改代码、不需要重新打包。字段和覆盖规则见
[docs/external-tools.md](docs/external-tools.md)。

## Project Layout

| Path | Description |
| --- | --- |
| `src/` | Python CLI 主体实现（包名即 `src`，所有 app 的能力后端） |
| `app/desktop/` | Electron 独立桌面应用（Linux deb/AppImage、Windows exe） |
| `app/vscode-extension/` | VS Code 扩展（可选） |
| `app/scripts/` | 两个 app 共享的构建助手（Python 源码与依赖打包） |
| `system-script/linux/`、`system-script/windows/` | 启动器、安装、打包与版本号脚本 |
| `docs/` | 详细文档，见下 |
| `tests/` | 自动化测试 |

## Read first

- [docs/cli-reference.md](docs/cli-reference.md) — 全部命令与参数
- [docs/configuration.md](docs/configuration.md) — `.env` 配置项与环境变量
- [docs/mcp-server.md](docs/mcp-server.md) — MCP 工具、日志纯度管线、溯源
- [docs/usb-device-tree.md](docs/usb-device-tree.md) — USB 设备树、串口角色识别与依据
- [docs/vscode-extension.md](docs/vscode-extension.md) — 扩展命令与设置
- [docs/troubleshooting.md](docs/troubleshooting.md) — 权限、占用、乱码
- [docs/development.md](docs/development.md) — 测试、Lint、打包与构建
- [docs/core-module-map.md](docs/core-module-map.md) — 模块职责边界
- [docs/app-api-draft.md](docs/app-api-draft.md) — 本地 HTTP API 与 token 认证

## Develop

```bash
python -m pip install -e ".[dev]"
python -m pytest
ruff check .
```
