# probeX 产品定位与实施计划

> 定位一句话：**probeX 是调试端口的所有者与记录者。你用你习惯的 agent（Claude Code、Codex、自研脚本），它保证端口只有一个写者、每一次操作都被授权和记录、每一段日志都可溯源，并把这份证据交给人或交给下一个 agent。**

本文基于当前代码（`main` @ 2d7aaa3）逐项核对后写成，凡引用都标注了文件与函数，便于实施时对照。

---

## 1. 区间定义：硬件 — 工具 — 人 — 软件

把调试现场拆成四个角色，看清谁缺什么：

| 角色 | 它在做什么 | 它的痛点 | probeX 的角色 |
|---|---|---|---|
| **硬件** | 模组 / 板子，暴露 debug UART、AT 口、ADB、SSH、网络 | 不同口用途不同，接错口、拔插、重启都改变状态 | **端口身份识别**：这是 AT 口还是诊断口，依据是什么 |
| **工具** | 串口终端、adb、ssh、iperf、抓包 | 每个工具一套上下文，日志散落，人肉搬运 | **统一持有与采集**：一个会话模型接所有通道，原始字节落盘 |
| **人** | 决定调试方向、判断风险、做硬件动作（插拔、上电） | 反复抓日志、复制粘贴给 AI、AI 给了答案又要手动验证 | **授权的边界**：把端口交给 agent 的决定权、随时收回、看到全过程 |
| **软件** | SDK 源码、构建产物、测试脚本（外部 agent 所在） | 看不到硬件状态；即使拿到 log 也不知道可信度 | **证据接口**：MCP 工具 + 可溯源 capture 包 |

区间里现在缺的三段，正好是这份计划要补的：

1. **硬件 → 工具**：只知道「这是串口」，不知道「这是哪个用途的口」，多通道设备没有聚合概念；ADB 只有识别、没有接入。
2. **工具 → 人**：人抓的 log 没有证据结构，分享出去后对方无法继续分析；抓取物的生命周期（内存、落盘、关闭会话）不可靠。
3. **软件 → 硬件**：外部 agent 通过 MCP 能发命令，但部分工具绕过 app 直接开端口；agent 的操作只剩一个计数器，没有可回放的过程记录。

---

## 2. 产品定位修正

### 2.1 一句话定位

> **调试端口的所有者与记录者。**

app 不承载 agent，不替用户选模型，不做聊天。它只做四件事：

1. **持有端口**（serial / adb / ssh / telnet 统一为「调试通道」）
2. **授权与审计**（scoped token、一写者规则、危险命令审批、全程事件记录）
3. **存证**（raw 字节 + sha256 + 行时间线 + 完整性标注，人抓和 agent 抓同一条管线）
4. **交接**（同一份证据可以给人看、导出、或交给下一个 agent 继续分析）

### 2.2 与现状的差距（已核对代码）

| # | 差距 | 证据 | 影响 |
|---|---|---|---|
| G1 | routed MCP 暴露了绕过 app 的工具 | `src/mcp_server.py` `_tool_observe_run`（`:671`，`SerialEngine.open()` 在 `:690`）自己开端口；`_tool_ssh_exec` 完全本地执行；`scan_log` 接受任意路径 | 外部 agent 可在 app 不知情时抢读 tty，破坏「唯一持有者」契约 |
| G2 | 操作过程只有计数，没有记录 | `app-server.js` `touchAgentAttachment`（`:519`）只写 `lastUsedAt` 和 `toolCalls += 1` | 「记录 AI 操作端口的过程」无法兑现；事故无法回放 |
| G3 | 人的 Capture 不是证据 | `saveSessionCapture`（`:5655`）把内存 `logText` 写 txt，无 raw、无 sha256、无 provenance | 人分享的日志无法被 agent 继续分析；两条路径信任度不对等 |
| G4 | `session.logText` 无上限 | `app-server.js:1952`、`:6148`、`:6237`、`:6406` 直接 `+=`，全进程常驻 | 长时间调试内存膨胀；关闭会话即永久丢失 |
| G5 | attach 仅支持 serial | `app-server.js:839` `ATTACH_UNSUPPORTED_SESSION` | 模组 Linux 下最顺手的 SSH 通道无法交给 agent |
| G6 | 端口角色不下发 | `roleLabel` / `roleConfidence` / `roleBasis` 只到**新建会话的端口列表项**（`app-server.js:5497`）；`agentSessionInfo`（`:4061`）不含 role；会话胶囊靠 `isLikelyAtPort`（`renderer.js:4503`）先查 `role`、查不到再按名字/描述猜 | agent 不知道该用 AT 还是 debug 命令集；UI 也在重新猜已有数据 |
| G7 | ADB 未接入 | 仅 `src/usb/roles.py` 识别「ADB 口」；`iperfHelperTools`（`app-server.js:2564`）探测了 `adb` 但不用于调试。`src/data/tools/` 无 adb.toml | Android 系模组最常见的日志源缺失 |
| G8 | 审批卡片寄居 assistant 面板 | `renderAgentConfirmCard`（`renderer.js:5789`）往 `#chat-thread` 插卡片 | 删面板即删审批 UI |
| G9 | 无导入入口（UI / MCP） | `CaptureStore.import_file` 存在（`capture_store.py:218`），但桌面端无端点、MCP 无工具 | 收到别人分享的证据无法直接分析 |
| G10 | 证据落点不可控 | `cliCommand`（`app-server.js:2283`）把 CLI 的 cwd 设为 repoRoot / CLI 所在目录 / bundled source，app 从未设置 `PROBEX_OUTPUT_DIR`；`workspace_paths.resolve_project_root()` 会找到哪个含 `src/cli.py` 的树，证据就落在那里 | 开发态、安装态、便携版三种安装的 capture 落点不同，用户无法指定「我的证据放在哪」 |

### 2.3 明确的非目标

- 不做 agent 宿主：删除 probeX Assistant（含 Ask、headless agent、Ollama、`aiToolSelect`）。外部 agent 在用户自己的 SDK 目录里运行，天然拥有代码。
- 不做通用运维台：RDP / FTP / 远程编辑器降为命令面板条目，不占一级入口。
- 不维护多前端：VS Code 扩展冻结（不影响本计划）。
- 不把 iperf / SMS 删掉，但换成「agent 可调用的一次性任务 + 报告」，不再是一级页面。

### 2.4 为什么这个定位站得住

- **竞争者都不在这一层**：SecureCRT / MobaXterm 是终端，不接 agent；VS Code 串口插件是编辑器附属品，没有证据与审计；AI 编码工具看得到代码、摸不到硬件。probeX 处在「两端都成熟、中间空着」的位置。
- **壁垒是别人不愿意做的脏活**：DTR/RTS 电平语义、复合设备端口角色识别、跨平台串口占用、原始字节与行时间线、一写者规则与审批。这些是硬件现场的常识，不是通用软件团队会主动补的。
- **agent 生态越大，它越值钱**：用户用 Claude Code / Codex / 自研脚本都行，probeX 不需要跟进模型和 CLI 的迭代，只维护 MCP 契约。这也让 app 不会被某一个 agent 绑定。
- **证据可以流通**：capture 包是内容寻址的，能给人、给同事、给下一个 agent，还能跨机器导入。这比「一个更漂亮的串口界面」更难被替代。

### 2.5 产品面契约（定表面）

| 表面 | 放什么 | 判定规则 |
|---|---|---|
| **一级模式**（rail） | Sessions、Terminal、Explorer、Agent 接入、Settings | 与「持有端口 / 授权 / 看证据」直接相关 |
| **底部面板** | Problems、Markers、Filter、Events、AI 操作记录 | 都是「对当前会话的观察或审计」 |
| **工具抽屉 / 命令面板** | iPerf3、SMS PDU、RDP、远程编辑器、文件传输、USB Tree | 配件；不占用一级导航 |
| **MCP 工具** | 与上面能力一一对应，能被 agent 调用 | 每个工具都必须经 app 路由并留痕 |

以后每加一个功能，先问：它属于哪一栏？答不出来的，先不放进 UI。

---

## 3. 目标架构

```
                   ┌─────────────────────────────────────────┐
                   │  外部 agent（用户自己启动）               │
                   │  Claude Code / Codex / 自研脚本           │
                   │  cwd = 用户的 SDK 源码                     │
                   └───────────────┬─────────────────────────┘
                                   │ MCP (stdio)
                   ┌───────────────▼─────────────────────────┐
                   │  probex mcp --session-endpoint …         │
                   │  只暴露经 app 路由的工具：                 │
                   │  serial_send / serial_capture /          │
                   │  serial_read / session_info /            │
                   │  capture_import / log_* / skill_search   │
                   └───────────────┬─────────────────────────┘
                                   │ HTTP + scoped token（只认本会话）
                   ┌───────────────▼─────────────────────────┐
                   │  probeX 桌面 app（端口所有者）            │
                   │  ├─ Channel: serial / adb / ssh / telnet │
                   │  ├─ Session: 一个会话 = 一个 channel      │
                   │  ├─ Device: 同一物理设备聚合多通道         │
                   │  ├─ Audit: sessions/<id>/events.jsonl     │
                   │  └─ Capture: 统一 CaptureStore 管线       │
                   └───────────────┬─────────────────────────┘
                                   │
          ┌────────────────────────┼─────────────────────────┐
          │                        │                         │
    ┌─────▼─────┐          ┌───────▼───────┐         ┌───────▼───────┐
    │ debug UART│          │ ADB (shell/   │         │ SSH / Telnet  │
    │ AT / diag │          │ logcat)       │         │ 模组 Linux 侧  │
    └───────────┘          └───────────────┘         └───────────────┘
```

关键原则：

1. **app 是唯一写者**。任何通道的写操作（人的、agent 的）都经过 `withSessionWrite` + 审计。
2. **所有工具都经 app 路由**。routed 模式没有「本地直连硬件」的工具；需要本机执行的能力（如 `ssh_exec`）必须绑定到 app 内的会话。
3. **证据同源**。人抓、agent 抓、导入的日志都进 `CaptureStore`，产出相同结构的 capture 包。
4. **交接是一等公民**。attach 列表 = 当前谁持有这个端口；会话级事件日志 = 发生过什么；证据包 = 可以给谁。

---

## 4. 分阶段计划

总原则：**先补契约漏洞，再做证据，再扩通道，最后收产品面。** 每个阶段都可独立交付、独立验证，不并行开面。

### Phase 0：止血与契约（约 1 周，最高优先）

目标：让「app 唯一持有端口」这句话在代码里成立。

| 任务 | 改动点 | 验收 |
|---|---|---|
| P0-1 routed 模式收口 | `src/mcp_server.py`：`tool_definitions()` 在 `_routing is not None` 时只返回经 app 路由的工具；`observe_run` 改为通过 app 会话 tap 采集（或 routed 模式下拒绝并说明）；`ssh_exec` 退出 routed 模式 | 外部 attach 后调 `observe_run` / `ssh_exec` 不再能绕开 app；有单测 |
| P0-2 附件审计落盘 | `app-server.js`：新增 `auditSessionEvent(session, {holder, tool, args, result, captureId})`，写 `sessions/<sessionId>/events.jsonl`；在 `agent-exec` / `agent-capture` / 人的 `send-*` 三处调用；参数做脱敏（沿用 Events 的 redact 规则） | 一次 attach 会话后，`events.jsonl` 能还原：谁在什么时间发了什么、回了什么、对应哪个 capture |
| P0-3 人/agent 写入互斥 | 人的 `send-text` / `send-hex` / `send-raw` 直接调 `writeBridgePayload`（`:3619`），**没有**经过 `withSessionWrite`（`:3656`，目前只有 agentExec 在用），人和 agent 并发写时三写帧会交错。把三条人类路由也包进 `withSessionWrite`；UI 在终端与胶囊上显示「agent 持有中」 | 人、agent 同时发命令时，字节不交错；UI 明确显示持有者 |
| P0-4 审批脱离面板 | 把 `renderAgentConfirmCard` 的输出改为全局通知层（标题栏下方横幅 + 模态），不依赖 `#chat-thread` | 关闭 / 删除 assistant 面板后，危险命令仍可审批 |
| P0-5 删除 agent 宿主 | 删 `handleAiAsk`、`startAgentTask`、`invokeOllama`、`/api/ai/*`、`/api/agent/run|stop`、`ai-assistant-panel` 及其 CSS/测试；**保留** `/api/agent/:id/confirm`（外部 attach 的审批也走它）与 `agent.command` 广播（附件路径已在用）；`agent.ended` / 交接卡片是 headless 专属，一并删除 | app-server 与 renderer 行数显著下降；`/api/capabilities` 不再宣称 AI 能力 |

> P0-5 依赖 P0-4。删除后，`agent-exec` / `agent-capture` / `agent-session` 三条路由成为唯一 agent 入口（保留，供 attach 使用）。

### Phase 1：证据面（约 1–2 周）

目标：人抓的和 agent 抓的是同一种东西，导出即证据。

| 任务 | 改动点 | 验收 |
|---|---|---|
| P1-1 统一 capture 管线 | `POST /api/serial/:id/capture` 不再 `saveSessionCapture` 写 txt，改为调用 CLI 的 capture 入库路径（通过 session tap 采集一段时间窗口，或导出当前 logText 并 `CaptureStore.import_file`）；返回 `capture_id` + provenance | 人的 Capture 卡片展示 raw 字节数、sha256 前缀、`trust_warnings`、行数；与 agent capture 的卡片同组件 |
| P1-2 会话日志有界 | `session.logText` 改为有界环形缓冲（例如 8 MB）+ 同时写 `sessions/<id>/raw.bin`；关闭会话时自动落一份 capture | 连续调试 24h 内存稳定；关闭会话后日志可回看 |
| P1-3 证据包导出 | 新增「导出证据」：打包 capture 目录（`raw.bin` + `lines.jsonl` + `meta.json`）+ 人可读 `.md` 报告为 zip；保留纯 `.log` 导出作为兼容选项 | 收到 zip 的人解压后能直接交给 agent |
| P1-4 证据导入 | 新增 `POST /api/capture/import`（接收文件路径或上传）+ MCP 工具 `capture_import`；复用 `CaptureStore.import_file` 的内容寻址语义 | 导入后立即能用 `log_grep` / `log_slice` / `scan_log` 分析；重复导入不产生副本 |
| P1-5 证据与问题关联 | Problems / Markers 命中时记录 `capture_id` + 行号范围，点击跳转到 capture 的对应片段 | 每个问题都能点回原始字节 |

### Phase 2：端口面（约 2 周）

目标：从「串口工具」变成「调试通道工作台」。

| 任务 | 改动点 | 验收 |
|---|---|---|
| P2-1 通道抽象 | `Session` 增加 `channelType`（serial / adb / ssh / telnet）；新增 `Channel` 适配层，统一 `read` / `write` / `capture` / `close`；先包裹现有 serial 与 ssh 实现，行为不变 | 现有测试全绿；`agent-exec` / `agent-capture` 改为面向 Channel |
| P2-2 ADB 接入 | 新增 `src/adb_engine.py`（复用 `tools.require_tool("adb.session")` + `src/data/tools/adb.toml`）：`devices`、`logcat`（流式）、`shell`；app 侧新增会话类型 `adb`；MCP 新增 `adb_shell`、`adb_logcat_capture`（走 app 会话） | 能列出 Android 设备、实时看 logcat、让 agent 通过 MCP 执行 `adb shell` 并抓取片段 |
| P2-3 SSH attach | 移除 `ATTACH_UNSUPPORTED_SESSION` 对 ssh / telnet 的限制；SSH 会话的 `ssh_exec` 改为经 app 路由（app 内执行，审计） | 外部 agent 能 attach 到 SSH 会话并执行命令，全程被记录 |
| P2-4 设备聚合 | 会话列表按 `usb_path` / 设备聚合：一个设备下显示 debug UART、AT、ADB 等通道，标出角色与依据（复用 `sibling_ports` / USB 拓扑） | 多口模组一眼看清「这是同一个设备的哪几个口」 |
| P2-5 角色下发 | `agentSessionInfo` 增加 `role` / `role_basis` / `role_confidence` / `sibling_channels`；`buildAgentPrompt` 移除后，MCP `session_info` 描述里声明角色 | agent 首次调用 `session_info` 即知道端口用途 |
| P2-6 固件传输入 MCP | 新增 MCP 工具 `serial_transfer`（raw / xmodem / ymodem / zmodem），绑定到 attach 的会话，危险动作走审批 | agent 能完成「定位 → 推固件 → 验证」闭环 |

### Phase 3：产品面收敛（约 1 周）

目标：入口与定位一致，用户第一次打开就知道这是什么。

| 任务 | 改动点 | 验收 |
|---|---|---|
| P3-1 首页重写 | 首页文案改为定位句；主卡片：**连接端口**、**当前会话与持有者**、**最近证据**；工具抽屉只放配件 | 首页不再出现 8 个平级导航（当前 `data-home-nav` 8 项） |
| P3-2 交接中心 | 新面板「Agent 接入」：当前 attach 列表（谁、读写、剩余时间、调用次数）、一键生成配置、审计日志入口 | 用户在一个地方完成「交给 agent / 收回 / 看它做了什么」 |
| P3-3 入口收敛 | rail 收为 5 个：Sessions、Terminal、Explorer、Agent、Settings；iperf / SMS / RDP / 编辑器 / 文件传输进命令面板与 MCP 工具 | 一级入口与定位一致 |
| P3-4 状态栏语义 | 状态栏显示：当前会话、通道类型、端口角色、持有者（人 / 某个 attach / 多个） | 不看列表也知道「谁现在握着这个口」 |
| P3-5 文档更新 | README 定位句；`docs/mcp-server.md` 增加 routed 模式工具清单与审计说明；新增 `docs/evidence-format.md` | 新用户按文档能复现一次完整闭环 |

### Phase 4（后续）：增强，不阻塞定位

- ADB 字节流与 logcat 结构化（按 tag / level 过滤、导出为 capture）
- diag（QXDM）口原始采集：先只做「原始字节 capture + 不被串口解析器破坏」，不做报文解码
- 符号化：capture 中的栈回溯配合用户提供的 vmlinux / System.map 符号化（外部工具，不做内置解析）
- 知识库与失败模式关联 capture_id，形成「问题 → 证据 → 建议」链

---

## 5. 验证方法：用一条真实调试回路验收

每个阶段结束都跑同一条回路（建议做成手工验收清单 + 一个自动化冒烟脚本）：

1. 连接一个多口模组：debug UART（serial）、AT 口（serial）、模组 Linux（SSH）、ADB。
2. 在 app 里看到它们被聚合为「一个设备的多个通道」，每个通道带角色与依据。
3. 人在 debug UART 上抓 60 秒 → 得到 capture 包（sha256、trust_warnings）。
4. 把 SSH 会话 attach 给外部 Claude Code（cwd = SDK 目录）→ agent 调 `session_info` 得知角色 → 用 `serial_send` 发 AT 命令 → 用 `adb shell` 看进程 → 用 `serial_capture` 抓日志。
5. 在「Agent 接入」面板看到：谁持有、发了什么、对应哪个 capture；点开审计日志可回放。
6. 导出证据包 → 发给同事 → 同事导入后 `log_grep` 直接分析。
7. 全程结束，收回权限，会话关闭后日志仍在。

任何一步断裂，问题一定在 Phase 0–3 的某个具体任务里，而不是「功能不够多」。

---

## 6. 风险与取舍

| 风险 | 说明 | 缓解 |
|---|---|---|
| 删除 assistant 范围大 | `renderer.js` 中 assistant 相关引用约 46 处，涉及聊天流、AI Trace、审批卡片 | 分两步：先 P0-4 迁移审批，再删面板；保留 `agent.command` 事件驱动终端 `[ai]` 行 |
| 统一 capture 改造成本 | 人的 capture 走 CLI 需要 bridge 或导入，二者都有边界条件 | 先用 `CaptureStore.import_file` 接收 `logText` 快照（低风险），再逐步改为 live tap |
| ADB 设备与串口设备混淆 | `adb devices` 的序列号与 USB 路径需要映射 | 用 `adb devices -l` 的 `usb:` 字段 + 现有 USB 拓扑匹配；匹配不到时明确显示「未能关联」 |
| SSH attach 的权限面 | SSH 会话下 agent 能执行任意命令，风险高于串口 | 默认只读 attach；写模式需显式选择；危险命令审批沿用串口规则并扩展到 shell 命令模式 |
| 多设备并发 | 多通道聚合后，多设备同时 attach 的 UI 复杂度上升 | 先按「一个设备一个面板」呈现；同时 attach 多于一个设备时给出明确列表 |

---

## 7. 里程碑

| 里程碑 | 内容 | 判定标准 |
|---|---|---|
| M1（止血） | Phase 0 完成 | routed 工具无法绕过 app；附件审计可回放；审批不依赖面板；assistant 已删 |
| M2（证据） | Phase 1 完成 | 人/agent 的 capture 同构；证据包可导出、可导入、可继续分析 |
| M3（端口） | Phase 2 完成 | serial + adb + ssh 都能作为调试通道 attach 给 agent |
| M4（收敛） | Phase 3 完成 | 首页/入口/状态栏与定位一致；文档可复现闭环 |

建议按 M1 → M2 → M3 → M4 串行推进，不并行加面。M1 完成前不要做任何新功能页面。

---

## 附：逐项代码索引（供实施时定位）

- 外部 attach 范围：`app/desktop/app-server.js` `attachmentAllowsRoute`、`routeRequest` 中的 attachment 分支
- 附件审计点：`touchAgentAttachment`（`app-server.js:519`）、`agentExec`、`agentCapture`、人的 `send-text` / `send-hex` / `send-raw`
- routed MCP 工具：`src/mcp_server.py` `tool_definitions()`、`_tool_observe_run`、`_tool_ssh_exec`
- 人的 capture：`app/desktop/app-server.js` `saveSessionCapture`（`:5655`）、`resolveCaptureOutputPath`
- capture 存储：`src/capture_store.py` `CaptureStore`、`import_file`（`:218`）
- 端口角色：`src/usb/roles.py`、`app/desktop/app-server.js` `loadPortsPayload`、`agentSessionInfo`
- 审批：`app/desktop/app-server.js` `requestAgentApproval`、`AGENT_DANGEROUS_COMMANDS`、`AGENT_APPROVAL_TIMEOUT_MS`
- 删除对象：`handleAiAsk`、`startAgentTask`、`invokeOllama`、`ai-assistant-panel`、`/api/ai/*`、`/api/agent/run`、`/api/agent/:id/stop`（`/confirm` 保留，attach 审批共用）
