# probeX

简体中文 | [English](README.en.md)

probeX 是面向模组、嵌入式设备和调试实验室的串口工作台。它把多会话终端、日志采集、
USB 拓扑识别、远程连接、网络测速、SMS 解析和 AI Agent 接入集中在一个桌面应用中，
同时提供可脚本化的命令行和无界面服务。

桌面应用基于 **Tauri + Rust Core**。设备访问、会话管理、数据持久化和权限判断都在
Rust 中执行；运行时不需要 Python、Node.js 或 Electron。

## 主要能力

- **多会话终端**：同时管理多个串口、SSH、SFTP、Telnet、FTP 和 RDP 会话。
- **证据式采集**：原始字节独立落盘，生成 `raw.bin`、`lines.jsonl`、`meta.json` 和
  SHA-256；界面繁忙时只丢失显示帧，不丢失采集数据。
- **设备识别**：枚举串口与 USB 设备树，识别接口、驱动和可能的设备角色。
- **日志分析**：失败模式扫描、关键词跟踪、Observe 断言、上下文打包与导入导出。
- **网络与协议**：iPerf3 测试、文件传输、SMS PDU 编解码和多种远程连接。
- **AI Agent 接入**：通过作用域令牌、有效期和人工确认控制外部 Agent；所有操作显示在
  **AI Trace** 中，写入另记入审计日志。
- **中英文界面**：可在设置中即时切换，设备输出和终端内容保持原文。

## 快速开始

### 桌面工作台

```bash
cargo run -p probex-desktop
```

启动后从首页新建串口或 SSH 会话。常用的串口参数包括端口、波特率、数据位、校验位和
停止位；打开串口后会默认把 `DTR/RTS` 置低，可在连接设置中修改。

### 命令行

```bash
cargo run -p probex-cli -- list --json       # 串口及 USB 角色
cargo run -p probex-cli -- usb --json        # USB 设备树
cargo run -p probex-cli -- send /dev/ttyUSB0 AT
cargo run -p probex-cli -- monitor /dev/ttyUSB0 -b 115200
cargo run -p probex-cli -- sms pdu decode <PDU> --json
cargo run -p probex-cli -- --help
```

Windows 上把 `/dev/ttyUSB0` 换成实际的 `COM` 端口，例如 `COM3`。构建后可执行文件位于
`target/debug/probeX` 和 `target/debug/probex`，也可使用 `cargo build --release` 生成
`target/release/` 下的对应程序。

无界面模式：

```bash
probeX serve    # 本地 API，默认仅监听 127.0.0.1，并需要 API token
probeX mcp      # stdio MCP 服务
probeX version
```

## 外部 Agent 接入

外部 Agent 可以通过两种方式使用 probeX：

1. 在桌面工作台右侧的 **probeX Assistant** 中授权。选择要开放的串口、读写权限、运行位置
   和有效期后，复制生成的交接文本给 Agent。令牌只对已勾选的串口有效，可随时续期或撤销。
2. 使用 `probeX mcp` 启动 stdio MCP 服务，由 Agent 自行持有一个独立进程和串口会话。

桌面工作台支持多串口授权，并可通过已有 SSH 会话为 Linux 上的 Agent 建立反向隧道。
授权覆盖多个串口时，每次调用必须明确指定端口。危险命令会等待人工确认，超时则拒绝。
Agent 的发送、回复、日志读取、确认和拒绝会显示在 **AI Trace** 中。

常用工具包括 `serial_send`、`serial_capture`、`session_info`、`log_grep` 和
`skill_search`。Agent 从桌面工作台接入时会复用已打开的会话，不会抢占界面的串口。

## 从源码构建

需要稳定版 Rust。Node.js 仅用于安装 Tauri CLI、构建前端依赖和运行前端测试。

### Linux

Ubuntu 22.04 及以上版本可先安装系统依赖：

```bash
sudo apt install build-essential libwebkit2gtk-4.1-dev libgtk-3-dev \
  libayatana-appindicator3-dev librsvg2-dev libssl-dev libudev-dev libxdo-dev
```

然后构建：

```bash
cargo build -p probex-cli             # 命令行
cargo build -p probex-desktop         # 桌面工作台
cargo test --workspace --locked
```

如需构建安装包，再进入 `app/desktop-tauri/` 安装前端依赖并使用 Tauri：

```bash
cd app/desktop-tauri
npm install
npm run build
```

Linux 桌面程序依赖系统的 GTK、WebKit 和图形会话；在没有显示服务的主机上请使用
`probex serve`、`probex mcp` 或其他命令行模式。

### Windows

需要 Rust stable、Visual Studio C++ Build Tools 和 WebView2 Runtime。当前构建使用
Tauri，因此首次构建前端时还需要 Node.js：

```powershell
cd app\desktop-tauri
npm install
npm run build
```

生成的程序位于 Cargo/Tauri 的输出目录。目标机器不需要 Node.js 或 Rust，但需要可用的
WebView2 Runtime。

## 数据目录

| 内容 | 默认位置 |
|---|---|
| 用户配置、最近会话、API token、MCP 授权和审计日志 | Windows `%LOCALAPPDATA%\probeX`；Linux `~/.probeX` |
| 便携模式 | 可执行的 probeX 旁边存在可写文件 `probeX.portable` 时，数据写入 `<程序目录>/data` |
| 工作区（快捷命令、知识库、工具清单） | 项目根 `.probeX/`，否则 `~/.probeX/` |
| 运行产物（日志、capture、报告、备份） | 项目根 `output/`，否则 `~/.probeX/output/` |

可用以下环境变量覆盖默认路径：

- `PROBEX_DATA_DIR`：用户数据目录。
- `PROBEX_WORKSPACE_DIR`：工作区目录。
- `PROBEX_OUTPUT_DIR`：运行产物目录。

内置知识库和工具清单会编译进程序；工作区中相同相对路径的文件优先。`output/`、
`target/`、`node_modules/` 和缓存目录属于本地产物，不应提交到仓库。

## 安全与证据

- 本地 API 默认只监听回环地址，除健康检查外都需要 token。
- 外部 Agent 使用绑定端口、可过期、可撤销的作用域 token；主 token 不能用于 Agent 链接。
- 危险命令由 Rust Core 拦截并等待人工确认，超时即拒绝。
- 人工输入、脚本、文件传输和 Agent 命令共用同一个会话写锁，避免字节交错。
- Agent 写操作记录到审计日志，敏感参数会脱敏。
- 每个串口的原始数据由独立采集线程保存，并生成可校验的 SHA-256。

## 项目结构

```text
crates/
  probex-domain      领域模型、错误码、事件和会话数据
  probex-device      串口、USB、SSH/SFTP/FTP/Telnet/RDP 和传输协议
  probex-storage     路径、配置、token、capture 和审计持久化
  probex-analysis    日志分析、失败模式、Observe、SMS 和知识库
  probex-iperf       iPerf3 参数、解析、分析和报告
  probex-runtime     会话、事件、写锁、审批和 Agent 授权
  probex-api         Tauri IPC 与本地 HTTP 共用的 API 和 WebSocket
  probex-mcp         MCP 工具与 stdio 服务
  probex-cli         `probex` 命令行及无界面模式
app/desktop-tauri/   Tauri 外壳、HTML/CSS/JS 工作台和前端测试
assets/              编译进程序的知识库与工具清单
```

## 开发与测试

```bash
cargo fmt --all -- --check
cargo clippy --workspace --all-targets
cargo test --workspace --locked

cd app/desktop-tauri
npm install
npm test
```

部分集成测试需要额外环境：串口测试优先使用 `socat` 虚拟串口，SFTP 测试需要本机
`sshd`，ZMODEM 测试需要 `lrzsz`。缺少这些工具时，相关测试会跳过或明确提示。

## 常见问题

**串口无法打开。** 确认端口没有被厂商工具、另一个终端或另一份 probeX 占用。Windows
可通过设备管理器查看实际 `COM` 号，Linux 可运行 `probeX list --json`。

**打开串口后设备复位。** `DTR/RTS` 的变化可能触发部分开发板的自动复位或下载模式。可在
连接设置中调整控制线，必要时使用已经进入目标模式的设备进行验证。

**Linux 启动后没有窗口。** 检查 WebKit/GTK 依赖、`DISPLAY` 或 `WAYLAND_DISPLAY`；在纯
服务器环境使用命令行或 `probeX serve`。

**外部 Agent 连接失败。** 确认授权未过期、令牌对应的端口仍在开放范围内；通过 SSH
反向隧道接入时，还要确认 SSH 连接保持活跃且 `sshd` 允许 TCP 转发。

**Windows 界面空白。** 安装或修复 Microsoft Edge WebView2 Evergreen Runtime，然后重新
启动应用。

## 字体与许可

桌面界面的中文字形使用小米 HyperOS 的 MiSans，在线时从官方 CDN 加载，离线时回退到
系统中文字体；英文和数字使用随应用打包的 JetBrains Mono。应用设置中包含字体来源和
许可信息：

- [MiSans 字体许可](https://hyperos.mi.com/font/zh/download)
- [JetBrains Mono OFL](https://github.com/JetBrains/JetBrainsMono/blob/master/OFL.txt)

项目源码采用 MIT License。
