# MCP Server

除「导出 prompt 给 AI」这种单向流程外，工具还内置了一个最小 MCP server，让 AI 助手
（Claude Code、Copilot 等）可以直接调用工具来收发串口、执行远端 SDK 命令、扫描日志和
检索知识库，形成「模组交互信息 ↔ SDK 交互」的闭环。

## 启动方式

```bash
# 直接运行
python -m src.mcp_server

# 或通过 console script（安装后）
probex-mcp
```

服务端通过 stdio 使用换行分隔的 JSON-RPC 2.0，与 MCP 协议一致。

## 接入 probeX 已打开的串口

在桌面端 Assistant 面板点 **MCP** 生成外部 Agent 配置。配置会为生成时
配置只启动一个 `probex` MCP server，避免每个端口各启动一个 MCP 进程。工具默认
使用生成配置时当前选中的串口；`session_info`、`serial_read`、`serial_capture`、
`serial_send` 都可传 `port` 来选择配置时已打开的其他端口。Agent 可直接按当前端口
或用户点名的端口操作；工具复用 probeX 已有连接，不会扫描后另开串口。

对 Agent 说“用 probeX 当前串口检查状态”或“通过 probeX 的 COM5 检查状态”即可；
Agent 应先调用 `session_info`（指定端口时传 `port`），再用 `serial_read`、
`serial_capture` 或 `serial_send`。probeX 路由模式会隐藏 `serial_list_ports`，
`usb_device_tree` 等本机端口发现工具，避免 Agent 为已连接会话重复扫描端口。

只读授权可查看会话信息和日志；**Read + write** 还允许发送命令，危险命令仍需
在 probeX 中人工确认。授权只包含生成配置时已连接的串口；之后新连接的会话不会
自动加入。关闭任一已授权会话会撤销整份附件，随时也可在 MCP 面板中 detach。

## 暴露的工具

采集与验证：

| Tool | 复用引擎 | 作用 |
| --- | --- | --- |
| `serial_list_ports` | `SerialEngine` | 列出本机串口（带 `role` / `role_basis` / `sibling_ports`） |
| `usb_device_tree` | `usb.tree` | USB 拓扑 + 每个串口接口的角色与依据（只读，不打开串口） |
| `serial_send` | `SerialEngine` | 打开串口发一条命令（默认读回响应后关闭） |
| `serial_capture` | `collector.collect` | 有界采集 → 提纯 digest + `capture_id`。支持 `duration_s` / `until_pattern` / `max_bytes` |
| `observe_run` | `ObserveEngine` | 按 observe 规格跑断言，返回 PASS/FAIL + 证据（可传 `spec` 或 `config_path`） |
| `ssh_exec` | `SshEngine` | 在 Linux 服务器上执行一条命令 |
| `scan_log` | `FailureMatcher` | 扫描日志中的失败模式 |
| `skill_search` | `SkillKnowledgeBase` | 检索本地 Skill 知识库 |

日志提纯（只读，可反复调用）：

| Tool | 作用 |
| --- | --- |
| `log_digest` | 对已有 capture 出 digest，可传 capture_id 或日志文件路径 |
| `log_slice` | 只取某个 pattern / 行号附近的片段 |
| `log_grep` | 只返回命中行与行号，不带上下文 |

### `usb_device_tree`

回答"该跟哪个口说话"：树里每个串口接口都带 `roles`，每条角色带 `role_basis`（依据）
和 `role_confidence`（`high` / `medium` / `low`）。

- 不带参数 → 整棵树（默认不含描述符；`descriptors: true` 才带，体积约为 7 倍）
- 带 `node` → 单个节点，含描述符字段表。节点 id 来自上一次调用，形如 `3-4.2`（设备）、
  `3-4.2:1.2`（接口）、`usb1-port1`（端口）
- **只读**：整条路径只读 sysfs / PnP 数据库，绝不打开串口、不拉 DTR、不发 AT 探测
- **`role_confidence: low` 不是结论**：它表示描述符里读不出功能（例如 iInterface 为空），
  只剩类别三元组和驱动名可看。转述给用户时要连依据一起给，别把低置信度的标签当成事实
- Windows 上 `detail_level` 是 `topology`，`detail_note` 会写明"此平台不提供原始描述符"，
  描述符字段表为空——这是平台限制，不是采集失败

## 日志纯度管线

`purity.py` 把原始日志分四层，逐层变窄。默认交付 `L2`：

| 层 | 内容 |
| --- | --- |
| `L1` | 归一化全文（去 ANSI/控制字符、时间戳标准化、标记时间间隙） |
| `L2` | 折叠连续重复行 → `起始行..结束行 xN [首..末] 文本` |
| `L3` | 只保留事件及其前后窗口（同样经过折叠） |
| `L4` | 只保留事件表 |

两条规则保证"省 token 不省可信度"：

- **折叠不丢文本**：一段重复行保留文本、次数和覆盖的行号范围，随时可以按行号取回原文
- **降级必须可见**：时间间隙、无法解码的字节、时钟回拨、提前中止都会**内联**标注在正文里，而不是塞进没人看的元数据

拿一份 2023 行 / 57 KB 的模拟模组日志（大量重复 + 一次 modem crash + 12 秒停顿 +
kernel panic + watchdog 刷屏）跑四层，各层正文相对原始字节的体积：

| 层 | 正文大小 | 占原始 |
| --- | --- | --- |
| `L1` | 66 KB | 115.77% |
| `L2` | 16 KB | 28.39% |
| `L3` | 625 B | 1.09% |
| `L4` | 0 B（只有事件表） | 0.00% |

`L1` 超过 100% 是正常的 —— 归一化会补上每行的时间戳和结构，它的作用是"对齐"，不是"压缩"。
真正省 token 的是 `L2`。

折叠的判定基于**去掉时间戳后的正文**。模组日志通常每行都带自己的时间戳，如果按原文比较，
`[10:00:01] retry` 和 `[10:00:02] retry` 会被当成两行不同的内容，一行都折叠不掉 ——
实测中这会让 `L2` 反而涨到 113%。同一份日志里 `register retry n=0 / n=1 / n=2 ...`
这类计数器不会被折叠，因为正文确实在变，漂移必须保留。

## 溯源（provenance）

每次采集都会在磁盘留下一个 capture 包（可用 `PROBEX_CAPTURE_DIR` 改位置，默认
`output/captures/`）：

```
output/captures/<capture_id>/raw.bin      原始字节，永不改写，是唯一真相
output/captures/<capture_id>/lines.jsonl  解码后的行 + 时间戳，可从 raw.bin 重建
output/captures/<capture_id>/meta.json    溯源记录
```

工具返回值里带 `provenance`（来源、波特率、`raw_sha256`、行数、`decode`、`timeline`）
和 `trust_warnings`。**下游消费日志前应先读 `trust_warnings`**：它列出这次采集丢了多少
字节、哪里有停顿、是否提前中止。

导入日志是**按内容寻址**的：同一份文件重复导入会命中同一个 capture，agent 反复 grep
同一个大文件不会堆出多份副本。

> 注意：`collector.collect` 要求至少一个停止条件（`duration_s` / `until_pattern` /
> `max_bytes`），否则直接报错。这是刻意的 —— 无人值守的调用不该有挂死的可能。

## 配置（Claude Code 示例）

在项目根目录放置 `.mcp.json`：

```json
{
  "mcpServers": {
    "probex": {
      "command": "probex-mcp",
      "env": {
        "PROBEX_SSH_USER": "root",
        "PROBEX_SSH_KEY_FILE": "~/.ssh/id_rsa"
      }
    }
  }
}
```

`ssh_exec` 的连接参数既可以通过工具参数传入，也可以通过环境变量提供默认值。
可用变量清单见 [configuration.md](configuration.md#环境变量)。
