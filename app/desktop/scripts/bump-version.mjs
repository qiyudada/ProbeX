#!/usr/bin/env node
//
// Keeps every version string in the repo on one number.
//
// `app/desktop/package.json` is the source of truth for the desktop app, because
// electron-builder reads it and `npm version` writes it. Everything else — the Python
// package version in `src/__init__.py`, which `pyproject.toml` picks up through
// `[tool.hatch.version]` — is synced from it here.
//
// Wired to the npm `version` lifecycle hook, so bumping is one command from app/desktop:
//
//   npm version patch --no-git-tag-version
//   npm version 0.2.0  --no-git-tag-version
//
// The hook also runs standalone, for when you want to re-sync after a manual edit:
//
//   node ./scripts/bump-version.mjs patch    # 0.1.6 -> 0.1.7
//   node ./scripts/bump-version.mjs minor    # 0.1.6 -> 0.2.0
//   node ./scripts/bump-version.mjs major    # 0.1.6 -> 1.0.0
//   node ./scripts/bump-version.mjs 0.2.0    # explicit
//   node ./scripts/bump-version.mjs --check  # verify, do not write
//
// Prefer the wrappers in system-script/{linux,windows}/ for day-to-day use.
//
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(__dirname, '..');
const repoRoot = path.resolve(appRoot, '..', '..');

const packageJsonPath = path.join(appRoot, 'package.json');
const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));

// Only src/__init__.py carries a version outside package.json. pyproject.toml reads it
// via [tool.hatch.version]; src/mcp_server.py imports it.
const pythonTargets = [
  {
    file: path.join(repoRoot, 'src', '__init__.py'),
    pattern: /^__version__ = ".*"$/m,
    render: (version) => `__version__ = "${version}"`,
  },
];

const VERSION_PATTERN = /^(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?$/;
const RELEASE_KEYWORDS = ['major', 'minor', 'patch'];

const args = process.argv.slice(2);

if (args.includes('--check')) {
  check();
} else {
  // Precedence: an explicit argument, then the version npm puts in the env when it
  // runs the `version` hook, then a usage screen. npm sets `npm_package_version` for
  // *every* script it runs, not just `version`, so the fallback is gated on the
  // lifecycle event name -- otherwise a bare `npm run <anything>` would silently
  // re-apply whatever version npm started with instead of showing usage, and a stale
  // env value from a parent npm process would overwrite package.json.
  const requested =
    args.find((arg) => !arg.startsWith('-')) ||
    (process.env.npm_lifecycle_event === 'version' ? process.env.npm_package_version : undefined);
  if (requested) {
    apply(resolveVersion(requested));
  } else {
    usage();
  }
}

// Accepts an explicit `1.2.3`, or `patch` / `minor` / `major` to increment the
// current version.
function resolveVersion(requested) {
  if (!RELEASE_KEYWORDS.includes(requested)) {
    if (!VERSION_PATTERN.test(requested)) {
      fail(`'${requested}' is not a semver version like 0.2.0 or 1.0.0-rc.1, nor one of: ${RELEASE_KEYWORDS.join(', ')}.`);
    }
    return requested;
  }
  const next = nextVersion(packageJson.version, requested);
  if (!next) {
    fail(`Current version '${packageJson.version}' in package.json is not valid semver.`);
  }
  return next;
}

// Pure bump math, so usage() can preview the next version without applying it.
// A pre-release of the current version promotes to the release itself rather
// than skipping past it (0.2.0-rc.1 + patch -> 0.2.0), matching `npm version`.
function nextVersion(current, keyword) {
  const match = current.match(VERSION_PATTERN);
  if (!match) {
    return null;
  }
  let major = Number(match[1]);
  let minor = Number(match[2]);
  let patch = Number(match[3]);
  if (keyword === 'major') {
    major += 1;
    minor = 0;
    patch = 0;
  } else if (keyword === 'minor') {
    minor += 1;
    patch = 0;
  } else if (!current.includes('-')) {
    patch += 1;
  }
  return `${major}.${minor}.${patch}`;
}

function apply(requested) {
  if (!VERSION_PATTERN.test(requested)) {
    fail(`'${requested}' is not a semver version like 0.2.0 or 1.0.0-rc.1.`);
  }

  // `npm version` writes package.json before running the lifecycle hook, so this is
  // normally already true. It matters for the standalone invocation.
  let wrotePackageJson = false;
  if (packageJson.version !== requested) {
    packageJson.version = requested;
    fs.writeFileSync(packageJsonPath, `${JSON.stringify(packageJson, null, 2)}\n`, 'utf8');
    wrotePackageJson = true;
  }

  const changed = [];
  for (const target of pythonTargets) {
    const source = fs.readFileSync(target.file, 'utf8');
    if (!target.pattern.test(source)) {
      fail(`No version line matched in ${path.relative(repoRoot, target.file)}.`);
    }
    const next = source.replace(target.pattern, target.render(requested));
    if (next !== source) {
      fs.writeFileSync(target.file, next, 'utf8');
      changed.push(path.relative(repoRoot, target.file));
    }
  }

  log(`Version is now ${requested}.`);
  if (wrotePackageJson) {
    log(`  updated ${path.relative(repoRoot, packageJsonPath)}`);
  }
  for (const file of changed) {
    log(`  updated ${file}`);
  }
  if (!changed.length && !wrotePackageJson) {
    log('  already in sync — nothing to write.');
  }
  // The VS Code extension in app/vscode-extension has its own independent version
  // (see its CHANGELOG.md); it is deliberately not touched here.
}

function check() {
  const expected = packageJson.version;
  const drifted = [];
  for (const target of pythonTargets) {
    const source = fs.readFileSync(target.file, 'utf8');
    const match = source.match(target.pattern);
    const actual = match ? match[0].replace(/^__version__ = "|"$/g, '') : null;
    if (actual !== expected) {
      drifted.push(`${path.relative(repoRoot, target.file)} is ${actual ?? 'unset'}, expected ${expected}`);
    }
  }
  if (drifted.length) {
    for (const line of drifted) {
      process.stderr.write(`version drift: ${line}\n`);
    }
    process.exit(1);
  }
  log(`All version declarations match ${expected}.`);
}

function usage() {
  const current = packageJson.version;
  const next = (keyword) => nextVersion(current, keyword) || '(invalid current version)';
  process.stdout.write([
    `probeX ${current}  (source of truth: app/desktop/package.json)`,
    '',
    'Usage: bump-version [patch|minor|major|<version>|--check]',
    '',
    `  patch        ${current} -> ${next('patch')}`,
    `  minor        ${current} -> ${next('minor')}`,
    `  major        ${current} -> ${next('major')}`,
    `  <version>    set an exact version, e.g. 1.0.0 or 1.0.0-rc.1`,
    '  --check      report drift across the synced files, write nothing',
    '',
    'Synced from package.json: src/__init__.py (read by pyproject.toml via',
    '[tool.hatch.version] and imported by src/mcp_server.py).',
    'The VS Code extension has its own independent version and is not touched.',
    '',
  ].join('\n'));
  process.exit(0);
}

function log(message) {
  process.stdout.write(`[version] ${message}\n`);
}

function fail(message) {
  process.stderr.write(`[version] ${message}\n`);
  process.exit(1);
}
