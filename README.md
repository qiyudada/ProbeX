# probeX

简体中文 | [English](README.en.md)

probeX 是面向模组调试的串口工具：多会话终端、日志采集与证据保存、失败模式扫描、
USB 拓扑与端口角色识别、SSH/SFTP/Telnet/FTP/RDP、iPerf3、SMS PDU、Observe 断言，
以及面向 AI Agent 的 MCP 服务。

本分支是 **Tauri + Rust Core** 架构：发布物是一个可执行文件，运行时**不需要 Python、
Node.js 或 Electron**。界面沿用原桌面端的 HTML/CSS/JS，所有设备能力、业务规则、
持久化和授权都在 Rust Core 中执行。设计说明见 [架构](docs/architecture.md)，迁移
计划与进度见 [plan.md](plan.md)。

## 一个可执行文件，两种用法

```bash
probeX                       # 打开桌面工作台
probeX serve                 # 无界面运行本地 API（127.0.0.1，需要 token）
probeX mcp                   # stdio MCP 服务，给 Claude Code / Codex 等 Agent 用
probeX list --json           # 串口列表（含 USB 角色）
probeX usb --json            # USB 设备树
probeX send /dev/ttyUSB0 AT  # 发一条命令
probeX monitor COM3 -b 921600
probeX sms pdu decode <PDU> --json
probeX --help                # 全部命令
```

开发时 `cargo build` 还会产出同样功能的 `probex` 命令行程序。

## 从源码构建

需要 Rust（stable）与 Node.js（仅用于 Tauri CLI 打包，运行时不需要）。

```bash
# Linux 额外依赖（Ubuntu 22.04+）
sudo apt install libwebkit2gtk-4.1-dev libgtk-3-dev libayatana-appindicator3-dev \
  librsvg2-dev libssl-dev libudev-dev libxdo-dev build-essential

cargo build -p probex-desktop          # 调试版 target/debug/probeX
cargo run -p probex-desktop            # 启动工作台

cd app/desktop-tauri && npm install    # 只需一次：Tauri CLI 与 xterm
npm run build:portable                 # 发布版可执行文件，不打安装包
npm run build                          # 安装包（Linux: deb/AppImage，Windows: NSIS）
```

Windows 打包、签名、哈希和受管机器上的注意事项见
[Windows 发布手册](docs/windows-release.md)，也可直接运行
`scripts/build-windows.ps1`。

## 数据目录

| 内容 | 位置 |
|---|---|
| 用户数据（profile、最近会话、API token、MCP 接入配置、审计日志） | Windows `%LOCALAPPDATA%\probeX`，Linux `~/.probeX`；`PROBEX_DATA_DIR` 可覆盖 |
| 便携模式 | exe 同目录存在 `probeX.portable` 且可写时，全部写入 `<exe 目录>/data` |
| 工作区（快捷命令、知识库、工具清单） | 项目根的 `.probeX/`，否则 `~/.probeX/`；`PROBEX_WORKSPACE_DIR` |
| 运行产物（日志、capture、报告、备份） | 项目根的 `output/`，否则 `~/.probeX/output/`；`PROBEX_OUTPUT_DIR` |

首次启动会把旧 Electron 版的 `desktop-profile.json`、`recent-sessions.json` 和
`api-token` **复制**到新目录（只复制一次，不删除原文件），所以主题、快捷命令、高亮
规则和最近会话会保留。

内置知识库与工具清单已编译进可执行文件；工作区里相同相对路径的文件会覆盖内置版本。

## 证据与安全

- **串口控制线。** 打开串口后立即把 `DTR/RTS` 置低（可在连接参数里改），避免 debug
  UART 被复位到 AT 模式；驱动或适配器仍可能在打开瞬间产生短脉冲。
- **证据不丢。** 每个会话的原始字节由独立线程无损写入 `output/captures/<id>/`
  （`raw.bin`、`lines.jsonl`、`meta.json`、sha256）。界面渲染跟不上时只丢显示帧，
  终端会提示「显示不完整」，磁盘 capture 依然完整。
- **唯一写者。** 人工输入、脚本、文件发送、协议传输和 Agent 命令都经过同一把会话写锁，
  不会在同一帧里交错。
- **授权。** 本地 API 只监听 `127.0.0.1`，除健康检查外都需要 token；外部 Agent 只拿到
  绑定会话、带有效期、可随时收回的 attach token；危险命令（刷写、重启、`rm -rf` 等）
  由 Core 拦截并等待人工确认，超时即拒绝。每次 Agent 写入都记入审计日志（敏感参数脱敏）。

## MCP

```bash
probeX mcp                                  # 独立模式：自己打开串口
```

工作台里的 **Assistant → MCP** 可以为外部 Agent 生成接入配置：Agent 通过 app 已打开
的会话收发（路由模式），不会与界面抢端口。工具名称、参数和返回格式与原 Python 版
兼容（`serial_send`、`serial_capture`、`session_info`、`log_grep`、`skill_search` 等）。

## 项目结构

```text
crates/
  probex-domain     错误码、会话/通道/capture/任务模型、审计事件
  probex-device     串口引擎、USB 拓扑（sysfs / SetupAPI）、SSH/SFTP/FTP/Telnet/RDP、传输协议
  probex-storage    路径规则、profile、最近会话、token、capture 存储、审计日志
  probex-analysis   日志提纯、失败模式、上下文包、SMS PDU、Observe、关键词跟踪、知识库
  probex-iperf      iperf3 参数、流式解析、分析与报告
  probex-runtime    ProbeXService：会话、写锁、事件总线、审批、attach、Agent 任务
  probex-api        /api/* 与 /ws 契约（Tauri IPC 与本地 HTTP 共用同一路由）
  probex-mcp        stdio MCP 服务
  probex-cli        命令行与可执行文件的无界面模式
app/desktop-tauri/
  src/              工作台前端（沿用原 HTML/CSS/JS）
  src-tauri/        Tauri 外壳：IPC 桥、原生对话框/剪贴板/拖出、窗口控制
assets/             编译进程序的内置知识库与工具清单
```

## 开发与验证

```bash
cargo test --workspace                       # Rust 单元、契约、golden 与集成测试
cargo clippy --workspace --all-targets
cd app/desktop-tauri && npm test             # 前端：renderer 启动/交互与 IPC 桥测试
```

串口集成测试用 `socat` 建虚拟串口对；SFTP 集成测试在本机有 `sshd` 时运行；协议传输
测试在有 `lrzsz` 时与真实 `rz/rb/rx` 互通验证。各 crate 的 `tests/fixtures/` 里保存了
由原 Python/Node 实现生成的 golden 数据及生成脚本。
