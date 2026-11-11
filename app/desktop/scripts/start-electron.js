const cp = require('child_process');
const fs = require('fs');
const path = require('path');

const appRoot = path.resolve(__dirname, '..');
const electronCli = path.join(appRoot, 'node_modules', 'electron', 'cli.js');
const electronDist = path.join(appRoot, 'node_modules', 'electron', 'dist');
const expectedElectron = process.platform === 'win32'
  ? path.join(electronDist, 'electron.exe')
  : path.join(electronDist, 'electron');

if (!fs.existsSync(electronCli)) {
  console.error([
    'probeX Desktop App cannot find Electron.',
    '',
    'Run the repair command on the machine that will display the app window:',
    '  cd app/desktop',
    '  npm run fix:electron',
    '  npm start',
    '',
    'Note: node_modules is platform-specific. If you installed dependencies on Linux,',
    'install them again on Windows before running the Windows desktop app.',
    '',
    'If npm install finished but Electron is still missing, npm likely skipped its',
    'install script (npm 12 "install scripts blocked"). See docs/troubleshooting.md.',
  ].join('\n'));
  process.exit(1);
}

if (!fs.existsSync(expectedElectron)) {
  const otherPlatformHint = process.platform === 'win32' && fs.existsSync(path.join(electronDist, 'electron'))
    ? 'It looks like node_modules/electron currently contains a Linux Electron binary.'
    : 'Electron is installed, but its platform binary is missing.';
  console.error([
    'probeX Desktop App cannot find the Electron runtime for this OS.',
    '',
    otherPlatformHint,
    '',
    'Fix it on the machine that will display the app window:',
    '  cd app/desktop',
    '  npm run fix:electron',
    '  npm start',
    '',
    'This usually means Electron postinstall did not download the runtime,',
    'or node_modules is being shared between Windows and Linux through a mapped drive.',
    '',
    'If that still fails, remove node_modules and install again on this same OS:',
    process.platform === 'win32'
      ? '  Remove-Item -Recurse -Force node_modules'
      : '  rm -rf node_modules',
    '  npm install',
  ].join('\n'));
  process.exit(1);
}

if (process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
  console.error([
    'probeX Desktop App needs a graphical Linux session, but no DISPLAY/WAYLAND_DISPLAY was found.',
    '',
    'For an SSH-only Linux server, run the API-only backend instead:',
    '  cd app/desktop',
    '  npm run api',
    '',
    'For the normal Windows-host workflow, run npm install && npm start on Windows,',
    'because the module serial port is attached to the Windows host as COMx.',
  ].join('\n'));
  process.exit(1);
}

const child = cp.spawn(process.execPath, [electronCli, '.'], {
  cwd: appRoot,
  stdio: 'inherit',
  env: process.env,
});

child.on('error', (error) => {
  console.error(`probeX Desktop App failed to launch Electron: ${error.message}`);
  console.error('Try: npm run fix:electron');
  process.exit(1);
});

child.on('exit', (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 0);
});
