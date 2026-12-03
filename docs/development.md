# Development

## 依赖与 Python 环境

- Python 3.10+ 已安装
- 开发依赖：`pip install -e ".[dev]"`（不含 ssh；需要时用 `pip install -e ".[dev,ssh]"`）
- 生产依赖：`pip install -e .`（不含 ssh 依赖）

## Run Tests

```bash
pytest
```

桌面端测试在 `app/desktop` 下跑（`npm test`）。其中串口采集用例需要一个假串口对，
依赖 `socat`；没装时只会那一条失败（`spawn socat ENOENT`）：

```bash
sudo apt-get install -y socat
```

## Lint

```bash
ruff check .
```

## 启动器

- Windows: `system-script/windows/probex.cmd`（自动定位项目根目录，优先使用 `.venv`）
- Linux/macOS: `sh system-script/linux/probex`（自动定位项目根目录，优先使用 `.venv`）
- 也可通过 `pip install -e .` 安装后直接使用 `probex` 命令

## 版本号更新

`app/desktop/package.json` 是版本号的唯一来源。`src/__init__.py` 由它同步
（`pyproject.toml` 通过 `[tool.hatch.version]` 读取，`src/mcp_server.py` 直接 import），
所以不要手改 Python 侧的版本号。

```bash
bash ./system-script/linux/bump-version.sh            # 显示当前版本与可选参数
bash ./system-script/linux/bump-version.sh patch      # 0.1.8 -> 0.1.9
bash ./system-script/linux/bump-version.sh minor      # 0.1.8 -> 0.2.0
bash ./system-script/linux/bump-version.sh major      # 0.1.8 -> 1.0.0
bash ./system-script/linux/bump-version.sh 1.0.0-rc.1 # 指定具体版本
bash ./system-script/linux/bump-version.sh --check    # 只检查是否一致，不写入（可挂 CI）
```

Windows 用 `system-script\windows\bump-version.cmd`，参数相同。

实现在 `app/desktop/scripts/bump-version.mjs`，同时挂在 npm 的 `version` 生命周期钩子上，
所以在 `app/desktop` 下 `npm version patch --no-git-tag-version` 效果一样。

注意 `app/vscode-extension` 有自己独立的版本号（见其 `CHANGELOG.md`），上述脚本不会碰它。

## 串口权限（Linux）

```bash
sudo usermod -aG dialout $USER
```

重新登录后生效。另见 [troubleshooting.md](troubleshooting.md#linux-permission-denied)。

## Rebuild the VS Code Extension

```bash
npm --prefix app/vscode-extension run compile
```

### 跨平台更新（推荐）

使用跨平台 Node.js 脚本更新扩展：

```bash
# 在扩展目录下运行
cd app/vscode-extension
node scripts/update-plugin.mjs

# 或通过 npm（脚本定义在扩展包内，根目录没有 package.json）
npm --prefix app/vscode-extension run update:local
```

Linux/macOS 也可直接用包装脚本：

```bash
bash ./system-script/linux/update-plugin.sh
```

如果只想重新打包，不自动升级 patch 版本，给上面的脚本加 `--no-bump`。

## CLI 二进制构建

构建平台专属 CLI 二进制（已 gitignore，不入库）：

```bash
# Linux
npm --prefix app/vscode-extension run build:cli-bin -- --target linux-x64

# Windows
npm --prefix app/vscode-extension run build:cli-bin -- --target win32-x64

# macOS
npm --prefix app/vscode-extension run build:cli-bin -- --target darwin-x64
```

省略 `--target` 时构建当前平台。

二进制将输出到 `app/vscode-extension/bin/<platform>-<arch>/probex(.exe)`。

## 桌面端

```bash
# 仓库根目录一键启动 Linux App
bash ./system-script/linux/run-linux-app.sh

# 或手动进入 app/desktop
cd app/desktop
npm install
npm run start:linux
```

Node 依赖和 Electron 系统库的要求见 README 的「桌面端依赖」。npm 12 默认拦截依赖的安装脚本，
所以 `app/desktop/package.json` 里用 `allowScripts` 放行了 `electron` 和 `node-pty`；
删掉这两项会导致 Electron 二进制下载不到。相关报错见
[troubleshooting.md](troubleshooting.md#桌面端-npm-install-报-eallowremote)。

打包 Linux AppImage：`bash ./system-script/linux/build-linux-app.sh`。
API 与认证见 [app-api-draft.md](app-api-draft.md)。

### 安装到系统（Linux）

`run-linux-app.sh` 是开发模式：每次都要回到仓库目录、走源码启动。要像普通软件那样
从应用列表点图标启动，用安装脚本：

```bash
bash ./system-script/linux/install-linux-app.sh            # 用户级，装到 ~/.local，不需要 sudo
bash ./system-script/linux/install-linux-app.sh --system   # 系统级，构建 .deb 交给 apt（需要 sudo）
bash ./system-script/linux/install-linux-app.sh --uninstall           # 卸载用户级安装
bash ./system-script/linux/install-linux-app.sh --system --uninstall  # 卸载系统级安装
```

两种模式都会打包一份当前的 `app/desktop`（加 `--no-build` 则复用 `release/` 里已有的产物）。
用户级安装把程序放到 `~/.local/opt/probex`，桌面入口写进
`~/.local/share/applications/probex.desktop`，图标进 hicolor，并在 `~/.local/bin/probex`
建一个软链；重跑即为原地升级。系统级安装走 electron-builder 的 `deb` 目标
（`dist:linux` 同时产出 AppImage 和 deb），包名 `probex`，装到 `/opt`。

安装后：

- 应用列表里是 **probeX**，`Exec` 指向 `probex`（`linux.executableName`），
  图标名同为 `probex`。
- `StartupWMClass` 必须等于 Electron 实际设置的 WM_CLASS，否则运行中的窗口会在
  任务栏/dock 里多出一个没图标的条目。**这个值不是 `productName`**：实测拿到的是
  `package.json` 的 `name`（`probex`），而 electron-builder 默认按
  `productName`（`probeX`）写，所以两边都显式覆盖了。核对方法：
  `xprop -id <窗口 id> WM_CLASS`，或 `DISPLAY=:0 xprop -root _NET_CLIENT_LIST` 先取 id。
- **工作区位置会变。** 打包后的 CLI 不再把安装目录当项目根（否则 `.probeX/` 和
  `output/` 会写进 `/opt` 或 `~/.local/opt`，升级即丢），而是落到
  `~/.probeX/`。想让某个项目继续用仓库里的 `.probeX/`，跑
  `run-linux-app.sh`（开发模式），或显式设 `PROBEX_WORKSPACE_DIR`。
- `app/desktop/assets/icons/` 是打包用的分档图标（48/64/128/256/512），
  由 `assets/app-icon.png`（128×128）缩放而来——小尺寸是降采样，256/512 是上采样。
  有更高分辨率的原图时直接替换这组文件即可。
- node-pty 是原生模块、需要 C++20，而 node-gyp 用的是 `-std=gnu++20`，只有
  g++ 10+ 认识。老系统上默认 `g++` 可能是 9.x，安装脚本会在打包前选择更新的
  g++（10–13）并导出 `CXX`/`CC`。首次 `npm install` 发生在这一步之前，因此应先
  设置可用的编译器，例如 `export CXX=g++-11`。
