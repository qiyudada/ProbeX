const assert = require('assert/strict');
const test = require('node:test');

const { bootRenderer } = require('./helpers/boot-renderer.js');

// A module that is on the bus but exposes no tty (network-only USB composition,
// or no driver bound) used to be invisible in both the session picker and the
// USB page's device list. These tests pin that it is shown, with its reason,
// and that every interface's tty is attributed to the module that owns it.

const DEVICES = [
  {
    id: '3-4.1', label: 'EC200A-CNAA', usb_path: '3-4.1', vid_pid: '2c7c:6005', status: 'serial',
    tty: ['ttyUSB1'],
    interfaces: [
      { id: '3-4.1:1.0', number: 0, driver: 'rndis_host', net: ['enx1e07'], role_label: '数据通道', role_confidence: 'high' },
      { id: '3-4.1:1.2', number: 2, driver: 'option', tty: ['ttyUSB1'], role_label: '诊断口（DM）', role_confidence: 'high' },
    ],
  },
  {
    id: '3-4.2', label: 'RG620UA-EU', usb_path: '3-4.2', vid_pid: '2c7c:0900', status: 'no-serial',
    net: ['enx5ae7'], hint: '当前 USB 组合只暴露网络接口 cdc_ncm',
    interfaces: [{ id: '3-4.2:1.0', number: 0, driver: 'cdc_ncm', net: ['enx5ae7'] }],
  },
  { id: '3-1', label: 'Mouse', usb_path: '3-1', status: 'other', interfaces: [] },
];

function boot() {
  const probe = bootRenderer();
  probe.sandbox.__devices = DEVICES;
  probe.read('usbTreeState()');
  probe.read('els.usbTreeList = { innerHTML: "", setAttribute() {}, classList: { toggle() {} } }');
  return probe;
}

test('the device view groups ports under their module and explains a port-less one', () => {
  const probe = boot();
  try {
    probe.read('state.usbTree = { hosts: [], devices: __devices }');
    probe.read('renderUsbDevices(state.usbTree)');
    const html = probe.read('els.usbTreeList.innerHTML');

    // ttyUSB1 sits inside the EC200A card, not in the RG620UA one before it.
    const ec200 = html.slice(html.indexOf('data-usb-node="3-4.1"'));
    assert.match(ec200, /data-usb-open="ttyUSB1"/);
    assert.doesNotMatch(html.slice(0, html.indexOf('data-usb-node="3-4.1"')), /ttyUSB1/);
    assert.match(html, /RG620UA-EU/);
    assert.match(html, /当前 USB 组合只暴露网络接口 cdc_ncm/);
    assert.match(html, /enx5ae7/);
    // The port-less module is listed before the serial ones, and unrelated
    // devices stay collapsed until asked for.
    assert.ok(html.indexOf('RG620UA-EU') < html.indexOf('EC200A-CNAA'));
    assert.doesNotMatch(html, /data-usb-node="3-1"/);

    probe.read('state.usbTreeFilterText = "ttyusb1"; renderUsbDevices(state.usbTree)');
    const filtered = probe.read('els.usbTreeList.innerHTML');
    assert.match(filtered, /EC200A-CNAA/);
    assert.doesNotMatch(filtered, /RG620UA-EU/);
    assert.deepEqual(probe.failures, []);
  } finally {
    probe.cleanup();
  }
});

test('the new-session picker lists attached modules that have no serial port', () => {
  const probe = boot();
  try {
    probe.sandbox.__portless = DEVICES.filter((entry) => entry.status === 'no-serial');
    probe.read('nsModal.portList = { innerHTML: "", children: [], appendChild(c) { this.children.push(c); } }');
    probe.read('nsModal.ports = []; nsModal.groups = []; nsModal.devicesWithoutPorts = __portless');
    // Only this call gets plain-object elements; the boot path keeps its stubs.
    probe.read(`(() => {
      const original = document.createElement;
      document.createElement = () => ({ className: '', innerHTML: '', setAttribute() {}, addEventListener() {} });
      try { renderModalPorts(); } finally { document.createElement = original; }
    })()`);

    assert.match(probe.read('nsModal.portList.innerHTML'), /No serial ports detected/);
    const rendered = probe.read('nsModal.portList.children.map((c) => c.className + " " + c.innerHTML).join("\\n")');
    assert.match(rendered, /RG620UA-EU/);
    assert.match(rendered, /ns-port-item-portless/);
    assert.match(rendered, /cdc_ncm/);
  } finally {
    probe.cleanup();
  }
});

test('a hot-plug rescans the port list only when the usb signature moves', async () => {
  const probe = bootRenderer();
  try {
    // Boot starts the watcher with its own first poll; let that settle before
    // the fakes go in, so it cannot consume them.
    await new Promise((resolve) => setTimeout(resolve, 300));
    const signatures = ['a', 'a', 'b'];
    let rescans = 0;
    probe.sandbox.setTimeout = (fn) => { fn(); return 0; };
    probe.sandbox.requestJson = async (url) => (url === '/api/usb/signature'
      ? { supported: true, signature: signatures.shift() }
      : {});
    probe.sandbox.refreshPorts = async () => { rescans += 1; };
    probe.read('usbHotplugBusy = false; usbHotplugSignatureSeen = null');

    await probe.call('pollUsbHotplug');
    await probe.call('pollUsbHotplug');
    assert.equal(rescans, 0, 'the first answer is the baseline, an unchanged one is ignored');
    await probe.call('pollUsbHotplug');
    assert.equal(rescans, 1);
  } finally {
    probe.cleanup();
  }
});

test('the home port count follows serial ports added and removed while visible', async () => {
  const probe = bootRenderer();
  try {
    await new Promise((resolve) => setTimeout(resolve, 300));
    let listed = [{ device: 'COM1', displayName: 'COM1' }];
    probe.sandbox.fetchPortPayload = async () => ({ ports: listed });
    probe.read(`
      els.homePortsStatus = { textContent: '' };
      els.homePortsDot = { classList: { on: false, toggle(name, value) { this.on = value; } } };
      state.activeTab = 'home';
      homePortsPresenceSeen = null;
      homePortsPollBusy = false;
    `);

    await probe.call('pollHomePorts');
    assert.equal(probe.read('els.homePortsStatus.textContent'), '1 port detected');
    assert.equal(probe.read('els.homePortsDot.classList.on'), true);

    listed = [
      { device: 'COM1', displayName: 'COM1' },
      { device: 'COM7', displayName: 'COM7' },
    ];
    await probe.call('pollHomePorts');
    assert.equal(probe.read('els.homePortsStatus.textContent'), '2 ports detected');

    listed = [];
    await probe.call('pollHomePorts');
    assert.equal(probe.read('els.homePortsStatus.textContent'), '0 ports detected');
    assert.equal(probe.read('els.homePortsDot.classList.on'), false);
  } finally {
    probe.cleanup();
  }
});

test('the topology lifts hub ports onto the hub, merges a port into its device, and tags interfaces by role', () => {
  const probe = boot();
  try {
    probe.sandbox.__hosts = [{
      id: 'host:usb3', kind: 'host', label: 'usb3', children: [{
        id: 'usb3', kind: 'hub', label: 'root hub', children: [{
          id: '3-0:1.0', kind: 'interface', label: '接口 0', roles: [{ kind: 'hub' }], children: [
            { id: 'usb3-port1', kind: 'port', label: '端口 1', port_number: 1, children: [] },
            { id: 'usb3-port2', kind: 'port', label: '端口 2', port_number: 2, children: [{
              id: '3-2', kind: 'device', label: 'EC200A', children: [
                { id: '3-2:1.0', kind: 'interface', label: 'If0', net: ['enx1'], roles: [{ kind: 'data', label: '数据通道', confidence: 'high' }] },
                { id: '3-2:1.3', kind: 'interface', label: 'If3', tty: ['ttyUSB1'], roles: [{ kind: 'at', label: 'AT 命令口', confidence: 'high' }] },
                { id: '3-2:1.4', kind: 'interface', label: 'If4', tty: ['ttyUSB2'], roles: [{ kind: 'modem', label: '拨号口', confidence: 'high' }] },
              ],
            }] },
          ],
        }],
      }],
    }];
    probe.read('els.usbTreeLegend = { innerHTML: "", classList: { toggle() {} } }');
    probe.read('state.usbTreeView = "topology"; state.usbTreeFilterText = ""');
    probe.read('state.usbTree = { hosts: __hosts }; state.usbTreeExpanded = new Set(["host:usb3", "usb3", "3-2"])');
    probe.read('renderUsbTree()');
    const html = probe.read('els.usbTreeList.innerHTML');

    // The hub's interface and the occupied port are not rows of their own; the
    // device row carries the port number instead, and the empty port is hidden.
    assert.doesNotMatch(html, /data-usb-node="3-0:1.0"/);
    assert.doesNotMatch(html, /data-usb-node="usb3-port2"/);
    assert.doesNotMatch(html, /data-usb-node="usb3-port1"/);
    assert.match(html, /usb-port-chip[^>]*>P2</);
    assert.match(html, /data-usb-node="3-2"[^]*usb-ico is-module/);
    assert.match(html, /data-usb-node="3-2:1.0"[^]*usb-ico is-net[^]*enx1/);
    assert.match(html, /data-usb-node="3-2:1.3"[^]*usb-ico is-at[^]*data-usb-open="ttyUSB1"/);
    assert.match(html, /data-usb-node="3-2:1.4"[^]*usb-ico is-modem/);
    assert.match(probe.read('els.usbTreeLegend.innerHTML'), /AT 命令[^]*Modem 拨号[^]*网卡/);

    probe.read('state.usbTreeShowEmptyPorts = true; renderUsbTree()');
    assert.match(probe.read('els.usbTreeList.innerHTML'), /data-usb-node="usb3-port1"[^>]*is-dim|is-dim[^>]*data-usb-node="usb3-port1"/);
    assert.deepEqual(probe.failures, []);
  } finally {
    probe.cleanup();
  }
});

test('a composite device\'s detail lists its interfaces, and the split width is clamped', () => {
  const probe = boot();
  try {
    probe.read('state.usbTree = { hosts: [], devices: __devices, detail_level: "full" }');
    probe.read('els.usbTreeDetailBody = { innerHTML: "" }');
    probe.read('renderUsbNodeDetail({ id: "3-4.2", kind: "device", label: "RG620UA-EU" })');
    const html = probe.read('els.usbTreeDetailBody.innerHTML');
    assert.match(html, /接口 <span class="usb-field-note">1<\/span>/);
    assert.match(html, /data-usb-node="3-4.2:1.0"[^]*If 0[^]*enx5ae7[^]*driver=cdc_ncm/);

    // The list never squeezes the detail pane below its minimum, nor itself below its own.
    assert.equal(probe.read('clampUsbListWidth(900, 1000)'), 740);
    assert.equal(probe.read('clampUsbListWidth(50, 1000)'), 220);
    assert.equal(probe.read('clampUsbListWidth(400.4, 1000)'), 400);
    assert.deepEqual(probe.failures, []);
  } finally {
    probe.cleanup();
  }
});
