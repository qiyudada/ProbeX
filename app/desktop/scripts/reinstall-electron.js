const cp = require('child_process');
const fs = require('fs');
const https = require('https');
const os = require('os');
const path = require('path');

const appRoot = path.resolve(__dirname, '..');
const electronDir = path.join(appRoot, 'node_modules', 'electron');
const electronDist = path.join(electronDir, 'dist');
const electronPathFile = path.join(electronDir, 'path.txt');
const expectedElectron = process.platform === 'win32'
  ? path.join(electronDist, 'electron.exe')
  : path.join(electronDist, 'electron');

const npmCommand = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const useShell = process.platform === 'win32';

main().catch((error) => {
  printInstallPolicyHint();
  fail(error.stack || error.message || String(error));
});

async function main() {
  log(`Platform: ${process.platform} ${process.arch}`);
  log(`Node: ${process.version}`);
  log(`App root: ${appRoot}`);

  removeElectronPackage();

  runNpm(['install', '--include=dev', '--ignore-scripts=false', 'electron@41.7.1', '--registry=https://registry.npmjs.org']);
  removeElectronRuntime();
  runNpm(['rebuild', 'electron', '--ignore-scripts=false']);
  runElectronInstallScript();
  if (!fs.existsSync(expectedElectron)) {
    await downloadElectronRuntimeDirectly();
  }

  if (!fs.existsSync(expectedElectron)) {
    printDiagnostics();
    process.exit(1);
  }

  log(`Electron runtime is ready: ${expectedElectron}`);
}

function removeElectronPackage() {
  try {
    fs.rmSync(electronDir, { recursive: true, force: true });
    log(`Removed ${electronDir}`);
  } catch (error) {
    fail(`Failed to remove ${electronDir}: ${error.message}`);
  }
}

function runNpm(args) {
  log(`Running: ${npmCommand} ${args.join(' ')}`);
  const result = cp.spawnSync(npmCommand, args, {
    cwd: appRoot,
    stdio: 'inherit',
    shell: useShell,
    env: npmInstallEnv(),
  });
  if (result.error) {
    fail(result.error.message);
  }
  if (result.status !== 0) {
    fail(`Command failed with exit code ${result.status}: ${npmCommand} ${args.join(' ')}`);
  }
}

function removeElectronRuntime() {
  try {
    fs.rmSync(electronDist, { recursive: true, force: true });
    fs.rmSync(electronPathFile, { force: true });
    log(`Removed Electron runtime cache under ${electronDir}`);
  } catch (error) {
    fail(`Failed to remove Electron runtime cache: ${error.message}`);
  }
}

function runElectronInstallScript() {
  const installScript = path.join(electronDir, 'install.js');
  if (!fs.existsSync(installScript)) {
    log(`Electron install script not found: ${installScript}`);
    return;
  }

  log(`Running: ${process.execPath} ${installScript}`);
  const result = cp.spawnSync(process.execPath, [installScript], {
    cwd: electronDir,
    stdio: 'inherit',
    shell: false,
    env: electronInstallEnv(),
  });
  if (result.error) {
    fail(result.error.message);
  }
  if (result.status !== 0) {
    fail(`Electron install script failed with exit code ${result.status}`);
  }
}

async function downloadElectronRuntimeDirectly() {
  const extractModulePath = require.resolve('extract-zip', { paths: [appRoot] });
  const extract = require(extractModulePath);
  const electronPackage = require(path.join(electronDir, 'package.json'));
  const platformPath = process.platform === 'win32' ? 'electron.exe' : 'electron';
  const zipName = `electron-v${electronPackage.version}-${process.platform}-${process.arch}.zip`;
  const mirror = process.env.ELECTRON_MIRROR || process.env.npm_config_electron_mirror || '';
  const baseUrl = mirror
    ? mirror.replace(/\/+$/, '')
    : `https://github.com/electron/electron/releases/download/v${electronPackage.version}`;
  const zipUrl = mirror
    ? `${baseUrl}/v${electronPackage.version}/${zipName}`
    : `${baseUrl}/${zipName}`;
  const zipPath = path.join(os.tmpdir(), zipName);

  log('Electron install.js did not produce a runtime; downloading runtime zip directly.');
  log(`Downloading: ${zipUrl}`);
  await downloadFile(zipUrl, zipPath);
  fs.mkdirSync(electronDist, { recursive: true });
  await extract(zipPath, { dir: electronDist });
  fs.writeFileSync(electronPathFile, platformPath, 'utf8');
  log(`Extracted Electron runtime to ${electronDist}`);
}

function downloadFile(url, outputPath, redirectCount = 0) {
  return new Promise((resolve, reject) => {
    if (redirectCount > 5) {
      reject(new Error(`Too many redirects while downloading ${url}`));
      return;
    }

    const request = https.get(url, (response) => {
      const status = response.statusCode || 0;
      if ([301, 302, 303, 307, 308].includes(status) && response.headers.location) {
        response.resume();
        const nextUrl = new URL(response.headers.location, url).toString();
        downloadFile(nextUrl, outputPath, redirectCount + 1).then(resolve, reject);
        return;
      }

      if (status < 200 || status >= 300) {
        response.resume();
        reject(new Error(`Download failed with HTTP ${status}: ${url}`));
        return;
      }

      const file = fs.createWriteStream(outputPath);
      response.pipe(file);
      file.on('finish', () => {
        file.close(() => resolve());
      });
      file.on('error', reject);
    });

    request.on('error', reject);
    request.setTimeout(120_000, () => {
      request.destroy(new Error(`Download timed out: ${url}`));
    });
  });
}

function electronInstallEnv() {
  const env = {
    ...process.env,
    npm_config_ignore_scripts: 'false',
    npm_config_platform: process.platform,
    npm_config_arch: process.arch,
    force_no_cache: 'true',
    ELECTRON_GET_USE_PROXY: process.env.ELECTRON_GET_USE_PROXY || 'true',
  };
  delete env.ELECTRON_SKIP_BINARY_DOWNLOAD;
  delete env.npm_config_electron_skip_binary_download;
  return env;
}

function npmInstallEnv() {
  const env = {
    ...process.env,
    npm_config_ignore_scripts: 'false',
    force_no_cache: 'true',
    ELECTRON_GET_USE_PROXY: process.env.ELECTRON_GET_USE_PROXY || 'true',
  };
  delete env.ELECTRON_SKIP_BINARY_DOWNLOAD;
  delete env.npm_config_electron_skip_binary_download;
  return env;
}

// npm 12 blocks dependency install scripts unless they are listed in the
// `allowScripts` field of package.json. Without electron's install script the
// binary is never downloaded, which looks identical to a broken network.
function printInstallPolicyHint() {
  console.error('');
  console.error('If npm reported EALLOWREMOTE or "install scripts blocked", see');
  console.error('docs/troubleshooting.md. The short version:');
  console.error('  - package-lock.json must resolve to registry.npmjs.org, not a mirror domain');
  console.error('  - package.json allowScripts must list "electron" and "node-pty"');
  console.error('  - npm install-scripts ls   (lists packages whose scripts are still blocked)');
}

function printDiagnostics() {
  console.error('');
  console.error('Electron still did not install its platform runtime.');
  console.error(`Expected: ${expectedElectron}`);
  console.error('');
  console.error('Useful diagnostics:');
  printCommand(['config', 'get', 'registry']);
  printCommand(['config', 'get', 'ignore-scripts']);
  printCommand(['config', 'get', 'electron_mirror']);
  printCommand(['config', 'get', 'electron_custom_dir']);
  printCommand(['config', 'get', 'platform']);
  printCommand(['config', 'get', 'arch']);
  printCommand(['config', 'get', 'proxy']);
  printCommand(['config', 'get', 'https-proxy']);
  console.error(`  ELECTRON_SKIP_BINARY_DOWNLOAD -> ${process.env.ELECTRON_SKIP_BINARY_DOWNLOAD || '<empty>'}`);
  console.error(`  ELECTRON_MIRROR -> ${process.env.ELECTRON_MIRROR || '<empty>'}`);
  console.error(`  npm_config_electron_mirror -> ${process.env.npm_config_electron_mirror || '<empty>'}`);
  console.error(`  electron package exists -> ${fs.existsSync(electronDir)}`);
  console.error(`  electron path.txt exists -> ${fs.existsSync(path.join(electronDir, 'path.txt'))}`);
  console.error(`  electron dist exists -> ${fs.existsSync(electronDist)}`);
  if (fs.existsSync(electronDist)) {
    const entries = fs.readdirSync(electronDist).slice(0, 30);
    console.error(`  electron dist entries -> ${entries.join(', ') || '<empty>'}`);
  }
  console.error('');
  console.error('Try this on Windows PowerShell:');
  console.error('  Remove-Item Env:ELECTRON_SKIP_BINARY_DOWNLOAD -ErrorAction SilentlyContinue');
  console.error('  npm config set ignore-scripts false');
  console.error('  npm install --ignore-scripts=false --registry=https://registry.npmjs.org');
  console.error('  npm rebuild electron --ignore-scripts=false');
  console.error('  node node_modules\\electron\\install.js');
  console.error('  npm start');
}

function printCommand(args) {
  const result = cp.spawnSync(npmCommand, args, {
    cwd: appRoot,
    encoding: 'utf8',
    shell: useShell,
  });
  const value = (result.stdout || result.stderr || '').trim() || '<empty>';
  console.error(`  npm ${args.join(' ')} -> ${value}`);
}

function log(message) {
  console.log(`[fix:electron] ${message}`);
}

function fail(message) {
  console.error(`[fix:electron] ${message}`);
  process.exit(1);
}
