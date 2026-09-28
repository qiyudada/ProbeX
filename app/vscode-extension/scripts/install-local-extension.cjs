const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const manifest = require(path.join(root, 'package.json'));
const vsixName = `${manifest.name}-${manifest.version}.vsix`;
const vsixPath = path.join(root, vsixName);

if (!fs.existsSync(vsixPath)) {
  console.error(`Missing VSIX package: ${vsixPath}`);
  console.error('Run npm run package:vsix first.');
  process.exit(1);
}

const codeCli = process.env.VSCODE_CLI || 'code';
const result = spawnSync(codeCli, ['--install-extension', vsixPath, '--force'], {
  cwd: root,
  stdio: 'inherit',
  shell: process.platform === 'win32',
});

if (result.error) {
  console.error(result.error.message);
  process.exit(1);
}

process.exit(result.status ?? 0);
