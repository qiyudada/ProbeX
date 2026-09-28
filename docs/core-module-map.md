# probeX Core Module Map

## Purpose

这份文档用于把当前仓库中的 Python CLI、VS Code 扩展、未来 Desktop App 三者之间的职责边界拆清楚，避免后续迁移时重复实现或错误耦合。

目标不是立刻重写，而是明确：

- 哪些模块可以直接复用
- 哪些模块需要包一层服务接口
- 哪些模块应保留在 VS Code bridge
- 哪些模块未来应迁入 Desktop App

## Current Module Layers

当前仓库大致可拆成四层：

1. Core domain logic
2. Runtime IO and transport
3. CLI command orchestration
4. VS Code extension UI and integration

对应目录：

- `src/`
- `app/vscode-extension/src/`

## Layer 1: Core Domain Logic

这些模块最适合保留为共享核心，未来同时服务于 CLI、Desktop App、VS Code bridge。

### `failure_patterns.py`

职责：

- 定义内置失败模式
- 扫描日志文本
- 产出结构化 `FailureEvent`

当前价值：

- 纯逻辑
- 无 UI 耦合
- 无 VS Code 耦合
- 无串口设备耦合

迁移建议：

- 直接保留为共享 core
- 后续可扩展为可配置 pattern registry

APP 归属：

- `core`

### `context_packer.py`

职责：

- 从日志文件构建上下文包
- 提取失败事件附近时间窗
- 输出 Markdown 语义结构

当前价值：

- 与 AI 分析流程强相关
- 逻辑边界清晰
- 除文件读取外无平台依赖

迁移建议：

- 保留为共享 core
- 后续将 `build_from_log()` 再抽一层，支持“内存日志字符串输入”，减少文件中转依赖

APP 归属：

- `core`

### `ai_export.py`

职责：

- 基于日志、失败事件、工作区路径生成 AI prompt
- 支持 tracking report / observe report 的 AI 输入格式化

当前价值：

- 这是未来 APP 右侧 AI 分析面板的核心能力之一
- 当前接口已经接近服务层

迁移建议：

- 保留为共享 core
- 后续补两类输入接口：
  - 直接接受字符串日志
  - 接受来自 VS Code 的远程代码上下文 payload

APP 归属：

- `core`

### `quick_commands.py`

职责：

- 管理快捷 AT 命令和脚本输入

迁移建议：

- 保留为共享 core
- APP 与 CLI 共用同一格式

APP 归属：

- `core`

### `log_tracker.py`

职责：

- 日志跟踪、命中统计、上下文记录

迁移建议：

- 保留为共享 core
- 将来可直接成为 APP 的“关键字跟踪”功能后端

APP 归属：

- `core`

### `sms_pdu_codec.py`

职责：

- SMS PDU 编解码

迁移建议：

- 保留为共享 core
- 在 APP 中作为独立工具面板接入

APP 归属：

- `core`

### `observe.py` / `observe_config.py`

职责：

- 观察式日志检查
- 按规则断言关键输出

迁移建议：

- 逻辑部分进入共享 core
- CLI 参数和未来 UI 配置编辑器分离

APP 归属：

- `core` + `app service`

## Layer 2: Runtime IO and Transport

这些模块和设备、进程、外部系统交互更紧，适合保留为“服务层”。

### `serial_engine.py`

职责：

- 枚举本机串口
- 打开/关闭串口
- 收发文本和原始字节
- 管理 DTR/RTS
- 流式迭代日志记录

特点：

- 强平台相关
- 强 IO 相关
- 是 APP 第一阶段最重要的复用模块

迁移建议：

- 不建议散落在 UI 层中直接调用
- 应包成 `serial service`
- 初期 APP 可以通过 Python 子进程复用
- 后续如有必要，再决定是否迁成 Node/Rust 原生实现

APP 归属：

- `app service`

备注：

- 这是 Windows `COMx`、Linux `/dev/ttyUSB*` 共用的关键底层
- 目前已具备较成熟的 DTR/RTS 保护逻辑，值得优先复用

### `workspace_paths.py` / `skill_kb.py`

职责：

- `workspace_paths.py` 是数据落盘位置的唯一出口：`.probeX/` 工作区、`output/` 运行时目录、
  以及知识库语料的根目录列表
- 知识库分两层：随包分发的只读语料（`data/knowledge/`）与用户自己的 `.probeX/`；
  相对路径相同的文件，工作区版本覆盖内置版本
- `skill_kb.py` 在这份语料上做无依赖的关键词检索，是后续本地 RAG 的接口位置

迁移建议：

- 保留为共享 core，任何新增数据目录都应走这里而不是各自拼路径
- 语料根目录只在 `knowledge_corpus_roots()` 里定义一次，保证关键词检索和将来的向量索引
  覆盖同一批文件

APP 归属：

- `core`

### `tools.py`

职责：

- 解析外部程序清单（TOML），声明"哪个能力由哪个第三方程序提供"
- 调用点按**能力名**取值（`require_tool("zmodem.send")`），换程序是改清单而不是改代码
- 清单分两层，覆盖规则与知识库一致：`src/data/tools/`（内置只读）与 `.probeX/tools/`
  （工作区可写），同名文件后者替换前者
- 提供两个入口：`require_tool()` 缺了报错（附安装提示），`resolve_tool()` 缺了返回
  `None` 让调用方降级

当前价值：

- 把"程序在哪、装没装、缺了怎么办"从调用点收拢到一处，`probex tools` 可以直接报告
- 用户加自己的第三方工具不需要改 Python、不需要重新打包

迁移建议：

- 保留为共享 core；扩展/桌面端复用 `tool_report()` 即可，不要各自去读 TOML
- 清单里刻意不设 `required` 字段：同一个能力，有的调用方缺了就干不了活，有的只是降级，
  写死在清单里必然对其中一方撒谎

APP 归属：

- `core`


### `protocols/ssh_engine.py`
### `protocols/telnet_engine.py`
### `protocols/ftp_engine.py`
### `protocols/sftp_engine.py`
### `protocols/rdp_engine.py`

职责：

- 远程协议工具

迁移建议：

- 先按服务层保留
- 第一版 APP 不一定全部接入完整 UI
- 先以命令封装/任务面板形式接入即可

APP 归属：

- `app service`

### `settings.py`

职责：

- 读取 `.env` 风格配置

迁移建议：

- 保留底层读取逻辑
- APP 侧需要新增图形设置层，不直接暴露 `.env` 交互给最终用户

APP 归属：

- `core` + `app adapter`

## Layer 3: CLI Command Orchestration

这些模块主要是“把核心能力拼成命令行产品”，不应该成为未来 APP 主逻辑的中心。

### `cli.py`

职责：

- Typer 命令定义
- 参数解析
- 控制台输出
- 调用各个核心模块

迁移建议：

- 保留 CLI 作为调试、自动化和兼容入口
- 不把它当作 APP 长期主业务层
- 第一版 APP 可以通过调用部分 CLI 子命令快速复用能力
- 中长期应逐步从 `cli.py` 中把可复用逻辑继续下沉

APP 归属：

- 不直接属于 APP 核心
- 仅作为过渡执行后端

## Layer 4: VS Code Extension UI and Integration

这些模块要逐步从“主产品”调整为“桥接配套”。

### `app/vscode-extension/src/extension.ts`

职责：

- 注册命令
- 打开 Webview 串口终端
- 调用 CLI
- 集成 VS Code 本地/远程工作区交互

迁移建议：

- 从“主串口终端承载者”降级为 bridge
- 保留：
  - 当前文件/选区/日志上下文导出到 APP
  - 工作区路径/诊断/任务信息发送到 APP
- 逐步弱化：
  - 主串口 UI
  - 主终端会话体验

未来归属：

- `vscode-bridge`

### `app/vscode-extension/src/ai-export.ts`

职责：

- VS Code 中 AI 插件探测与 prompt 投递

迁移建议：

- 短期可保留
- 中长期如果 APP 成为 AI 主界面，这部分应逐步减轻

未来归属：

- `vscode-bridge`

## Recommended Future Package Split

建议后续按能力拆成下面几块：

### Shared Python Core

- `failure_patterns.py`
- `context_packer.py`
- `ai_export.py`
- `quick_commands.py`
- `log_tracker.py`
- `sms_pdu_codec.py`
- `models.py`
- `device_types.py`
- `observe_config.py`
- `workspace_paths.py`
- `skill_kb.py`

### Shared Python Services

- `serial_engine.py`
- `observe.py`
- `protocols/`
- `tracking_report.py`

### CLI Shell

- `cli.py`

### VS Code Bridge

- `app/vscode-extension/src/extension.ts`
- `app/vscode-extension/src/ai-export.ts`

### Desktop App

新建：

- `app/desktop/`

## Migration Priority

### Priority 1

直接服务独立 APP 最小闭环：

- `serial_engine.py`
- `failure_patterns.py`
- `context_packer.py`
- `ai_export.py`
- `quick_commands.py`

### Priority 2

增强调试和分析：

- `log_tracker.py`
- `observe.py`
- `observe_config.py`

### Priority 3

工具类扩展：

- `protocols/`
- `sms_pdu_codec.py`

## Refactor Opportunities

### Refactor A: In-memory Input Interfaces

当前不少逻辑默认从文件路径读取。为了更适合 APP 和 bridge，建议补一组内存接口：

- `build_context_from_text(...)`
- `build_ai_prompt_from_text(...)`
- `scan_lines(...)` 已有，可继续复用

这样 VS Code 发来的选区、APP 当前未落盘日志都能直接分析。

### Refactor B: Service Facades

建议为 APP 增加一层 façade，避免 UI 直接碰底层模块：

- `SerialSessionService`
- `AiAnalysisService`
- `LogAnalysisService`
- `ObserveService`

### Refactor C: Output Models

建议把当前 Markdown 文本输出前，先统一成结构化数据对象，再由不同前端决定渲染方式：

- CLI 输出到终端
- APP 输出到富文本/表格/终端面板
- VS Code 输出到 Webview 或文档

## Keep vs Move

应保留在 Python 共享层：

- 串口底层
- 日志分析
- AI prompt 生成
- observe 规则执行
- 协议工具引擎

应迁入 APP 主产品层：

- 主串口终端 UI
- 会话管理 UI
- AI 对话工作台
- 本地串口服务调度

应保留在 VS Code bridge：

- 当前文件/选区/诊断/路径提取
- 远程工程上下文转发
- 打开 APP、发送请求、回显分析结果

## Summary

这个仓库目前最值得保住的不是 VS Code Webview 本身，而是已经沉淀下来的 Python 核心能力。迁移时应把它们当作资产池：

- `serial_engine.py` 是设备接入核心
- `failure_patterns.py`、`context_packer.py`、`ai_export.py` 是分析核心
- `cli.py` 是过渡外壳，不应继续承担未来主架构中心
- `app/vscode-extension/` 更适合收缩为 bridge，而不是继续做主终端宿主
