const cp = require('child_process');
const fs = require('fs');
const path = require('path');

const appRoot = path.resolve(__dirname, '..');
const electronDir = path.join(appRoot, 'node_modules', 'electron');
const electronDist = path.join(electronDir, 'dist');
const expectedElectron = process.platform === 'win32'
  ? path.join(electronDist, 'electron.exe')
  : path.join(electronDist, 'electron');
const npmCommand = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const useShell = process.platform === 'win32';

console.log(`Platform: ${process.platform} ${process.arch}`);
console.log(`Node: ${process.version}`);
console.log(`App root: ${appRoot}`);
console.log(`electron package: ${exists(electronDir)}`);
console.log(`electron package.json: ${exists(path.join(electronDir, 'package.json'))}`);
console.log(`electron install.js: ${exists(path.join(electronDir, 'install.js'))}`);
console.log(`electron path.txt: ${exists(path.join(electronDir, 'path.txt'))}`);
console.log(`electron dist: ${exists(electronDist)}`);
console.log(`electron runtime: ${exists(expectedElectron)}`);
run(['config', 'get', 'registry']);
run(['config', 'get', 'ignore-scripts']);
run(['config', 'get', 'omit']);
run(['config', 'get', 'production']);
run(['config', 'get', 'electron_mirror']);
run(['config', 'get', 'electron_custom_dir']);
run(['config', 'get', 'platform']);
run(['config', 'get', 'arch']);
run(['ls', 'electron', '--depth=0']);
if (fs.existsSync(electronDist)) {
  console.log(`electron dist entries: ${fs.readdirSync(electronDist).slice(0, 30).join(', ') || '<empty>'}`);
}

function exists(filePath) {
  return fs.existsSync(filePath) ? 'yes' : 'no';
}

function run(args) {
  const result = cp.spawnSync(npmCommand, args, {
    cwd: appRoot,
    encoding: 'utf8',
    shell: useShell,
  });
  const text = (result.stdout || result.stderr || '').trim();
  console.log(`npm ${args.join(' ')}: ${text || '<empty>'}`);
}
