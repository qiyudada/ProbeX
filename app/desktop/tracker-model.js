/**
 * Keyword tracker model.
 *
 * Extracted from renderer.js so the line-matching and context-window logic can
 * be unit tested without a DOM. The behaviour mirrors the VS Code extension's
 * `WebviewLogTracker`: one event per matching line, a rolling ring buffer for
 * the "before" context, and pending collectors that append the "after" context
 * as later lines arrive.
 *
 * Loaded as a plain <script> in the renderer (exposing `ProbexTracker`) and
 * as a CommonJS module in tests.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.ProbexTracker = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  /**
   * Finds which of the configured keywords occur in a line.
   * Plain keywords are case-insensitive substring matches unless the keyword
   * opts into case sensitivity; regex keywords use the pattern as written (or
   * fall back to a case-sensitive substring when the pattern is invalid).
   */
  function matchKeywords(text, keywords) {
    const line = String(text == null ? '' : text);
    const matched = [];
    for (const keyword of keywords || []) {
      if (!keyword || !keyword.text) { continue; }
      if (keyword.isRegex) {
        try {
          const flags = keyword.caseSensitive ? '' : 'i';
          if (new RegExp(keyword.text, flags).test(line)) { matched.push(keyword.text); }
        } catch (_) {
          // Invalid regex: fall back to a case-sensitive substring, matching
          // the extension's behaviour.
          if (line.indexOf(keyword.text) !== -1) { matched.push(keyword.text); }
        }
        continue;
      }
      if (keyword.caseSensitive) {
        if (line.indexOf(keyword.text) !== -1) { matched.push(keyword.text); }
      } else if (line.toLowerCase().indexOf(keyword.text.toLowerCase()) !== -1) {
        matched.push(keyword.text);
      }
    }
    return matched;
  }

  function createTracker(options) {
    const settings = options || {};
    const rawWindow = Number(settings.windowSize);
    const windowSize = Number.isFinite(rawWindow) && rawWindow > 0 ? Math.floor(rawWindow) : 0;
    const rawMax = Number(settings.maxEvents);
    const maxEvents = Number.isFinite(rawMax) && rawMax > 0 ? Math.floor(rawMax) : 2000;

    // Rolling buffer of the last `windowSize` lines, used as "before" context.
    const ring = [];
    // Matches still waiting for their "after" context lines.
    let pending = [];

    const tracker = {
      windowSize,
      maxEvents,
      matches: [],
      lineCount: 0,
      discarded: 0,
      limitWarned: false,

      /**
       * Feeds one line. Returns the new event when the line matched, else null.
       * Must be called for every line so the ring buffer, line counter and
       * pending after-context stay in sync.
       *
       * `position` is an opaque caller-supplied locator for this line, stored on
       * the event and on every context entry so the caller can map a hit back to
       * its place in the terminal. The model never interprets it — that keeps
       * this file free of DOM dependencies and testable on its own. Callers that
       * have no terminal position simply omit it.
       */
      feedLine(text, matchedKeywords, position) {
        const line = String(text == null ? '' : text);
        tracker.lineCount += 1;
        const lineNumber = tracker.lineCount;

        // Deliver this line as after-context to matches still collecting it.
        if (pending.length) {
          const stillPending = [];
          for (const collector of pending) {
            collector.match.contextLines.push({ n: lineNumber, text: line, position });
            collector.remaining -= 1;
            if (collector.remaining > 0) { stillPending.push(collector); }
          }
          pending = stillPending;
        }

        const matched = Array.isArray(matchedKeywords) && matchedKeywords.length > 0;
        let event = null;
        if (matched) {
          const contextLines = ring.map((entry) => ({ n: entry.n, text: entry.text, position: entry.position }));
          contextLines.push({ n: lineNumber, text: line, position });
          event = {
            lineNumber,
            position,
            timestamp: new Date().toISOString(),
            line,
            matchedKeywords: matchedKeywords.slice(),
            contextLines,
          };

          while (tracker.matches.length >= maxEvents) {
            const dropped = tracker.matches.shift();
            // Drop any collector still waiting on the evicted match so the
            // pending list cannot grow without bound.
            pending = pending.filter((collector) => collector.match !== dropped);
            tracker.discarded += 1;
            tracker.limitWarned = true;
          }
          tracker.matches.push(event);
          if (windowSize > 0) {
            pending.push({ match: event, remaining: windowSize });
          }
        }

        // This line becomes "before" context for later matches.
        ring.push({ n: lineNumber, text: line, position });
        while (ring.length > windowSize) { ring.shift(); }

        return event;
      },

      /** Convenience: match and feed in one call. */
      feed(text, keywords, position) {
        return tracker.feedLine(text, matchKeywords(text, keywords), position);
      },

      /**
       * Advances the line counter without producing events, so numbering
       * continues from content already on screen. The context ring stays
       * empty: lines before tracking started are not available as context.
       */
      seed(lineCount) {
        const value = Number(lineCount);
        if (Number.isFinite(value) && value > 0) {
          tracker.lineCount = Math.floor(value);
        }
      },

      reset() {
        tracker.matches = [];
        tracker.lineCount = 0;
        tracker.discarded = 0;
        tracker.limitWarned = false;
        pending = [];
        ring.length = 0;
      },
    };

    return tracker;
  }

  return { createTracker, matchKeywords };
});
