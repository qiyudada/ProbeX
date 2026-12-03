# probeX 产品定位与实施计划

> 定位一句话：**probeX 是调试端口的所有者与记录者。你用你习惯的 agent（Claude Code、Codex、自研脚本），它保证端口只有一个写者、每一次操作都被授权和记录、每一段日志都可溯源，并把这份证据交给人或交给下一个 agent。**

本文基于 `main` @ `3626a26` 逐项核对（v1 基于 `2d7aaa3`，行号已漂移）。**v2 只改三件事**：

1. 正面回答"通用串口 MCP 已经存在，probeX 是否多余"（§1）。
2. 把阶段顺序改为**先补契约、再做最小证据、然后用两周现场使用决定后面做不做**（§4）。
3. 修正复核代码时发现的事实错误，并补上 v1 漏掉的写路径与删除依赖（§3）。

行号以该提交为准；实施时以函数名为准。

---

## 1. 先回答：通用串口 MCP 已经有了，probeX 多余吗

不多余，但只在很窄的一层不多余。

**品类现状。** 社区已有 serial MCP 服务器（npm / PyPI 上的 `mcp-server-serial`、`serial-mcp-server` 一类），工具就是 `list_ports / open / read / write / close`，实现是给 pyserial 或 serialport 套壳。这类东西会越来越多、越来越便宜。probeX 永远不该在"AI 能发 AT 命令"这件事上竞争——那是商品。

**它们不碰的三件事，恰好是硬件现场的真问题：**

| 问题 | 为什么通用串口 MCP 不解决 |
|---|---|
| 端口只能有一个写者 | 它们自己打开端口，和终端、和另一个 agent 抢同一个 tty；进程退出才释放 |
| agent 干了什么 | 只有调用方的聊天记录，没有设备侧时间线；事故无法回放 |
| 证据能交接 | 抓到的文本没有 raw 字节、没有来源、没有完整性标注；换个人或换个 agent 就读不懂 |

**更关键的是：agent 的 Bash 本来就跑得动 adb、ssh、串口脚本。** 所以"把现成 CLI 包一层"本身不构成价值。probeX 的价值必须落在 Bash 拿不到的地方：端口所有权、授权与审批、可溯源的证据。

**由此得到三条件功能判据。** 以后每个新功能先过这三问，任何一问答不上就先不做：

1. agent 用 Bash / 原生 CLI 是不是已经能做？能 → 不做。
2. 如果做，它是否落在"所有权 / 审计 / 证据"三层里？不在 → 不做。
3. 它服务的是不是已经出现的真实需求（有人开口要，而不是"做全一点"）？不是 → 记录在案，等触发条件（§4 Phase 3）。

第 3 条是 v1 缺的，也是 v2 把大量计划挪进条件区的原因。

**这个定位的壁垒**不在功能多，而在别人不愿做的脏活：DTR/RTS 电平语义、复合设备端口角色识别、跨平台串口占用、raw 字节与行时间线、一写者规则与审批。这些是硬件现场的常识，不是通用软件团队会主动补的。

---

## 2. 区间与定位（v1 判断保留）

把调试现场拆成四个角色：

| 角色 | 它在做什么 | 它的痛点 | probeX 的角色 |
|---|---|---|---|
| **硬件** | 模组 / 板子，暴露 debug UART、AT 口、ADB、SSH、网络 | 不同口用途不同，接错口、拔插、重启都改变状态 | **端口身份识别**：这是 AT 口还是诊断口，依据是什么 |
| **工具** | 串口终端、adb、ssh、iperf、抓包 | 每个工具一套上下文，日志散落，人肉搬运 | **统一持有与采集**：一个会话模型接所有通道，原始字节落盘 |
| **人** | 决定调试方向、判断风险、做硬件动作 | 反复抓日志、复制粘贴给 AI、AI 给了答案又要手动验证 | **授权的边界**：把端口交给 agent 的决定权、随时收回、看到全过程 |
| **软件** | SDK 源码、构建产物、测试脚本（外部 agent 所在） | 看不到硬件状态；即使拿到 log 也不知道可信度 | **证据接口**：MCP 工具 + 可溯源 capture 包 |

app 只做四件事：

1. **持有端口**（serial / adb / ssh / telnet 统一为「调试通道」）
2. **授权与审计**（scoped token、一写者规则、危险命令审批、全程事件记录）
3. **存证**（raw 字节 + sha256 + 行时间线 + 完整性标注，人抓和 agent 抓同一条管线）
4. **交接**（同一份证据可以给人看、导出、或交给下一个 agent 继续分析）

### 明确的非目标

- **不做 agent 宿主**：删除 probeX Assistant（含 Ask、headless agent、Ollama、`aiToolSelect`）。外部 agent 在用户自己的 SDK 目录里运行，天然拥有代码。
- **不包装 agent 自己能跑的命令**：adb / ssh / 常规 shell 是 agent 的 Bash 的活；probeX 只为它们提供"经会话路由 + 审计"的入口，且仅在真实需求出现时做（§4 Phase 3）。
- **不做通用运维台**：RDP / FTP / 远程编辑器降为命令面板条目，不占一级入口。
- **不维护多前端**：VS Code 扩展冻结。
- **不把 iperf / SMS 删掉**，但换成「agent 可调用的一次性任务 + 报告」，不再是一级页面。

### 产品面契约

| 表面 | 放什么 | 判定规则 |
|---|---|---|
| **一级模式**（rail） | Sessions、Terminal、Explorer、Agent 接入、Settings | 与「持有端口 / 授权 / 看证据」直接相关 |
| **底部面板** | Problems、Markers、Filter、Events、AI 操作记录 | 都是「对当前会话的观察或审计」 |
| **工具抽屉 / 命令面板** | iPerf3、SMS PDU、RDP、远程编辑器、文件传输、USB Tree | 配件；不占用一级导航 |
| **MCP 工具** | 与上面能力一一对应，能被 agent 调用 | 每个工具都必须经 app 路由并留痕 |

以后每加一个功能，先过 §1 的三问，再问它属于哪一栏；答不上来的先不放进 UI。

---

## 3. 与现状的差距（逐项核对 @ 3626a26）

| # | 差距 | 证据（@3626a26） | 影响 |
|---|---|---|---|
| G1 | routed 暴露面比 v1 记录的大 | `tool_definitions()`（`mcp_server.py:1294`）在 routed 下只隐藏 `serial_list_ports` / `usb_device_tree`（`:1286`）；`observe_run`（`:714`，自己 `engine.open()` 在 `:734`）、`ssh_exec`（`:770`）、`scan_log`（`:797`）仍被广告；`call_tool`（`:1276`）不校验路由，隐藏只是表面功夫。`log_*` 的 capture 参数经 `CaptureStore.resolve`（`capture_store.py:292`）也接受普通文件路径 | attach token 名义上"只认本会话"，实际 blast radius 是整个 MCP 进程的本机权限：可抢端口、可 SSH 任意主机、可读任意路径 |
| G2 | 操作过程只有计数，没有记录 | `touchAgentAttachment`（`app-server.js:542`）只写 `lastUsedAt` 与 `toolCalls += 1` | 「记录 agent 操作端口的过程」无法兑现；事故无法回放 |
| G3 | 人的 Capture 不是证据 | `saveSessionCapture`（`:5788`）把内存 `logText` 写 txt，无 raw、无 sha256、无 provenance | 人分享的日志无法被 agent 继续分析；两条路径信任度不对等 |
| G4 | `session.logText` 无上限 | 追加点 `:2043`、`:6281`、`:6370`、`:6539`，无截断、无落盘 | 长时间调试内存膨胀；关闭会话即永久丢失 |
| G5 | attach 仅支持 serial | `:875` `ATTACH_UNSUPPORTED_SESSION` | SSH 通道无法交给 agent（是否要做见 Phase 3） |
| G6 | 端口角色不下发给 agent | `role` / `role_confidence` / `role_basis` 已由 `enrichSerialPort`（`:5621`）下发到端口列表；但 `agentSessionInfo`（`:4153`）不返回 role；`renderer.js` 的 `isLikelyAtPort`（`:4508`）先查 `role`、查不到再按名字猜 | 差距在"agent 不知道"，不在"UI 拿不到"；修它是 `agentSessionInfo` 加字段 |
| G7 | ADB 未接入 | 仅在能力探测里出现（`:2656`）；无 `src/data/tools/adb.toml`、无引擎 | Android 系模组的日志源缺失（是否要做见 Phase 3） |
| G8 | 审批卡片寄居 assistant 面板 | `renderAgentConfirmCard`（`renderer.js:5857`）经 `addAgentCard`（`:5505`）插入 `els.chatThread`。**另外：MCP attach 入口按钮（`index.html:1295` `#mcp-attach-open`）也在同一个 assistant 面板头部** | 删面板会同时删掉审批 UI **和 attach 入口**——v1 的 P0-5 没列这个依赖 |
| G9 | 无导入入口（UI / MCP） | `CaptureStore.import_file` 存在（`capture_store.py:218`），桌面端无端点、MCP 无工具 | 收到别人分享的证据无法直接分析（是否要做见 Phase 3） |
| G10 | 证据落点不可控 | `cliCommand`（`app-server.js:2375`）把 CLI 的 cwd 设为 repoRoot / CLI 所在目录 / bundled source，app 从未设置 `PROBEX_OUTPUT_DIR` | 开发态、安装态、便携版三种安装的 capture 落点不同，用户无法指定「我的证据放在哪」 |
| G11 | 写路径不止三条，全部绕过互斥 | 除 `send-text` / `send-hex` / `send-raw`（`:1182` / `:1192` / `:1202`）外，`send-script`（`sendScriptLines` `:5763`）与 `send-file`（`streamFileToSession` `:4800`，写点 `:4867`）也直接调 `writeBridgePayload`（`:3711`），全部绕过 `withSessionWrite`（`:3748`） | v1 的 P0-3 漏了后两条；人、agent、文件传输三方可交错写帧 |

---

## 4. 分阶段计划（重排）

总原则改为：**先补契约，再做最小证据，然后用两周现场使用决定后面做不做。** 不再一次性排满四个阶段；Phase 3 全部按触发条件进入，不排期。

### Phase 0：止血（约 1 周，最高优先）

目标：让「app 唯一持有端口」这句话在代码里成立。这一阶段的三个任务不是产品决策，是真 bug，无论定位怎么变都该修。

| 任务 | 改动点 | 验收 |
|---|---|---|
| P0-1 routed 收口（三层） | `mcp_server.py`：（a）定义层——routed 下只广告经 app 路由的工具，改成**白名单**而不是 v1 的"隐藏两个"；（b）调度层——`call_tool` 在 routed 下拒绝白名单以外的名字；（c）参数层——routed 下 `log_*` / `scan_log` 只接受 capture id，拒绝普通路径 | attach 后 `observe_run` / `ssh_exec` / `scan_log` / `log_*` 都不能读本机任意资源；有单测 |
| P0-2 审计落盘 | 新增 `auditSessionEvent(session, {holder, tool, args, result, captureId})`，写 `sessions/<id>/events.jsonl`；覆盖 agent-exec / agent-capture 与**所有**人侧写入（send-text/hex/raw、send-script、send-file）；参数沿用 Events 的 redact 规则 | 一次 attach 会话后，`events.jsonl` 能还原：谁在何时发了什么、回了什么、对应哪个 capture |
| P0-3 写互斥（范围修正） | 人的 `send-text` / `send-hex` / `send-raw` 包进 `withSessionWrite`；**`send-script` 整段持锁**（逐行释放会让人的输入插进脚本中间）；**`send-file` 整个传输持锁**，不能逐 chunk 加锁（那等于没锁）；UI 在终端与胶囊上显示「agent 持有中」 | 人、agent、文件传输并发时字节不交错；有测试 |
| P0-4 审批脱离面板 | `renderAgentConfirmCard` 的输出改为全局通知层（标题栏下方横幅 + 模态），不依赖 `#chat-thread` | 面板折叠 / 删除后，危险命令仍可审批 |

> v1 的 P0-5（删除 assistant）**移出本阶段**，放入 Phase 3 条件区。原因有三：删除依赖 P0-4 完成；attach 入口按钮就在面板里（G8），需先迁出；在证据面被验证之前删宿主，等于先拆掉唯一的产品面。

### Phase 1：最小证据闭环（约 1 周）

目标：人抓的和 agent 抓的是同一种东西，导出即证据。

| 任务 | 改动点 | 验收 |
|---|---|---|
| P1-1 人的 capture 进 CaptureStore | **修正 v1 的成本判断**：live tap 已经存在——`openSessionCollector`（`:3786`）与 `notifySessionTaps`（`:3732`）就是 agent-capture 在用的同一套采集。human capture 直接复用，拿到 raw 字节后走 `CaptureStore` 入库，返回 `capture_id` + provenance。不需要 v1 风险表说的 bridge，也不必先走 `import_file` 兜底 | 人的 Capture 卡片展示 raw 字节数、sha256 前缀、`trust_warnings`、行数；组件与 agent capture 相同 |
| P1-2 会话日志有界 | `session.logText` 改为有界环形缓冲（建议 8 MB）；关闭会话时把缓冲落一份 capture。`raw.bin` 常驻落盘列为可选，先不做，避免重复 IO | 连续调试 24h 内存稳定；关闭会话后日志可按 capture 回看 |
| P1-3 证据包导出（缩小版） | 「导出证据」打包 capture 目录（`raw.bin` + `lines.jsonl` + `meta.json`）+ 人可读 `.md` 为 zip。**只做导出，不做导入**——导入的触发条件见 Phase 3 | 收到 zip 的人解压后能看到原始字节与来源 |

> v1 的 P1-4（导入）、P1-5（证据与问题关联）移入 Phase 3：它们只有在"包真的被人打开过"之后才有意义。

### Phase 2：现场验证（2 周日历时间，不是 2 周开发）

目标：用真实使用决定 P1 之后的一切是否值得继续做。方法是 §5 的回路；这两周**不改架构、不加页面**，只修回路暴露出来的 P0/P1 bug。

指标（建议阈值，可调）：

| 指标 | 采集方式 | 通过线 |
|---|---|---|
| 审计被主动查看 | `events.jsonl` 访问 / 手动记录 | 2 周 ≥ 3 次 |
| 证据包被导出并发出 | 导出记录 | ≥ 2 个 |
| 同事侧对证据包的反应 | 手动记录 | ≥ 1 次打开，或明确索要 |
| attach 被使用的天数 | 附件 `lastUsedAt` | ≥ 5 天 |

**Kill criterion。** 如果 2 周内审计打开 0 次、且没有任何人索要证据包，则「证据」假设不成立。收缩为：保留 Phase 0 + attach + 审批 + 端口角色识别，停止 P1 之后的一切开发，probeX 的定位改为**「一个更安全的串口端口网关」**——这个定位小得多，但它仍然成立，也仍然比通用串口 MCP 多出所有权与审批。

### Phase 3：条件性工作（不排期，按触发条件进入）

| 项目 | 触发条件 | 说明 |
|---|---|---|
| P0-5 删除 assistant | P0-4 完成 + attach 入口迁出面板 + §5 回路每天在用 | 删除会顺带删掉 MCP attach 入口（G8）；保留 `/api/agent/:id/confirm` 与 `agent.command` 广播 |
| P1-4 证据导入 | 同事拿到 zip 后问「怎么分析 / 打不开」 | 先证明包真的被打开过 |
| P1-5 证据与问题关联 | 有人按行号回头找过原始字节 | 没有这个行为就不做 |
| P2-2 ADB 接入 | ≥1 个真实用户在 attach 场景明确要 logcat | agent 的 Bash 本来就能跑 adb；probeX 只补 provenance |
| P2-3 SSH attach | 同上；**先只读**，写模式默认不做 | 写模式能执行任意命令，风险面高于串口 |
| P2-4 设备聚合 | agent 因选错口出错 ≥2 次 | 复用现有 `sibling_ports` / USB 拓扑 |
| P2-5 角色下发 | 与 P2-4 同时；本身只是 `agentSessionInfo` 加字段 | 约 10 行改动，等验证后再做 |
| P2-6 固件传输入 MCP | 出现「定位 → 推固件 → 验证」的真实流程需求 | 危险动作走审批 |
| P3 产品面收敛 | 第二个常规用户出现 | 首页 / rail / 状态栏是纯成本，不产生新能力 |

> 建议按 M1 → M2 → M3 串行推进。M2 完成前不加任何新功能页面；Phase 3 的每一项进入前，先确认触发条件已经发生，而不是"快做完了所以顺手做"。

---

## 5. 验证方法：用一条真实调试回路验收

每个阶段结束都跑同一条回路（手工验收清单 + 一个自动化冒烟脚本）。Phase 2 期间每周至少跑一次：

1. 连接一个多口模组：至少 debug UART（serial）与 AT 口（serial）两个口。
2. 在 app 里确认哪个是 AT 口、依据是什么（`src/usb/roles.py` 的证据链）。
3. 人在 debug UART 上抓 60 秒 → 得到 capture 包（sha256、`trust_warnings`）。
4. 把会话 attach 给外部 Claude Code（cwd = SDK 目录）→ agent 调 `session_info` → `serial_send` 发 AT 命令 → `serial_capture` 抓日志。
5. 在「Agent 接入」看到：谁持有、发了什么、对应哪个 capture；打开 `events.jsonl` 可回放。
6. 导出证据 zip → 发给同事 → **记录同事的第一反应**（打开 / 不打开 / 问了什么）。
7. 收回权限，会话关闭后日志仍在。

任何一步断裂，问题一定在 Phase 0/1 的某个具体任务里，而不是「功能不够多」。第 6 步的观察结果直接决定 Phase 3 是否开始。

---

## 6. 风险与取舍

| 风险 | 说明 | 缓解 |
|---|---|---|
| **做出没人用的功能** | v1 的风险表没有这一条，而它比其余所有风险加起来更可能发生：审计没人看、证据包没人要，那么 P1–P3 都是给不存在的需求修管道 | Phase 2 的 kill criterion；Phase 3 的触发条件；功能三问 |
| routed 白名单可能误伤 | 一次性收口可能拒掉合法的 `log_*` / `scan_log` 用法 | 先记录被拒调用、确认没有合法用法，再切换；有单测 |
| 删除 assistant 范围大 | `renderer.js` 中 assistant 引用 41 处（大小写不敏感计数），且 attach 入口在面板头部 | 分两步：P0-4 → 迁出 attach 入口 → 再删；列入 Phase 3 |
| SSH 的权限面 | SSH 会话下 agent 能执行任意命令，风险高于串口 | 默认只读 attach；写模式默认不做（Phase 3） |
| 多设备并发 | 多通道聚合后 UI 复杂度上升 | P2-4 真正做时再谈；先按「一个设备一个面板」 |

---

## 7. 里程碑

| 里程碑 | 内容 | 判定标准 |
|---|---|---|
| M1（止血） | Phase 0 完成 | routed 白名单在定义、调度、参数三层生效；`events.jsonl` 可回放；人/agent/文件传输写不交错；审批不依赖面板 |
| M2（最小证据） | Phase 1 完成 | 人/agent 的 capture 同构；会话日志有界；证据包可导出 |
| M3（验证结论） | Phase 2 完成 | 按 §4 指标表得出结论：**继续** 或 **收缩为端口网关** |
| M4（条件进入） | Phase 3 的某项触发条件发生 | 触发条件写明在先，不因"快做完了"而进入 |

---

## 附：逐项代码索引（@3626a26）

- 外部 attach 范围：`app/desktop/app-server.js` `attachmentAllowsRoute`（`:522`）、`/api/mcp/attach`（`:867`）
- 附件审计点：`touchAgentAttachment`（`:542`）、`agentExec`（`:3945`）、`agentCapture`（`:4111`）、人侧写路由（`:1182` / `:1192` / `:1202`）、`sendScriptLines`（`:5763`）、`streamFileToSession`（`:4800`）
- 写互斥：`writeBridgePayload`（`:3711`）、`withSessionWrite`（`:3748`）
- 会话采集 tap：`notifySessionTaps`（`:3732`）、`openSessionCollector`（`:3786`）、`child.stdout` 数据点（`:2043`）
- routed MCP 工具：`src/mcp_server.py` `tool_definitions()`（`:1294`）、`_ROUTED_HIDDEN`（`:1286`）、`call_tool`（`:1276`）、`_tool_observe_run`（`:714`，`engine.open()` 在 `:734`）、`_tool_ssh_exec`（`:770`）、`_tool_scan_log`（`:797`）
- 人的 capture：`saveSessionCapture`（`:5788`）、`resolveCaptureOutputPath`（`:5873`）
- capture 存储：`src/capture_store.py` `CaptureStore.import_file`（`:218`）、`resolve`（`:292`）
- 端口角色：`src/usb/roles.py`、`app-server.js` `enrichSerialPort`（`:5621`）、`agentSessionInfo`（`:4153`）、`renderer.js` `isLikelyAtPort`（`:4508`）
- 审批：`requestAgentApproval`（`:3894`）、`AGENT_DANGEROUS_COMMANDS`（`:3760`）、`AGENT_APPROVAL_TIMEOUT_MS`（`:3873`）、`renderer.js` `renderAgentConfirmCard`（`:5857`）、`addAgentCard`（`:5505`）
- attach 入口：`index.html:1295` `#mcp-attach-open`（位于 `#ai-assistant-panel` 头部）
- 证据落点：`cliCommand`（`:2375`）、`src/workspace_paths.py` `OUTPUT_DIR_ENV`（`:47`）
- 待删除对象（Phase 3）：`handleAiAsk`（`:3220`）、`invokeOllama`（`:3580`）、`startAgentTask`（`:4600`）、`/api/ai/*`（`:1672`–`:1730`）、`/api/agent/run`（`:1264`）；`/api/agent/:id/confirm` 保留
