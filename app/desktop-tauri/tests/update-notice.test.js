const assert = require('node:assert/strict');
const test = require('node:test');
const { bootRenderer } = require('./helpers/boot-renderer');

function fakeElement() {
  const classes = new Set(['hidden']);
  return {
    textContent: '',
    disabled: false,
    addEventListener() {},
    classList: {
      add(name) { classes.add(name); },
      remove(name) { classes.delete(name); },
      toggle(name, force) {
        if (force === undefined ? !classes.has(name) : force) classes.add(name);
        else classes.delete(name);
        return classes.has(name);
      },
      contains(name) { return classes.has(name); },
    },
  };
}

function fakeStorage() {
  const values = new Map();
  return {
    getItem(key) { return values.has(key) ? values.get(key) : null; },
    setItem(key, value) { values.set(key, String(value)); },
    removeItem(key) { values.delete(key); },
  };
}

function updateProbe() {
  const elements = Object.fromEntries([
    'about-update-status', 'about-update-check', 'about-update-open',
    'update-notice', 'update-notice-title', 'update-notice-text',
    'update-notice-open', 'update-notice-dismiss',
  ].map((id) => [id, () => fakeElement()]));
  const storage = fakeStorage();
  const probe = bootRenderer({ elements, localStorage: storage });
  return { probe, storage };
}

test('a manual update check reports and displays a newer release', async () => {
  const { probe } = updateProbe();
  try {
    await new Promise((resolve) => setTimeout(resolve, 60));
    probe.sandbox.probexDesktop.checkForUpdates = async () => ({
      currentVersion: '0.5.3',
      latestVersion: '0.6.0',
      available: true,
      releaseUrl: 'https://github.com/qiyudada/ProbeX/releases/tag/v0.6.0',
      title: 'probeX v0.6.0',
    });
    const result = await probe.call('checkForUpdates', { manual: true });
    assert.equal(result.latestVersion, '0.6.0');
    assert.equal(probe.read("state.update.info.latestVersion"), '0.6.0');
    assert.equal(probe.element('about-update-status').textContent,
      'probeX v0.6.0 is available. You are using v0.5.3.');
    assert.equal(probe.element('update-notice').classList.contains('hidden'), false);
    assert.equal(probe.element('update-notice-text').textContent,
      'probeX v0.6.0 is available. You are using v0.5.3.');
  } finally {
    probe.cleanup();
  }
});

test('Later suppresses only the release that was dismissed', async () => {
  const { probe, storage } = updateProbe();
  try {
    await new Promise((resolve) => setTimeout(resolve, 60));
    probe.sandbox.probexDesktop.checkForUpdates = async () => ({
      currentVersion: '0.5.3',
      latestVersion: '0.6.0',
      available: true,
      releaseUrl: 'https://github.com/qiyudada/ProbeX/releases/tag/v0.6.0',
    });
    await probe.call('checkForUpdates');
    probe.call('dismissUpdateNotice');
    assert.equal(storage.getItem('probex.update.dismissedVersion'), '0.6.0');
    assert.equal(probe.element('update-notice').classList.contains('hidden'), true);

    probe.sandbox.probexDesktop.checkForUpdates = async () => ({
      currentVersion: '0.5.3',
      latestVersion: '0.7.0',
      available: true,
      releaseUrl: 'https://github.com/qiyudada/ProbeX/releases/tag/v0.7.0',
    });
    await probe.call('checkForUpdates');
    assert.equal(probe.element('update-notice').classList.contains('hidden'), false);
  } finally {
    probe.cleanup();
  }
});

test('an offline manual check keeps the error in About', async () => {
  const { probe } = updateProbe();
  try {
    await new Promise((resolve) => setTimeout(resolve, 60));
    probe.sandbox.probexDesktop.checkForUpdates = async () => {
      throw new Error('network offline');
    };
    const result = await probe.call('checkForUpdates', { manual: true });
    assert.equal(result, null);
    assert.equal(probe.element('about-update-status').textContent,
      'Could not check for updates: network offline');
    assert.equal(probe.element('about-update-check').textContent, 'Try again');
  } finally {
    probe.cleanup();
  }
});
