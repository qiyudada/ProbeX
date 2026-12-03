# CLI Reference

`probex` 全部命令与参数。快速上手看 [README](../README.md)。

> Linux 用户级桌面安装也会创建同名的 `~/.local/bin/probex` 图形启动器。若与 CLI 入口
> 冲突，可将下列命令中的 `probex` 替换为安装环境里的 `python -m src.cli`；详见
> [README](../README.md)。

## Command Overview

| Command | Purpose |
| --- | --- |
| `probex list` | 列出本机串口（带角色与依据） |
| `probex usb` | 显示 USB 设备树、接口角色与证据 |
| `probex doctor` | 诊断串口权限或占用问题 |
| `probex tools` | 查看外部程序清单与安装状态 |
| `probex monitor` | 交互式串口终端 |
| `probex send` | 发送单条文本或 HEX |
| `probex send-file` | 从文本文件批量发送命令 |
| `probex transfer-file` | 通过 raw/XMODEM/YMODEM/ZMODEM 传输本地文件 |
| `probex capture` | 非交互式日志采集 |
| `probex bridge` | 原始串口字节桥接到 stdin/stdout |
| `probex track` | 跟踪关键字并生成上下文报告 |
| `probex observe` | 按 observe.yaml 跑断言，输出 PASS/FAIL |
| `probex scan` | 扫描日志中的已知失败模式 |
| `probex pack-context` | 打包日志上下文为 Markdown |
| `probex export-to-ai` | 导出 AI 可直接使用的 Prompt |
| `probex skill-search` | 搜索本地 Skill 知识库 |
| `probex hwinfo` | 采集主机与串口硬件信息 |
| `probex settings` | 查看 `.env` 配置 |
| `probex settings-get` | 查询单个配置项 |
| `probex settings-set` | 设置单个配置项 |
| `probex settings-init` | 生成 `.env` 模板 |
| `probex tool ...` | SSH / Telnet / RDP / FTP / SFTP 工具 |
| `probex sms pdu ...` | SMS PDU 编解码 |

## Shared Serial Options

以下选项在多个串口命令中重复出现：

| Option | Default | Description |
| --- | --- | --- |
| `PORT` | required | 串口名，如 `COM3`、`COM83`、`/dev/ttyUSB0` |
| `--baud`, `-b` | `115200` | 波特率 |
| `--bytesize` | `8` | 数据位，支持 `5/6/7/8` |
| `--parity` | `N` | 校验位，支持 `N/E/O/M/S` |
| `--stopbits` | `1` | 停止位，支持 `1/1.5/2` |
| `--timeout` | `0.2` | 读超时秒数 |
| `--xonxoff` | `false` | 软件流控 |
| `--rtscts` | `false` | RTS/CTS 硬件流控 |
| `--dsrdtr` | `false` | DSR/DTR 硬件流控 |
| `--dtr`, `--no-dtr` | runtime default `false` | 串口打开后设置 DTR |
| `--rts`, `--no-rts` | runtime default `false` | 串口打开后设置 RTS |

`bridge` 命令的 `--timeout` 默认值是 `0.05`，其余串口命令默认 `0.2`。

## `probex list`

列出可用串口，也可以按 USB 设备树分组显示。

```bash
probex list [--json] [--device-tree] [--no-enrich]
```

| Option | Default | Description |
| --- | --- | --- |
| `--json` | `false` | 输出 JSON |
| `--device-tree` | `false` | 按 USB 设备树 / 模组实例分组 |
| `--no-enrich` | `false` | 跳过较慢的模组名探测（快速列举） |

`--json` 的每条端口记录除原有的 `device / description / hwid / manufacturer /
product / serial_number / vid / pid / location_path / tree_group / friendly_name /
aliases / sort_key` 外，还带上 USB 拓扑与角色（**原有 key 的语义不变**）：

| Key | Description |
| --- | --- |
| `role` / `role_label` | 角色 kind 与中文标签，如 `diag` / `诊断口（DM）` |
| `role_confidence` | `high` / `medium` / `low` |
| `role_basis` | 依据列表，每条都是可核对的观测事实 |
| `sibling_ports` | 同一复合设备上其它串口，各自带角色与置信度 |
| `usb` | 拓扑对象：`node_id` / `usb_path` / `bus` / `address` / `port_number` / `interface_number` / `driver` / `detail_level` 等 |

终端表格里的 Role 列只在置信度不是 `high` 时补一个 `·中` / `·低` 标记；完整依据见
`probex usb`。

`--device-tree --json` 额外带一个 `devices_without_ports` 列表：**已经在 USB 总线上、但
没有任何串口**的模组（例如 USB 组合只暴露 NCM/RNDIS/MBIM 网卡，或接口没绑上驱动）。每项
带 `label` / `vid_pid` / `usb_path` / `location` / `net`（网卡名）/ `interfaces` 和一条
`hint` 说明原因。终端输出会在表格后面用 `!` 列出这些设备，避免"插上了却看不到"被误判成
没插好。

`probex usb --json` 的顶层同样多一个 `devices`：每个物理设备（不含 hub）一项，列出它的
每个接口及其 tty / 网卡 / 角色，`status` 为 `serial` / `no-serial` / `other`。

## `probex usb`

显示 USB 设备树：主机控制器 → 根 hub → 端口 → 设备 → 接口 → 端点。每个串口接口都带
角色标签和**依据**，默认隐藏没插设备的端口。

```bash
probex usb [--json] [--all-ports] [--details <node-id>] [--no-descriptors]
```

| Option | Default | Description |
| --- | --- | --- |
| `--json` | `false` | 输出整棵树（或配合 `--details` 输出单个节点）的 JSON |
| `--all-ports` | `false` | 连空端口一起显示 |
| `--details` | 无 | 显示单个节点的完整信息（含描述符字段表） |
| `--no-descriptors` | `false` | 不解析描述符字节流（更快，无字段表） |

```bash
probex usb                      # 缩进文本树，带角色与依据
probex usb --all-ports          # 连空端口
probex usb --json               # 整棵树 JSON
probex usb --details 3-4.2:1.2  # 单个节点，节点的 id 来自树输出
probex usb --json --no-descriptors   # 只要拓扑，体积约为 1/7
```

节点 id 在 Linux 上是 sysfs 名字（设备 `3-4.2`、接口 `3-4.2:1.2`、端口 `usb1-port1`），
在 Windows 上是 PnP InstanceId。`--details` 给一个不存在的 id 会以退出码 1 结束并列出可用 id。

**这是只读命令**：只读 sysfs / PnP 数据库，不会打开串口、不会拉 DTR、不会发 AT 探测。

Windows 上 `detail_level` 为 `topology`，`detail_note` 明确写明"此平台不提供原始描述符"，
描述符字段表为空——这是平台限制，不是采集失败。

树的末尾会跟上**所有说明这张图不完整的行**，文本和 `--json` 都有：

- `detail_note`：平台层面的原因（如上一条）
- `configuration_note`：设备的描述符**只覆盖当前生效配置**（sysfs 缓存的只有这一个）。
  设备有多个配置时出现，否则整条 key 不存在
- `warnings`：枚举过程中读不到的属性等。**有它就意味着这棵树漏了什么**，所以它出现在
  输出里而不是被吞掉

`--json` 里这三个字段都是**非空才出现**，不是给空值；消费方按"key 可能缺席"读。

角色标签与 `usb-compositions.json` 覆盖格式见 [USB 设备树](usb-device-tree.md)。

## `probex doctor`

检查串口是否存在、当前用户权限是否足够，以及常见修复建议。

```bash
probex doctor [PORT]
```

| Argument | Default | Description |
| --- | --- | --- |
| `PORT` | optional | 可选串口。省略时只显示当前用户和用户组信息 |

## `probex tools`

列出转手给第三方程序的能力（SSH/SFTP、ZMODEM、RDP、Windows 设备枚举），以及它们在
本机上解析到了哪个可执行文件。

```bash
probex tools
probex tools --json
```

| Option | Default | Description |
| --- | --- | --- |
| `--json` | `false` | 输出机器可读 JSON，含清单搜索路径与解析结果 |

表格每行是：清单名 / 提供的能力 / 状态（`ok <路径>` 或 `missing <原因>`）/ 用到它的功能。
缺失项的 `install_hint` 会在表格下方单独列出，末尾打印两层清单目录的实际搜索路径。
只列出适用于当前平台的清单，所以 Windows 专属项不会出现在 Linux 上。

TOML 语法写错的文件会被跳过，但会在 "Skipped (not valid TOML)" 中列出，不会静默消失。

清单怎么写、怎么覆盖内置项、怎么把某个工具钉到厂商版本，见
[外部工具清单](external-tools.md)。

## `probex monitor`

交互式串口终端，是最常用的核心命令。

```bash
probex monitor PORT [options]
```

| Option | Default | Description |
| --- | --- | --- |
| `--baud`, `-b` | `115200` | 波特率 |
| `--bytesize` | `8` | 数据位 |
| `--parity` | `N` | 校验位 |
| `--stopbits` | `1` | 停止位 |
| `--timeout` | `0.2` | 读超时秒数 |
| `--xonxoff` | `false` | 软件流控 |
| `--rtscts` | `false` | RTS/CTS |
| `--dsrdtr` | `false` | DSR/DTR |
| `--dtr`, `--no-dtr` | runtime default `false` | 设置 DTR |
| `--rts`, `--no-rts` | runtime default `false` | 设置 RTS |
| `--log-dir` | `output/logs` | 会话日志目录 |
| `--log-max-bytes` | `0` | 单文件达到多少字节后轮转，`0` 表示不轮转 |
| `--line-ending` | `crlf` | 发送文本时附加的换行，支持 `none/cr/lf/crlf` |
| `--no-timestamp` | `false` | 保存日志时不写时间戳 |
| `--rx-timestamp`, `--no-rx-timestamp` | `false` | 终端中是否显示 RX 时间戳 |
| `--hex` | `false` | 以 HEX 显示接收字节 |
| `--quick-file` | `None` | 快捷命令文件，格式为 `name=command` |
| `--reconnect` | `false` | 断开后自动重连 |
| `--reconnect-interval` | `2.0` | 自动重连间隔秒数 |
| `--tui` | `false` | 使用 Rich TUI 模式显示状态和日志 |
| `--local-echo`, `--no-local-echo` | `false` | 在终端中回显本地输入 |
| `--show-tx`, `--hide-tx` | `false` | 每次发送后打印显式 `[TX]` 记录 |
| `--color-commands`, `--no-color-commands` | `true` | 高亮常见 Linux 命令和关键词 |
| `--alt-screen`, `--no-alt-screen` | `false` | TUI 模式下使用 alternate screen |
| `--raw-input`, `--line-input` | `false` | 每按一个键就立刻发送，而不是等 Enter |
| `--force-line-input` | `false` | 即使在 VS Code 终端中也强制使用行输入 |
| `--log`, `--no-log` | `true` | 启用或禁用日志文件生成 |

内置本地命令：

| Command | Description |
| --- | --- |
| `:help` | 显示帮助 |
| `:q`, `:quit`, `exit` | 退出监控 |
| `:pause`, `:resume` | 暂停 / 恢复屏幕输出 |
| `:clear` | 清屏 |
| `:up`, `:down` | 上下滚动 1 行 |
| `:pageup`, `:pagedown` | 上下翻页 |
| `:home`, `:end` | 跳到最早缓存行 / 回到实时尾部 |
| `:hex`, `:text` | 切换 HEX / 文本显示 |
| `:status` | 显示当前终端状态 |
| `:quick`, `:quick list` | 查看快捷命令 |
| `:quick NAME` | 发送某个快捷命令 |
| `:send-hex 41 54 0D 0A` | 发送原始 HEX 字节 |
| `:tab` | 发送单个 `0x09` |
| `:tab PREFIX` | 发送前缀再发送 `Tab` |

Raw input 快捷键：

| Key | Description |
| --- | --- |
| `Tab` | 发送 `0x09` |
| `Ctrl+C` | 发送 `0x03` 给设备 |
| 双击 `Ctrl+C` | 退出 monitor |
| `Enter` | 按 `--line-ending` 发送换行 |
| `Backspace` | 发送删除/回删相关字节 |

## `probex send`

发送单条命令，也可以把输入当作 HEX 字节流发送。

```bash
probex send PORT TEXT [options]
```

| Option | Default | Description |
| --- | --- | --- |
| `TEXT` | required | 要发送的文本或 HEX 字符串 |
| `--baud`, `-b` | `115200` | 波特率 |
| `--bytesize` | `8` | 数据位 |
| `--parity` | `N` | 校验位 |
| `--stopbits` | `1` | 停止位 |
| `--timeout` | `0.2` | 读超时 |
| `--xonxoff` | `false` | 软件流控 |
| `--rtscts` | `false` | RTS/CTS |
| `--dsrdtr` | `false` | DSR/DTR |
| `--dtr`, `--no-dtr` | runtime default `false` | 设置 DTR |
| `--rts`, `--no-rts` | runtime default `false` | 设置 RTS |
| `--line-ending` | `crlf` | 文本发送换行 |
| `--hex` | `false` | 把 `TEXT` 解析为 HEX 字节 |

示例：

```bash
probex send COM3 "AT+CSQ"
probex send /dev/ttyUSB0 "41 54 0D 0A" --hex
```

## `probex send-file`

按行读取文本文件并依次发送到串口。

```bash
probex send-file PORT COMMAND_FILE [options]
```

| Option | Default | Description |
| --- | --- | --- |
| `COMMAND_FILE` | required | 一行一条命令的文本文件 |
| `--baud`, `-b` | `115200` | 波特率 |
| `--bytesize` | `8` | 数据位 |
| `--parity` | `N` | 校验位 |
| `--stopbits` | `1` | 停止位 |
| `--timeout` | `0.2` | 读超时 |
| `--xonxoff` | `false` | 软件流控 |
| `--rtscts` | `false` | RTS/CTS |
| `--dsrdtr` | `false` | DSR/DTR |
| `--dtr`, `--no-dtr` | runtime default `false` | 设置 DTR |
| `--rts`, `--no-rts` | runtime default `false` | 设置 RTS |
| `--delay` | `0.2` | 每条命令之间的延时秒数 |
| `--line-ending` | `crlf` | 文本发送换行 |
| `--skip-comments` | `true` | 跳过空行和以 `#` 开头的注释行 |

## `probex transfer-file`

将本地文件作为二进制流或 modem 协议包发送到串口。

```bash
probex transfer-file PORT LOCAL_FILE --protocol raw
probex transfer-file PORT firmware.bin --protocol xmodem
probex transfer-file PORT firmware.bin --protocol ymodem
probex transfer-file PORT firmware.bin --protocol zmodem
```

| Option | Default | Description |
| --- | --- | --- |
| `LOCAL_FILE` | required | 要传输的本地文件 |
| `--protocol`, `-p` | `raw` | `raw`、`xmodem`、`ymodem` 或 `zmodem` |
| `--chunk-size` | `1024` | raw 模式每次写入的字节数 |
| `--inter-chunk-delay` | `0.0` | raw 模式块间延迟，单位秒 |
| `--packet-size` | `1024` | X/YMODEM 包大小，可选 `128` 或 `1024` |
| `--handshake-timeout` | `60.0` | 等待 X/Y/ZMODEM 接收端握手的秒数 |
| `--retry-limit` | `10` | X/YMODEM 包重试次数 |
| `--reset-input/--keep-input` | `reset-input` | 传输前是否清空串口 RX 缓冲 |

XMODEM/YMODEM 需要设备端先进入对应接收模式。ZMODEM 需要本机安装 `sz`（lrzsz）。

## `probex capture`

只接收日志，不处理交互输入，适合做批量采集和长时间后台抓取。

```bash
probex capture PORT [options]
```

| Option | Default | Description |
| --- | --- | --- |
| `--baud`, `-b` | `115200` | 波特率 |
| `--bytesize` | `8` | 数据位 |
| `--parity` | `N` | 校验位 |
| `--stopbits` | `1` | 停止位 |
| `--timeout` | `0.2` | 读超时 |
| `--xonxoff` | `false` | 软件流控 |
| `--rtscts` | `false` | RTS/CTS |
| `--dsrdtr` | `false` | DSR/DTR |
| `--dtr`, `--no-dtr` | runtime default `false` | 设置 DTR |
| `--rts`, `--no-rts` | runtime default `false` | 设置 RTS |
| `--duration` | `None` | 采集持续秒数 |
| `--lines` | `None` | 接收到多少行后停止 |
| `--output`, `-o` | `None` | 输出日志文件路径 |
| `--hex` | `false` | 以 HEX 显示接收字节 |
| `--log`, `--no-log` | `true` | 是否生成日志文件 |

说明：

- 未指定 `--output` 时，默认输出到 `output/logs/capture_<port>_<timestamp>.log`
- 输出文件以追加模式打开；需要独立采集时应使用新文件名
- 如果使用 `--no-log` 且未指定 `--output`，则只在终端显示，不落盘
- `--duration` 只在收到日志记录时检查；串口持续静默时不会按时自动退出，可用 `Ctrl+C`
  停止。需要可靠的有界采集时，可使用 [MCP `serial_capture`](mcp-server.md) 并设置
  `duration_s`

## `probex bridge`

将原始串口字节桥接到 `stdin/stdout`，主要给 VS Code Webview 终端这类上层前端使用。

```bash
probex bridge PORT [options]
```

| Option | Default | Description |
| --- | --- | --- |
| `--baud`, `-b` | `115200` | 波特率 |
| `--bytesize` | `8` | 数据位 |
| `--parity` | `N` | 校验位 |
| `--stopbits` | `1` | 停止位 |
| `--timeout` | `0.05` | 读超时，默认更低以降低交互延迟 |
| `--xonxoff` | `false` | 软件流控 |
| `--rtscts` | `false` | RTS/CTS |
| `--dsrdtr` | `false` | DSR/DTR |
| `--dtr`, `--no-dtr` | runtime default `false` | 设置 DTR |
| `--rts`, `--no-rts` | runtime default `false` | 设置 RTS |

## `probex track`

跟踪一个关键字/正则，抓取每次命中前后 `±N` 行作为上下文，Ctrl+C 停止后生成 Markdown 报告。

```bash
probex track PORT --keyword PATTERN [options]
```

| Option | Default | Description |
| --- | --- | --- |
| `--keyword`, `-k` | required | 要跟踪的关键字或正则 |
| `--window`, `-w` | `50` | 每次命中前后抓取的上下文行数 |
| `--regex` | `false` | 把 `--keyword` 当正则处理 |
| `--output`, `-o` | `output/sessions/track-<timestamp>.md` | 报告输出路径 |
| `--max-events` | `5000` | 最多保留多少条事件，超出后丢弃最旧的 |
| `--module`, `-m` | `None` | 模块型号，写进报告元数据 |

其余为[共享串口参数](#shared-serial-options)。命中数超过 `--max-events` 时报告里会标注
丢弃了多少条。

## `probex observe`

按 `observe.yaml` 机械执行观察：工具只做匹配和断言，不含 AI 逻辑。配置通常由 AI Agent
写好，工具负责跑出 PASS/FAIL 和证据。

```bash
probex observe --config observe.yaml [options]
```

| Option | Default | Description |
| --- | --- | --- |
| `--config`, `-c` | required | `observe.yaml` 路径 |
| `--port`, `-p` | 用配置里的 | 覆盖配置中的串口 |
| `--baud`, `-b` | 用配置里的 | 覆盖配置中的波特率 |
| `--output`, `-o` | `output/sessions/<session>-<timestamp>.md` | 报告输出路径 |
| `--dry-run` | `false` | 只校验配置并打印摘要，不连接串口 |
| `--verify-only` | `None` | 只对已有日志文件重跑 verify 脚本 |

`observe.yaml` 字段：

| 字段 | 必填 | Description |
| --- | --- | --- |
| `session` | ✅ | 会话名，用于报告文件名 |
| `port` | ✅ | 串口；写 `auto` 时自动选本机第一个串口 |
| `baudrate` | | 默认 `115200` |
| `capture_duration` | | 观察多少秒后自动停止；`0` 表示手动 Ctrl+C |
| `full_log` | | 把完整日志另存到该路径 |
| `watch` | | 观察项列表 |
| `expect` | | 断言：日志中**必须**出现 |
| `absence` | | 断言：日志中**不能**出现 |
| `verify_script` | | 额外校验脚本路径 |

`watch` 是对象列表，每项：`name`（必填）、`pattern`（必填）、`is_regex`、`context_lines`
（默认 `5`）、`group`（默认 `default`）、`severity`（默认 `info`）。

`expect` / `absence` 是对象列表，每项：`pattern`（必填）、`is_regex`、`hint`。

`watch`、`expect`、`absence` 至少要有一个。

```yaml
session: rg255-boot
port: /dev/ttyUSB0
baudrate: 115200
capture_duration: 30
full_log: output/logs/rg255-boot.log

watch:
  - name: attach
    pattern: "5G attach"
    context_lines: 5
    severity: info

expect:
  - pattern: "SIM READY"
  - pattern: "qmi.*up", is_regex: true, hint: "QMI 未起来"

absence:
  - pattern: "Kernel panic"
```

## `probex scan`

扫描日志中的内置失败模式。

```bash
probex scan LOG_FILE
```

当前内置模式包括：

- `Kernel Panic`
- `Reboot Loop`
- `Out Of Memory`
- `MODEM Crash`
- `Network Registration Failure`
- `AT Timeout`
- `SSH Authentication Failed`
- `Telnet Login Failed`
- `FTP Permission Denied`
- `RDP Connection Failed`

## `probex pack-context`

把日志整理成 Markdown 上下文，适合贴到 issue、邮件或二次分析文档中。

```bash
probex pack-context LOG_FILE [options]
```

| Option | Default | Description |
| --- | --- | --- |
| `--output`, `-o` | `None` | 输出 Markdown 文件；省略时直接打印到 stdout |
| `--module` | `None` | 模块型号，如 `RG255AA` |
| `--sdk-version` | `None` | SDK 版本 |
| `--firmware` | `None` | 固件版本 |
| `--port` | `None` | 采集串口 |
| `--baudrate` | `None` | 采集波特率 |

## `probex export-to-ai`

把日志导出成适合 AI 对话直接消费的 Markdown Prompt。

```bash
probex export-to-ai LOG_FILE [options]
```

| Option | Default | Description |
| --- | --- | --- |
| `--output`, `-o` | `output/sessions/ai_prompt_<timestamp>.md` | 输出 Prompt 文件 |
| `--module` | `None` | 模块型号 |
| `--sdk-version` | `None` | SDK 版本 |
| `--firmware` | `None` | 固件版本 |
| `--port` | `None` | 采集串口 |
| `--baudrate` | `None` | 采集波特率 |

## `probex skill-search`

搜索本地知识库（Markdown），不需要联网，也不会消耗模型 token。默认语料是
`.probeX/knowledge/` 与 `.probeX/commands/` 两个目录，外加包内只读的内置语料，
所以错误码表、SDK 文档和 AT 快捷命令一起被检索；这个语料边界也是后续接本地 RAG
时索引的范围。分层规则见 [README 的「知识库分层」](../README.md#知识库分层)。

```bash
probex skill-search QUERY [options]
```

| Option | Default | Description |
| --- | --- | --- |
| `--root` | workspace 语料 | 只搜索指定目录，覆盖默认语料范围 |
| `--limit` | `10` | 最大返回结果数 |

## `probex hwinfo`

采集主机与串口硬件信息，作为 AI 调试上下文的一部分。

```bash
probex hwinfo [--format text|markdown|json]
```

| Option | Default | Description |
| --- | --- | --- |
| `--format`, `-f` | `text` | 输出格式：`text`、`markdown` 或 `json` |

## `probex settings`

显示当前 `.env` 配置和所有支持的配置项。

```bash
probex settings [--env-file PATH]
```

| Option | Default | Description |
| --- | --- | --- |
| `--env-file`, `-e` | auto-discover | 指定 `.env` 文件路径，不指定时自动向上查找 |

## `probex settings-get`

读取某个配置项的当前值。

```bash
probex settings-get SERIAL_DEFAULT_BAUDRATE [--env-file PATH]
```

| Option | Default | Description |
| --- | --- | --- |
| `KEY` | required | 配置项名 |
| `--env-file`, `-e` | auto-discover | 指定 `.env` 文件路径 |

## `probex settings-set`

设置某个配置项并写入 `.env`。

```bash
probex settings-set SERIAL_DEFAULT_BAUDRATE=921600 [--env-file PATH]
```

| Option | Default | Description |
| --- | --- | --- |
| `KEY=VALUE` | required | 要写入的配置键值对 |
| `--env-file`, `-e` | auto-discover | 指定 `.env` 文件路径 |

## `probex settings-init`

生成配置模板。

```bash
probex settings-init [--env-file PATH] [--force]
```

| Option | Default | Description |
| --- | --- | --- |
| `--env-file`, `-e` | auto-discover or `./.env` | 指定输出路径；优先复用已发现的 `.env` |
| `--force`, `-f` | `false` | 覆盖已有 `.env` |

配置项清单见 [configuration.md](configuration.md)。

## Remote Tools

统一入口是：

```bash
probex tool <protocol> ...
```

### `probex tool ssh`

```bash
probex tool ssh HOST --command "uname -a" [options]
```

| Option | Default | Description |
| --- | --- | --- |
| `HOST` | required | 目标主机名或 IP |
| `--command`, `-c` | required | 远程执行命令 |
| `--user`, `-u` | `None` | 用户名 |
| `--password` | `None` | 密码 |
| `--port` | `22` | SSH 端口 |
| `--timeout` | `10.0` | 超时秒数 |
| `--key-file` | `None` | 私钥路径 |
| `--strict-host-key-checking`, `--no-strict-host-key-checking` | `false` | 是否严格校验 host key |
| `--get-pty` | `false` | 执行命令前申请 PTY |
| `--log-dir` | `output/logs` | 远程协议日志目录 |
| `--log`, `--no-log` | `true` | 是否保存命令日志 |

### `probex tool telnet`

```bash
probex tool telnet HOST --command "logread" [options]
```

| Option | Default | Description |
| --- | --- | --- |
| `HOST` | required | 目标主机名或 IP |
| `--command`, `-c` | required | 远程执行命令 |
| `--user`, `-u` | `None` | 用户名 |
| `--password` | `None` | 密码 |
| `--port` | `23` | Telnet 端口 |
| `--timeout` | `10.0` | 连接 / 读取超时 |
| `--prompt` | `# ` | Shell 提示符 |
| `--login-prompt` | `login: ` | 登录提示符 |
| `--password-prompt` | `Password: ` | 密码提示符 |
| `--encoding` | `utf-8` | 远端输出编码 |
| `--log-dir` | `output/logs` | 日志目录 |
| `--log`, `--no-log` | `true` | 是否保存日志 |

### `probex tool rdp`

```bash
probex tool rdp HOST [options]
```

| Option | Default | Description |
| --- | --- | --- |
| `HOST` | required | 目标主机名或 IP |
| `--user`, `-u` | `None` | 用户名 |
| `--password` | `None` | 密码，主要给 `xfreerdp` 使用 |
| `--port` | `3389` | RDP 端口 |
| `--fullscreen`, `--windowed` | `false` | 全屏或窗口模式 |
| `--print-command` | `false` | 只打印底层命令，不真正启动客户端 |

Windows 下调用 `mstsc`，Linux 下调用 `xfreerdp`。

### `probex tool ftp`

支持 `ls`、`upload`、`download`、`delete` 四个子命令。

```bash
probex tool ftp ls HOST [options]
probex tool ftp upload HOST LOCAL_PATH REMOTE_PATH [options]
probex tool ftp download HOST REMOTE_PATH LOCAL_PATH [options]
probex tool ftp delete HOST REMOTE_PATH [options]
```

共享参数：

| Option | Default | Description |
| --- | --- | --- |
| `HOST` | required | FTP 主机 |
| `--user`, `-u` | `None` | 用户名 |
| `--password` | `None` | 密码 |
| `--port` | `21` | FTP 端口 |
| `--timeout` | `10.0` | 超时秒数 |
| `--passive`, `--active` | `true` | 被动或主动模式 |

附加参数：

| Subcommand | Extra Arguments |
| --- | --- |
| `ls` | `--path`，默认 `.` |
| `upload` | `LOCAL_PATH`、`REMOTE_PATH` |
| `download` | `REMOTE_PATH`、`LOCAL_PATH` |
| `delete` | `REMOTE_PATH` |

### `probex tool sftp`

支持 `ls`、`upload`、`download`、`delete`、`mkdir`、`rename`、`move`、`copy` 子命令。

```bash
probex tool sftp ls HOST [options]
probex tool sftp upload HOST LOCAL_PATH REMOTE_PATH [options]
probex tool sftp download HOST REMOTE_PATH LOCAL_PATH [options]
probex tool sftp delete HOST REMOTE_PATH [options]
probex tool sftp mkdir HOST REMOTE_PATH [options]
probex tool sftp rename HOST REMOTE_PATH NEW_PATH [options]
probex tool sftp move HOST REMOTE_PATH NEW_PATH [options]
probex tool sftp copy HOST REMOTE_PATH NEW_PATH [options]
```

共享参数：

| Option | Default | Description |
| --- | --- | --- |
| `HOST` | required | SFTP 主机 |
| `--user`, `-u` | `None` | 用户名 |
| `--password` | `None` | 密码 |
| `--port` | `22` | SFTP 端口 |
| `--timeout` | `10.0` | 超时秒数 |
| `--key-file` | `None` | 私钥路径 |
| `--strict-host-key-checking`, `--no-strict-host-key-checking` | `false` | 是否严格校验 host key |

附加参数：

| Subcommand | Extra Arguments |
| --- | --- |
| `ls` | `--path`，默认 `.` |
| `upload` | `LOCAL_PATH`、`REMOTE_PATH` |
| `download` | `REMOTE_PATH`、`LOCAL_PATH` |
| `delete` | `REMOTE_PATH` |
| `mkdir` | `REMOTE_PATH` |
| `rename` / `move` / `copy` | `REMOTE_PATH`、`NEW_PATH` |

目录与多文件：

| Option | Applies to | Description |
| --- | --- | --- |
| `--recursive`, `-r` | `upload`、`download`、`delete`、`move`、`copy` | 整个目录树一起处理 |
| `--parents`, `-p` | `mkdir` | 连同缺失的上级目录一起创建（默认开启） |
| `--json` | `upload`、`download`、`delete`、`mkdir`、`rename`、`move`、`copy` | 以 JSON 输出结果路径，而不是文本 |

`delete --recursive` 删的是整棵目录树，不是空目录。`rename` 只在同一目录内改名，
`move`/`copy` 可以跨目录，并且优先走当前 SSH 会话的控制 socket（`ssh -S`）上的
`mv` / `cp`，没有会话时逐条回退到 SFTP 的 `rename` + 拷贝（`copy` 则先落到临时目录再上传）。

```bash
probex tool sftp upload 192.168.1.10 ~/firmware /tmp/fw -r --user root --json
probex tool sftp mkdir 192.168.1.10 /var/log/probex -p
probex tool sftp copy 192.168.1.10 /etc/config/wireless /etc/config/wireless.bak --json
```

## SMS Utilities

### `probex sms pdu encode`

把短信内容编码成适合 `AT+CMGS` 使用的 PDU。

```bash
probex sms pdu encode DA TEXT [options]
```

| Option | Default | Description |
| --- | --- | --- |
| `DA` | required | 目标号码 |
| `TEXT` | required | 短信正文 |
| `--smsc` | `""` | SMSC 号码，可选 |
| `--dcs` | `None` | DCS 值，如 `0x00` 或 `0x08` |
| `--json` | `false` | 以 JSON 输出元数据 |

### `probex sms pdu decode`

解码 `AT+CMGL` / `AT+CMGR` 返回的短信 PDU。

```bash
probex sms pdu decode [PDU_HEX] [--json|--text]
```

| Option | Default | Description |
| --- | --- | --- |
| `PDU_HEX` | `stdin when omitted` | 要解码的 PDU HEX，省略时从标准输入读取 |
| `--json`, `--text` | `json=true` | JSON 或表格文本输出 |

## Quick Command File

`monitor` 支持把常用 AT 命令放进快捷文件，通过 `:quick` 直接调用。文件位置是
`.probeX/commands/quick-at.md`（见 [README 的「Workspace 目录」](../README.md#workspace-目录)）；
`--quick-file` 可以指向别处。

VS Code 插件会在首次打开 AT 命令列表、点击编辑、新增命令或刷新时自动创建该文件，
升级后如果旧的 `quick-at.txt` 或项目根下的 `quick-at.md` 还在，会先把命令迁移过来。
`probex monitor` 只读不写：文件不存在时就是不加载快捷命令，不会悄悄生成。

快捷文件是一个 Markdown 文档：`##` 标题作为分组，命令写成 `- name=command` 列表项，
标题之间的说明文字会被忽略，所以文件本身可以直接当文档阅读。

示例文件：

```markdown
# Quick AT Commands

## Basic

- csq=AT+CSQ
- creg=AT+CREG?
- imei=AT+CGSN
```

也可以把命令放进代码围栏。Markdown 文件里只有形如 `name=command`（名称不含空格）的
列表项或围栏行会被当作命令加载，标题、说明文字、注释和 `bash` 示例都会忽略——所以
写错或写偏一行不会让整个文件失效。`.txt` 文件仍然是每行都必须符合 `name=command`，
写错会直接报错。

加载方式（默认会读取 `.probeX/commands/quick-at.md`，无需额外参数）：

```bash
probex monitor COM3
# 或指向别处
probex monitor COM3 --quick-file .probeX/commands/quick-at.md
```

旧的纯文本格式（每行 `name=command`）仍然支持：`.txt` 文件按整行解析，`.md` 文件在
没有任何列表项和代码围栏时也会回退到整行解析。

在终端里使用：

```text
:quick list
:quick csq
```
