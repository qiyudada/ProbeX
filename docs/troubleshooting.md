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

## 桌面端 `npm install` 报 `EALLOWREMOTE`

完整报错形如：

```text
npm error code EALLOWREMOTE
npm error Fetching packages of type "remote" have been disabled
npm error Refusing to fetch "...https://registry.npmmirror.com/..."
```

原因是 `package-lock.json` 里记录的 tarball 地址指向非 npm registry 域名，npm 12 默认
`allow-remote=none` 会拒绝这类下载。仓库已经把这些地址统一改成 `registry.npmjs.org`
（版本和 integrity 不变），如果本地 lockfile 被旧版本覆盖，把它改回来或重新生成：

```bash
cd app/desktop
git checkout package-lock.json     # 恢复仓库里的版本
npm install
```

不要把 `allow-remote` 改成 `all` 来绕过：那等于允许从任意 URL 拉 tarball。

## 桌面端 `install scripts blocked` / `cannot find Electron`

npm 12 默认只运行 `allowScripts` 白名单内依赖的安装脚本，`electron` 的 postinstall
正是下载二进制的那一步。仓库已在 `app/desktop/package.json` 里放行 `electron` 和
`node-pty`。如果看到：

```text
npm warn install-scripts 2 packages had install scripts blocked because they are not covered by allowScripts:
npm warn install-scripts   electron@41.7.1 (install: (install scripts present))
npm warn install-scripts   node-pty@1.1.0 (install: (install scripts present))
```

先确认 `package.json` 的 `allowScripts` 没被删，然后重装：

```bash
cd app/desktop
npm install-scripts ls        # 看还有哪些包被拦
rm -rf node_modules
npm install
npm run doctor:electron       # 自检 Electron 二进制
npm run fix:electron          # 仍然缺二进制时补装
```

国内网络下 Electron 二进制走 GitHub 可能超时，可换镜像后重试：

```bash
ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/ npm run fix:electron
```

## `node-pty` 编译失败（`node-gyp`）

- `node-pty` 要求 C++20，即 g++ 10+：`export CXX=g++-11` 后重试。
- 报 `gyp http GET https://nodejs.org/.../node-vX-headers.tar.gz` 超时：换镜像重试
  `npm_config_disturl=https://npmmirror.com/mirrors/node npm install`，或者手动把
  headers 解压到 `~/.cache/node-gyp/<node版本>/`（含 `include/node`，并写入
  `installVersion` 文件，当前 node-gyp 是 `11`）。

## 找不到日志/报告输出

CLI 的默认输出都在项目根的 `output/` 下（`logs/`、`sessions/`、`captures/` 等）。
详情见 [README 的「Workspace 目录」](../README.md#workspace-目录)。

如果用了 VS Code 扩展，注意扩展当前仍写到 `<dataDir>/logs`，与 CLI 的 `output/logs`
尚未对齐，见 [vscode-extension.md](vscode-extension.md)。
