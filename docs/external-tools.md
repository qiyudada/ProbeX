# 外部工具清单

有几个能力不是本工具自己实现的，而是转手给机器上已有的第三方程序：

| 能力 | 谁来干 | 用在哪 |
|---|---|---|
| `ssh.session` | `ssh` | `tool ssh`、`tool sftp` |
| `sftp.transfer` | `sftp` | `tool sftp` |
| `ssh.password` | `sshpass` | `tool ssh/sftp --password` |
| `zmodem.send` | `sz`（lrzsz） | `transfer-file --protocol zmodem` |
| `rdp.launch` | Windows 本机 `mstsc` / 其它平台 `xfreerdp` | `tool rdp` |
| `windows.device_info` | PowerShell | 串口列表的模块名补全 |

这些程序的名字、路径、安装方式写在哪，就是这份文档要说的事。

```bash
probex tools            # 表格：装没装、解析到哪个可执行文件、缺了怎么装
probex tools --json     # 同样的内容，机器可读（扩展/桌面端复用）
```

## 设计思路

一条原则：**调用点要的是"能力"，不是"程序名"。**

代码里写的是 `require_tool("zmodem.send")`，不是 `"sz"`。谁提供这个能力由清单决定，
所以把 `sz` 换成厂商自带的另一个程序，是改一份清单，不是改代码、更不是分发一个分支。

清单按"归属"分两层，和知识库完全一样的规则：

| 层 | 位置 | 谁负责 |
|---|---|---|
| 内置清单（只读） | `src/data/tools/*.toml` | 随版本升级，**不要手改** |
| 工作区清单（可写） | `.probeX/tools/*.toml` | 你自己维护，跟着项目提交 |

**同名文件覆盖**：`.probeX/tools/sz.toml` 替换掉内置的 `sz.toml`。这就是"把某个工具钉到
厂商版本、又不用 fork 仓库"的做法。搜索顺序是工作区 → 内置。

## 加一个第三方工具

在 `.probeX/tools/` 下建一个 `<名字>.toml` 就行，不需要改 Python、不需要重新打包
（目录还不存在就自己 `mkdir -p .probeX/tools`，`probex tools` 的末尾会打印它实际在找
哪两个目录）：

```toml
name = "vendor-flasher"
description = "厂商内部烧写工具"
provides = ["vendor.flash"]           # 能力名，代码里 require_tool("vendor.flash") 用这个
feature = "probex flash"           # 受影响的功能，只用于 probex tools 的展示
command = "vendor-flasher"            # 程序名，走 PATH 查找

# 程序不在 PATH 里、或者要钉死某个版本时，显式给路径：
# path = "/opt/vendor/bin/vendor-flasher"

install_hint = "内网 wiki: 搜索 vendor flasher"
```

写完后 `probex tools` 就会多一行。字段说明：

| 字段 | 必填 | 说明 |
|---|---|---|
| `name` | 是 | 清单名，缺省取文件名 |
| `description` | 是 | 一句话说明，`probex tools` 里显示 |
| `provides` | 是 | 能力名列表，可以一个清单提供多个能力 |
| `feature` | 否 | 用到它的功能，比如 `transfer-file --protocol zmodem` |
| `command` | 条件必填 | 程序名；不给 `path` 时必须给 |
| `path` | 否 | 显式可执行文件路径，**优先级最高** |
| `platforms` | 否 | 限定平台，如 `["windows"]`；空表示所有平台 |
| `install_hint` | 否 | 缺失时打印的安装提示 |

### 覆盖内置清单

只想把某个工具换掉，不用整份重写——建同名文件、写要改的字段即可。比如把 ZMODEM
发送器钉到厂商版本：

```toml
# .probeX/tools/sz.toml
name = "sz"
description = "厂商钉版 ZMODEM 发送器"
provides = ["zmodem.send"]
feature = "transfer-file --protocol zmodem"
command = "sz"
path = "/opt/vendor/bin/sz"
install_hint = "找厂商要这个钉版。"
```

### 按平台给不同程序

`command` 也可以是一张表：

```toml
# .probeX/tools/rdp.toml
name = "rdp"
provides = ["rdp.launch"]
feature = "tool rdp"
install_hint = "Linux: sudo apt install freerdp2-x11"

[command]
windows = "mstsc"
linux = "xfreerdp"
darwin = "xfreerdp"
```

`platforms` 与平台表是两件事：`platforms = ["windows"]` 表示"这条清单在别的平台上根本不
存在"（PowerShell 就是这种），而平台表表示"各平台上用哪个程序"。

## 几个刻意的选择

**`path` 是权威的。** 写了 `path` 但文件不存在，就报缺失，**不会**退回 PATH 去找同名程序。
因为 `path` 的用途就是钉死路径，悄悄跑起另一个二进制会把输入错误藏起来。
`probex tools` 会直接告诉你"configured path does not exist: /opt/vendor/bin/sz"。

**缺了算不算致命，由调用方决定，清单不表态。** 清单里**故意没有** `required` 这种字段：
同一个能力，有的功能没有它没法干活（ZMODEM 传输 → 直接报错，附上 `install_hint`），
有的功能没有它只是少点细节（串口列表少了模块名 → 静默降级）。写进清单就至少对其中一方
撒谎。所以两个入口各司其职：

- `require_tool("能力")` —— 没它干不了活，缺了抛 `ToolNotFoundError`（它是 `RuntimeError`
  的子类，原有的 `except RuntimeError` 照样接得住）
- `resolve_tool("能力")` —— 能降级就降级，缺了返回 `None`

**清单写坏了不会连累别人。** 一个 TOML 语法错误的文件会被跳过，同名的内置清单继续生效，
所以手滑写错一个字不会让整个工具消失。但也不会静默——`probex tools` 会把它列在
"Skipped (not valid TOML)" 下面。

## 打包时怎么带走

内置清单靠 `--add-data` 打进 PyInstaller 单文件包，落在包内与源码树相同的相对路径下
（`src/data/tools`）。冻结后按包定位，所以路径在单文件 exe/deb 里同样有效。
`pyproject.toml` 里 `packages = ["src"]` 会自动带上包目录下的数据文件，不需要额外配置。

Python 3.10 没有标准库 `tomllib`（3.11 才有），所以依赖里有一条
`tomli>=2.0.0; python_version < '3.11'`。

## 相关代码

- `src/tools.py` —— 清单解析、分层加载、能力解析（本文件描述的全部行为）
- `src/workspace_paths.py` —— `tool_manifest_roots()` / `resolve_tools_dir()`，目录位置的唯一出口
- `src/data/tools/*.toml` —— 随包分发的内置清单
