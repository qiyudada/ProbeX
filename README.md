# probeX

简体中文 | [English](README.en.md)

probeX 是面向模组调试的串口工具集，提供 CLI、独立桌面端、可选的 VS Code 扩展和
MCP 服务。它把交互式终端、日志采集、失败模式扫描和 AI 上下文打包放在一起，适合
Quectel 模组、嵌入式 Linux 和 AT 命令调试。

## 功能与设计

- **可追溯的采集。** MCP 的 `serial_capture` 保存接收到的原始字节、来源和 `raw_sha256`；
  `trust_warnings` 提示解码问题、时间间隙或提前结束。导入已有日志时，保存的是文件字节，
  不能还原设备原始串口字节。CLI 的 `capture` 默认写文本日志，不会自动生成 capture 包。
  → [溯源](docs/mcp-server.md#溯源provenance)
- **按需提纯日志。** MCP 的 L1–L4 管线默认返回 L2，折叠连续重复行时保留次数和行号范围，
  可按行号取回原文。文档中的一份模拟日志在 L2 下正文约为原始体积的 28%，实际效果取决于
  日志内容。→ [日志纯度管线](docs/mcp-server.md#日志纯度管线)
- **留意串口控制线。** 常规连接默认在打开串口后将 `DTR/RTS` 设为低；驱动或适配器仍可能
  在打开时产生短暂脉冲，无法保证敏感设备不复位。发送命令和文件也会改变设备状态。

此外还支持 USB 设备树与串口角色识别、本地知识库搜索、SMS PDU 编解码，以及
SSH/Telnet/RDP/FTP/SFTP 远程工具。桌面端提供多会话终端、日志监控、远程文件操作和
iPerf3 吞吐测试；iPerf3 功能需要本机安装 `iperf3`。

## 安装

```bash
# 在仓库根目录执行，建议先启用 Python 虚拟环境
python -m pip install -e .

# 按需安装 SSH / SFTP 的 Paramiko 支持
python -m pip install -e ".[ssh]"
```

Python 侧需要 Python 3.10+，支持 Windows 和 Linux。安装会提供 `probex` CLI 和
`probex-mcp` 命令；下文使用 `python -m src.cli` 调用 CLI，请与安装时使用同一个解释器。

> Linux 用户级桌面安装也会创建 `~/.local/bin/probex` 图形启动器，与 `pip --user`
> 安装的 CLI 入口同名，可能互相覆盖或遮蔽。建议将 CLI 安装在虚拟环境中，并使用该环境的
> `python -m src.cli`；桌面端可从应用列表启动。

### 桌面端依赖（Electron）

桌面端在 `app/desktop/`，仓库根目录没有 `package.json`。以下命令从仓库根目录执行：

```bash
# Ubuntu / Debian：Electron 运行和 node-pty 编译所需的系统库
sudo apt-get install -y build-essential python3 libgtk-3-0 libnss3 \
  libasound2 libgbm1 libxss1 libxshmfence1

# 首次会下载 Electron 二进制并编译 node-pty
npm --prefix app/desktop install
```

要求与注意事项：

- Node.js 20+。请使用上述 `--prefix`，或先进入 `app/desktop/` 再运行 npm。
- `node-pty` 是原生模块，需要 C++20（g++ 10+）。Linux 安装脚本在打包前会选择
  `g++-10..13`，但首次 `npm install` 发生在这一步之前；老系统请先设置
  `export CXX=g++-11` 等可用编译器。
- `node_modules` 与平台有关。Windows 和 Linux 建议使用各自的工作区或依赖目录，分别安装
  依赖；不要直接共用同一份原生模块。
- npm 的安装脚本策略需要允许 `electron` 和 `node-pty`。仓库的
  `app/desktop/package.json` 已通过 `allowScripts` 声明这两项。

国内网络下 Electron 二进制和 node-gyp 的 Node headers 可能下载较慢，可分别指定镜像，
不影响 npm 依赖源：

```bash
ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/ npm --prefix app/desktop install
npm_config_disturl=https://npmmirror.com/mirrors/node npm --prefix app/desktop install
```

安装后可用 `npm --prefix app/desktop run doctor:electron` 自检，或用
`npm --prefix app/desktop run fix:electron` 修复 Electron 二进制。

## 快速开始

```bash
# 1. 看有哪些串口
python -m src.cli list

# 2. 打开交互式终端；退出后再执行后续命令
python -m src.cli monitor /dev/ttyUSB0 --baud 115200

# 3. 发一条 AT 命令
python -m src.cli send /dev/ttyUSB0 "AT+CSQ"

# 4. 采集日志到指定文件
python -m src.cli capture /dev/ttyUSB0 --duration 60 --output output/logs/quickstart.log

# 5. 扫描失败模式并打包成 AI 可用的上下文
python -m src.cli scan output/logs/quickstart.log
python -m src.cli export-to-ai output/logs/quickstart.log
```

Windows 请将 `/dev/ttyUSB0` 换成实际的 `COM` 端口。`capture` 会追加到已有输出文件；
需要独立采集时请使用新文件名。`--duration` 只在收到日志记录时检查，串口持续静默时
不会准时退出，可按 `Ctrl+C` 结束；需要可靠的有界采集可使用 MCP 的 `serial_capture`，
并设置 `duration_s`。

### 桌面端

```bash
# Linux：从源码启动；未设置 DISPLAY/WAYLAND_DISPLAY 时回退到本地 API
bash ./system-script/linux/run-linux-app.sh

# 等价入口，或显式启动无头 API
npm --prefix app/desktop run start:linux
npm --prefix app/desktop run api

# 可选：安装为用户级应用，从应用列表启动
bash ./system-script/linux/install-linux-app.sh
```

Windows 在连接模组的机器上安装桌面依赖后，从仓库根目录运行：

```powershell
npm --prefix app/desktop run start
```

Linux 安装脚本还支持 `--system`（构建 .deb 并通过 apt 安装）和 `--uninstall`。
安装版 CLI 的默认工作区位于 `~/.probeX/`，不再跟随仓库里的 `.probeX/`；
详见 [安装到系统](docs/development.md#安装到系统linux)。

更新版本号（`app/desktop/package.json` 是唯一来源，Python 侧自动同步）：

```bash
bash ./system-script/linux/bump-version.sh            # 查看当前版本
bash ./system-script/linux/bump-version.sh patch      # 递增 patch/minor/major
bash ./system-script/linux/bump-version.sh --check    # 检查版本是否一致
```

### MCP

让 AI 助手直接调用工具收发串口、跑断言、检索知识库：

```bash
python -m src.mcp_server
# 或安装后运行 probex-mcp
```

桌面端的 **Assistant → MCP** 可为外部 Agent 生成配置，复用已打开的串口并按授权控制读写；
危险命令仍需人工确认。独立 MCP 服务在采集或收发时会自行打开串口。详见
[MCP Server](docs/mcp-server.md)。

## Workspace 目录

以下是 CLI 和 MCP 在源码项目中的默认布局；VS Code 扩展目前仍将日志写入
`<dataDir>/logs`，配置见 [VS Code 扩展](docs/vscode-extension.md)。

```text
.probeX/                      配置与参考材料
  commands/quick-at.md        快捷 AT 命令
  knowledge/                  本地知识库
  tools/                      外部程序清单

output/                       运行时产物（已被 Git 忽略）
  logs/  sessions/           日志与会话报告
  captures/<capture_id>/     MCP capture 包（raw.bin / lines.jsonl / meta.json）
  backups/  reports/
```

从当前目录向上查找 `src/cli.py` 以确定项目根，两个目录分别解析：

- 工作区：`PROBEX_WORKSPACE_DIR` → 项目根的 `.probeX/` → `~/.probeX/`。
- 输出：`PROBEX_OUTPUT_DIR` → 项目根的 `output/` → `~/.probeX/output/`。
- `PROBEX_CAPTURE_DIR` 可单独覆盖 MCP capture 包目录。设置工作区变量不会自动改变输出目录。

`--output` / `--log-dir` 显式给的相对路径相对于当前目录。CLI 和 MCP 启动时不会自动迁移
旧的 `.probeX/logs` 等目录；请核对后按需手动迁移，避免覆盖已有数据。

`.probeX/` 下的自定义材料默认可以被 Git 跟踪，提交前请检查凭据和保密资料。`output/`
虽已忽略，分享日志或 AI 上下文前仍应检查并脱敏。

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
python -m src.cli tools            # 装没装、解析到哪个可执行文件、缺了怎么装
python -m src.cli tools --json     # 机器可读
```

在 `.probeX/tools/` 添加或覆盖 `<名字>.toml` 可以登记程序或替换已有能力使用的程序；
替代程序需要兼容调用方使用的参数。新增清单不会自动实现未被代码调用的新功能。
字段和覆盖规则见 [外部工具清单](docs/external-tools.md)。

## 项目结构

| 路径 | 说明 |
| --- | --- |
| `src/` | Python CLI 和共享能力后端（包名即 `src`） |
| `app/desktop/` | Electron 独立桌面应用（Linux deb/AppImage、Windows exe） |
| `app/vscode-extension/` | VS Code 扩展（可选） |
| `app/scripts/` | 两个 app 共享的构建助手（Python 源码与依赖打包） |
| `system-script/linux/`、`system-script/windows/` | 启动器、安装、打包与版本号脚本 |
| `docs/` | 详细文档，见下 |
| `tests/` | 自动化测试 |

## 延伸阅读

- [docs/cli-reference.md](docs/cli-reference.md) — 全部命令与参数
- [docs/configuration.md](docs/configuration.md) — `.env` 配置项与环境变量
- [docs/mcp-server.md](docs/mcp-server.md) — MCP 工具、日志纯度管线、溯源
- [docs/usb-device-tree.md](docs/usb-device-tree.md) — USB 设备树、串口角色识别与依据
- [docs/vscode-extension.md](docs/vscode-extension.md) — 扩展命令与设置
- [docs/troubleshooting.md](docs/troubleshooting.md) — 权限、占用、乱码
- [docs/development.md](docs/development.md) — 测试、Lint、打包与构建
- [docs/core-module-map.md](docs/core-module-map.md) — 模块职责边界
- [docs/app-api-draft.md](docs/app-api-draft.md) — 本地 HTTP API 与 token 认证
- [app/desktop/README.md](app/desktop/README.md) — 桌面端运行与打包
- [app/vscode-extension/README.md](app/vscode-extension/README.md) — 扩展开发与打包

## 开发与验证

```bash
python -m pip install -e ".[dev]"
python -m pytest
python -m ruff check .
npm --prefix app/desktop test
```

桌面端的部分串口测试需要 `socat`；详见 [开发文档](docs/development.md)。
