const assert = require('assert/strict');
const test = require('node:test');
const { createTracker, matchKeywords } = require('../tracker-model');

const PLAIN = [{ text: 'error' }];

test('matchKeywords handles plain, case-sensitive and multi-keyword matching', () => {
  // Plain matching is case-insensitive by default (extension parity).
  assert.deepEqual(matchKeywords('An ERROR occurred', PLAIN), ['error']);
  assert.deepEqual(matchKeywords('all quiet', PLAIN), []);

  assert.deepEqual(matchKeywords('An ERROR occurred', [{ text: 'ERROR', caseSensitive: true }]), ['ERROR']);
  assert.deepEqual(matchKeywords('An error occurred', [{ text: 'ERROR', caseSensitive: true }]), []);

  // A comma-separated keyword list matches each entry independently.
  const multi = [{ text: 'error' }, { text: 'panic' }];
  assert.deepEqual(matchKeywords('kernel panic: error', multi), ['error', 'panic']);
  assert.deepEqual(matchKeywords('nothing here', multi), []);
});

test('matchKeywords supports regex with a substring fallback for invalid patterns', () => {
  assert.deepEqual(matchKeywords('ttyUSB0 up', [{ text: 'ttyUSB\\d', isRegex: true }]), ['ttyUSB\\d']);
  assert.deepEqual(matchKeywords('ttyUSBX up', [{ text: 'ttyUSB\\d', isRegex: true }]), []);

  // Invalid pattern falls back to a case-sensitive substring on the raw text.
  const invalid = [{ text: 'a(b', isRegex: true }];
  assert.deepEqual(matchKeywords('xxa(bxx', invalid), ['a(b']);
  assert.deepEqual(matchKeywords('xxA(Bxx', invalid), []);
});

test('feedLine captures the before context from the rolling window', () => {
  const tracker = createTracker({ windowSize: 2 });
  tracker.feed('one', []);
  tracker.feed('two', []);
  const event = tracker.feed('ERROR here', [{ text: 'error' }]);

  assert.ok(event);
  assert.equal(event.lineNumber, 3);
  assert.deepEqual(event.contextLines.map((entry) => entry.n), [1, 2, 3]);
  assert.deepEqual(event.contextLines.map((entry) => entry.text), ['one', 'two', 'ERROR here']);
  assert.deepEqual(event.matchedKeywords, ['error']);
});

test('feedLine fills the after context from later lines', () => {
  const tracker = createTracker({ windowSize: 2 });
  tracker.feed('boot', []);
  const event = tracker.feed('ERROR', [{ text: 'error' }]);
  assert.deepEqual(event.contextLines.map((entry) => entry.n), [1, 2], 'after context not available yet');

  tracker.feed('retrying', []);
  assert.deepEqual(event.contextLines.map((entry) => entry.n), [1, 2, 3]);
  tracker.feed('recovered', []);
  assert.deepEqual(event.contextLines.map((entry) => entry.n), [1, 2, 3, 4]);
  assert.deepEqual(
    event.contextLines.map((entry) => entry.text),
    ['boot', 'ERROR', 'retrying', 'recovered'],
  );

  // Window is full: further lines must not extend it.
  tracker.feed('later', []);
  assert.equal(event.contextLines.length, 4);
});

test('feedLine with windowSize 0 produces just the matching line', () => {
  const tracker = createTracker({ windowSize: 0 });
  tracker.feed('before', []);
  const event = tracker.feed('ERROR', [{ text: 'error' }]);
  tracker.feed('after', []);
  assert.deepEqual(event.contextLines.map((entry) => entry.n), [2]);
  assert.deepEqual(event.contextLines.map((entry) => entry.text), ['ERROR']);
});

test('consecutive matches each keep their own context window', () => {
  const tracker = createTracker({ windowSize: 1 });
  const first = tracker.feed('ERROR one', [{ text: 'error' }]);
  const second = tracker.feed('ERROR two', [{ text: 'error' }]);
  tracker.feed('tail', []);

  assert.deepEqual(first.contextLines.map((entry) => entry.n), [1, 2]);
  assert.deepEqual(second.contextLines.map((entry) => entry.n), [1, 2, 3]);
  assert.deepEqual(second.contextLines.map((entry) => entry.text), ['ERROR one', 'ERROR two', 'tail']);
});

test('matches are capped and discarded events are counted', () => {
  const tracker = createTracker({ windowSize: 1, maxEvents: 3 });
  for (let i = 0; i < 5; i += 1) {
    tracker.feed(`ERROR ${i}`, [{ text: 'error' }]);
  }
  assert.equal(tracker.matches.length, 3);
  assert.equal(tracker.discarded, 2);
  assert.equal(tracker.limitWarned, true);
  // The retained events are the newest ones.
  assert.deepEqual(tracker.matches.map((event) => event.line), ['ERROR 2', 'ERROR 3', 'ERROR 4']);
});

test('non-matching lines still advance the line counter', () => {
  const tracker = createTracker({ windowSize: 1 });
  tracker.feed('a', []);
  tracker.feed('b', []);
  const event = tracker.feed('ERROR', [{ text: 'error' }]);
  assert.equal(event.lineNumber, 3);
  assert.equal(tracker.lineCount, 3);
});

test('feed() matches and feeds a line in one call', () => {
  const tracker = createTracker({ windowSize: 1 });
  const event = tracker.feed('a kernel panic in slot 0', [{ text: 'panic' }, { text: 'kernel' }]);
  assert.deepEqual(event.matchedKeywords, ['panic', 'kernel']);
  assert.equal(tracker.feed('all good', [{ text: 'panic' }]), null);
});

test('reset clears events, counters and the context window', () => {
  const tracker = createTracker({ windowSize: 1 });
  tracker.feed('a', []);
  tracker.feed('ERROR', [{ text: 'error' }]);
  tracker.reset();

  assert.deepEqual(tracker.matches, []);
  assert.equal(tracker.lineCount, 0);
  assert.equal(tracker.discarded, 0);
  assert.equal(tracker.limitWarned, false);

  // The before-context ring is cleared too, so a fresh match has no history.
  const event = tracker.feed('ERROR again', [{ text: 'error' }]);
  assert.deepEqual(event.contextLines.map((entry) => entry.n), [1]);
});
