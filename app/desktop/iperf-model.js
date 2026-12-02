/**
 * iperf3 result model — argv, JSON normalization, diagnostics and reporting.
 *
 * Extracted from app-server.js so the parts that decide what a measurement
 * *means* can be unit tested without starting a server or spawning iperf3, and
 * so the live stream, the blocking route and the pasted-JSON route all explain
 * the output the same way.
 *
 * Two ideas shape this file:
 *
 *   * The engine is external. iperf3 is the measuring instrument; this code only
 *     builds its argv, records where the two endpoints are, and explains the
 *     JSON it prints. Nothing here invents a throughput number iperf3 did not
 *     report.
 *   * Direction is stated in words, not in signs. Every flow is labelled
 *     `clientToServer` or `serverToClient`, because "8.2 Mbps" alone does not say
 *     what was measured. Which machine this app runs on decides what is drawn
 *     first, never what the label means.
 *
 * Loaded as a CommonJS module by app-server.js and by the tests.
 */
'use strict';

const path = require('path');
const fs = require('fs');

// ── argv ──────────────────────────────────────────────────────────────

function iperfArgs(body) {
  const mode = String(body.mode || 'client').toLowerCase();
  const args = [];
  if (mode === 'server') {
    args.push('-s');
    if (body.oneOff !== false) args.push('-1');
  } else {
    args.push('-c', requiredString(body.host, 'host'));
  }
  // `--json-stream` replaces `-J` rather than accompanying it: iperf3 accepts
  // one output mode, and the stream is the one that reports intervals while the
  // test is still running. Callers that do not ask for it keep `-J`.
  if (body.jsonStream === true) {
    args.push('--json-stream');
  } else {
    args.push('-J');
  }
  if (body.forceflush === true) args.push('--forceflush');
  addPositiveIntegerOption(args, '-p', body.port, 1, 65535);
  addPositiveNumberOption(args, '-i', body.interval, 0, 3600);
  if (mode !== 'server') {
    addPositiveNumberOption(args, '-t', body.duration, 1, 86400);
    addPositiveNumberOption(args, '-O', body.omit, 0, 3600);
    addPositiveIntegerOption(args, '-P', body.parallel, 1, 256);
    addSizeOption(args, '-b', body.bitrate);
    addSizeOption(args, '-l', body.length);
    addSizeOption(args, '-w', body.window);
    addPositiveIntegerOption(args, '--connect-timeout', body.connectTimeoutMs, 1, 600000);
    if (body.protocol === 'udp') args.push('-u');
    if (body.protocol === 'sctp') args.push('--sctp');
    // iperf3 refuses `-R` together with `--bidir`; bidir already implies both
    // directions, so the older flag is dropped rather than sent to fail.
    if (body.bidir === true) args.push('--bidir');
    else if (body.reverse === true) args.push('-R');
    if (body.zerocopy === true) args.push('-Z');
    if (body.noDelay === true) args.push('-N');
    if (body.getServerOutput === true) args.push('--get-server-output');
  }
  addSafeTextOption(args, '-B', body.bind);
  addSafeTextOption(args, '-T', body.title);
  addSafeTextOption(args, '--extra-data', body.extraData);
  return args;
}

function addPositiveIntegerOption(args, flag, value, min, max) {
  if (value === undefined || value === null || value === '') return;
  const number = Number(value);
  if (!Number.isInteger(number) || number < min || number > max) {
    throw new Error(`${flag} must be an integer in [${min}, ${max}]`);
  }
  args.push(flag, String(number));
}

function addPositiveNumberOption(args, flag, value, min, max) {
  if (value === undefined || value === null || value === '') return;
  const number = Number(value);
  if (!Number.isFinite(number) || number < min || number > max) {
    throw new Error(`${flag} must be a number in [${min}, ${max}]`);
  }
  args.push(flag, String(number));
}

function addSizeOption(args, flag, value) {
  if (value === undefined || value === null || value === '') return;
  const text = String(value).trim();
  if (!/^\d+(?:\.\d+)?[kKmMgGtT]?$/.test(text)) {
    throw new Error(`${flag} must be a number with optional K/M/G/T suffix`);
  }
  args.push(flag, text);
}

function addSafeTextOption(args, flag, value) {
  if (value === undefined || value === null || value === '') return;
  const text = String(value).trim();
  if (text.length > 256 || /[\u0000-\u001f]/.test(text)) {
    throw new Error(`${flag} contains unsupported characters`);
  }
  args.push(flag, text);
}

function requiredString(value, name) {
  const text = String(value === undefined || value === null ? '' : value).trim();
  if (!text) {
    throw new Error(`${name} is required`);
  }
  return text;
}

function iperfTimeoutMs(body) {
  const seconds = Number(body.duration || 10) + Number(body.omit || 0) + 20;
  return Math.min(900000, Math.max(15000, Math.ceil(seconds * 1000)));
}

/**
 * The wall-clock budget for a whole streamed run. A one-off server waits for a
 * client that may never arrive, so it gets a fixed generous budget instead of
 * the client's duration-derived one; the UI's Stop button is the normal exit.
 */
function iperfStreamTimeoutMs(body) {
  if (String(body.mode || 'client').toLowerCase() === 'server') {
    return Math.min(1800000, Math.max(120000, Number(body.waitTimeoutMs) || 900000));
  }
  return iperfTimeoutMs(body) + 10000;
}

function buildCommandText(executable, args) {
  return [executable, ...args].map(shellArg).join(' ');
}

function shellArg(value) {
  const text = String(value);
  if (/^[A-Za-z0-9_./:=+@%-]+$/.test(text)) return text;
  return `'${text.replace(/'/g, `'\\''`)}'`;
}

// ── version / capability probing ─────────────────────────────────────

// Capability flags are read out of `iperf3 --help`, because a probe that claims
// a flag the binary does not have becomes an opaque "unrecognized option"
// halfway through a test. Only flags this app can build argv for are listed.
const IPERF3_CAPABILITY_FLAGS = [
  ['jsonStream', '--json-stream'],
  ['forceflush', '--forceflush'],
  ['bidir', '--bidir'],
  ['reverse', '-R'],
  ['udp', '-u'],
  ['sctp', '--sctp'],
  ['zerocopy', '-Z'],
  ['getServerOutput', '--get-server-output'],
  ['oneOff', '--one-off'],
  ['connectTimeout', '--connect-timeout'],
  ['omit', '-O'],
  ['bind', '-B'],
];

function iperfCapabilitiesFromHelp(helpText) {
  const help = String(helpText || '');
  const caps = { json: /-J\b|--json\b/.test(help) };
  for (const [name, flag] of IPERF3_CAPABILITY_FLAGS) {
    caps[name] = help.includes(flag);
  }
  return caps;
}

/**
 * The minimum comfortable version is reported, not enforced. All 3.x speak
 * `-J`, but before 3.7 there is no `--forceflush`/`--json-stream`, which only
 * costs live progress. Saying so lets the user decide to upgrade.
 */
function iperfVersionInfo(versionText) {
  const text = String(versionText || '');
  const match = text.match(/(\d+)\.(\d+)(?:\.(\d+))?/);
  if (!match) {
    return { text: text.split(/\r?\n/)[0].trim(), major: 0, minor: 0, patch: 0, recommended: false };
  }
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3] || 0);
  return {
    text: text.split(/\r?\n/)[0].trim(),
    major,
    minor,
    patch,
    recommended: major > 3 || (major === 3 && minor >= 7),
  };
}

// ── install guidance ─────────────────────────────────────────────────

const IPERF_DOWNLOAD_URL = 'https://iperf.fr/iperf-download.php';

/**
 * What to tell a user whose machine has no iperf3.
 *
 * The app deliberately does not install software by itself: the commands are
 * platform-manager guesses that need a password and a terminal, and silently
 * running a package manager from a GUI is exactly the kind of action that
 * should stay with the person who owns the machine. `hasCommand` is injected so
 * the choice can be tested without a package manager installed.
 */
function iperfInstallPlan({ platform = process.platform, hasCommand = () => false } = {}) {
  const plan = {
    platform,
    downloadUrl: IPERF_DOWNLOAD_URL,
    note: 'probeX does not install software on its own. Run one command in a terminal, then Recheck.',
    firewallNote: '',
    commands: [],
  };
  if (platform === 'win32') {
    plan.firewallNote = 'The first run of an iperf3 server usually triggers a Windows Firewall prompt. Allow it on the private network or the peer cannot connect.';
    if (hasCommand('winget')) {
      plan.commands.push({ label: 'winget', command: 'winget install --id iperf.iperf3 -e', note: 'Windows 10 1809+ / 11' });
    }
    if (hasCommand('choco')) {
      plan.commands.push({ label: 'Chocolatey', command: 'choco install iperf3 -y', note: '' });
    }
    plan.commands.push({ label: 'Manual', command: '', note: `Download the Windows zip from ${IPERF_DOWNLOAD_URL} and put iperf3.exe on PATH.` });
    return plan;
  }
  if (platform === 'darwin') {
    plan.commands.push({ label: 'Homebrew', command: 'brew install iperf3', note: '' });
    plan.commands.push({ label: 'Manual', command: '', note: `Or build from source: ${IPERF_DOWNLOAD_URL}` });
    return plan;
  }
  const managers = [
    ['apt-get', 'Debian / Ubuntu', 'sudo apt update && sudo apt install -y iperf3'],
    ['dnf', 'RHEL / Fedora', 'sudo dnf install -y iperf3'],
    ['pacman', 'Arch', 'sudo pacman -S --noconfirm iperf3'],
    ['zypper', 'openSUSE', 'sudo zypper install -y iperf3'],
  ];
  for (const [binary, label, command] of managers) {
    if (hasCommand(binary)) plan.commands.push({ label, command, note: '' });
  }
  // No package manager found (a minimal container, a stripped distro): the
  // manual route is the only actionable one, so it is stated rather than
  // leaving an empty list.
  if (!plan.commands.length) {
    plan.commands.push({ label: 'Manual', command: '', note: `Install your distribution's iperf3 package, or build from ${IPERF_DOWNLOAD_URL}.` });
  }
  return plan;
}

/**
 * The command to paste on the peer, so both ends of the data path are explicit.
 * In client mode our peer is the server; in server mode the peer is the client
 * and needs this machine's address, which is why it is passed in.
 */
function iperfPeerCommand(body = {}, options = {}) {
  const mode = String(body.mode || 'client').toLowerCase();
  const port = Number(body.port) || 5201;
  const protocol = String(body.protocol || 'tcp').toLowerCase();
  const direction = String(body.direction || 'forward').toLowerCase();
  if (mode === 'server') {
    const args = ['-c', options.localAddress || '<this-machine-ip>', '-p', String(port)];
    const duration = Number(body.duration);
    if (Number.isFinite(duration) && duration > 0) args.push('-t', String(Math.round(duration)));
    const parallel = Number(body.parallel);
    if (Number.isFinite(parallel) && parallel > 1) args.push('-P', String(Math.round(parallel)));
    if (protocol === 'udp') {
      args.push('-u');
      const bitrate = String(body.bitrate || '').trim();
      if (bitrate) args.push('-b', bitrate);
    } else if (protocol === 'sctp') {
      args.push('--sctp');
    }
    if (direction === 'reverse') args.push('-R');
    if (direction === 'bidir') args.push('--bidir');
    return buildCommandText('iperf3', args);
  }
  const args = ['-s', '-p', String(port)];
  if (protocol === 'sctp') args.push('--sctp');
  const bind = String(body.bind || '').trim();
  if (bind) args.push('-B', bind);
  return buildCommandText('iperf3', args);
}

// ── JSON normalization ───────────────────────────────────────────────

function emptySummary() {
  return {
    name: 'none',
    sender: false,
    receiver: false,
    seconds: 0,
    bytes: 0,
    bitsPerSecond: 0,
    retransmits: 0,
    jitterMs: 0,
    lostPackets: 0,
    packets: 0,
    lostPercent: 0,
    omitted: false,
  };
}

function emptyAnalysis(overrides = {}) {
  return {
    version: '',
    systemInfo: '',
    timestamp: {},
    protocol: '',
    remoteHost: '',
    port: 0,
    durationSeconds: 0,
    role: 'client',
    reverse: false,
    bidirectional: false,
    parallel: 1,
    primary: emptySummary(),
    directions: {},
    summaries: [],
    intervals: [],
    series: [],
    intervalStats: { min: 0, max: 0, avg: 0, count: 0 },
    cpu: null,
    findings: [],
    serverOutputText: '',
    error: '',
    ...overrides,
  };
}

/**
 * One JSON document from `iperf3 -J` (or the assembled equivalent of a
 * `--json-stream` run).
 *
 * `role` is where iperf3 ran: it decides whether `sum_received` is the
 * client→server flow (on this machine as server) or the server→client flow (as
 * client). The two machines legitimately describe the same test from opposite
 * ends, and the labels must not flip with them.
 */
function analyzeIperfJson(raw, options = {}) {
  if (!raw || typeof raw !== 'object') {
    return emptyAnalysis({ error: 'iperf3 returned an empty document.', role: options.role || 'client' });
  }
  const role = options.role === 'server' ? 'server' : 'client';
  const intervals = Array.isArray(raw.intervals)
    ? raw.intervals.map(normalizeIperfInterval).filter(Boolean)
    : [];
  const end = raw.end && typeof raw.end === 'object' ? raw.end : {};
  const start = raw.start && typeof raw.start === 'object' ? raw.start : {};
  const testStart = start.test_start || {};
  const summaries = extractIperfSummary(end);
  const reverse = testStart.reverse === 1 || testStart.reverse === true || options.reverse === true;
  const bidirectional = testStart.bidir === 1 || testStart.bidir === true || options.bidirectional === true;
  const directions = summarizeDirections(summaries, { role, reverse, bidirectional });
  const primary = choosePrimaryFlow(directions, { bidirectional });
  const protocol = String(testStart.protocol || '').toUpperCase() || inferIperfProtocol(summaries, intervals);
  const series = buildSeries(intervals, { reverse, bidirectional });
  const mainValues = series
    .map((point) => (point.combined ? point.clientToServer : point.clientToServer + point.serverToClient))
    .filter((value) => Number.isFinite(value) && value > 0);
  const analysis = {
    version: String(start.version || ''),
    systemInfo: String(start.system_info || ''),
    timestamp: start.timestamp || {},
    protocol,
    remoteHost: String(testStart.remote_host || ''),
    port: Number(testStart.server_port || testStart.port || 0) || 0,
    durationSeconds: Number(testStart.duration || primary.seconds || 0) || 0,
    role,
    reverse,
    bidirectional,
    parallel: Number(testStart.num_streams || 1) || 1,
    primary,
    directions,
    summaries,
    intervals,
    series,
    intervalStats: summarizeSeries(mainValues),
    cpu: normalizeCpu(end.cpu_utilization_percent || start.cpu_utilization_percent),
    findings: [],
    serverOutputText: String(raw.server_output_text || ''),
    error: raw.error ? String(raw.error) : '',
  };
  analysis.findings = iperfFindings(analysis);
  return analysis;
}

function normalizeIperfInterval(interval) {
  const sum = interval && (interval.sum || pickStreamSum(interval.streams));
  if (!sum) return null;
  const streams = Array.isArray(interval.streams)
    ? interval.streams.filter((stream) => stream && typeof stream === 'object')
      .map((stream) => ({
        sender: stream.sender === true,
        receiver: stream.receiver === true,
        omitted: stream.omitted === true,
        bytes: Number(stream.bytes || 0),
        bitsPerSecond: Number(stream.bits_per_second || stream.bitsPerSecond || 0),
        retransmits: Number(stream.retransmits || 0),
        jitterMs: Number(stream.jitter_ms || stream.jitterMs || 0),
        lostPackets: Number(stream.lost_packets || stream.lostPackets || 0),
        packets: Number(stream.packets || 0),
      }))
    : [];
  return {
    start: Number(sum.start || 0),
    end: Number(sum.end || 0),
    seconds: Number(sum.seconds || 0),
    bytes: Number(sum.bytes || 0),
    bitsPerSecond: Number(sum.bits_per_second || sum.bitsPerSecond || 0),
    retransmits: Number(sum.retransmits || 0),
    jitterMs: Number(sum.jitter_ms || sum.jitterMs || 0),
    lostPackets: Number(sum.lost_packets || sum.lostPackets || 0),
    packets: Number(sum.packets || 0),
    lostPercent: Number(sum.lost_percent || sum.lostPercent || 0),
    omitted: sum.omitted === true,
    sender: sum.sender === true,
    receiver: sum.receiver === true,
    streams,
  };
}

// Some builds and `--get-server-output` emit per-stream rows without a sum row.
// Summing them keeps the interval chart continuous instead of dropping the row.
function pickStreamSum(streams) {
  if (!Array.isArray(streams) || !streams.length) return null;
  const totals = {
    start: Infinity, end: 0, seconds: 0, bytes: 0, bits_per_second: 0,
    retransmits: 0, jitter_ms: 0, lost_packets: 0, packets: 0,
  };
  for (const stream of streams) {
    if (!stream || typeof stream !== 'object' || stream.omitted) return null;
    totals.start = Math.min(totals.start, Number(stream.start || 0));
    totals.end = Math.max(totals.end, Number(stream.end || 0));
    totals.seconds = Math.max(totals.seconds, Number(stream.seconds || 0));
    totals.bytes += Number(stream.bytes || 0);
    totals.bits_per_second += Number(stream.bits_per_second || 0);
    totals.retransmits += Number(stream.retransmits || 0);
    totals.jitter_ms = Math.max(totals.jitter_ms, Number(stream.jitter_ms || 0));
    totals.lost_packets += Number(stream.lost_packets || 0);
    totals.packets += Number(stream.packets || 0);
  }
  if (!Number.isFinite(totals.start)) totals.start = 0;
  return totals;
}

function extractIperfSummary(end) {
  const candidates = [
    ['sum', end.sum],
    ['sum_sent', end.sum_sent],
    ['sum_received', end.sum_received],
    ['sum_bidir_reverse', end.sum_bidir_reverse],
    ['sum_bidir_forward', end.sum_bidir_forward],
  ];
  return candidates.filter(([, value]) => value && typeof value === 'object').map(([name, value]) => ({
    name,
    sender: value.sender === true,
    receiver: value.receiver === true,
    seconds: Number(value.seconds || 0),
    bytes: Number(value.bytes || 0),
    bitsPerSecond: Number(value.bits_per_second || value.bitsPerSecond || 0),
    retransmits: Number(value.retransmits || 0),
    jitterMs: Number(value.jitter_ms || value.jitterMs || 0),
    lostPackets: Number(value.lost_packets || value.lostPackets || 0),
    packets: Number(value.packets || 0),
    lostPercent: Number(value.lost_percent || value.lostPercent || 0),
    omitted: value.omitted === true,
  }));
}

function summaryView(summary, direction) {
  return {
    name: summary.name,
    direction,
    bytes: summary.bytes,
    bitsPerSecond: summary.bitsPerSecond,
    seconds: summary.seconds,
    retransmits: summary.retransmits,
    lostPackets: summary.lostPackets,
    packets: summary.packets,
    lostPercent: summary.lostPercent,
    jitterMs: summary.jitterMs,
    senderMeasured: summary.sender,
    receiverMeasured: summary.receiver,
  };
}

/**
 * The two flows, named by where the bytes go.
 *
 * iperf3's `sum_sent` is always the sender's side of the measured flow, and
 * `sum_received` the receiver's — so *which flow* they describe flips with `-R`
 * and with the role iperf3 ran in. On a server in a forward test, `sum_received`
 * is client → server; on a client in the same test, `sum_received` is also the
 * client → server flow (the server's receiver view sent back). Getting this
 * wrong is the bug that makes a report name the opposite direction.
 */
function summarizeDirections(summaries, { role = 'client', reverse = false, bidirectional = false } = {}) {
  const byName = new Map(summaries.map((item) => [item.name, item]));
  const flows = {};
  if (bidirectional) {
    const forward = byName.get('sum_bidir_forward');
    const backward = byName.get('sum_bidir_reverse');
    if (forward) flows.clientToServer = summaryView(forward, 'clientToServer');
    if (backward) flows.serverToClient = summaryView(backward, 'serverToClient');
    if (!forward && !backward) {
      // No split in the JSON. One aggregate is all iperf3 gave us; mark it so
      // the UI can say "both directions combined" instead of pretending to
      // know the split.
      const total = byName.get('sum');
      if (total) {
        flows.clientToServer = { ...summaryView(total, 'bidirectional'), combined: true };
      }
    }
    return flows;
  }
  // iperf3 splits one flow across `sum_received` (goodput, loss, jitter — the
  // receiver's view) and `sum_sent` (retransmits — the sender's view). Taking
  // one block wholesale drops half the measurement: a forward TCP test whose
  // retransmits sat on `sum_sent` read as a clean 0. So the receiver's block is
  // the base and the sender's retransmit count is merged into it.
  const receiver = byName.get('sum_received');
  const sender = byName.get('sum_sent');
  const merged = (receiver || sender || byName.get('sum'));
  if (!merged) return flows;
  const flow = summaryView({
    ...merged,
    retransmits: (receiver && sender ? sender.retransmits : merged.retransmits) || 0,
    sender: sender ? sender.sender : merged.sender,
    receiver: merged.receiver === true || Boolean(receiver),
  }, reverse ? 'serverToClient' : 'clientToServer');
  if (reverse) flows.serverToClient = flow;
  else flows.clientToServer = flow;
  return flows;
}

/**
 * The headline number and the direction it belongs to.
 *
 * A single-direction test has exactly one flow, so the headline is that flow.
 * A bidirectional test has two; the headline is their aggregate, explicitly
 * labelled `bidirectional`, while both halves stay available for the cards.
 */
function choosePrimaryFlow(directions, { bidirectional = false } = {}) {
  if (bidirectional) {
    const forward = directions.clientToServer;
    const backward = directions.serverToClient;
    if (forward && backward && !forward.combined) {
      return {
        ...emptySummary(),
        ...combineFlows(forward, backward),
        name: 'bidirectional',
        direction: 'bidirectional',
      };
    }
    if (forward) return { ...emptySummary(), ...flowToSummary(forward), direction: 'bidirectional' };
    if (backward) return { ...emptySummary(), ...flowToSummary(backward), direction: 'bidirectional' };
    return { ...emptySummary(), direction: 'unknown' };
  }
  const flow = directions.clientToServer || directions.serverToClient;
  if (!flow) return { ...emptySummary(), direction: 'unknown' };
  return { ...emptySummary(), ...flowToSummary(flow), direction: flow.direction };
}

function flowToSummary(flow) {
  return {
    name: flow.name || 'flow',
    seconds: flow.seconds,
    bytes: flow.bytes,
    bitsPerSecond: flow.bitsPerSecond,
    retransmits: flow.retransmits,
    jitterMs: flow.jitterMs,
    lostPackets: flow.lostPackets,
    packets: flow.packets,
    lostPercent: flow.lostPercent,
  };
}

function combineFlows(first, second) {
  const packets = first.packets + second.packets;
  const lost = first.lostPackets + second.lostPackets;
  return {
    seconds: Math.max(first.seconds, second.seconds),
    bytes: first.bytes + second.bytes,
    bitsPerSecond: first.bitsPerSecond + second.bitsPerSecond,
    retransmits: first.retransmits + second.retransmits,
    jitterMs: Math.max(first.jitterMs, second.jitterMs),
    lostPackets: lost,
    packets,
    lostPercent: packets ? (100 * lost) / packets : 0,
  };
}

function inferIperfProtocol(summaries, intervals) {
  const packets = summaries.reduce((sum, item) => sum + Number(item.packets || 0), 0)
    + intervals.reduce((sum, item) => sum + Number(item.packets || 0), 0);
  const jitter = summaries.reduce((sum, item) => sum + Number(item.jitterMs || 0), 0);
  return packets > 0 || jitter > 0 ? 'UDP' : 'TCP';
}

/**
 * Per-interval throughput split by flow, for the chart.
 *
 * Stream rows carry `sender`; for a plain test they all belong to the one flow.
 * Bidirectional runs are the case that needs the split, and a bidir JSON
 * without stream rows is reported as `combined` rather than duplicated into two
 * curves that would double-count the bytes.
 */
function buildSeries(intervals, { reverse = false, bidirectional = false } = {}) {
  return intervals.filter((item) => !item.omitted).map((item) => {
    const streams = Array.isArray(item.streams) ? item.streams.filter((stream) => !stream.omitted) : [];
    const point = {
      start: item.start,
      end: item.end,
      clientToServer: 0,
      serverToClient: 0,
      retransmits: item.retransmits,
      lostPackets: item.lostPackets,
      packets: item.packets,
      lostPercent: item.lostPercent,
      jitterMs: item.jitterMs,
      combined: false,
    };
    if (bidirectional && streams.length) {
      for (const stream of streams) {
        if (stream.sender) point.clientToServer += stream.bitsPerSecond;
        else point.serverToClient += stream.bitsPerSecond;
      }
      return point;
    }
    if (streams.length) {
      const total = streams.reduce((sum, stream) => sum + stream.bitsPerSecond, 0);
      if (reverse) point.serverToClient = total;
      else point.clientToServer = total;
      return point;
    }
    if (bidirectional) {
      point.clientToServer = item.bitsPerSecond;
      point.combined = true;
      return point;
    }
    if (reverse) point.serverToClient = item.bitsPerSecond;
    else point.clientToServer = item.bitsPerSecond;
    return point;
  });
}

/** One interval event from `--json-stream`, shaped for the live chart. */
function intervalSeries(interval, options = {}) {
  const series = buildSeries([interval], options);
  return series[0] || null;
}

/**
 * Make `--json-stream`'s per-interval objects look like `-J`'s.
 *
 * The stream sends `{event:"start"}`, then `{event:"interval", data:{…the same
 * shape as -J intervals[0]…}}` per second, then `{event:"end", data:{…-J's
 * end…}}`. Rather than carry a second normalizer, the payloads are stitched into
 * the document `analyzeIperfJson` already reads — the analyzer therefore cannot
 * disagree with itself between the streaming and buffered paths.
 */
function createJsonStreamAssembler() {
  let start = null;
  const intervals = [];
  let end = null;
  return {
    push(event, payload) {
      const data = payload && typeof payload === 'object'
        && payload.data && typeof payload.data === 'object'
        ? payload.data
        : payload;
      if (event === 'start') {
        start = data || {};
        return 'start';
      }
      if (event === 'interval') {
        const interval = data && (data.sum || data.streams) ? data : null;
        if (interval) intervals.push(interval);
        return interval ? 'interval' : '';
      }
      if (event === 'end') {
        end = data || {};
        return 'end';
      }
      return '';
    },
    document() {
      if (!start && !end && !intervals.length) return null;
      return { start: start || {}, intervals, end: end || {} };
    },
    lastInterval() {
      return intervals[intervals.length - 1] || null;
    },
  };
}

// ── text output ──────────────────────────────────────────────────────
//
// A build without `--json-stream` is driven in text mode with `--forceflush`,
// which is also what iperfctl does for the client. The table is the same data in
// a different encoding, so it is parsed into the same document shape and then
// analyzed by the same code — one analyzer, not two that can disagree.

const TEXT_ROW = /^\[\s*(SUM|\d+)\](?:\[([A-Za-z-]+)\])?\s+([\d.]+)-([\d.]+)\s+sec\s+([\d.,]+)\s+([KMG]?Bytes)\s+([\d.,]+)\s+([KMG]?bits\/(?:sec|s))(.*)$/i;
const TEXT_BYTE_UNITS = { '': 1, K: 1024, M: 1024 ** 2, G: 1024 ** 3 };
const TEXT_RATE_UNITS = { '': 1, K: 1e3, M: 1e6, G: 1e9 };

function textUnit(text, table) {
  const key = String(text || '').trim().toUpperCase().charAt(0);
  return table[key] || 1;
}

/**
 * One text-table row, or null when the line is not an interval line.
 *
 * The `[role]` tag (TX/RX/CU) exists only on bidirectional rows; elsewhere the
 * trailing `sender`/`receiver` words mark the two summary lines at the end.
 */
function parseIperfTextRow(line) {
  const match = TEXT_ROW.exec(String(line || '').trim());
  if (!match) return null;
  const rest = match[9] || '';
  const role = (match[2] || '').toUpperCase();
  const row = {
    sum: match[1].toUpperCase() === 'SUM',
    role,
    sender: /\bsender\b/.test(rest),
    receiver: /\breceiver\b/.test(rest),
    start: Number(match[3]),
    end: Number(match[4]),
    seconds: Number(match[4]) - Number(match[3]),
    bytes: Math.round(Number(match[5].replace(/,/g, '')) * textUnit(match[6], TEXT_BYTE_UNITS)),
    bitsPerSecond: Number(match[7].replace(/,/g, '')) * textUnit(match[8], TEXT_RATE_UNITS),
    retransmits: 0,
    jitterMs: 0,
    lostPackets: 0,
    packets: 0,
    lostPercent: 0,
  };
  if (/\bms\b/.test(rest) || /\([\d.]+%\)/.test(rest)) {
    const jitter = /([\d.]+)\s*ms/.exec(rest);
    if (jitter) row.jitterMs = Number(jitter[1]);
    const loss = /(\d+)\/(\d+)\s*\(([\d.]+)%\)/.exec(rest);
    if (loss) {
      row.lostPackets = Number(loss[1]);
      row.packets = Number(loss[2]);
      row.lostPercent = Number(loss[3]);
    }
  } else {
    const retrans = /^\s+(\d+)\b/.exec(rest);
    if (retrans) row.retransmits = Number(retrans[1]);
  }
  return row;
}

const TEXT_TOTAL_FIELDS = ['bytes', 'bitsPerSecond', 'retransmits', 'lostPackets', 'packets'];

function addTextRows(rows) {
  const total = { bytes: 0, bitsPerSecond: 0, seconds: 0, retransmits: 0, jitterMs: 0, lostPackets: 0, packets: 0 };
  for (const row of rows) {
    for (const field of TEXT_TOTAL_FIELDS) total[field] += row[field];
    total.seconds = Math.max(total.seconds, row.seconds);
    total.jitterMs = Math.max(total.jitterMs, row.jitterMs);
  }
  return total;
}

// `SUM` rows carry the whole interval; per-stream rows would multiply the same
// bytes by the stream count. Without a SUM row (a single-stream run) the rows
// are the sum.
function pickTextRows(rows) {
  const sumRows = rows.filter((row) => row.sum);
  return sumRows.length ? sumRows : rows;
}

function textTotalToWire(total, extras = {}) {
  return {
    seconds: total.seconds,
    bytes: total.bytes,
    bits_per_second: total.bitsPerSecond,
    ...extras,
    retransmits: total.retransmits || undefined,
    jitter_ms: total.jitterMs || undefined,
    lost_packets: total.packets ? total.lostPackets : undefined,
    packets: total.packets || undefined,
    lost_percent: total.packets ? total.lostPercent || (100 * total.lostPackets) / total.packets : undefined,
  };
}

/**
 * Parse iperf3 text output into a document `analyzeIperfJson` accepts.
 *
 * Direction decides which summary rows become which flow, and it is the one
 * place this parser makes a judgement:
 *
 *   * forward/bidir-less: the `receiver` row is the client→server goodput. Even
 *     with `-R` the receiver row is the side that saw the bytes, so it stays the
 *     measured flow, only its name moves to server→client.
 *   * bidir: rows carry `[TX]`/`[RX]` for the client's two flows. `[RX]` (what
 *     the client received) is server→client in iperf3's own `--bidir` naming.
 *
 * Returns `{ document, streamCount }`; `document` is null when nothing parseable
 * appeared, and the caller reports stderr instead of a fabricated result.
 */
function parseIperf3TextOutput(text, options = {}) {
  const direction = ['reverse', 'bidir'].includes(String(options.direction || '')) ? String(options.direction) : 'forward';
  const lines = String(text || '').split(/\r?\n/);
  const intervalRows = [];
  const finals = { sender: [], receiver: [], tx: [], rx: [], plain: [] };
  let protocol = 'TCP';
  let remoteHost = '';
  let section = 'intervals';
  const connection = /connecting to host\s+([^\s,]+),\s*port\s+(\d+)/i.exec(text || '')
    || /local\s+[^\s]+\s+port\s+\d+\s+connected\s+to\s+([^\s,]+),\s*port\s+(\d+)/i.exec(text || '');
  if (connection) remoteHost = connection[1];
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (/^-+\s*-+\s*-+/.test(line) || /server report/i.test(line)) {
      section = 'finals';
      continue;
    }
    const row = parseIperfTextRow(line);
    if (!row) continue;
    if (row.jitterMs || row.packets) protocol = 'UDP';
    if (section === 'finals' || row.sender || row.receiver) {
      // In a bidir table the final rows carry both a [TX-C]/[RX-C] role and the
      // sender/receiver word; the role is the flow split, so it decides first.
      if (row.role.startsWith('RX')) finals.rx.push(row);
      else if (row.role.startsWith('TX')) finals.tx.push(row);
      else if (row.sender) finals.sender.push(row);
      else if (row.receiver) finals.receiver.push(row);
      else finals.plain.push(row);
      continue;
    }
    // The role-less per-stream rows end up in the totals; a multi-stream run
    // counts the SUM rows only, which is what `pickTextRows` decides below.
    intervalRows.push(row);
  }
  const intervalKeys = new Set(intervalRows.map((row) => `${row.start}-${row.end}`));
  const streamCount = Math.max(1, Math.round(intervalRows.filter((row) => !row.sum).length / Math.max(1, intervalKeys.size)) || 1);
  const grouped = new Map();
  for (const row of intervalRows) {
    const key = `${row.start}-${row.end}`;
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key).push(row);
  }
  const intervals = [];
  for (const group of grouped.values()) {
    const chosen = pickTextRows(group);
    const total = addTextRows(chosen);
    const first = chosen[0];
    const streams = direction === 'bidir'
      ? chosen.map((row) => ({
        sender: !row.role.startsWith('RX'),
        receiver: row.role.startsWith('RX'),
        omitted: false,
        bitsPerSecond: row.bitsPerSecond,
        bytes: row.bytes,
      }))
      : [];
    intervals.push({
      sum: {
        start: first.start,
        end: first.end,
        seconds: first.seconds,
        bytes: total.bytes,
        bits_per_second: total.bitsPerSecond,
        retransmits: total.retransmits || undefined,
        jitter_ms: total.jitterMs || undefined,
        lost_packets: total.packets ? total.lostPackets : undefined,
        packets: total.packets || undefined,
        lost_percent: total.packets ? (100 * total.lostPackets) / total.packets : undefined,
      },
      streams,
    });
  }
  intervals.sort((a, b) => a.sum.start - b.sum.start);

  const end = {};
  if (direction === 'bidir') {
    const forward = addTextRows(pickTextRows(finals.tx));
    const backward = addTextRows(pickTextRows(finals.rx));
    if (forward.bytes) end.sum_bidir_forward = textTotalToWire(forward);
    if (backward.bytes) end.sum_bidir_reverse = textTotalToWire(backward);
    if (!forward.bytes && !backward.bytes) {
      const fallback = addTextRows(pickTextRows([...finals.sender, ...finals.receiver, ...finals.plain]));
      if (fallback.bytes) end.sum = textTotalToWire(fallback);
    }
  } else {
    // The receiver's row is the goodput; the sender's is what left the box, and
    // is only used when no receiver row exists (a UDP run stopped early, a
    // server report that was truncated).
    const receiver = addTextRows(pickTextRows(finals.receiver));
    const sender = addTextRows(pickTextRows(finals.sender));
    const total = receiver.bytes ? receiver : sender;
    if (total.bytes) end.sum = textTotalToWire(total);
  }
  const hasData = intervals.length > 0 || Object.keys(end).length > 0;
  if (!hasData) {
    return { document: null, streamCount: 1, protocol, remoteHost };
  }
  return {
    document: {
      start: {
        version: options.version || '',
        test_start: {
          protocol,
          remote_host: remoteHost,
          num_streams: streamCount,
          duration: intervals.length ? intervals[intervals.length - 1].sum.end : 0,
          reverse: direction === 'reverse' ? 1 : undefined,
          bidir: direction === 'bidir' ? 1 : undefined,
        },
      },
      intervals,
      end,
    },
    streamCount,
    protocol,
    remoteHost,
  };
}

function normalizeCpu(cpu) {
  if (!cpu || typeof cpu !== 'object') return null;
  const pick = (key) => (Number.isFinite(Number(cpu[key])) ? Number(cpu[key]) : null);
  const result = {
    localTotal: pick('host_total'),
    localUser: pick('host_user'),
    localSystem: pick('host_system'),
    remoteTotal: pick('remote_total'),
    remoteUser: pick('remote_user'),
    remoteSystem: pick('remote_system'),
  };
  return Object.values(result).some((value) => value !== null) ? result : null;
}

function summarizeSeries(values) {
  if (!values.length) return { min: 0, max: 0, avg: 0, count: 0 };
  const sum = values.reduce((acc, value) => acc + value, 0);
  return { min: Math.min(...values), max: Math.max(...values), avg: sum / values.length, count: values.length };
}

/**
 * What the numbers mean, for someone deciding whether the link is good. Each
 * finding names the measurement behind it; none asserts a cause it cannot see
 * (a dip is not "thermal throttling", which this mode does not sample).
 */
function iperfFindings(analysis) {
  const findings = [];
  const primary = analysis.primary || emptySummary();
  const stats = analysis.intervalStats || summarizeSeries([]);
  const isUdp = analysis.protocol === 'UDP';

  if (analysis.error) {
    findings.push({ level: 'error', text: analysis.error });
  }
  if (isUdp && primary.packets > 0) {
    if (primary.lostPercent > 5) {
      findings.push({ level: 'error', text: `UDP packet loss is ${formatPercent(primary.lostPercent)} (${primary.lostPackets}/${primary.packets} packets), above the 5% failure threshold.` });
    } else if (primary.lostPercent > 1) {
      findings.push({ level: 'warning', text: `UDP packet loss is ${formatPercent(primary.lostPercent)} (${primary.lostPackets}/${primary.packets} packets), above the 1% warning threshold.` });
    } else {
      findings.push({ level: 'ok', text: `UDP loss is ${formatPercent(primary.lostPercent)}, within the 1% threshold.` });
    }
    if (primary.jitterMs > 30) {
      findings.push({ level: 'warning', text: `Jitter is ${formatMs(primary.jitterMs)}, above the 30 ms threshold.` });
    }
  }
  if (!isUdp && primary.retransmits > 0) {
    findings.push({ level: 'warning', text: `TCP retransmits observed: ${primary.retransmits}. Check congestion, errors, window sizing, or path quality.` });
  }
  // A dip needs a baseline to be a trend; one or two intervals are noise.
  if (stats.count >= 3 && stats.avg > 0 && stats.min > 0 && stats.min < stats.avg * 0.7) {
    findings.push({ level: 'warning', text: `Throughput dipped to ${formatBits(stats.min)} (${formatPercent((stats.min / stats.avg) * 100)} of the ${formatBits(stats.avg)} average). Inspect the per-interval chart for when it happened.` });
  }
  const sent = analysis.directions?.clientToServer;
  const received = analysis.directions?.serverToClient;
  if (analysis.bidirectional && sent && received && sent.bitsPerSecond > 0 && received.bitsPerSecond > 0) {
    const ratio = Math.min(sent.bitsPerSecond, received.bitsPerSecond) / Math.max(sent.bitsPerSecond, received.bitsPerSecond);
    findings.push({
      level: ratio < 0.5 ? 'warning' : 'ok',
      text: `Bidirectional asymmetry: client → server ${formatBits(sent.bitsPerSecond)}, server → client ${formatBits(received.bitsPerSecond)} (${formatPercent(ratio * 100)} of the faster direction).`,
    });
  }
  const cpu = analysis.cpu;
  if (cpu && cpu.localTotal !== null && cpu.localTotal >= 85) {
    findings.push({ level: 'warning', text: `The local iperf3 process used ${formatPercent(cpu.localTotal)} CPU. At this level the tool itself may be the bottleneck; retest with fewer parallel streams.` });
  }
  if (!findings.length) {
    findings.push({ level: 'ok', text: 'No loss, retransmit or stability anomaly found in the iperf3 summary.' });
  }
  return findings;
}

// ── Markdown report ──────────────────────────────────────────────────

/**
 * The report is a record of the measurement, not just the number: the command
 * that produced it, the data path, both flows, every interval, and where the
 * JSON came from. Someone reading it later — on another machine — can tell what
 * was measured and which way the bytes went.
 */
function buildIperfReport({ analysis, raw, metadata = {} }) {
  const lines = [];
  const title = String(metadata.title || raw?.start?.test_start?.title || 'iperf3 Report').trim() || 'iperf3 Report';
  const dataPath = metadata.path && typeof metadata.path === 'object' ? metadata.path : null;
  lines.push(`# ${title}`);
  lines.push('');
  lines.push(`Generated: ${new Date().toISOString()}`);
  if (analysis.timestamp?.time) lines.push(`Test time: ${analysis.timestamp.time}`);
  if (analysis.version) lines.push(`iperf3: ${analysis.version}`);
  lines.push('');

  if (dataPath) {
    lines.push('## Data path');
    lines.push('');
    if (dataPath.localLabel || dataPath.localAddress) lines.push(`- Local endpoint: ${endpointText(dataPath.localLabel, dataPath.localAddress, analysis.role === 'server' ? 'server' : 'client')}`);
    lines.push(`- Link: ${dataPath.link || 'not described'}`);
    if (dataPath.remoteLabel || dataPath.remoteAddress) lines.push(`- Remote endpoint: ${endpointText(dataPath.remoteLabel, dataPath.remoteAddress, analysis.role === 'server' ? 'client' : 'server')}`);
    if (dataPath.directionText) lines.push(`- Measured direction: ${dataPath.directionText}`);
    lines.push('');
  }

  lines.push('## Summary');
  lines.push('');
  lines.push(`- Protocol: ${analysis.protocol || 'Unknown'}`);
  if (analysis.remoteHost) lines.push(`- Remote: ${analysis.remoteHost}${analysis.port ? `:${analysis.port}` : ''}`);
  lines.push(`- iperf3 role: ${analysis.role === 'server' ? 'this machine was the server' : 'this machine was the client'}`);
  lines.push(`- Direction: ${directionSentence(analysis)}`);
  lines.push(`- Parallel streams: ${analysis.parallel}`);
  lines.push(`- Duration: ${formatSeconds(analysis.durationSeconds || analysis.primary.seconds)}`);
  lines.push(`- Transfer: ${formatBytes(analysis.primary.bytes)}`);
  lines.push(`- Bitrate: ${formatBits(analysis.primary.bitsPerSecond)}`);
  const forward = analysis.directions?.clientToServer;
  const backward = analysis.directions?.serverToClient;
  if (forward && !forward.combined) lines.push(`- Client → server: ${formatBits(forward.bitsPerSecond)} (${formatBytes(forward.bytes)})`);
  if (backward) lines.push(`- Server → client: ${formatBits(backward.bitsPerSecond)} (${formatBytes(backward.bytes)})`);
  if (forward?.combined) lines.push('- Both directions: combined aggregate; iperf3 did not report a split.');
  if (analysis.primary.retransmits) lines.push(`- Retransmits: ${analysis.primary.retransmits}`);
  if (analysis.primary.packets) lines.push(`- Packets: ${analysis.primary.packets}, lost ${analysis.primary.lostPackets} (${formatPercent(analysis.primary.lostPercent)})`);
  if (analysis.primary.jitterMs) lines.push(`- Jitter: ${formatMs(analysis.primary.jitterMs)}`);
  if (analysis.intervalStats.count) {
    lines.push(`- Interval throughput: min ${formatBits(analysis.intervalStats.min)}, avg ${formatBits(analysis.intervalStats.avg)}, max ${formatBits(analysis.intervalStats.max)}`);
  }
  if (analysis.cpu) {
    const cpuBits = [];
    if (analysis.cpu.localTotal !== null) cpuBits.push(`local ${analysis.cpu.localTotal}%`);
    if (analysis.cpu.remoteTotal !== null) cpuBits.push(`remote ${analysis.cpu.remoteTotal}%`);
    if (cpuBits.length) lines.push(`- iperf3 CPU: ${cpuBits.join(', ')}`);
  }
  lines.push('');

  lines.push('## Findings');
  lines.push('');
  (analysis.findings || []).forEach((finding) => {
    const label = finding.level && finding.level !== 'ok' ? ` (${finding.level})` : '';
    lines.push(`- ${finding.text || finding}${label}`);
  });
  lines.push('');

  if (metadata.command) {
    lines.push('## Command');
    lines.push('');
    lines.push('```');
    lines.push(String(metadata.command));
    lines.push('```');
    lines.push('');
  }

  if (analysis.intervals.length) {
    lines.push('## Per-interval Throughput');
    lines.push('');
    lines.push('| Interval | Transfer | Bitrate | Retrans | Loss | Jitter |');
    lines.push('| --- | ---: | ---: | ---: | ---: | ---: |');
    analysis.intervals.slice(0, 120).forEach((item) => {
      lines.push(`| ${formatSeconds(item.start)}-${formatSeconds(item.end)} | ${formatBytes(item.bytes)} | ${formatBits(item.bitsPerSecond)} | ${item.retransmits || 0} | ${item.packets ? `${item.lostPackets}/${item.packets} (${formatPercent(item.lostPercent)})` : '—'} | ${item.jitterMs ? formatMs(item.jitterMs) : '—'} |`);
    });
    if (analysis.intervals.length > 120) lines.push(`\n_Only first 120 intervals shown (${analysis.intervals.length} total)._`);
    lines.push('');
  }
  if (analysis.serverOutputText) {
    lines.push('## Server Output');
    lines.push('');
    lines.push('```');
    lines.push(analysis.serverOutputText.trim());
    lines.push('```');
    lines.push('');
  }
  if (analysis.error) {
    lines.push('## iperf Error');
    lines.push('');
    lines.push(analysis.error);
    lines.push('');
  }
  return `${lines.join('\n')}\n`;
}

function directionSentence(analysis) {
  if (analysis.bidirectional) return 'Bidirectional (client ↔ server)';
  if (analysis.reverse) return 'Reverse (server → client)';
  return 'Forward (client → server)';
}

function endpointText(label, address, role) {
  const parts = [];
  if (label) parts.push(label);
  if (address) parts.push(address);
  parts.push(role === 'server' ? 'iperf3 server' : 'iperf3 client');
  return parts.join(' · ');
}

function writeIperfReport(report, body, userDataPath) {
  const outputPath = body.outputPath
    ? path.resolve(String(body.outputPath))
    : path.join(resolveIperfExportDir(userDataPath, body.outputDir), `iperf3-report-${formatFileTimestamp(new Date())}.md`);
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, report, 'utf8');
  return { outputPath, bytes: Buffer.byteLength(report) };
}

function resolveIperfExportDir(userDataPath, outputDir) {
  const text = String(outputDir || '').trim();
  return text ? path.resolve(text) : path.join(userDataPath, 'exports');
}

// ── formatting ───────────────────────────────────────────────────────

function formatBits(value) {
  const number = Number(value) || 0;
  const units = ['bps', 'Kbps', 'Mbps', 'Gbps', 'Tbps'];
  let scaled = number;
  let unit = 0;
  while (Math.abs(scaled) >= 1000 && unit < units.length - 1) { scaled /= 1000; unit += 1; }
  return `${scaled.toFixed(scaled >= 100 ? 0 : scaled >= 10 ? 1 : 2)} ${units[unit]}`;
}

function formatBytes(value) {
  const number = Number(value) || 0;
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let scaled = number;
  let unit = 0;
  while (Math.abs(scaled) >= 1024 && unit < units.length - 1) { scaled /= 1024; unit += 1; }
  return `${scaled.toFixed(scaled >= 100 ? 0 : scaled >= 10 ? 1 : 2)} ${units[unit]}`;
}

function formatPercent(value) {
  const number = Number(value) || 0;
  return `${number.toFixed(number >= 10 ? 1 : 2)}%`;
}

function formatSeconds(value) {
  const number = Number(value) || 0;
  return `${number.toFixed(number >= 10 ? 1 : 2)}s`;
}

function formatMs(value) {
  const number = Number(value) || 0;
  return `${number.toFixed(number >= 10 ? 1 : 2)} ms`;
}

function formatFileTimestamp(date) {
  const d = date instanceof Date ? date : new Date();
  const pad = (value) => String(value).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

module.exports = {
  IPERF_DOWNLOAD_URL,
  iperfArgs,
  iperfTimeoutMs,
  iperfStreamTimeoutMs,
  buildCommandText,
  iperfCapabilitiesFromHelp,
  iperfVersionInfo,
  iperfInstallPlan,
  iperfPeerCommand,
  analyzeIperfJson,
  parseIperf3TextOutput,
  parseIperfTextRow,
  createJsonStreamAssembler,
  normalizeIperfInterval,
  intervalSeries,
  buildSeries,
  buildIperfReport,
  writeIperfReport,
  formatBits,
  formatBytes,
  formatPercent,
  formatSeconds,
  formatMs,
  formatFileTimestamp,
};
