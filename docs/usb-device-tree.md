# USB 设备树

参考 Microsoft 的 [USBView](https://github.com/Microsoft/Windows-driver-samples/tree/main/usb/usbview)：
把主机控制器 → 根 hub → 端口 → 设备 → 接口 → 端点整棵树显示出来，并且**让每个串口
接口的身份带着证据**，而不是从设备名字里猜。

- 命令：`probex usb`（见 [CLI Reference](cli-reference.md#probex-usb)）
- 桌面页面：侧边栏「USB 设备树」，见 [本地 HTTP API](app-api-draft.md)
- MCP 工具：`usb_device_tree`，见 [MCP Server](mcp-server.md#usb_device_tree)

## 为什么不是"猜字符串"

`/dev/ttyUSB2` 和 `/dev/ttyUSB3` 可能来自同一个模组、同一个驱动、同一个接口类别，
但一个是 AT 口、一个是诊断口。按名字猜的实现里，名字里没写「AT」就猜不出来，也说不清
依据。本功能改成按下面的顺序取证，**每条证据都进结果**：

| 顺序 | 证据 | 置信度 | 说明 |
| --- | --- | --- | --- |
| 1 | 接口字符串描述符 `iInterface` | `high` | 设备固件自己声明这个接口是干什么的。Linux 从 `<接口目录>/interface` 读到 |
| 2 | 接口类别三元组 | `high` | 标准类别是确定性的（CDC-ACM、CDC-Data、大容量存储、HID……） |
| 3 | 绑定的驱动 | `high` / `low` | `ch341`/`ftdi_sio`/`cdc_acm` 这类桥芯片驱动是确定的；`option` 只能说明"是串口"，说明不了功能 |
| 4 | 按模块的接口组成表 | `medium` | **只在 1–3 都定不出来时用**，且必须写明来源 |
| 5 | 都没有 | `low` | 标签是「厂商自定义串口（功能未知）」，依据列出全部观测值 |

实测例子（Quectel EC200A，`2c7c:6005`，三个口类别与驱动完全相同）：

| 接口 | `iInterface` | 类别 | 驱动 | 结论 |
| --- | --- | --- | --- | --- |
| `3-4.2:1.2` | `Marvell DIAG` | `FF/00/00` | `option` | 诊断口（DM）·高 |
| `3-4.2:1.3` | （空） | `FF/00/00` | `option` | 厂商自定义串口（功能未知）·低 |
| `3-4.2:1.4` | `CDC ACM Data` | `FF/00/00` | `option` | CDC-ACM 数据通道·高 |

**证据冲突如实并列，不替用户选一个信。** 上表第三行就是：iInterface 说这是 CDC-ACM
数据通道，而类别三元组说是厂商自定义。两条证据都会出现在 `role_basis` 里，并附一条
提示说明两者不一致。

## 这功能不做什么

- **不打开串口，不发 AT 探测。** 发一条 `AT` 看回不回 `OK` 当然比任何推断都确定，但打开
  串口可能拉高 DTR 把模组复位——一个把被诊断设备复位掉的诊断工具比一个承认自己不确定的
  更糟。这一点写在 `src/usb/roles.py` 的模块 docstring 里。
- **不写设备。** 没有驱动 bind/unbind，没有 usbfs reset，没有 authorized 开关切换。页面
  是只读浏览 + 跳转（从含 tty 的节点新建会话或打开监视器）。

## 标签出现在哪些地方（三处必须一致）

同一份判定结果有三个出口，**同一个口在哪一处都说同一句话**：

| 出口 | 显示方式 |
| --- | --- |
| `probex list` | `Role` 列，标签 + 置信度（`高` 时省略，免得整列都是「高」） |
| `probex usb` / 设备树页面 | 每个接口一行，标签 + 完整依据；非 `high` 的标签画成虚线弱样式 |
| 桌面端新建会话的串口选择器 | 徽章（AT / DIAG / MODEM / NMEA / SERIAL / DATA / UNKNOWN），弱标签虚线 + 悬停显示依据 |

选择器的徽章词汇比 `src/usb/roles.py` 的 17 种 kind 小，映射表在
`app/desktop/app-server.js` 的 `SERIAL_ROLE_TAGS`。**没有专用标签的 kind 不会被压成
SERIAL**——它会用 Python 的 kind 名当徽章文字、取中性配色，因为把一个数据通道显示成
SERIAL 不是"含糊"，是"答错"。原本那套按名字猜角色的正则降级成兜底，只在 CLI 没给角色时
才用（并因此不带依据和置信度）。

## 按设备视图（默认）与没有串口的模组

设备树页默认是「按设备」视图：每个物理设备一张卡片，标题是模组名、VID:PID 和 USB 路径
（`USB 3-4.1`），下面逐行列出它的接口——`If 2 · ttyUSB1 · 诊断口（DM）`——所以哪个
`ttyUSB*` 属于哪个模组一眼就能看出来。点 tty 直接新建该口的会话；点卡片或接口行在右侧看
描述符与依据。原来的层级树切到「拓扑」视图即可。

卡片分三组：

| 分组 | 条件 |
| --- | --- |
| 已连接但没有串口 | 像模组（有 CDC/厂商自定义/网卡类接口）但没有任何 tty，附原因 |
| 串口设备 | 至少有一个 tty |
| 其他 USB 设备 | 只有 HID / 存储 / 音视频 / hub 等接口，默认折叠 |

「没有串口」的原因由 `src/usb/tree.py` 的 `usb_device_summaries()` 给出，两种常见情况：

- **只暴露网卡**：全部接口都是 `cdc_ncm` / `rndis_host` / `cdc_mbim` / `qmi_wwan` 等，
  提示当前 USB 组合没有 AT/DIAG 口，需要切换模组的 USB 模式后重新枚举；同时列出网卡名
  （如 `enx5ae7c54b08a5`），确认模组本身是活的。
- **接口没绑驱动**：Linux 上通常是 `option` 驱动还没收录这个 PID，提示给出
  `echo <vid> <pid> > /sys/bus/usb-serial/drivers/option1/new_id` 的临时做法。

新建会话的串口选择器用同一份数据，在列表末尾显示「已连接但没有串口的设备」（不可选），
原因相同。

## 热插拔

桌面端每 2 秒请求一次 `/api/usb/signature`：服务端直接读 `/sys/bus/usb/devices`（设备名 +
devnum）和 `/dev/tty{USB,ACM,GS}*` 生成指纹，不启动 CLI，开销很小。指纹变化时服务端清掉
串口列表和设备树的缓存，前端重新扫描首页串口列表，设备树页面若正在显示则立即重扫，否则
下次进入时重扫。目前只有 Linux 支持；其他平台返回 `supported: false`，仍需手动刷新。

## 树怎么画

设备树页的层级用连接线画出来（像 `tree` 命令），不是只靠缩进。要点：

- 每层占一列固定宽度（14px），线是 CSS 边框、不是 `├─` 字符——**列宽是固定的，字体缺少
  box-drawing 字形也不会把整层挤偏**，而且一行里只有标签是文本。
- 一根竖线画不画，取决于**实际画出来的兄弟节点**：折叠起来的、被搜索过滤掉的兄弟，不会
  留下一根悬空的竖线；最后一个兄弟的横线在行中间收住，不再往下延伸。
- 主机控制器自己也有一条连接线。它是顶层，但第一个主机的子树里那根竖线必须落在某个连接线
  下面，落点就是主机自己的那条——否则一个顶层节点下面会平白多出一列线。
- 「复制为文本」用 `tree` 的字符画出同一棵树，贴进工单的形状和屏幕上一致。复制导出整棵树，
  不只是当前展开的部分：否则读者看不出有东西被折叠掉了。

## 平台差异：降级要看得见

| | Linux | Windows |
| --- | --- | --- |
| 来源 | sysfs | PowerShell PnP 数据库 |
| 拓扑 / 硬件 ID / 驱动 / COM 口 | 有 | 有 |
| 原始描述符字节流 | 有（`/sys/bus/usb/devices/<dev>/descriptors`） | **没有**，`detail_level = topology` |
| 描述符字段表 | 有 | 空，`detail_note` 说明原因 |

Windows 上描述符由系统 USB 栈消费后不再发布，所以拿不到。这不是采集失败，界面上会明确
显示这一点（`detail_note`），**不会用别的东西拼一个看起来像描述符的结果**。

## 已知限制（都标注在输出里）

- `descriptors` 只含**当前生效配置**。`bNumConfigurations > 1` 的设备会有一条
  「仅显示当前配置」的说明。
- hub 类描述符（`0x29`）**不在**这个字节流里，sysfs 也没有对应属性，所以端口数取自
  `maxchild` 并标注来源是 `maxchild` 而不是 hub 描述符。
- 接口没绑定驱动时 `driver` 符号链接不存在，因此也没有 tty。这不是异常，是**有用的诊断
  信息**：树里显示成「接口未绑定驱动（无可用串口）」。

## 自定义模组接口组成表

内置表 `BUILTIN_COMPOSITIONS`（`src/usb/compositions.py`）**是空的**，这是刻意的：
凭记忆或凭厂商手册抄一份布局进来，会得到一张看起来权威、而读者无从核对的表；它产出的
标签又会以"从设备读出来的"样子显示在界面上——正是这个功能要避免的伪造。与其如此，不如
老实显示「功能未知」。

机制是完整的：知道自家硬件布局的人，把 `usb-compositions.json` 放进 `.probeX/knowledge/`
即可，你自己的 `source` 字符串会原样带进每一条用到它的 `role_basis`。

### 文件格式

`.probeX/knowledge/usb-compositions.json`：

```json
{
  "2c7c:6005": {
    "name": "Quectel EC200A",
    "source": "Quectel EC200A 硬件设计手册 v1.2 表 3-2 / 本人实测 2026-09-25",
    "interfaces": {
      "2": { "role": "diag", "label": "诊断口（DM）", "note": "仅 115200，输出 DM 日志" },
      "3": { "role": "at",   "label": "AT 命令口" }
    }
  }
}
```

- key 支持 `2c7c:6005` / `0x2c7c:0x6005` / `2C7C:6005` / `2c7c-6005` 四种写法
- `interfaces` 的 key 是 `bInterfaceNumber`（十进制）；也可以省略 `interfaces` 这一层，
  直接把接口号写在顶层
- `role` 取 `src/usb/roles.py` 里的 kind：`at` / `diag` / `nmea` / `modem` / `data` /
  `ethernet` / `bridge` / `cdc-acm` / `adb` / `bluetooth` / `audio` / `storage` / `hid` /
  `hub` / `video` / `printer` / `unknown`。不认识的 `role` 会被降级成 `unknown`，但
  `label` 仍按你写的显示
- `label` 省略时用 `role` 的默认中文标签
- **`source` 请务必填写**：它会出现在依据里，是这张表唯一的可信度来源
- 整个文件也可以套一层 `"modules": { ... }`，两种写法都接受

结果长这样（`role_basis` 里能直接看到你的 `source`）：

```
接口组成表：Quectel EC200A 的接口 3 记为 AT 命令口（非描述符直接可得，
来源：Quectel EC200A 硬件设计手册 v1.2 表 3-2 / 本人实测 2026-09-25）
```

加载复用 workspace 覆盖 packaged 的既有规则（`workspace_paths.resolve_corpus_file`），
文件解析失败时不会影响设备树本身——证书表只是兜底，树没有它照样是对的。

## 相关模块

| 文件 | 职责 |
| --- | --- |
| `src/usb/descriptors.py` | 描述符字节流 → 有序字段表。纯函数，无 IO |
| `src/usb/model.py` | 树的数据类与 JSON 投影（CLI / MCP / 桌面端共用一份契约） |
| `src/usb/roles.py` | 证据化的角色判定，四种证据 + 冲突并列 |
| `src/usb/compositions.py` | 按模块的接口组成表（兜底） |
| `src/usb/tree.py` | 公开 API：`collect_usb_tree` / `port_usb_info` / `format_tree_text` |
| `src/usb/backends/linux_sysfs.py` | Linux 后端，读 sysfs |
| `src/usb/backends/windows_pnp.py` | Windows 后端，读 PnP 数据库（仅拓扑） |
