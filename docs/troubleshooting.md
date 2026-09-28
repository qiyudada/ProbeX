# Troubleshooting

## Linux `Permission denied`

先执行：

```bash
probex doctor /dev/ttyUSB0
```

常见修复方式：

```bash
sudo usermod -aG dialout $USER
```

重新登录后再试。

## Windows 串口打不开

优先检查：

- 串口是否被 PuTTY、MobaXterm、QCOM、QFlash、QNavigator 等程序占用
- 设备管理器里 COM 口是否还存在
- `COM10` 以上端口是否仍然直接写成 `COMxx`，本工具会自动转换为 pyserial 兼容路径

## 终端出现中文乱码

本项目已经对 Windows 终端做了 UTF-8 优先处理，串口数据解码也会优先尝试 `utf-8`，失败后
回退 `gb18030`。如果仍有乱码，优先确认设备端真实输出编码。

## 远程工具无法使用

- `SSH/SFTP` 依赖 `paramiko`，请确认已安装 `".[ssh]"`
- `RDP` 依赖系统原生命令，Windows 走 `mstsc`，Linux 走 `xfreerdp`

## 找不到日志/报告输出

CLI 的默认输出都在项目根的 `output/` 下（`logs/`、`sessions/`、`captures/` 等）。
详情见 [README 的「Workspace 目录」](../README.md#workspace-目录)。

如果用了 VS Code 扩展，注意扩展当前仍写到 `<dataDir>/logs`，与 CLI 的 `output/logs`
尚未对齐，见 [vscode-extension.md](vscode-extension.md)。
