# probeX App API Draft

## Purpose

这份文档定义 Desktop App 与 VS Code bridge 之间的第一版本地 API 草案。

设计目标：

- APP 固定运行在本机
- VS Code 可以处于 `Remote-SSH` 连接 Linux 服务器的状态
- VS Code 不负责串口本体，只负责上下文投递
- APP 负责串口、终端、日志、AI 分析主流程

## Transport

第一版建议：

- HTTP:
  `127.0.0.1:38471`
- WebSocket:
  `ws://127.0.0.1:38471/ws`

原因：

- 便于本地调用和调试
- 不依赖远程 Linux 反向访问 Windows
- 和 VS Code 本地 bridge 集成简单

## Security Model

第一版默认策略：

- 仅监听 `127.0.0.1`
- 仅本机访问
- 所有请求带 `x-probex-client` 头
- 可选短 token：
  `x-probex-token`

后续加强项：

- 首次连接授权弹窗
- API token 持久化
- 命令来源审计

## Token 认证（已实现）

桌面应用在 `127.0.0.1:38471` 上暴露一套本地 HTTP API（发指令、刷机、传文件、
SSH/FTP/SFTP、短信），也可以无头启动：

```bash
cd app/desktop && npm run api
```

**这套 API 需要认证。** 未认证的请求一律 `401`。它不只是读日志 —— 它能控制硬件，
所以不能对同机任意进程敞开。

token 的确定顺序：

1. 环境变量 `PROBEX_API_TOKEN`（非空时优先，适合在编排平台里指定固定值）
2. 否则读 `<userDataPath>/api-token`；不存在就生成一个并写入（权限 `0600`）
3. **生成后持久化，不会每次重启换新** —— 否则平台缓存的 token 一重启就失效

客户端带上它：

```bash
# HTTP：请求头
curl -H "x-probex-token: $PROBEX_API_TOKEN" \
     http://127.0.0.1:38471/api/health

# WebSocket：查询参数（浏览器无法给 WS 握手设置请求头）
# ws://127.0.0.1:38471/ws?token=$PROBEX_API_TOKEN
```

`npm run api` 启动时会把 token 打印出来。`GET /api/health` 是唯一免认证的路由，
未认证时只返回 `{ok, appName, version}`，不带任何路径或计数信息（存活探测够用了）。

> **这个 token 挡不住同用户的本地恶意进程。** 它明文存在 `<userDataPath>/api-token`，
> Electron 主进程的启动参数也会出现在 `ps` 里，同用户身份运行的进程都能读到。
> 它实际挡住的是**浏览器网页**（真实威胁：`allow-origin: *` 加上 WebSocket 不受同源策略约束，
> 不加认证时任意网页都能订阅到串口输出）和多用户机器上的其他用户。
> 要挡住同用户进程需要 OS keychain 或对端凭据校验，不在当前范围内。
>
> 这是升级改动：老版本客户端不带 token 会开始收到 `401`。

## Resource Model

主要资源：

- `session`
  串口或日志分析会话
- `context`
  来自 VS Code 或外部导入的代码/日志上下文
- `analysis`
  基于日志和上下文生成的分析结果
- `command`
  发送到串口的文本、HEX、脚本动作

## Health Endpoints

### `GET /api/health`

用途：

- 检查 APP 是否在线

响应示例：

```json
{
  "ok": true,
  "appName": "probeX",
  "version": "0.1.0",
  "platform": "win32",
  "features": {
    "serial": true,
    "aiAnalysis": true,
    "vscodeBridge": true
  }
}
```

### `GET /api/capabilities`

用途：

- 返回当前 APP 能力与支持的操作

响应示例：

```json
{
  "serial": {
    "supported": true,
    "platforms": ["win32", "linux"],
    "supportsHexSend": true,
    "supportsScriptRun": true
  },
  "context": {
    "supportsWorkspaceContext": true,
    "supportsSelectionContext": true
  },
  "analysis": {
    "supportsPromptExport": true,
    "supportsFailureScan": true,
    "supportsObserve": false
  }
}
```

## Session Endpoints

### `POST /api/sessions`

用途：

- 创建会话
- 可用于串口会话、日志分析会话、混合会话

请求示例：

```json
{
  "type": "serial",
  "title": "RG500U COM11",
  "serial": {
    "port": "COM11",
    "baudrate": 115200,
    "bytesize": 8,
    "parity": "N",
    "stopbits": 1,
    "xonxoff": false,
    "rtscts": false,
    "dsrdtr": false,
    "dtr": false,
    "rts": false
  }
}
```

响应示例：

```json
{
  "sessionId": "sess_01jxyz",
  "type": "serial",
  "state": "created"
}
```

### `GET /api/sessions`

用途：

- 列出当前会话

### `GET /api/sessions/{sessionId}`

用途：

- 获取会话详情

### `DELETE /api/sessions/{sessionId}`

用途：

- 关闭会话

## Serial Endpoints

### `GET /api/serial/ports`

用途：

- 枚举本机串口

响应示例：

```json
{
  "ports": [
    {
      "device": "COM11",
      "friendlyName": "Quectel RG500U",
      "description": "USB Serial Port",
      "manufacturer": "Quectel",
      "locationPath": "USB 3-4.1",
      "treeGroup": "RG500U @ USB 3-4.1"
    }
  ]
}
```

### `POST /api/serial/connect`

用途：

- 直接创建并连接串口会话

请求示例：

```json
{
  "port": "COM11",
  "baudrate": 115200,
  "bytesize": 8,
  "parity": "N",
  "stopbits": 1,
  "timeout": 0.2,
  "xonxoff": false,
  "rtscts": false,
  "dsrdtr": false,
  "dtr": false,
  "rts": false
}
```

响应示例：

```json
{
  "sessionId": "sess_01jxyz",
  "state": "connected"
}
```

### `POST /api/serial/{sessionId}/disconnect`

用途：

- 断开串口

### `POST /api/serial/{sessionId}/send-text`

请求示例：

```json
{
  "text": "AT+CSQ",
  "lineEnding": "crlf"
}
```

### `POST /api/serial/{sessionId}/send-hex`

请求示例：

```json
{
  "hex": "41 54 0D 0A"
}
```

### `POST /api/serial/{sessionId}/send-script`

请求示例：

```json
{
  "lines": ["AT", "ATI", "AT+CSQ"],
  "delayMs": 200
}
```

### `POST /api/serial/{sessionId}/capture`

用途：

- 将当前会话日志保存到文件

请求示例：

```json
{
  "outputPath": "C:\\Users\\me\\Documents\\probex\\logs\\capture.log"
}
```

## USB Endpoints

### `GET /api/usb/tree`

用途：

- 取 USB 设备树，供桌面端的「USB 设备树」页面渲染
- 同一份数据也是串口身份的来源：每个 tty 属于哪个设备、哪个接口、角色标签和依据

查询参数：

| 参数 | 说明 |
| --- | --- |
| `node` | 只取一个节点的详情（含描述符字段表）。节点 id 就是树里给出的 id，如 `3-4.2:1.2`。 |
| `force=1` | 跳过 15 秒的 TTL 缓存，强制重新枚举。 |

不带 `node` 时返回整棵树，但**不含描述符**——带描述符的整棵树约是它的 35 倍大，而页面一次
只渲染一个节点的字段表，所以描述符按节点单独取。

响应示例（`node=3-4.2:1.2`，节选）：

```json
{
  "platform": "linux",
  "source": "sysfs",
  "detail_level": "full",
  "detail_note": "",
  "hosts": [
    {
      "id": "3-4.2:1.2",
      "kind": "interface",
      "label": "接口 2（Marvell DIAG）",
      "usb_path": "3-4.2",
      "bus": 3,
      "interface_number": 2,
      "vid_pid": "2c7c:6005",
      "class_triple": "FF/00/00",
      "driver": "option",
      "tty": ["ttyUSB1"],
      "roles": [
        {
          "kind": "diag",
          "label": "诊断口（DM）",
          "confidence": "high",
          "basis": [
            "接口号 2",
            "iInterface=\"Marvell DIAG\"（设备自述的接口功能）",
            "接口类别 FF/00/00（厂商自定义，未声明功能）",
            "驱动 option（厂商自定义串口驱动：确认是串口，但驱动未声明其功能）"
          ]
        }
      ],
      "descriptors": [
        {
          "type_code": 4,
          "type_name": "INTERFACE",
          "offset": 93,
          "length": 9,
          "raw_hex": "09 04 02 00 02 FF 00 00 08",
          "fields": [
            { "name": "bInterfaceNumber", "value": "2", "hex": "0x02", "size": 1, "offset": 2, "note": "" }
          ]
        }
      ]
    }
  ]
}
```

上面是 `node=3-4.2:1.2` 在真机（Quectel EC200A）上的实际输出，只截了描述符的第一个字段和
`children`。注意几个容易写错的地方：类三元组是**大写十六进制的 `FF/00/00`**，描述符字段的
`hex` 带 `0x` 前缀而 `value` 是十进制，`basis` 里始终带着"接口号/类别/驱动"这几条弱证据——
即使已经有 `iInterface` 这条强证据，弱证据也不丢掉。

说明：

- **只读**。这条路由不打开串口、不置 DTR、不向设备发任何字节，也不做任何写设备的操作。
- `detail_level` 为 `topology` 时表示当前平台拿不到原始描述符（Windows），`detail_note` 会
  写明原因，页面顶部据此显示降级提示。**这种情况下列表数据不会被编造补齐。**
- **空字段会整个缺席，不是给空值**：除 `id`/`kind`/`label` 外，任何标量字段为空串/`null`/`[]`
  时都不出现在 JSON 里；`roles`、`notes`、`descriptors`、`children`、`warnings`、
  `configuration_note` 同理。所以读的时候一律按"key 可能不存在"处理，比如一个没有子节点的
  leaf 不会有 `children`。要区分"这个字段没有值"和"这次没查到"，看的是同一节点上的其它证据，
  不要拿字段缺席当结论。
- `configuration_note` 出现时表示**描述符只覆盖当前生效的那一个配置**（sysfs 缓存的就只有
  它）。这台机器上的设备都是单配置所以看不到，但设备有多个配置时这条必须展示给用户，
  否则字段表会被读成"这个设备的全部描述符"。
- `roles[].basis` 是每一条证据，`roles[].confidence` 是这条标签有多可信。页面把非 `high` 的
  标签画成虚线的弱样式，`unknown` 一律带 `low`。
- 节点不存在时返回 `500`，`message` 是 CLI 的中文提示（会列出当前可打开串口的节点 id）。

## Context Ingestion Endpoints

### `POST /api/context/file`

用途：

- VS Code 将当前文件内容发送到 APP

请求示例：

```json
{
  "source": "vscode",
  "workspaceKind": "remote-ssh",
  "workspaceName": "Quectel SDK",
  "host": "10.0.0.15",
  "path": "/home/dev/project/src/modem/net.c",
  "language": "c",
  "content": "int modem_attach(void) { ... }",
  "selection": null,
  "metadata": {
    "gitBranch": "feature/attach-fix"
  }
}
```

响应示例：

```json
{
  "contextId": "ctx_01abc",
  "accepted": true
}
```

### `POST /api/context/selection`

用途：

- 发送当前选区

请求示例：

```json
{
  "source": "vscode",
  "workspaceKind": "remote-ssh",
  "path": "/home/dev/project/src/modem/net.c",
  "language": "c",
  "content": "selected snippet",
  "range": {
    "startLine": 120,
    "startCharacter": 0,
    "endLine": 168,
    "endCharacter": 1
  }
}
```

### `POST /api/context/log`

用途：

- 发送选中的日志片段或远程日志文件内容

请求示例：

```json
{
  "source": "vscode",
  "workspaceKind": "remote-ssh",
  "path": "/home/dev/project/logs/boot.log",
  "content": "[00:00:01] booting..."
}
```

### `POST /api/context/workspace`

用途：

- 发送工作区摘要

请求示例：

```json
{
  "source": "vscode",
  "workspaceKind": "remote-ssh",
  "workspaceName": "Quectel SDK",
  "rootPaths": ["/home/dev/project"],
  "openFiles": [
    "/home/dev/project/src/modem/net.c",
    "/home/dev/project/src/modem/attach.c"
  ],
  "diagnostics": [
    {
      "path": "/home/dev/project/src/modem/net.c",
      "severity": "warning",
      "message": "unused variable x",
      "line": 88
    }
  ]
}
```

## Analysis Endpoints

### `POST /api/analysis/scan-log`

用途：

- 对输入日志做失败模式扫描

请求示例：

```json
{
  "sessionId": "sess_01jxyz",
  "logText": "kernel panic ..."
}
```

响应示例：

```json
{
  "events": [
    {
      "patternId": "kernel_panic",
      "name": "Kernel Panic",
      "severity": "Critical",
      "lineNumber": 42,
      "hint": "保留 panic 前后日志、确认复现步骤，并提交完整串口日志。"
    }
  ]
}
```

### `POST /api/analysis/build-prompt`

用途：

- 生成 AI 可直接使用的 prompt

请求示例：

```json
{
  "sessionId": "sess_01jxyz",
  "logText": "[00:00:01] booting...",
  "workspacePaths": ["/home/dev/project"],
  "metadata": {
    "module": "RG500U",
    "sdkVersion": "SDK-1.2.3",
    "firmware": "RG500UNXX"
  }
}
```

响应示例：

```json
{
  "prompt": "## Module Log Analysis Request\n...",
  "truncated": false,
  "lineCount": 842,
  "warnings": []
}
```

### `POST /api/analysis/open-in-app`

用途：

- 将当前上下文切换到 APP 分析面板

请求示例：

```json
{
  "sessionId": "sess_01jxyz",
  "contextIds": ["ctx_01abc", "ctx_01abd"]
}
```

## WebSocket Events

用途：

- 串口实时日志
- 会话状态变化
- 分析结果增量推送

连接：

- `ws://127.0.0.1:38471/ws`

### Client -> Server

```json
{
  "type": "subscribe",
  "sessionId": "sess_01jxyz"
}
```

### Server -> Client: session state

```json
{
  "type": "session.state",
  "sessionId": "sess_01jxyz",
  "state": "connected"
}
```

### Server -> Client: serial data

```json
{
  "type": "serial.data",
  "sessionId": "sess_01jxyz",
  "encoding": "base64",
  "data": "QVQrQ1NRDQo="
}
```

### Server -> Client: analysis result

```json
{
  "type": "analysis.ready",
  "sessionId": "sess_01jxyz",
  "analysisId": "ana_01qwe"
}
```

## VS Code Bridge Responsibilities

VS Code bridge 只做这些事：

- 读取当前文件
- 读取选区
- 读取诊断与工作区元数据
- 调用本机 APP API
- 可选显示“已发送到 APP”反馈

VS Code bridge 不做这些事：

- 枚举或打开串口
- 管理主串口终端
- 直接承担 AI 主界面

## Error Model

建议统一响应格式：

```json
{
  "error": {
    "code": "SERIAL_PORT_BUSY",
    "message": "Port COM11 is already in use",
    "details": {
      "port": "COM11"
    }
  }
}
```

建议错误码：

- `APP_NOT_READY`
- `INVALID_REQUEST`
- `SERIAL_PORT_NOT_FOUND`
- `SERIAL_PORT_BUSY`
- `SERIAL_OPEN_FAILED`
- `SESSION_NOT_FOUND`
- `CONTEXT_TOO_LARGE`
- `ANALYSIS_FAILED`
- `UNSUPPORTED_OPERATION`

## Implementation Notes

当前第一版框架已落地：

- `GET /api/health`
- `GET /api/capabilities`
- `GET /api/serial/ports`
- `POST /api/serial/connect`
- `POST /api/serial/{sessionId}/send-text`
- `POST /api/serial/{sessionId}/send-hex`
- `POST /api/serial/{sessionId}/disconnect`
- `POST /api/context/file`
- `POST /api/context/selection`
- `POST /api/context/workspace`
- `POST /api/analysis/build-prompt`
- `GET /api/usb/tree`
- `WS /ws`

这组接口已经足够先打通：

- 本地串口
- 远程工程上下文发送
- AI prompt 生成

暂未落地：

- `POST /api/context/log`
- `POST /api/analysis/scan-log`
- `POST /api/analysis/open-in-app`
- 完整 token 鉴权

## Summary

这份 API 草案的核心思想很简单：

- APP 是串口和 AI 工作台主角
- VS Code 是远程代码上下文桥
- 本机 `127.0.0.1` API 是两者之间最稳的连接方式
