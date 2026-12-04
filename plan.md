# probeX Tauri + Rust Core 实施计划

> 状态：Draft  
> 分支：`feature/rust-runtime`  
> 目标平台：Windows x64 优先，Linux 随后对齐  
> 核心原则：**前端只负责展示和交互，Tauri/Rust Core 负责所有设备能力、业务规则、持久化和执行。**

---

## 1. 目标

把现有 `Electron + Node 本地 API + Python CLI/后端` 的桌面架构迁移为：

```text
┌──────────────────────────────────────────────┐
│ Tauri WebView                                │
│ HTML / CSS / JS / xterm.js                   │
│ 展示、输入、视图状态、用户交互                 │
└──────────────────────┬───────────────────────┘
                       │ Tauri IPC + Channel
┌──────────────────────▼───────────────────────┐
│ probeX Rust Core                             │
│ 会话 / 串口 / USB / SSH / 文件 / 采集 / 分析  │
│ 权限 / 审计 / MCP / 本地 API / 持久化          │
└──────────────────────┬───────────────────────┘
                       │
        ┌──────────────┼──────────────┐
        │              │              │
   串口/USB        网络协议       本地文件与任务
```

完成后，发布包不再包含或启动以下运行时：

- `python.exe`
- 独立 Python 解释器
- Node.js 后端
- Electron
- PyInstaller 单文件引导器

Windows 发布目标是：用户拿到一个已签名的 `probeX.exe`，无需安装 Python、Node.js 或 VC 运行时，双击即可启动并使用设备能力。

---

## 2. 现状与迁移约束

当前桌面端的主要链路是：

```text
Electron main
  -> app-server.js 本地 HTTP/WebSocket API
  -> 外部 python.exe -m src.cli
  -> Python 负责串口、USB、采集、协议和分析
```

现有边界：

| 当前实现 | 行数/规模 | 迁移判断 |
| --- | ---: | --- |
| `src/` Python 业务与设备代码 | 约 17,000 行 | 按模块迁入 Rust Core，不能长期保留为运行时依赖 |
| `app/desktop/app-server.js` | 约 7,000 行 | 业务迁入 Rust；仅保留过渡兼容层 |
| `app/desktop/renderer.js` | 约 20,000 行 | 保留 UI 资产，逐步替换后端适配代码 |
| `app/desktop/index.html`、CSS、assets | 约 11,000 行 | 优先复用，不在迁移期间重做视觉 |
| Python 测试 | 约 8,600 行 | 作为行为参考和 golden fixture 来源 |

迁移期间必须遵守：

1. **不新增 Python 业务模块。**
2. **不新增 Node 设备/业务实现。**
3. **新功能必须直接落在 Rust Core。**
4. **前端不得直接执行 shell、打开串口或解析业务文件。**
5. **Python 实现只作为迁移期的行为基准，完成对应模块后冻结。**
6. **先做纵向切片，不做一次性大重写。**
7. **外部 API 和 MCP 契约优先保持兼容。**

---

## 3. 目标架构

### 3.1 统一应用服务层

Tauri、HTTP/WS、MCP 和 CLI 必须复用同一个 Rust 服务层，不能各自实现一套串口或采集逻辑：

```text
Tauri command/channel ─┐
HTTP + WebSocket ──────┼──> ProbeXService ──> Runtime/Device/Storage/Analysis crates
MCP stdio ─────────────┤
Rust CLI ──────────────┘
```

`ProbeXService` 是业务入口，负责：

- 参数校验和权限检查
- 会话生命周期
- 设备能力路由
- 唯一写者约束
- 审计和证据写入
- 长任务、取消和进度事件
- 对前端、外部 API、MCP 和 CLI 返回统一错误

### 3.2 前端边界

前端允许负责：

- DOM、样式、布局和主题
- 表单、菜单、快捷键和拖放
- xterm.js 渲染
- 当前页面、面板、选择和滚动状态
- 把用户动作转换成明确的 Core API 调用
- 展示 Rust 返回的结构化状态和事件

前端禁止负责：

- 调用 `python`、`node` 或任意 shell
- 直接枚举、打开或写入设备
- 自己实现串口帧协议或业务规则
- 直接读写工作区、日志和 capture 文件
- 自行决定危险命令是否允许执行
- 复制 USB 角色、日志分析、MCP 授权等业务逻辑

### 3.3 过渡期边界

迁移早期允许保留一个 **Rust 实现的本地 HTTP/WS 兼容适配器**，让现有渲染代码逐步切换。该适配器只做协议转换，实际执行仍进入 `ProbeXService`。

最终状态：

- Tauri 内部 UI 使用 Tauri command + channel。
- 外部 VS Code、脚本和 MCP 使用 Rust 本地 API / stdio MCP。
- Electron、`app-server.js` 和 Python 子进程退出发布包。

---

## 4. 仓库结构

建议新增：

```text
crates/
  probex-domain/       # 领域模型、配置、错误、事件和接口定义
  probex-device/       # serial、USB、SSH、Telnet、FTP/SFTP、ADB 等设备能力
  probex-storage/      # workspace、profile、日志、capture、审计
  probex-analysis/     # 日志纯度、失败扫描、context pack、SMS、iPerf 分析
  probex-runtime/      # ProbeXService、会话、任务、写者互斥、授权
  probex-api/          # HTTP/WS/外部 API 适配器
  probex-mcp/          # MCP stdio 服务
  probex-cli/          # Rust CLI，兼容调试和自动化入口

app/
  desktop-tauri/
    package.json
    src/               # 复用现有的 HTML/CSS/JS，并增加 Tauri adapter
    src-tauri/
      Cargo.toml
      tauri.conf.json
      src/
        main.rs
        commands/
        bridge/
        events/
```

依赖方向：

```text
probex-domain
   ↑
probex-device / probex-storage / probex-analysis
   ↑
probex-runtime
   ↑
probex-api / probex-mcp / probex-cli / Tauri commands
```

禁止 `probex-device` 依赖 Tauri，禁止领域层依赖 HTTP 或前端类型。

---

## 5. 核心模块映射

| 现有模块 | Rust 目标 | 迁移说明 |
| --- | --- | --- |
| `src/serial_engine.py` | `probex-device::serial` | 端口枚举、打开、DTR/RTS、读写、流式读取 |
| `src/usb/` | `probex-device::usb` | 描述符、拓扑、角色、复合设备识别 |
| `src/collector.py` | `probex-runtime::session` | 会话采集、日志边界和状态 |
| `src/serial_transfer.py` | `probex-device::transfer` | raw/xmodem/ymodem/zmodem 任务与进度 |
| `src/protocols/` | `probex-device::protocols` | SSH、SFTP、FTP、Telnet、RDP 外部启动 |
| `src/workspace_paths.py` | `probex-storage::workspace` | 统一工作区、输出、capture 和用户数据目录 |
| `src/settings.py` | `probex-domain::settings` + storage | 保留配置兼容导入，最终由 Core 管理 |
| `src/capture_store.py` | `probex-storage::capture` | raw bytes、行索引、sha256、meta、导入导出 |
| `src/purity.py` | `probex-analysis::purity` | 日志提纯算法 |
| `src/failure_patterns.py` | `probex-analysis::patterns` | 失败模式扫描 |
| `src/context_packer.py` | `probex-analysis::context` | AI 上下文包 |
| `src/ai_export.py` | `probex-analysis::export` | 只保留导出和分析能力，不承担模型宿主 |
| `src/sms_pdu_codec.py` | `probex-analysis::sms` | SMS PDU 编解码 |
| `src/observe.py` | `probex-runtime::observe` | 规则校验和结果输出 |
| `src/log_tracker.py` | `probex-runtime::tracker` | 关键词跟踪和状态 |
| `src/mcp_server.py` | `probex-mcp` | MCP 工具经 `ProbeXService` 执行 |
| `src/cli.py` | `probex-cli` | 不再把 Typer 命令迁成 Rust 壳；按用例重写命令 |
| `app/desktop/app-server.js` | `probex-runtime` + `probex-api` | Node 业务与本地服务迁入 Rust |
| `app/desktop/main.js` / `preload.js` | `app/desktop-tauri/src-tauri` | Electron 生命周期和 IPC 改为 Tauri |
| `app/desktop/renderer.js` | `app/desktop-tauri/src` | 复用 UI，替换后端调用适配层 |

---

## 6. 领域模型

首批模型需要在 `probex-domain` 中稳定下来：

```text
Device
  - device_id
  - vendor_id / product_id
  - usb_path / serial_number
  - channels[]

Channel
  - channel_id
  - kind: serial | usb | ssh | telnet | adb | ftp | sftp
  - role / confidence / evidence
  - capabilities

Session
  - session_id
  - channel_id
  - state: created | connecting | connected | closing | closed | failed
  - owner
  - write_lock
  - opened_at / last_activity_at

Capture
  - capture_id
  - session_id
  - raw_path
  - raw_sha256
  - line_index_path
  - metadata
  - trust_warnings[]

Task
  - task_id
  - kind
  - progress
  - cancel_token
  - result / error

AuditEvent
  - actor
  - action
  - session_id
  - redacted_args
  - result
  - timestamp
```

统一错误：

```text
ProbeXError {
  code,
  message,
  details?,
  retryable,
  source?
}
```

前端只根据 `code` 决定展示方式，不解析 Rust 错误字符串。

---

## 7. Tauri IPC 契约

### 7.1 首批 command

命名按资源分组，不把旧 CLI 参数直接暴露给前端：

```text
app.info
profile.get
profile.update
ports.list
usb.tree
usb.node
sessions.list
sessions.create
sessions.close
session.write_text
session.write_bytes
session.capture_start
session.capture_stop
capture.import
capture.export
tools.status
task.cancel
sms.encode
sms.decode
observe.parse_config
observe.run
```

后续按阶段增加：

```text
ssh.connect
sftp.list / sftp.read / sftp.write / sftp.upload / sftp.download
telnet.connect
ftp.list / ftp.upload / ftp.download
iperf.run / iperf.stop / iperf.report
mcp.attachments / mcp.attach / mcp.detach / mcp.approve
```

### 7.2 事件

高频串口数据不能走普通事件字符串或 base64。Tauri 端使用二进制 channel：

```text
session.data
  sessionId
  sequence
  bytes

session.state
session.error
task.progress
capture.completed
agent.approval_required
agent.audit_event
```

要求：

- 每个字节流附带单调递增 `sequence`。
- UI 消费慢时不能阻塞串口读取和落盘。
- 原始 capture 直接写入磁盘，UI 接收失败不能造成证据缺失。
- 前端发现序号缺口时必须显示“显示不完整”，不能静默忽略。

### 7.3 兼容适配

第一阶段保留一个 `TauriDesktopBridge`，实现当前 `window.probexDesktop` 所需的基础字段和文件对话框能力。现有 `renderer.js` 可以继续按 `/api/*` 调用 Rust 兼容服务器，之后逐项替换为 typed command。

替换顺序：

1. 健康状态、版本、profile。
2. 串口列表、会话创建、文本/HEX 发送。
3. 串口接收改为 channel。
4. USB、抓取、分析、协议和配置接口。
5. 删除前端 HTTP 兼容调用。

---

## 8. 运行时设计

### 8.1 会话和唯一写者

每个设备通道由一个 `Session` 持有。写操作必须经过：

```text
validate permission
  -> acquire session write lock
  -> execute operation
  -> append audit event
  -> release lock
```

人类、UI、外部 API 和 MCP 使用同一把逻辑写锁。不同来源的写请求不得交错进入同一串口帧。

### 8.2 串口读取

串口读取使用独立 Tokio 任务：

```text
serial reader task
  -> bounded broadcast channel for UI/agent
  -> raw capture writer
  -> line indexer
  -> tracker/pattern scanner
```

- UI channel 可以有界并允许标记丢弃。
- capture writer 不允许静默丢失，使用独立磁盘队列和错误状态。
- 关闭会话时等待 capture flush，并更新元数据。
- DTR/RTS 行为必须与现有 Python 实现保持一致，尤其是打开串口后的低电平设置。

### 8.3 长任务

传输、SSH、iPerf、observe 等操作建模为 `Task`：

- 返回 `task_id`
- 支持取消
- 通过事件报告进度
- 关闭应用时统一取消并清理子进程
- 危险操作在任务开始前请求授权

### 8.4 存储

默认目录：

```text
Windows user data: %LOCALAPPDATA%\probeX
Linux user data:   ~/.probeX
```

可选便携模式：

- 检测 exe 同目录的 `probeX.portable` 标记。
- 如果可写，使用 `<exe-dir>/data`。
- 不写注册表，不要求管理员权限。

只读内置知识库和工具清单应嵌入可执行文件；用户可写内容放 user data 或便携数据目录。

---

## 9. 安全约束

1. 本地 HTTP/WS 只监听 `127.0.0.1`。
2. 所有设备端点和写操作必须校验 token。
3. 外部 agent 只能拿到 scoped attachment token。
4. 危险命令审批由 Rust Core 判定和执行，前端只展示审批界面。
5. shell 调用必须使用 argv 数组，不拼接不可信命令字符串。
6. 审计记录对密码、token、私钥和敏感参数脱敏。
7. 前端 command 白名单化，不提供任意命令透传或任意文件读写 API。
8. 文件选择通过 Tauri dialog 和 Rust 授权路径完成。
9. 发布 exe 必须使用 Authenticode 签名，并生成 SHA-256。
10. 如果公司机器仍拦截未签名程序，需要发布者/哈希白名单；Rust 本身不绕过企业策略。

---

## 10. 分阶段实施

### Phase 0：技术验证与骨架

预计：2–4 个工作日。

任务：

- 创建 Cargo workspace 和 `app/desktop-tauri`。
- 建立最小 Tauri 窗口，加载现有页面的最小副本。
- 实现 `app.info` 和优雅的错误展示。
- 在真实受管 Windows 机器上测试 Rust/Tauri exe 是否能运行。
- 验证 WebView2 是否存在，以及目标机器是否允许便携 exe。
- 建立 Windows x64 构建、签名和哈希脚本。
- 录制 Python 端首批行为 fixture。

验收：

- Tauri exe 在无需安装 Python/Node 的目标机启动。
- 不需要管理员权限。
- 进程树中没有 `python.exe`、`node.exe`、Electron。
- 若测试 exe 仍被策略拦截，立即确认签名或白名单方案后再继续。

### Phase 1：Core 契约与过渡桥

预计：1 周。

任务：

- 定义 domain model、错误码、Tauri command 和事件 schema。
- 建立 `ProbeXService` 空实现和依赖注入。
- 实现 Rust 本地 API 兼容服务器，使现有 renderer 可以连接。
- 实现 Tauri 版 `window.probexDesktop` bridge。
- 建立 frontend adapter，允许同一页面切换 Electron/Rust 后端。
- 增加契约测试和 JSON fixture。

验收：

- Tauri 窗口能加载现有主页面。
- profile、health、version 和基础配置走 Rust。
- 渲染层没有新增 Python/Node 业务调用。
- 现有 Electron 路径仍可作回归参考。

### Phase 2：串口纵向切片

预计：2–3 周。

任务：

- 使用 `serialport` 实现端口枚举和打开/关闭。
- 实现 bytesize、parity、stopbits、flow control、DTR/RTS。
- 实现 text、hex、script 写操作和 line ending。
- 实现串口读取、二进制 channel、会话状态和错误映射。
- 实现会话写锁、审计和关闭清理。
- 将 Terminal、New Session、Sessions 的串口路径切到 Rust。
- Linux 使用 `socat` 建测试串口，Windows 使用真实 COM 或 USB 回环。

验收：

- Windows COMx 和 Linux `/dev/ttyUSB*` 均能连接和收发。
- 文本、HEX、脚本和原始字节发送正确。
- 人类与外部 agent 并发写入不交错。
- 连续接收时 UI 不阻塞 capture 落盘。
- 关闭会话后端口可以被其他程序立即重新打开。
- 现有串口核心测试转换为 Rust 测试并通过。

### Phase 3：Capture、工作区与配置

预计：1–2 周。

任务：

- 实现 workspace/user-data/portable 路径规则。
- 实现 profile、recent sessions、配置导入导出。
- 实现 raw capture、`lines.jsonl`、`meta.json`、sha256 和 trust warnings。
- 实现 capture 有界内存缓冲和磁盘 flush。
- 实现 capture 导入、导出和文件关联。
- 前端 Capture、Log Save、Recent Sessions 改为 Rust API。

验收：

- 长时间运行时内存不随日志无限增长。
- 原始字节与 UI 文本一致，sha256 可校验。
- 关闭应用或会话后 capture 不丢失。
- 重复导入不产生重复副本。
- 配置可以在旧 Electron 和 Rust 版本之间迁移。

### Phase 4：USB 拓扑与设备身份

预计：2 周。

任务：

- Linux sysfs 后端迁入 `probex-device::usb`。
- Windows PnP 后端改用 Win32/PnP API 或封装的系统库，不依赖 Python。
- 实现描述符、接口、复合设备、tty 映射和角色分类。
- 实现 USB tree 的 TTL cache 和节点按需详情。
- 迁移 role/confidence/basis/sibling channels 数据到前端。
- 建立真实 USB tree fixture 和跨平台回归测试。

验收：

- USB 页面不再调用 Python。
- 现有 Linux fixture 输出结构兼容。
- Windows 能正确识别多接口模组的 AT、debug、diag、ADB 候选口。
- 无法识别时明确显示未知和依据，不虚构角色。

### Phase 5：网络协议与外部工具

预计：2–3 周。

任务：

- SSH 使用 Rust SSH 库实现连接、PTY、命令执行和主机密钥校验。
- SFTP/FTP 使用 Rust 客户端实现；RDP 保留系统外部客户端启动。
- Telnet 使用 Rust 流式连接。
- 外部工具清单和 `tools.status` 迁入 Rust，继续按能力名解析。
- 文件传输任务接入统一 Task、进度和取消。
- 前端 Explorer、远程终端和协议面板改用 Rust。

验收：

- SSH 登录、交互 shell、命令、工作目录和 SFTP 浏览可用。
- 密码、私钥和主机密钥错误给出结构化错误。
- 所有子进程由 Rust 管理，应用退出时不会遗留。
- 外部工具缺失时有明确安装提示。

### Phase 6：分析、SMS、Observe 和 iPerf

预计：2–3 周。

任务：

- 迁移日志纯度、失败模式、tracker 和 context pack 为纯 Rust。
- 迁移 AI prompt/evidence 导出，但不在应用内引入模型宿主。
- 迁移 SMS PDU 编解码及测试向量。
- 迁移 observe 配置解析、规则执行和结果结构。
- iPerf 执行、流式解析、报告生成和保存迁入 Rust。
- 前端从结构化 result/event 渲染，不自行复算业务结果。

验收：

- 相同输入在 Python 和 Rust 下得到等价结果；允许的字段差异有明确说明。
- 大日志扫描不一次性阻塞 UI 线程。
- iPerf 停止可取消并清理子进程。
- SMS 编解码通过现有测试向量。

### Phase 7：外部 API、MCP 与 CLI

预计：1–2 周。

任务：

- Rust 本地 HTTP/WS API 完成 `/api/*` 兼容或提供明确的 v2。
- 实现 scoped attachment、审批、审计和 attach 生命周期。
- 用 Rust 重写 MCP stdio 服务，所有工具经 `ProbeXService`。
- 用 Rust CLI 提供自动化入口，按用例而非 Typer 结构实现。
- VS Code 扩展切换到 Rust CLI/MCP；Python 仅作历史兼容资料。

验收：

- 外部 agent 不能绕过 app 直接打开已被 app 持有的端口。
- 每次 agent 写操作都有审计记录。
- attach token 不能扩展到其他会话或重新签发 token。
- MCP 的 serial、log、capture、USB、analysis 工具可用。
- CLI 版本、退出码和 JSON 输出稳定。

### Phase 8：发布收敛与 Python 下线

预计：1–2 周。

任务：

- 删除发布流程中的 PyInstaller、Python source sync 和 Python vendor。
- 删除 Electron 和 Node 生产依赖。
- 清理旧 app-server 兼容代码，只保留 Rust HTTP/MCP 外部适配器。
- 完成 Tauri 图标、窗口菜单、快捷键、拖放和剪贴板。
- 配置 Windows portable 构建、版本号、签名、哈希和发布清单。
- 更新 README、开发文档、Windows runbook 和故障排查。
- 对干净 Windows VM 做完整验收。

验收：

- 发布目录只有签名 exe 和明确的发布说明；不包含 Python/Node/Electron 运行时。
- 进程监视中没有 `python.exe` 或 `node.exe`。
- 在无 Python、无 Node、无管理员权限的机器上双击即可启动。
- 串口、USB、capture、SSH、MCP 的关键闭环全部通过。
- 旧依赖和构建脚本中不存在生产路径引用。

---

## 11. 测试策略

### 11.1 Golden fixtures

在删除对应 Python 模块前，保存输入和结构化输出：

```text
tests/fixtures/
  serial/
  usb/
  sms/
  purity/
  failure_patterns/
  context_pack/
  observe/
  profile/
  capture/
```

Rust 和 Python 的结果由同一测试数据比对。允许变化必须写入迁移说明。

### 11.2 自动化测试

- Rust 单元测试：领域规则、编解码、路径、配置、错误映射。
- 契约测试：Tauri command、HTTP API、MCP schema。
- 集成测试：`socat` 串口、假 SSH/SFTP、USB fixture。
- Windows 测试：真实 COM 回环、设备拔插、DTR/RTS、路径和编码。
- 前端测试：adapter、事件序列缺口、状态切换、错误展示。
- 发布冒烟：便携 exe 启动、版本、health、串口枚举和退出清理。

### 11.3 关键验收回路

每次里程碑至少执行一次：

1. 干净 Windows x64 环境启动便携 exe。
2. 连接一个多接口模组，识别 USB 拓扑和端口角色。
3. 打开 debug UART，连续采集 30 分钟。
4. 发送文本、HEX 和脚本，验证无交错写入。
5. 停止采集，校验 raw capture 和 sha256。
6. 通过外部 MCP attach 会话，执行一次受控写操作和一次 capture。
7. 检查审计记录、权限收回和进程清理。
8. 全程确认没有 `python.exe`、`node.exe` 或 Electron 子进程。

---

## 12. 性能与稳定性目标

首版目标：

- 冷启动到主窗口可交互不超过 3 秒，具体以目标机实测为准。
- 串口 921600 baud 连续接收 30 分钟不丢 capture 字节。
- UI 渲染变慢时只允许显示层丢帧，不允许证据层丢字节。
- 会话关闭后 2 秒内释放串口和读取任务。
- 单会话日志内存使用有上限，长时间运行不线性增长。
- 应用退出后无遗留 SSH、iperf、传输或串口读取进程。
- 发布 exe 在 OFFICE/受管 Windows 环境通过签名和策略验证。

---

## 13. Windows 发布策略

目标产物：

```text
probeX.exe
SHA256SUMS
发布说明
```

要求：

- Windows x64 优先。
- 使用代码签名证书签署 exe。
- 发布前运行 `signtool verify` 或等价校验。
- 不安装服务，不写注册表，不需要管理员权限。
- 默认使用系统 Evergreen WebView2；启动时检测并给出明确修复说明。
- 如果目标环境不能保证 WebView2，评估固定版本 WebView2 方案，但这会增加发布目录体积，不再是严格单文件。
- 便携模式数据目录必须可预测，且不污染只读安装目录。

---

## 14. 里程碑

| 里程碑 | 内容 | 退出条件 |
| --- | --- | --- |
| M0 | Tauri 骨架和策略验证 | 目标 Windows 机器可运行，签名方案明确 |
| M1 | Rust 串口纵向切片 | 连接、收发、关闭和 capture 全链路可用 |
| M2 | 存储与证据 | profile、workspace、raw capture、导入导出可用 |
| M3 | USB 设备身份 | USB tree、角色和端口映射可用 |
| M4 | 远程协议 | SSH/SFTP/Telnet/FTP 关键路径可用 |
| M5 | 分析与工具 | 日志分析、SMS、Observe、iPerf 可用 |
| M6 | 外部接口 | HTTP/WS、MCP、CLI、attach 和审计可用 |
| M7 | Python/Electron 下线 | 干净机器单 exe 全链路验收通过 |

建议里程碑串行推进。M1 未通过真实 Windows COM 测试前，不投入大规模 UI 或协议迁移。

---

## 15. 参考工作量

以下为 1–2 名熟悉 Rust 和桌面端工程师的粗略估算，Phase 0 完成后应重新校准：

| 阶段 | 估算 |
| --- | ---: |
| Phase 0 技术验证 | 2–4 天 |
| Phase 1 Core 契约 | 1 周 |
| Phase 2 串口切片 | 2–3 周 |
| Phase 3 存储与证据 | 1–2 周 |
| Phase 4 USB | 2 周 |
| Phase 5 协议与外部工具 | 2–3 周 |
| Phase 6 分析与工具 | 2–3 周 |
| Phase 7 API/MCP/CLI | 1–2 周 |
| Phase 8 发布收敛 | 1–2 周 |

总计约 10–16 工程师周，不包含大规模 UI 重设计、未知企业安全审批和硬件兼容性调试。

---

## 16. 风险与应对

| 风险 | 影响 | 应对 |
| --- | --- | --- |
| Tauri exe 仍被企业策略拦截 | 无法一键启动 | Phase 0 先验证；准备签名和白名单流程 |
| WebView2 在目标机缺失 | 窗口无法启动 | 启动检测、修复说明；必要时固定运行时 |
| 串口 DTR/RTS 行为与 Python 不一致 | 模组复位或 shell 不可用 | 建立真实硬件和回环测试，逐项对齐 |
| 高频串口导致 IPC 或 UI 过载 | 卡顿或显示丢失 | 二进制 channel、独立 capture 队列、有界 UI 缓冲 |
| Windows USB 枚举复杂 | 角色识别回归 | fixture + 真机矩阵 + 明确未知状态 |
| SSH PTY 行为差异 | 远程终端交互异常 | 专项测试 Tab、方向键、颜色、粘贴和退出 |
| 前端大量直接 `/api` 调用 | 迁移接口重复 | 先做 adapter，再按纵向功能替换 |
| Python 行为差异 | 数据格式或分析结果变化 | golden fixtures 和双实现比对 |
| 迁移范围膨胀 | 长期无法发布 | 冻结新功能，按里程碑交付，不并行开多面 |

---

## 17. 明确非目标

首轮迁移不做：

- 大规模 UI 视觉重设计。
- 在同一阶段重写所有协议和所有页面。
- 在 app 内引入新的 AI 模型宿主。
- 为 Rust Core 同时维护第二套 Node 业务实现。
- 把 Python 源码嵌入 Rust 后继续作为生产后端。
- 用改名或混淆方式规避企业安全策略。

---

## 18. Definition of Done

满足以下条件才算完成本计划：

- [ ] Windows x64 发布为一个签名便携 exe。
- [ ] 目标机无需安装 Python、Node.js 或管理员权限。
- [ ] 发布时进程树中没有 `python.exe`、`node.exe` 和 Electron。
- [ ] 所有设备和业务执行入口都进入 `ProbeXService`。
- [ ] 前端没有设备、shell、文件持久化和业务规则实现。
- [ ] 串口、USB、capture、SSH、MCP 关键闭环通过真实环境验收。
- [ ] 外部 API/MCP 的授权、审批和审计由 Rust Core 统一执行。
- [ ] golden fixture 和跨平台测试通过。
- [ ] PyInstaller、Python vendor 和 Electron 生产依赖已移除。
- [ ] 文档、构建、签名和故障排查流程完整。
