// Auto Reply: what fires, when it fires, and what it must never do.
//
// The feature types into the device on its own, so these tests are as much
// about the guards as the feature: no answer without a response, no answer to
// the device's echo of the last answer, nothing sent once the session the rule
// matched is gone, and the response never written into the transcript.

const assert = require('assert/strict');
const test = require('node:test');

const { bootRenderer } = require('./helpers/boot-renderer.js');

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Captures the send endpoints rather than reaching a server. `requestJson`
// calls fetch with a URL and a JSON body, so the pair is enough to say what
// would have reached the device.
function captureSends(probe) {
  const calls = [];
  probe.sandbox.fetch = (url, options) => {
    calls.push({ url: String(url), body: options?.body ? JSON.parse(options.body) : null });
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true }) });
  };
  return calls;
}

function bootConfigured(rules, { sessionId = 'sess_1', enabled = true } = {}) {
  const probe = bootRenderer();
  const calls = captureSends(probe);
  probe.read(`state.sessionId = ${JSON.stringify(sessionId)};`);
  probe.read(`state.autoReply.rules = ${JSON.stringify(rules)}.map(autoReplySeedRule);`);
  if (enabled) { probe.read('state.autoReply.enabled = true'); }
  return { probe, calls };
}

// The line assembler is fed the raw chunk the device sent, as
// flushTerminalDataQueue does.
const feed = (probe, text) => probe.call('autoReplyFeedRaw', text);

test('a prompt with no trailing newline is answered, not waited on', (t) => {
  // The whole reason the tail is matched: a login prompt is printed and the
  // device then waits, so a rule that only saw complete lines would never fire.
  const { probe, calls } = bootConfigured([{ pattern: 'login:', response: 'root\\n' }]);
  t.after(() => probe.cleanup());

  feed(probe, 'UniHALO login: ');
  assert.equal(calls.length, 1, 'the unfinished tail must be matched');
  assert.match(calls[0].url, /\/api\/serial\/sess_1\/send-raw$/);
  assert.equal(Buffer.from(calls[0].body.base64, 'base64').toString('utf8'), 'root\r');
});

test('a prompt that arrives in pieces fires once', async (t) => {
  // Transports split wherever they like. Without per-line dedupe, `login` then
  // `:` would answer twice, and the second answer would land in the password
  // field.
  const { probe, calls } = bootConfigured([{ pattern: 'login:', response: 'root\\n' }]);
  t.after(() => probe.cleanup());

  feed(probe, 'UniHALO log');
  assert.equal(calls.length, 0, 'half a pattern must not match');
  feed(probe, 'in: ');
  assert.equal(calls.length, 1, 'the completing piece fires the rule');
  feed(probe, ' ');
  assert.equal(calls.length, 1, 'growing the same line must not fire again');
  await delay(10);
});

test('a line that completes later does not fire a second time', async (t) => {
  const { probe, calls } = bootConfigured([{ pattern: 'Password:', response: 'secret\\n' }]);
  t.after(() => probe.cleanup());

  feed(probe, 'Password: ');
  assert.equal(calls.length, 1);
  feed(probe, '\r\nWelcome\r\n');
  assert.equal(calls.length, 1, 'the completed line is the same line');
  await delay(10);
});

test('the next prompt on a new line fires again', (t) => {
  const { probe, calls } = bootConfigured([{ pattern: 'Password:', response: 'secret\\n' }]);
  t.after(() => probe.cleanup());

  feed(probe, 'Password: ');
  feed(probe, '\r\n');
  feed(probe, 'Password: ');
  assert.equal(calls.length, 2, 'a fresh line is a fresh prompt');
});

test('an echo of the last response is not answered', async (t) => {
  // `root` -> `root\n` matches its own reply. Without the echo guard this rule
  // answers the echo, which echoes again: a runaway that types forever.
  const { probe, calls } = bootConfigured([{ pattern: 'root', response: 'root\\n' }]);
  t.after(() => probe.cleanup());

  feed(probe, 'root prompt ');
  assert.equal(calls.length, 1);
  feed(probe, '\r\nroot\r\n');
  assert.equal(calls.length, 1, 'the device echoing the reply must not match the rule');
  await delay(10);
});

test('an empty response never fires, but the global switch can be enabled before rules are ready', (t) => {
  // The two password rules load disabled with no response precisely so this
  // holds: the feature must never send an empty line at a prompt.
  const { probe, calls } = bootConfigured([
    { pattern: 'Password:', response: '', enabled: true },
  ]);
  t.after(() => probe.cleanup());

  feed(probe, 'Password: ');
  assert.equal(calls.length, 0, 'a rule with nothing to send stays silent');

  probe.read('state.autoReply.enabled = false');
  probe.call('autoReplySetEnabled', true);
  assert.equal(probe.read('state.autoReply.enabled'), true);
  assert.equal(probe.read('els.settingAutoReplyStatus.textContent'), 'On - waiting for rules');
});

test('a disabled rule stays quiet while its neighbours still answer', (t) => {
  const { probe, calls } = bootConfigured([
    { pattern: 'login:', response: 'root\\n', enabled: false },
    { pattern: 'Password:', response: 'pw\\n', enabled: true },
  ]);
  t.after(() => probe.cleanup());

  feed(probe, 'login: ');
  assert.equal(calls.length, 0);
  feed(probe, '\r\nPassword: ');
  assert.equal(calls.length, 1);
  assert.equal(Buffer.from(calls[0].body.base64, 'base64').toString('utf8'), 'pw\r');
});

test('with the master switch off nothing is watched', (t) => {
  const { probe, calls } = bootConfigured([{ pattern: 'login:', response: 'root\\n' }], { enabled: false });
  t.after(() => probe.cleanup());

  feed(probe, 'login: ');
  assert.equal(calls.length, 0);
  assert.equal(probe.read('state.autoReply.line'), '', 'an off feature must not assemble lines');
});

test('regex rules match as written, and an invalid one is inert', (t) => {
  const { probe, calls } = bootConfigured([
    { pattern: '^\\[\\d+\\] password', isRegex: true, response: 'pw\\n' },
  ]);
  t.after(() => probe.cleanup());

  feed(probe, 'nope\r\n[42] password: ');
  assert.equal(calls.length, 1);

  probe.read('state.autoReply.rules = [{ pattern: "([", isRegex: true, response: "x\\\\n", enabled: true }].map(autoReplySeedRule);');
  probe.read('state.autoReply.fired = new Set(); state.autoReply.line = ""');
  feed(probe, '([\r\n');
  assert.equal(calls.length, 1, 'a malformed expression must not send on a guessed match');
});

test('plain rules are case-insensitive unless the rule opts in', (t) => {
  const { probe, calls } = bootConfigured([{ pattern: 'Press ENTER', response: '\\n' }]);
  t.after(() => probe.cleanup());

  feed(probe, 'press enter to continue');
  assert.equal(calls.length, 1);
  assert.equal(Buffer.from(calls[0].body.base64, 'base64').toString('utf8'), '\r');
});

test('a delayed rule sends after its delay, and not if the switch is turned off', async (t) => {
  // The harness has no setTimeout of its own, so this one is supplied: the
  // delay is the feature, and asserting on it needs a timer that fires.
  const timers = [];
  const probe = bootRenderer();
  probe.sandbox.setTimeout = (fn, ms) => {
    const timer = { fn, ms, cleared: false };
    timers.push(timer);
    return timer;
  };
  probe.sandbox.clearTimeout = (timer) => { if (timer) { timer.cleared = true; } };
  t.after(() => probe.cleanup());

  const calls = captureSends(probe);
  probe.read('state.sessionId = "sess_1"');
  probe.read('state.autoReply.rules = [{ pattern: "boot>", response: "go\\\\n", delayMs: 250, enabled: true }].map(autoReplySeedRule);');
  probe.read('state.autoReply.enabled = true');

  probe.call('autoReplyFeedRaw', 'boot> ');
  assert.equal(calls.length, 0, 'a delayed rule must not send immediately');
  assert.equal(timers.length, 1);
  assert.equal(timers[0].ms, 250);

  timers[0].fn();
  assert.equal(calls.length, 1, 'the delayed send goes out when the timer fires');
  assert.equal(Buffer.from(calls[0].body.base64, 'base64').toString('utf8'), 'go\r');

  // A second fire, then the switch goes off before its timer runs.
  probe.call('autoReplyFeedRaw', '\r\nboot> ');
  assert.equal(timers.length, 2);
  probe.read('state.autoReply.enabled = false');
  timers[1].fn();
  assert.equal(calls.length, 1, 'a reply waiting out its delay must not outlive the switch');
});

test('a reply waiting out its delay does not follow the user to another session', (t) => {
  const timers = [];
  const probe = bootRenderer();
  probe.sandbox.setTimeout = (fn, ms) => {
    const timer = { fn, ms };
    timers.push(timer);
    return timer;
  };
  t.after(() => probe.cleanup());

  const calls = captureSends(probe);
  probe.read('state.sessionId = "sess_1"');
  probe.read('state.autoReply.rules = [{ pattern: "boot>", response: "go", delayMs: 100, enabled: true }].map(autoReplySeedRule);');
  probe.read('state.autoReply.enabled = true');
  probe.call('autoReplyFeedRaw', 'boot> ');

  probe.read('state.sessionId = "sess_2"');
  timers[0].fn();
  assert.equal(calls.length, 0, 'the match belonged to sess_1, and sess_1 is not the active stream');
});

test('closing the session resets its stream but preserves the global switch', (t) => {
  const { probe } = bootConfigured([{ pattern: 'login:', response: 'root\\n' }]);
  t.after(() => probe.cleanup());

  probe.call('autoReplyStopForSession', 'session closed');
  assert.equal(probe.read('state.autoReply.enabled'), true);
  assert.equal(probe.read('state.autoReply.line'), '');
  assert.match(probe.read('state.terminalText'), /\[auto-reply\] Stream stopped: session closed\./);
});

test('the response is never written to the transcript', (t) => {
  // The transcript can be exported, copied and pasted into a ticket. A
  // password rule's response must not end up there as a side effect of the
  // feature reporting what it did.
  const { probe } = bootConfigured([{ pattern: 'Password:', response: 's3cret!\\n' }]);
  t.after(() => probe.cleanup());
  probe.read('state.terminalText = ""');

  feed(probe, 'Password: ');
  const text = probe.read('state.terminalText');
  assert.doesNotMatch(text, /s3cret!/, 'the response must not reach the transcript');
  assert.match(text, /\[auto-reply\] Matched "Password:" — sent 8 byte\(s\)\./);
});

test('rules round-trip through readAppSettings and applyAppSettings', async (t) => {
  // saveProfile() replaces the settings object wholesale, so a rule list that
  // readAppSettings() forgets is erased the next time anything else saves.
  const probe = bootRenderer();
  t.after(() => probe.cleanup());
  await delay(60);

  probe.read('state.autoReply.rules = [{ pattern: "login:", response: "root\\\\n", isRegex: false, caseSensitive: true, delayMs: 120, enabled: false }].map(autoReplySeedRule)');

  const settings = probe.call('readAppSettings');
  assert.deepEqual(
    JSON.parse(JSON.stringify(settings.autoReplyRules)),
    [{ pattern: 'login:', response: 'root\\n', isRegex: false, caseSensitive: true, delayMs: 120, enabled: false }],
  );
  assert.equal(settings.autoReplyEnabled, false);

  probe.call('applyAppSettings', {
    autoReplyRules: [{ pattern: 'Password:', response: 'pw\\n', isRegex: false, caseSensitive: false, delayMs: 0, enabled: true }],
  });
  assert.equal(probe.read('state.autoReply.rules.length'), 1);
  assert.equal(probe.read('state.autoReply.rules[0].pattern'), 'Password:');
  assert.equal(probe.read('state.autoReply.enabled'), false,
    'legacy profiles without an explicit global opt-in stay off');
});

test('settings and sidebar share a persisted global switch, restored on a fresh boot', async (t) => {
  const handlers = {};
  const checkbox = (id) => ({
    checked: false,
    addEventListener(event, handler) { handlers[`${id}:${event}`] = handler; },
  });
  const sidebar = checkbox('sidebar');
  const settings = checkbox('settings');
  const probe = bootRenderer({
    elements: {
      'auto-reply-enabled': () => sidebar,
      'setting-auto-reply-enabled': () => settings,
    },
  });
  t.after(() => probe.cleanup());
  await delay(60);
  probe.read('state.autoReply.rules = [{ pattern: "login:", response: "root\\\\n" }].map(autoReplySeedRule)');
  const calls = captureSends(probe);

  settings.checked = true;
  handlers['settings:change']();
  await delay(10);
  assert.equal(sidebar.checked, true);
  const saved = calls.find((call) => call.url.endsWith('/api/profile')).body;
  assert.equal(saved.settings.autoReplyEnabled, true);

  const restored = bootRenderer({
    fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve(saved) }),
  });
  t.after(() => restored.cleanup());
  await delay(60);
  assert.equal(restored.read('state.autoReply.enabled'), true);
  assert.equal(restored.call('readAppSettings').autoReplyEnabled, true);
  restored.read('state.sessionId = "new_session"');
  const sends = captureSends(restored);
  feed(restored, 'login: ');
  assert.equal(sends.length, 1, 'a new session uses the restored global setting');

  sidebar.checked = false;
  handlers['sidebar:change']();
  assert.equal(settings.checked, false);
  assert.equal(probe.call('readAppSettings').autoReplyEnabled, false);
});

test('switching away and back discards delayed replies and stream-local echo state', (t) => {
  const { probe, calls } = bootConfigured([{ pattern: 'root', response: 'root\\n', delayMs: 100 }]);
  t.after(() => probe.cleanup());
  const timers = [];
  probe.sandbox.setTimeout = (fn) => { const timer = { fn }; timers.push(timer); return timer; };
  probe.sandbox.clearTimeout = () => {};
  feed(probe, 'root');
  assert.equal(timers.length, 1);
  probe.call('autoReplyRememberEcho', 'root\r');

  probe.call('activateSessionTerminal', 'sess_2');
  probe.read('state.sessionId = "sess_2"');
  assert.equal(probe.read('state.autoReply.echoes.size'), 0);
  assert.equal(probe.read('state.autoReply.line'), '');
  probe.call('activateSessionTerminal', 'sess_1');
  probe.read('state.sessionId = "sess_1"');
  timers[0].fn();
  assert.equal(calls.length, 0, 'returning to the original device must not revive its cancelled reply');
  assert.equal(probe.read('state.autoReply.enabled'), true);
  feed(probe, 'root');
  timers[1].fn();
  assert.equal(calls.length, 1, 'new prompts are still answered after switching');
});

test('disconnect cancels delayed replies and the next session starts with a fresh prompt', (t) => {
  const { probe, calls } = bootConfigured([{ pattern: 'login:', response: 'root\\n', delayMs: 100 }]);
  t.after(() => probe.cleanup());
  const timers = [];
  probe.sandbox.setTimeout = (fn) => { const timer = { fn }; timers.push(timer); return timer; };
  probe.sandbox.clearTimeout = () => {};
  feed(probe, 'login: ');
  probe.call('autoReplyStopForSession', 'session disconnected');
  timers[0].fn();
  assert.equal(calls.length, 0);
  probe.read('state.sessionId = ""');
  feed(probe, 'login: ');
  assert.equal(timers.length, 1, 'no session means no reply');
  probe.read('state.sessionId = "sess_2"');
  feed(probe, 'login: ');
  timers[1].fn();
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /\/sess_2\/send-raw$/);
});

test('the defaults ship seven rules, and the password ones start disarmed', (t) => {
  const probe = bootRenderer();
  t.after(() => probe.cleanup());

  assert.equal(probe.read('AUTO_REPLY_DEFAULT_RULES.length'), 7);
  const rules = JSON.parse(probe.read('JSON.stringify(state.autoReply.rules)'));
  assert.equal(rules.length, 7);
  const passwords = rules.filter((rule) => /password/i.test(rule.pattern));
  assert.equal(passwords.length, 2);
  for (const rule of passwords) {
    assert.equal(rule.enabled, false, `${rule.pattern} must ship disabled`);
    assert.equal(rule.response, '', `${rule.pattern} must ship with no response for an old profile to send`);
  }
});

test('loading the defaults is a replace, not an append', (t) => {
  const { probe } = bootConfigured([{ pattern: 'custom:', response: 'x\\n' }]);
  t.after(() => probe.cleanup());

  probe.call('autoReplyLoadDefaults');
  assert.equal(probe.read('state.autoReply.rules.length'), 7);
});

test('adding a rule validates the pattern and refuses an empty response', (t) => {
  // The inputs have to arrive through bootRenderer's `elements`: `els` is filled
  // at script-evaluation time, so stubbing getElementById afterwards would not
  // be the node autoReplyAddRule reads.
  const inputs = {
    'auto-reply-pattern-input': { value: 'login:', addEventListener() {} },
    'auto-reply-response-input': { value: '', addEventListener() {} },
    'auto-reply-is-regex': { checked: false, addEventListener() {} },
    'auto-reply-case-sensitive': { checked: false, addEventListener() {} },
    'auto-reply-delay-input': { value: '0', addEventListener() {} },
  };
  const probe = bootRenderer({
    elements: Object.fromEntries(Object.entries(inputs).map(([id, el]) => [id, () => el])),
  });
  t.after(() => probe.cleanup());
  probe.read('state.autoReply.rules = []');

  probe.call('autoReplyAddRule');
  assert.equal(probe.read('state.autoReply.rules.length'), 0, 'an empty response can never send');
  assert.match(probe.read('state.terminalText'), /empty response/);

  inputs['auto-reply-response-input'].value = 'root\\n';
  probe.call('autoReplyAddRule');
  assert.equal(probe.read('state.autoReply.rules.length'), 1);
  assert.equal(probe.read('state.autoReply.rules[0].pattern'), 'login:');
  assert.equal(probe.read('state.autoReply.rules[0].response'), 'root\\n',
    'the editor field keeps the escaped form; only the send path decodes it');

  inputs['auto-reply-pattern-input'].value = '([';
  inputs['auto-reply-is-regex'].checked = true;
  inputs['auto-reply-response-input'].value = 'x\\n';
  probe.call('autoReplyAddRule');
  assert.equal(probe.read('state.autoReply.rules.length'), 1, 'a malformed regex is refused');
});

test('clearing all rules keeps the global preference enabled and waits for rules', (t) => {
  const { probe } = bootConfigured([{ pattern: 'login:', response: 'root\\n' }]);
  t.after(() => probe.cleanup());

  probe.call('autoReplyClearAll');
  assert.equal(probe.read('state.autoReply.rules.length'), 0);
  assert.equal(probe.read('state.autoReply.enabled'), true);
  assert.equal(probe.read('els.autoReplyStatus.textContent'), 'On - waiting for rules');
});

function bootRuleEditor() {
  const inputs = {
    'auto-reply-pattern-input': { value: '', focus() {}, addEventListener() {} },
    'auto-reply-response-input': { value: '', addEventListener() {} },
    'auto-reply-press-enter': { checked: true },
    'auto-reply-is-regex': { checked: false, addEventListener() {} },
    'auto-reply-case-sensitive': { checked: false, addEventListener() {} },
    'auto-reply-delay-input': { value: '0', addEventListener() {} },
  };
  const probe = bootRenderer({
    elements: Object.fromEntries(Object.entries(inputs).map(([id, input]) => [id, () => input])),
  });
  const enterRule = (pattern, response, pressEnter = true) => {
    inputs['auto-reply-pattern-input'].value = pattern;
    inputs['auto-reply-response-input'].value = response;
    inputs['auto-reply-press-enter'].checked = pressEnter;
    probe.call('autoReplyAddRule');
  };
  return { probe, inputs, enterRule };
}

test('custom login, password and Enter-only rules created in settings send the exact key sequences', async (t) => {
  const { probe, enterRule } = bootRuleEditor();
  t.after(() => probe.cleanup());
  await delay(60);
  probe.read('state.sessionId = "sess_login"; state.autoReply.rules = []');
  probe.call('autoReplySetEnabled', true);
  enterRule('login:', 'root');
  enterRule('Password:', 'admin');
  enterRule('Press ENTER', '');
  enterRule('boot>', 'go', false);

  const sends = captureSends(probe);
  feed(probe, 'Module log');
  feed(probe, 'in: ');
  feed(probe, ' ');
  feed(probe, '\r\nroot\r\nPass');
  feed(probe, 'word: ');
  feed(probe, '\r\nWelcome\r\nPress ENTER to continue');
  feed(probe, '\r\nboot>');
  assert.deepEqual(sends.map((call) => Buffer.from(call.body.base64, 'base64').toString('utf8')),
    ['root\r', 'admin\r', '\r', 'go']);
  assert.doesNotMatch(probe.read('state.terminalText'), /admin/);
  assert.equal(probe.call('readAppSettings').autoReplyRules[1].response, 'admin\\n');
});

test('editing a rule replaces it in place, preserves its enabled flag and supports changing Enter', async (t) => {
  const { probe, inputs, enterRule } = bootRuleEditor();
  t.after(() => probe.cleanup());
  await delay(60);
  probe.read('state.autoReply.rules = []');
  enterRule('login:', 'root');
  const id = probe.read('state.autoReply.rules[0].id');
  probe.call('autoReplySetRuleEnabled', id, false);
  probe.call('autoReplyEditRule', id);
  assert.equal(inputs['auto-reply-pattern-input'].value, 'login:');
  assert.equal(inputs['auto-reply-response-input'].value, 'root');
  assert.equal(inputs['auto-reply-press-enter'].checked, true);
  inputs['auto-reply-delay-input'].value = '120';
  enterRule('username:', 'operator', false);
  assert.equal(probe.read('state.autoReply.rules.length'), 1);
  const saved = probe.call('readAppSettings').autoReplyRules[0];
  assert.deepEqual(JSON.parse(JSON.stringify(saved)), {
    pattern: 'username:', response: 'operator', isRegex: false, caseSensitive: false, delayMs: 120, enabled: false,
  });
  assert.equal(probe.read('state.autoReply.rules[0].id'), id);
  assert.equal(probe.read('state.autoReply.editingRuleId'), '');
  probe.call('autoReplyEditRule', id);
  assert.equal(inputs['auto-reply-press-enter'].checked, false);
  probe.call('autoReplyResetEditor');
  assert.equal(inputs['auto-reply-response-input'].value, '');
  assert.equal(probe.read('state.autoReply.rules[0].response'), 'operator', 'cancel does not change the stored rule');
});

test('Press Enter does not duplicate an explicit Enter escape, and validation is visible in settings', async (t) => {
  const { probe, inputs, enterRule } = bootRuleEditor();
  t.after(() => probe.cleanup());
  await delay(60);
  probe.read('state.autoReply.rules = []');
  enterRule('login:', 'root\\n');
  assert.equal(probe.read('state.autoReply.rules[0].response'), 'root\\n');
  enterRule('Password:', '', false);
  assert.equal(probe.read('state.autoReply.rules.length'), 1);
  assert.match(probe.read('els.autoReplyEditorError.textContent'), /Press Enter/);
  inputs['auto-reply-is-regex'].checked = true;
  enterRule('([', 'invalid');
  assert.equal(probe.read('state.autoReply.rules.length'), 1);
  assert.match(probe.read('els.autoReplyEditorError.textContent'), /Invalid regex/);
});

test('changing rules cancels delayed responses captured from their old definitions', (t) => {
  const { probe, calls } = bootConfigured([{ pattern: 'Password:', response: 'old\\n', delayMs: 100 }]);
  t.after(() => probe.cleanup());
  const timers = [];
  probe.sandbox.setTimeout = (fn) => { const timer = { fn }; timers.push(timer); return timer; };
  probe.sandbox.clearTimeout = () => {};
  feed(probe, 'Password: ');
  probe.call('autoReplySetRuleEnabled', probe.read('state.autoReply.rules[0].id'), false);
  timers[0].fn();
  assert.equal(calls.filter((call) => /send-raw$/.test(call.url)).length, 0);
});

test('an enabled preference with no rules round-trips and resumes after adding a rule', async (t) => {
  const { probe, enterRule } = bootRuleEditor();
  t.after(() => probe.cleanup());
  await delay(60);
  probe.call('applyAppSettings', { autoReplyEnabled: true, autoReplyRules: [] });
  assert.equal(probe.call('readAppSettings').autoReplyEnabled, true);
  assert.equal(probe.read('els.settingAutoReplyStatus.textContent'), 'On - waiting for rules');
  probe.read('state.sessionId = "sess_1"');
  enterRule('login:', 'root');
  assert.equal(probe.read('els.settingAutoReplyStatus.textContent'), 'On');
  const sends = captureSends(probe);
  feed(probe, 'login: ');
  assert.equal(sends.length, 1);
  probe.call('autoReplyRemoveRule', probe.read('state.autoReply.rules[0].id'));
  assert.equal(probe.call('readAppSettings').autoReplyEnabled, true);
});

test('the sidebar block is the fifth header and is part of the accordion', (t) => {
  const probe = bootRenderer();
  t.after(() => probe.cleanup());

  const ids = Array.from(probe.read('SIDEBAR_BLOCK_IDS'));
  assert.deepEqual(ids, [
    'sidebar-explorer', 'sidebar-session-ctrl', 'sidebar-quick',
    'sidebar-log-monitor', 'sidebar-auto-reply',
  ]);
});
