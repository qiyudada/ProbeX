#!/usr/bin/env node
const cp = require('child_process');
const path = require('path');

const appRoot = path.resolve(__dirname, '..');

if (process.platform !== 'linux') {
  console.error('start:linux is only intended for Linux hosts.');
  process.exit(1);
}

const hasGui = Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY);
const command = hasGui
  ? { file: process.execPath, args: [path.join(appRoot, 'scripts', 'start-electron.js')], label: 'desktop mode' }
  : { file: process.execPath, args: [path.join(appRoot, 'server.js')], label: 'api mode' };

if (!hasGui) {
  console.log('No DISPLAY/WAYLAND detected. Falling back to API mode on Linux.');
  console.log('Tip: run inside a graphical desktop session to open the Electron UI.');
}

const child = cp.spawn(command.file, command.args, {
  cwd: appRoot,
  stdio: 'inherit',
  env: process.env,
});

child.on('error', (error) => {
  console.error(`probeX Linux ${command.label} failed: ${error.message}`);
  process.exit(1);
});

child.on('exit', (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 0);
});
