/**
 * iperf-model: argv, both output parsers, flow labelling, and the report.
 *
 * The rules these tests defend are the ones a measurement tool cannot get
 * wrong: a flag the binary does not have, a direction named backwards, a UDP
 * loss number attributed to the side that cannot see it, or a text table parsed
 * into a document that disagrees with the JSON path.
 */

const assert = require('assert/strict');
const test = require('node:test');

const {
  iperfArgs,
  iperfCapabilitiesFromHelp,
  iperfVersionInfo,
  iperfInstallPlan,
  iperfPeerCommand,
  analyzeIperfJson,
  parseIperf3TextOutput,
  createJsonStreamAssembler,
  buildIperfReport,
  formatBits,
} = require('../iperf-model.js');

// A forward TCP test's JSON, trimmed to the blocks iperf3 guarantees.
function forwardJson(overrides = {}) {
  return {
    start: {
      version: 'iperf 3.17.1',
      timestamp: { time: 'Tue, 01 Dec 2026 10:00:00 GMT' },
      test_start: {
        protocol: 'TCP',
        remote_host: '192.168.8.1',
        server_port: 5201,
        duration: 5,
        num_streams: 1,
      },
    },
    intervals: [
      { sum: { start: 0, end: 1, seconds: 1, bytes: 11_500_000, bits_per_second: 92_000_000, retransmits: 0 } },
      { sum: { start: 1, end: 2, seconds: 1, bytes: 11_400_000, bits_per_second: 91_200_000, retransmits: 1 } },
      { sum: { start: 2, end: 3, seconds: 1, bytes: 11_600_000, bits_per_second: 92_800_000, retransmits: 0 } },
    ],
    end: {
      sum_received: { seconds: 3, bytes: 34_500_000, bits_per_second: 92_000_000, receiver: true },
      sum_sent: { seconds: 3, bytes: 34_600_000, bits_per_second: 92_266_666, retransmits: 1, sender: true },
    },
    ...overrides,
  };
}

// ── argv ─────────────────────────────────────────────────────────────

test('argv builds the documented client command and leaves out what was not asked for', () => {
  assert.deepEqual(
    iperfArgs({ host: '192.168.8.1', port: 5201, duration: 10, interval: 1 }),
    ['-c', '192.168.8.1', '-J', '-p', '5201', '-i', '1', '-t', '10']
  );
});

test('bidir drops -R: iperf3 rejects the pair, and --bidir already implies both ways', () => {
  const args = iperfArgs({ host: '10.0.0.2', reverse: true, bidir: true });
  assert.ok(args.includes('--bidir'));
  assert.ok(!args.includes('-R'));
});

test('jsonStream replaces -J rather than being added beside it', () => {
  const args = iperfArgs({ host: '10.0.0.2', jsonStream: true });
  assert.ok(args.includes('--json-stream'));
  assert.ok(!args.includes('-J'));
});

test('argv rejects values that would become an unintended flag or a shell word', () => {
  assert.throws(() => iperfArgs({ host: '10.0.0.2', bitrate: '10M;rm' }), /-b must be/);
  assert.throws(() => iperfArgs({ host: '10.0.0.2', duration: -1 }), /-t must be a number/);
  assert.throws(() => iperfArgs({ host: '10.0.0.2', title: 'bad\u0000title' }), /-T contains/);
  assert.throws(() => iperfArgs({}), /host is required/);
});

test('server mode waits for one client and passes no client-only flags', () => {
  const args = iperfArgs({ mode: 'server', port: 5201, interval: 1, duration: 10, parallel: 4, reverse: true });
  assert.deepEqual(args, ['-s', '-1', '-J', '-p', '5201', '-i', '1']);
});

// ── version / capabilities ───────────────────────────────────────────

test('capabilities are read from --help, so a claimed flag is one the binary printed', () => {
  const caps = iperfCapabilitiesFromHelp([
    '  -J, --json               output in JSON format',
    '  --json-stream            output in streaming JSON format',
    '  --forceflush             force flushing output at every interval',
    '  --bidir                  bidirectional mode',
  ].join('\n'));
  assert.equal(caps.json, true);
  assert.equal(caps.jsonStream, true);
  assert.equal(caps.forceflush, true);
  assert.equal(caps.bidir, true);
  // Not in this help text, so it must not be claimed.
  assert.equal(caps.getServerOutput, false);
});

test('version parsing marks pre-3.7 as not recommended instead of refusing it', () => {
  assert.deepEqual(iperfVersionInfo('iperf 3.6').recommended, false);
  assert.deepEqual(iperfVersionInfo('iperf 3.7').recommended, true);
  assert.deepEqual(iperfVersionInfo('iperf 3.17.1').recommended, true);
  assert.equal(iperfVersionInfo('not a version').text, 'not a version');
});

// ── install guidance ─────────────────────────────────────────────────

test('the install plan offers only package managers that exist on the machine', () => {
  const plan = iperfInstallPlan({
    platform: 'linux',
    hasCommand: (name) => name === 'apt-get',
  });
  assert.equal(plan.commands.length, 1);
  assert.match(plan.commands[0].command, /apt .*iperf3/);
  assert.match(plan.note, /does not install software/);
  assert.ok(plan.downloadUrl.includes('iperf.fr'));
});

test('a host with no package manager still gets an actionable install note', () => {
  const plan = iperfInstallPlan({ platform: 'linux', hasCommand: () => false });
  assert.equal(plan.commands.length, 1);
  assert.equal(plan.commands[0].command, '');
  assert.ok(plan.commands[0].note.includes('iperf.fr'));
});

test('the Windows plan warns about the firewall prompt that blocks the peer', () => {
  const plan = iperfInstallPlan({ platform: 'win32', hasCommand: (name) => name === 'winget' });
  assert.match(plan.commands[0].command, /winget install/);
  assert.match(plan.firewallNote, /Firewall/);
});

test('the peer command names the other end, not this one', () => {
  // Client: the peer is the server and needs -s.
  assert.equal(iperfPeerCommand({ mode: 'client', port: 5201 }), 'iperf3 -s -p 5201');
  // Server: the peer is the client and must be told which address to dial.
  const server = iperfPeerCommand(
    { mode: 'server', port: 5201, duration: 30, protocol: 'udp', bitrate: '50M', direction: 'reverse' },
    { localAddress: '192.168.8.20' }
  );
  assert.equal(server, 'iperf3 -c 192.168.8.20 -p 5201 -t 30 -u -b 50M -R');
});

// ── analysis: both directions, named by flow ─────────────────────────

test('a forward client run reports client → server and takes goodput from the receiver', () => {
  const analysis = analyzeIperfJson(forwardJson(), { role: 'client' });
  assert.equal(analysis.primary.direction, 'clientToServer');
  assert.ok(analysis.directions.clientToServer);
  assert.equal(analysis.directions.serverToClient, undefined);
  // sum_received (34.5 MB, 92 Mbps) wins over sum_sent: it is goodput.
  assert.equal(analysis.primary.bitsPerSecond, 92_000_000);
  assert.equal(analysis.primary.bytes, 34_500_000);
  assert.equal(analysis.intervalStats.count, 3);
});

test('a reverse run reports server → client without renaming the measured flow', () => {
  const doc = forwardJson({
    start: {
      test_start: { protocol: 'TCP', remote_host: '192.168.8.1', duration: 5, reverse: 1 },
    },
  });
  const analysis = analyzeIperfJson(doc, { role: 'client' });
  assert.equal(analysis.primary.direction, 'serverToClient');
  assert.ok(analysis.directions.serverToClient);
  assert.equal(analysis.reverse, true);
  assert.match(buildIperfReport({ analysis, raw: doc }), /Reverse \(server → client\)/);
});

test('a bidirectional run keeps both flows separate and labels each', () => {
  const doc = forwardJson({
    start: { test_start: { protocol: 'TCP', duration: 5, bidir: 1 } },
    end: {
      sum_bidir_forward: { seconds: 5, bytes: 50_000_000, bits_per_second: 80_000_000, sender: true },
      sum_bidir_reverse: { seconds: 5, bytes: 25_000_000, bits_per_second: 40_000_000, receiver: true },
    },
  });
  const analysis = analyzeIperfJson(doc, { role: 'client' });
  assert.equal(analysis.directions.clientToServer.bitsPerSecond, 80_000_000);
  assert.equal(analysis.directions.serverToClient.bitsPerSecond, 40_000_000);
  // The headline is the aggregate, labelled as such, so it cannot be mistaken
  // for a one-way number.
  assert.equal(analysis.primary.bitsPerSecond, 120_000_000);
  assert.equal(analysis.primary.direction, 'bidirectional');
  assert.ok(analysis.findings.some((finding) => /asymmetry/i.test(finding.text)));
});

// ── UDP ──────────────────────────────────────────────────────────────

test('UDP loss and jitter are reported when the run carried packets', () => {
  const doc = forwardJson({
    start: { test_start: { protocol: 'UDP', remote_host: '192.168.8.1', duration: 5 } },
    end: {
      sum: { seconds: 5, bytes: 6_000_000, bits_per_second: 9_600_000, jitter_ms: 1.8, lost_packets: 120, packets: 2000, lost_percent: 6 },
    },
  });
  const analysis = analyzeIperfJson(doc, { role: 'client' });
  assert.equal(analysis.protocol, 'UDP');
  assert.equal(analysis.primary.lostPercent, 6);
  assert.ok(analysis.findings.some((finding) => finding.level === 'error' && /5%/i.test(finding.text)));
  assert.match(buildIperfReport({ analysis, raw: doc }), /Jitter: 1\.80 ms/);
});

// ── text output ──────────────────────────────────────────────────────

const FORWARD_TEXT = [
  'Connecting to host 192.168.8.1, port 5201',
  '[  5] local 192.168.8.20 port 53012 connected to 192.168.8.1 port 5201',
  '[ ID] Interval           Transfer     Bitrate         Retr  Cwnd',
  '[  5]   0.00-1.00   sec  11.2 MBytes  93.8 Mbits/sec    0    137 KBytes',
  '[  5]   1.00-2.00   sec  11.1 MBytes  93.4 Mbits/sec    1    131 KBytes',
  '[  5]   2.00-3.00   sec  11.3 MBytes  94.5 Mbits/sec    0    142 KBytes',
  '- - - - - - - - - - - - - - - - - - - - - - - - -',
  '[ ID] Interval           Transfer     Bitrate         Retr',
  '[  5]   0.00-3.00   sec  33.6 MBytes  93.6 Mbits/sec    1             sender',
  '[  5]   0.00-3.00   sec  33.4 MBytes  93.2 Mbits/sec                  receiver',
].join('\n');

test('the text table parses into the same document shape and the same numbers', () => {
  const parsed = parseIperf3TextOutput(FORWARD_TEXT, { direction: 'forward' });
  assert.ok(parsed.document);
  assert.equal(parsed.remoteHost, '192.168.8.1');
  const analysis = analyzeIperfJson(parsed.document, { role: 'client' });
  assert.equal(analysis.primary.direction, 'clientToServer');
  // 93.2 Mbits/sec is the receiver row — the goodput, not the sender's count.
  assert.equal(analysis.primary.bitsPerSecond, 93_200_000);
  assert.equal(analysis.intervalStats.count, 3);
  assert.deepEqual(
    analysis.series.map((point) => point.clientToServer),
    [93_800_000, 93_400_000, 94_500_000]
  );
});

test('the same text in reverse mode is the server → client flow', () => {
  const parsed = parseIperf3TextOutput(FORWARD_TEXT, { direction: 'reverse' });
  const analysis = analyzeIperfJson(parsed.document, { role: 'client' });
  assert.equal(analysis.primary.direction, 'serverToClient');
  assert.equal(analysis.series[0].serverToClient, 93_800_000);
  assert.equal(analysis.series[0].clientToServer, 0);
});

test('a per-stream table is summed through its SUM rows, not once per stream', () => {
  const text = [
    '[ ID] Interval           Transfer     Bitrate         Retr',
    '[  5]   0.00-1.00   sec  5.00 MBytes  41.9 Mbits/sec    0',
    '[  7]   0.00-1.00   sec  5.00 MBytes  41.9 Mbits/sec    0',
    '[SUM]   0.00-1.00   sec  10.0 MBytes  83.9 Mbits/sec    0',
    '[  5]   1.00-2.00   sec  5.00 MBytes  41.9 Mbits/sec    0',
    '[  7]   1.00-2.00   sec  5.00 MBytes  41.9 Mbits/sec    0',
    '[SUM]   1.00-2.00   sec  10.0 MBytes  83.9 Mbits/sec    0',
    '- - - - - - - - - - - - - - - - - - - - - - - - -',
    '[SUM]   0.00-2.00   sec  20.0 MBytes  83.9 Mbits/sec    0             sender',
    '[SUM]   0.00-2.00   sec  20.0 MBytes  83.9 Mbits/sec                  receiver',
  ].join('\n');
  const parsed = parseIperf3TextOutput(text, { direction: 'forward' });
  assert.equal(parsed.streamCount, 2);
  const analysis = analyzeIperfJson(parsed.document, { role: 'client' });
  assert.equal(analysis.intervalStats.count, 2);
  assert.deepEqual(analysis.series.map((point) => point.clientToServer), [83_900_000, 83_900_000]);
});

test('a bidir text table splits [TX] and [RX] into the two flows', () => {
  const text = [
    '[ ID][Role] Interval           Transfer     Bitrate         Retr',
    '[  5][TX-C]   0.00-1.00   sec  10.0 MBytes  83.9 Mbits/sec    0',
    '[  7][RX-C]   0.00-1.00   sec  5.00 MBytes  41.9 Mbits/sec',
    '- - - - - - - - - - - - - - - - - - - - - - - - -',
    '[  5][TX-C]   0.00-1.00   sec  10.0 MBytes  83.9 Mbits/sec    0             sender',
    '[  7][RX-C]   0.00-1.00   sec  5.00 MBytes  41.9 Mbits/sec                  receiver',
  ].join('\n');
  const parsed = parseIperf3TextOutput(text, { direction: 'bidir' });
  const analysis = analyzeIperfJson(parsed.document, { role: 'client' });
  assert.equal(analysis.directions.clientToServer.bitsPerSecond, 83_900_000);
  assert.equal(analysis.directions.serverToClient.bitsPerSecond, 41_900_000);
});

test('a run that printed no interval at all yields no document rather than a zero-bitrate one', () => {
  const parsed = parseIperf3TextOutput('iperf3: error - unable to connect to server: Connection refused\n', {});
  assert.equal(parsed.document, null);
});

// ── json-stream assembler ────────────────────────────────────────────

test('the stream assembler stitches events into the -J document the analyzer reads', () => {
  const assembler = createJsonStreamAssembler();
  assembler.push('start', { data: { test_start: { protocol: 'TCP', remote_host: '192.168.8.1' } } });
  assembler.push('interval', { data: { sum: { start: 0, end: 1, seconds: 1, bytes: 1_000_000, bits_per_second: 8_000_000 } } });
  assembler.push('interval', { data: { sum: { start: 1, end: 2, seconds: 1, bytes: 1_000_000, bits_per_second: 8_000_000 } } });
  assembler.push('end', { data: { sum_received: { seconds: 2, bytes: 2_000_000, bits_per_second: 8_000_000, receiver: true } } });
  const analysis = analyzeIperfJson(assembler.document(), { role: 'client' });
  assert.equal(analysis.primary.bitsPerSecond, 8_000_000);
  assert.equal(analysis.primary.direction, 'clientToServer');
  assert.equal(analysis.intervalStats.count, 2);
});

// ── report ───────────────────────────────────────────────────────────

test('the report records the data path, the command and both flows', () => {
  const doc = forwardJson();
  const analysis = analyzeIperfJson(doc, { role: 'client' });
  const report = buildIperfReport({
    analysis,
    raw: doc,
    metadata: {
      title: 'wifi-dl',
      command: 'iperf3 -c 192.168.8.1 -J -p 5201',
      path: {
        localLabel: 'This machine',
        localAddress: '192.168.8.20',
        remoteLabel: 'module eth0',
        remoteAddress: '192.168.8.1',
        link: 'PC ─eth→ module ─WiFi→ phone',
        directionText: 'This machine → peer: this machine (client) sends, the peer (server) receives.',
      },
    },
  });
  assert.match(report, /^# wifi-dl/);
  assert.match(report, /## Data path/);
  assert.match(report, /PC ─eth→ module ─WiFi→ phone/);
  assert.match(report, /Client → server: 92\.0 Mbps/);
  assert.match(report, /iperf3 -c 192\.168\.8\.1 -J -p 5201/);
  assert.match(report, /## Per-interval Throughput/);
  assert.equal(formatBits(92_000_000), '92.0 Mbps');
});
