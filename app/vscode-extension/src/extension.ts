import * as vscode from 'vscode';
import * as cp from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import {
  AiPluginInfo,
  buildAiPrompt,
  buildQuickAskPrompt,
  detectAiPlugins,
  invalidateAiPluginCache,
  sendToAiPlugin,
} from './ai-export';

interface ExtensionConfig {
  projectRoot: string;
  dataDir: string;
  pythonPath: string;
  useInstalledCli: boolean;
  defaultPort: string;
  defaultBaudrate: number;
  defaultBytesize: number;
  defaultParity: string;
  defaultStopbits: number;
  defaultLineEnding: string;
  defaultXonxoff: boolean;
  defaultRtscts: boolean;
  defaultDsrdtr: boolean;
  defaultDtr: boolean | null;
  defaultRts: boolean | null;
  defaultQuickFile: string;
  defaultLogDir: string;
  trackReportDir: string;
  trackWindowSize: number;
  webviewHighlightRules: WebviewHighlightRule[];
  webviewFontFamily: string;
  webviewFontSize: number;
  webviewScrollback: number;
  webviewImeSafeMode: boolean;
  recentSerialLimit: number;
  activateVenv: boolean;
  scriptLineDelay: number;
  aiApiKey: string;
  defaultAiPlugin: string;
  appHost: string;
  appPort: number;
  appToken: string;
}

interface SerialPortInfo {
  device: string;
  description?: string;
  hwid?: string;
  manufacturer?: string;
  product?: string;
  serial_number?: string;
  vid?: string;
  pid?: string;
  location_path?: string;
  tree_group?: string;
  friendly_name?: string;
  module_model?: string;
  aliases?: string[];
  sort_key?: string;
  session_use?: string;
}

interface SerialPortGroup {
  name: string;
  ports: SerialPortInfo[];
}

interface QuickCommandEntry {
  name: string;
  command: string;
  group: string;
}

interface TerminalFontSettings {
  fontFamily: string;
  fontSize: number;
}

interface SerialSessionOptions {
  bytesize: number;
  parity: string;
  stopbits: number;
  flowControl: 'none' | 'xonxoff' | 'rtscts' | 'dsrdtr';
  dtr: boolean | null;
  rts: boolean | null;
}

interface RecentSerialPortRecord {
  port: string;
  baudrate: number;
  serialOptions: SerialSessionOptions;
  label?: string;
}

interface WebviewHighlightRule {
  text: string;
  style?: WebviewHighlightStyle;
  foreground?: string;
  background?: string;
  bold?: boolean;
  caseSensitive?: boolean;
  wholeWord?: boolean;
}

type WebviewHighlightStyle = 'danger' | 'warning' | 'success' | 'info' | 'accent' | 'muted';

interface WebviewSerialSession {
  webview: vscode.Webview;
  bridge: cp.ChildProcessWithoutNullStreams;
  port: string;
  baudrate: number;
  serialOptions: SerialSessionOptions;
  root: string;
  owner: unknown;
  reveal: () => void | Thenable<void>;
  detachBridge?: () => DetachedSerialBridge | undefined;
}

interface DetachedSerialBridge {
  bridge: cp.ChildProcessWithoutNullStreams;
  port: string;
  baudrate: number;
  serialOptions: SerialSessionOptions;
}

interface SerialModeState {
  atEchoMode: boolean;
  binaryViewMode: boolean;
  debugConsoleMode: boolean;
}

type RemoteToolKind = 'ssh' | 'telnet' | 'rdp' | 'ftp' | 'sftp';

interface RemoteToolPickItem extends vscode.QuickPickItem {
  toolKind: RemoteToolKind;
}

interface RecentRemoteSession {
  kind: RemoteToolKind;
  fields: Record<string, unknown>;
}

type RemoteFileAction = 'ls' | 'upload' | 'download' | 'delete';

interface RemoteToolRunMessage {
  type: 'runRemoteTool';
  kind: RemoteToolKind;
  fields: Record<string, unknown>;
}

interface RemoteSshShellStartMessage {
  type: 'startSshShell';
  fields: Record<string, unknown>;
}

interface RemoteTelnetShellStartMessage {
  type: 'startTelnetShell';
  fields: Record<string, unknown>;
}

interface RemoteSshShellInputMessage {
  type: 'sshShellInput';
  data: string;
}

interface RemoteToolPickFileMessage {
  type: 'pickRemoteLocalFile' | 'pickRemoteSaveFile';
  field: string;
  defaultName?: string;
}

interface InteractiveSshSession {
  child: cp.ChildProcessWithoutNullStreams;
  cleanup: () => void;
  displayCommand: string;
}

interface InteractiveTelnetSession {
  socket: net.Socket;
  displayCommand: string;
}

const LAST_BAUDRATE_KEY = 'probex.lastBaudrate';
const RECENT_QUICK_COMMANDS_KEY = 'probex.recentQuickCommands';
const RECENT_SERIAL_PORTS_KEY = 'probex.recentSerialPorts';
const RECENT_REMOTE_SESSIONS_KEY = 'probex.recentRemoteSessions';
const MAX_RECENT_REMOTE_SESSIONS = 10;
const DEFAULT_RECENT_SERIAL_LIMIT = 10;
const MIN_WEBVIEW_SCROLLBACK = 1000;
const DEFAULT_WEBVIEW_SCROLLBACK = 20000;
const MAX_WEBVIEW_SCROLLBACK = 200000;
const MIN_TRACK_WINDOW_SIZE = 1;
const MAX_TRACK_WINDOW_SIZE = 500;
const DEFAULT_TRACK_WINDOW_SIZE = 10;
const QUICK_PANEL_OPEN_KEY = 'probex.webviewQuickPanelOpen';
const QUICK_PANEL_POS_KEY = 'probex.webviewQuickPanelPos';
const SIDEBAR_VIEW_ID = 'probex.sidebarTerminal';
// `kind` markers accepted on import, in preference order. New exports write the first
// one. The second predates the rename to probeX and stays so that bundles users already
// exported keep importing -- the marker is the only part of the format that changed.
const CONFIG_BUNDLE_KINDS: readonly string[] = ['probex-config', 'ai-serial-config'];
const PORT_TREE_CACHE_TTL_MS = 30_000;
const CLI_EXEC_TIMEOUT_MS = 20_000;
const BRIDGE_STOP_TIMEOUT_MS = process.platform === 'win32' ? 5000 : 1500;
const closedBridgeProcesses = new WeakSet<cp.ChildProcess>();
const WINDOWS_BLOCKED_CLI_NAME = 'probex.exe';
const WORKSPACE_DIR_NAME = '.probeX';
const GLOBAL_WORKSPACE_DIR_NAME = '.probeX';
const COMMANDS_DIR_NAME = 'commands';
const KNOWLEDGE_DIR_NAME = 'knowledge';
const LOGS_DIR_NAME = 'logs';
const SESSIONS_DIR_NAME = 'sessions';
const BACKUPS_DIR_NAME = 'backups';
const REPORTS_DIR_NAME = 'reports';
const SKILLS_DIR_NAME = 'skills';
const DEFAULT_ERROR_CODES_FILE = 'error-codes.md';
// Generic reference material that ships with the extension instead of living in the
// workspace. Same relative layout as the workspace knowledge/ directory, so a file the
// user keeps there overrides the bundled one. Two locations because the packaged
// extension runs Python from its own bundle, while a source checkout has the package.
const BUNDLED_KNOWLEDGE_RELATIVE = path.join('python', 'src', 'data', KNOWLEDGE_DIR_NAME);
const PACKAGE_KNOWLEDGE_RELATIVE = path.join('src', 'data', KNOWLEDGE_DIR_NAME);
const DEFAULT_QUICK_COMMAND_FILE = 'quick-at.md';
const DEFAULT_QUICK_COMMAND_TEMPLATE = `# Quick AT Commands

One command per line as \`name=command\`, grouped by \`##\` headings.
Send one from the sidebar or with \`:quick NAME\`.

## Basic

- ati=ATI
- csq=AT+CSQ
- creg=AT+CREG?
- imei=AT+CGSN
- qcfg?=AT+QCFG="usbcfg"
- qcfg=AT+QCFG="usbcfg",0x2c7c,0x600C,1,1,1,1,1,1
- nat=AT+QCFG="nat",2
- nat?=AT+QCFG="nat"
- usbnet?=AT+QCFG="usbnet"
- usbnet=AT+QCFG="usbnet",3
- cpin=AT+CPIN?

## Network

- cgatt=AT+CGATT?
- cops=AT+COPS?
- cgdcont=AT+CGDCONT?
- servingcell=AT+QENG="servingcell"
- call=AT+QNETDEVCTL=1,1,1
- cfun0=AT+CFUN=0
- cfun1=AT+CFUN=1
- cgact=AT+CGACT=1,1
- cgpaddr=AT+CGPADDR=1

## Debug

- debug-asr=AT+QTEST="debug",1
- debug-unisoc=AT+QTEST="debug",4
- apdump-on=AT+QCFG="aprstlevel",0
- cpdump-on=AT+QCFG="modemrstlevel",0
- cpbase-1803=AT*CGMR
- cpbase-1903=AT+QBASELINE
- cpbase-unisoc=ATI;+CSUB;+QGMR;+EGMR=0,5;+EGMR=0,7;+EGMR=0,10;+QBASELINE
`;
let extensionContextRef: vscode.ExtensionContext | undefined;
let activeWebviewSerialSession: WebviewSerialSession | undefined;
let sidebarProviderInstance: ProbexSidebarProvider | undefined;
let portTreeCache:
  | { key: string; timestamp: number; ports: SerialPortInfo[]; groups: SerialPortGroup[] }
  | undefined;
let portTreeRefreshInFlight:
  | { key: string; promise: Promise<{ ports: SerialPortInfo[]; groups: SerialPortGroup[] }> }
  | undefined;
let activeRemoteShellStoppers: Array<() => void> = [];

function registerRemoteShellStopper(stop: () => void): void {
  activeRemoteShellStoppers.push(stop);
}

function unregisterRemoteShellStopper(stop: () => void): void {
  const index = activeRemoteShellStoppers.indexOf(stop);
  if (index >= 0) {
    activeRemoteShellStoppers.splice(index, 1);
  }
}

export function activate(context: vscode.ExtensionContext): void {
  extensionContextRef = context;
  const register = (command: string, callback: (...args: unknown[]) => unknown) => {
    context.subscriptions.push(vscode.commands.registerCommand(command, callback));
  };

  // Create the workspace directories and pick up files an older release left in the
  // project root, so the rest of the extension can assume the layout exists.
  try {
    ensureWorkspaceLayout(getConfig());
  } catch {
    // A read-only workspace surfaces a clearer error from the command that needs it.
  }

  register('probex.listPorts', async () => showCliOutput('probeX Ports', ['list', '--device-tree']));
  register('probex.doctor', doctorCurrentPort);
  register('probex.webviewTerminal', (port, baudrate) => openWebviewSerialTerminal(
    typeof port === 'string' ? port : undefined,
    typeof baudrate === 'number' ? baudrate : undefined,
  ));
  register('probex.openRemoteTool', openRemoteTool);
  register('probex.toolSsh', () => openRemoteToolByKind('ssh'));
  register('probex.toolTelnet', () => openRemoteToolByKind('telnet'));
  register('probex.toolRdp', () => openRemoteToolByKind('rdp'));
  register('probex.toolFtp', () => openRemoteToolByKind('ftp'));
  register('probex.toolSftp', () => openRemoteToolByKind('sftp'));
  register('probex.sendCommand', sendAtCommand);
  register('probex.sendHex', sendHexBytes);
  register('probex.sendFile', sendCommandFile);
  register('probex.capture', captureLogs);
  register('probex.packContext', packLogContext);
  register('probex.scanLog', scanLog);
  register('probex.skillSearch', skillSearch);
  register('probex.quickCommands', openQuickCommandPanel);
  register('probex.exportWebviewLog', exportActiveWebviewLog);
  register('probex.exportToAiPlugin', exportToAiPlugin);
  register('probex.openQuickFile', () => openQuickFile());
  register('probex.openHighlightSettings', openHighlightSettings);
  register('probex.openLogsFolder', openLogsFolder);
  register('probex.openDataDir', openDataDir);
  register('probex.exportConfig', exportConfig);
  register('probex.importConfig', importConfig);
  register('probex.smsPduCodec', openSmsPduCodec);
  register('probex.runScript', runScriptCommand);
  register('probex.observe', () => runObserveCommand());
  register('probex.appHealth', appHealth);
  register('probex.sendCurrentFileToApp', sendCurrentFileToApp);
  register('probex.sendSelectionToApp', sendSelectionToApp);
  register('probex.sendWorkspaceContextToApp', sendWorkspaceContextToApp);

  const sidebarProvider = new ProbexSidebarProvider(context);
  sidebarProviderInstance = sidebarProvider;
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(
      SIDEBAR_VIEW_ID,
      sidebarProvider,
      { webviewOptions: { retainContextWhenHidden: true } },
    ),
  );
  context.subscriptions.push(vscode.extensions.onDidChange(invalidateAiPluginCache));
}

export async function deactivate(): Promise<void> {
  // Kill any live serial bridges before the extension host shuts down. On
  // "Reload Window" VS Code tears down the host but does not reap children
  // spawned via child_process, so an orphaned probex bridge keeps the port
  // open (and on Windows can lock the bundled executable). That is the root of
  // the "spawn EPERM" failures seen when reconnecting after a reload.
  const session = activeWebviewSerialSession;
  const panelBridge = session?.bridge;
  if (panelBridge) {
    try {
      await stopBridgeProcess(panelBridge);
    } catch {
      // Best-effort cleanup at host shutdown.
    }
  }
  activeWebviewSerialSession = undefined;
  try {
    await sidebarProviderInstance?.dispose();
  } catch {
    // Best-effort cleanup at host shutdown.
  }

  // Stop any interactive SSH/Telnet shells so their child processes (and the
  // password askpass helpers) don't outlive the extension host on reload.
  const stoppers = activeRemoteShellStoppers;
  activeRemoteShellStoppers = [];
  for (const stop of stoppers) {
    try {
      stop();
    } catch {
      // Best-effort cleanup at host shutdown.
    }
  }
}

class ProbexSidebarProvider implements vscode.WebviewViewProvider {
  private view: vscode.WebviewView | undefined;
  private bridge: cp.ChildProcessWithoutNullStreams | undefined;
  private port: string | undefined;
  private baudrate: number | undefined;
  private serialOptions: SerialSessionOptions | undefined;
  private sidebarBridgeErrorText = '';
  private watchers: vscode.Disposable[] = [];
  private root: string = '';
  private sidebarDataQueue: Buffer[] = [];
  private sidebarDataTimer: NodeJS.Timeout | undefined;
  private pendingSendFilePath: string | undefined;
  private sendFileAbort: { aborted: boolean } | undefined;

  constructor(private readonly context: vscode.ExtensionContext) {}

  resolveWebviewView(webviewView: vscode.WebviewView): void {
    this.view = webviewView;
    this.root = resolveProjectRoot(getConfig());
    webviewView.title = 'Serial Terminal';
    webviewView.description = 'Disconnected';
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [this.context.extensionUri],
    };

    const messageListener = webviewView.webview.onDidReceiveMessage(async (message: unknown) => {
      if (!isSidebarBridgeMessage(message)) {
        return;
      }
      await this.handleMessage(message);
    });

    const cfg = getConfig();
    const quickFile = ensureQuickCommandFile(resolveQuickCommandFilePath(cfg, this.root));
    const quickCommands = loadQuickCommandsForWebview(quickFile);
    const highlightRules = cfg.webviewHighlightRules;
    webviewView.webview.html = buildSidebarTerminalHtml(
      webviewView.webview,
      quickCommands,
      highlightRules,
      getRecentSerialPorts(),
      cfg.defaultQuickFile,
      cfg.webviewScrollback,
      getExtensionVersion(),
      getDefaultSerialSessionOptions(cfg),
    );

    this.watchers.push(vscode.workspace.onDidChangeConfiguration((event) => {
      if (!event.affectsConfiguration('probex.webviewHighlightRules')) {
        return;
      }
      const updatedCfg = getConfig();
      webviewView.webview.postMessage({
        type: 'highlightRules',
        rules: updatedCfg.webviewHighlightRules,
      });
    }));

    setTimeout(() => {
      if (this.view === webviewView) {
        void this.sendPortList(webviewView, true);
      }
    }, 0);

    webviewView.onDidDispose(() => {
      messageListener.dispose();
      void this.disposeBridge();
      for (const w of this.watchers) { w.dispose(); }
      this.watchers = [];
      if (this.view === webviewView) {
        this.view = undefined;
      }
    });
  }

  private async handleMessage(msg: SidebarBridgeMessage): Promise<void> {
    const view = this.view;
    if (!view) { return; }

    if (msg.type === 'requestPortList') {
      await this.sendPortList(view, msg.force === true);
      return;
    }
    if (msg.type === 'sidebarReady') {
      await this.sendPortList(view, true);
      return;
    }
    if (msg.type === 'connect') {
      await this.startBridge(view, msg.port, msg.baudrate, normalizeSerialSessionOptions(msg.serialOptions, getConfig()));
      return;
    }
    if (msg.type === 'disconnect') {
      view.description = 'Disconnected';
      view.webview.postMessage({ type: 'disconnected' });
      void this.disposeBridge();
      return;
    }
    if (msg.type === 'reconnect') {
      const port = msg.port || this.port;
      const baudrate = msg.baudrate || this.baudrate;
      if (port && baudrate) {
        await this.startBridge(view, port, baudrate, normalizeSerialSessionOptions(msg.serialOptions ?? this.serialOptions, getConfig()));
      }
      return;
    }
    if (msg.type === 'deleteRecentPort') {
      await deleteRecentSerialPort(msg.index);
      view.webview.postMessage({ type: 'recentPorts', ports: getRecentSerialPorts() });
      return;
    }
    if (msg.type === 'renameRecentPort') {
      await renameRecentSerialPortWithInput(msg.index);
      view.webview.postMessage({ type: 'recentPorts', ports: getRecentSerialPorts() });
      return;
    }
    if (msg.type === 'rawInput') {
      if (this.bridge?.stdin?.writable) {
        this.bridge.stdin.write(Buffer.from(msg.data, 'utf8'));
      }
      return;
    }
    if (msg.type === 'input') {
      if (this.bridge?.stdin?.writable) {
        const lineEnding = getConfig().defaultLineEnding;
        const terminator = lineEnding === 'crlf' ? '\r\n' : lineEnding === 'cr' ? '\r' : lineEnding === 'lf' ? '\n' : '';
        this.bridge.stdin.write(encodeBridgeWriteFrame(Buffer.from(msg.data + terminator, 'utf8')));
      }
      return;
    }
    if (msg.type === 'hexInput') {
      if (this.bridge?.stdin?.writable) {
        const hex = msg.hex.replace(/\s+/g, '');
        const bytes = Buffer.from(hex, 'hex');
        this.bridge.stdin.write(bytes);
      }
      return;
    }
    if (msg.type === 'quick') {
      if (this.bridge?.stdin?.writable) {
        this.bridge.stdin.write(encodeBridgeWriteFrame(Buffer.from(msg.command + '\r\n', 'utf8')));
      }
      return;
    }
    if (msg.type === 'requestReloadQuick') {
      const cfg = getConfig();
      const quickFile = ensureQuickCommandFile(resolveQuickCommandFilePath(cfg, this.root));
      const commands = loadQuickCommandsForWebview(quickFile);
      view.webview.postMessage({ type: 'refreshCommands', commands });
      return;
    }
    if (msg.type === 'requestAddQuick') {
      const cfg = getConfig();
      const quickFile = ensureQuickCommandFile(resolveQuickCommandFilePath(cfg, this.root));
      try {
        const added = await promptAndAddQuickCommand(quickFile);
        if (added) {
          view.webview.postMessage({ type: 'refreshCommands', commands: loadQuickCommandsForWebview(quickFile) });
          view.webview.postMessage({ type: 'status', level: 'info', text: `Quick command saved: ${added.name}`, transient: true });
        }
      } catch (error) {
        const text = error instanceof Error ? error.message : String(error);
        vscode.window.showErrorMessage(`probeX: Failed to save quick command: ${text}`);
        view.webview.postMessage({ type: 'status', level: 'error', text });
      }
      return;
    }
    if (msg.type === 'requestDeleteQuick') {
      const cfg = getConfig();
      const quickFile = ensureQuickCommandFile(resolveQuickCommandFilePath(cfg, this.root));
      try {
        const deleted = await confirmAndDeleteQuickCommand(quickFile, msg.name, msg.command);
        if (deleted) {
          view.webview.postMessage({ type: 'refreshCommands', commands: loadQuickCommandsForWebview(quickFile) });
          view.webview.postMessage({ type: 'status', level: 'warn', text: `Quick command deleted: ${msg.name}`, transient: true });
        }
      } catch (error) {
        const text = error instanceof Error ? error.message : String(error);
        vscode.window.showErrorMessage(`probeX: Failed to delete quick command: ${text}`);
        view.webview.postMessage({ type: 'status', level: 'error', text });
      }
      return;
    }
    if (msg.type === 'requestOpenQuickFile') {
      await openQuickFile(this.root);
      return;
    }
    if (msg.type === 'openHighlightSettings') {
      await vscode.commands.executeCommand('probex.openHighlightSettings');
      return;
    }
    if (msg.type === 'requestOpenPanel') {
      try {
        const activePanel = activeWebviewSerialSession;
        const openMode = msg.mode === 'current' ? 'current' : 'selected';
        const requestedPort = openMode === 'current' ? this.port : msg.port;
        if (openMode === 'selected' && activePanel && requestedPort && activePanel.port === requestedPort) {
          await activePanel.reveal();
          activePanel.webview.postMessage({ type: 'focusTerminal' });
          view.webview.postMessage({ type: 'status', level: 'info', text: `Main panel already has ${requestedPort}.`, transient: true });
          return;
        }
        if (openMode === 'current' && this.bridge && this.port && this.baudrate) {
          const detached = this.detachBridge();
          view.description = 'Transferred';
          view.webview.postMessage({ type: 'status', level: 'info', text: 'Port handed off to wide panel.', transient: true });
          view.webview.postMessage({ type: 'disconnected' });
          await openWebviewSerialTerminal(detached.port, detached.baudrate, {
            transferredBridge: detached,
            serialOptions: detached.serialOptions,
          });
        } else if (requestedPort) {
          await openWebviewSerialTerminal(
            requestedPort,
            msg.baudrate,
            { serialOptions: normalizeSerialSessionOptions(msg.serialOptions, getConfig()) },
          );
        } else {
          await openWebviewSerialTerminal(undefined, undefined, {
            serialOptions: normalizeSerialSessionOptions(msg.serialOptions, getConfig()),
          });
        }
      } catch (error) {
        const text = describeSpawnError(error);
        view.webview.postMessage({ type: 'status', level: 'error', text: `Open in Main failed: ${text}` });
        vscode.window.showErrorMessage(`probeX: Open in Main failed. ${text}`);
      }
      return;
    }
    if (msg.type === 'setModemLines') {
      const nextOptions = normalizeSerialSessionOptions(
        { ...(this.serialOptions ?? getDefaultSerialSessionOptions(getConfig())), dtr: msg.dtr, rts: msg.rts },
        getConfig(),
      );
      this.serialOptions = nextOptions;
      if (this.bridge?.stdin?.writable) {
        this.bridge.stdin.write(encodeBridgeControlFrame({ dtr: nextOptions.dtr, rts: nextOptions.rts }));
      }
      return;
    }
    if (msg.type === 'exportLog') {
      await exportWebviewLogContent(this.root, this.port || 'sidebar', this.baudrate || 0, msg.content);
      return;
    }
    if (msg.type === 'exportLogToAi') {
      await sendLogContentToAi(this.root, msg.content, { port: this.port, baudrate: this.baudrate });
      return;
    }
    if (msg.type === 'quickAsk') {
      await sendLogContentToAi(this.root, msg.selection, { port: this.port, baudrate: this.baudrate }, { skipPluginPick: true, quickAsk: true });
      return;
    }
    if (msg.type === 'openSettings') {
      await vscode.commands.executeCommand('workbench.action.openSettings', 'probex');
      return;
    }
    if (msg.type === 'openRemoteTool') {
      await vscode.commands.executeCommand('probex.openRemoteTool');
      return;
    }
    if (msg.type === 'scanLog') {
      await vscode.commands.executeCommand('probex.scanLog');
      return;
    }
    if (msg.type === 'selectFile') {
      await this.selectFileForSend(view);
      return;
    }
    if (msg.type === 'sendFile') {
      await this.sendFileViaBridge(view);
      return;
    }
    if (msg.type === 'cancelSendFile') {
      this.cancelSendFile();
      return;
    }
    if (msg.type === 'runCommand') {
      if (isSidebarAllowedCommand(msg.command)) {
        await vscode.commands.executeCommand(msg.command);
      }
      return;
    }
    if (msg.type === 'requestRunScript' || msg.type === 'requestRunSidebarScript') {
      const scriptData = await pickAndReadScriptFile();
      if (scriptData && view) {
        view.webview.postMessage({ type: 'runScript', lines: scriptData.lines, delay: scriptData.delay, filename: scriptData.filename });
      }
      return;
    }
  }

  private async selectFileForSend(view: vscode.WebviewView): Promise<void> {
    const root = this.root || resolveProjectRoot(getConfig());
    const files = await vscode.window.showOpenDialog({
      title: 'Select local file to send over the serial port',
      defaultUri: vscode.Uri.file(root),
      canSelectMany: false,
      filters: { All: ['*'] },
    });
    const filePath = files?.[0]?.fsPath;
    if (!filePath) {
      return;
    }

    let total = 0;
    try {
      total = fs.statSync(filePath).size;
    } catch (error) {
      vscode.window.showErrorMessage(`probeX: Cannot read file. ${error instanceof Error ? error.message : String(error)}`);
      return;
    }

    this.pendingSendFilePath = filePath;
    view.webview.postMessage({ type: 'sendFileSelected', path: filePath, size: total });
  }

  private cancelSendFile(): void {
    if (this.sendFileAbort) {
      this.sendFileAbort.aborted = true;
    }
  }

  private async sendFileViaBridge(view: vscode.WebviewView): Promise<void> {
    const bridge = this.bridge;
    if (!bridge?.stdin?.writable || !this.port || !this.baudrate) {
      vscode.window.showWarningMessage('probeX: Connect a serial port before sending a file.');
      view.webview.postMessage({ type: 'sendFileProgress', phase: 'cancelled' });
      return;
    }

    const filePath = this.pendingSendFilePath;
    if (!filePath) {
      vscode.window.showWarningMessage('probeX: Select a file first.');
      view.webview.postMessage({ type: 'sendFileProgress', phase: 'cancelled' });
      return;
    }

    let total = 0;
    try {
      total = fs.statSync(filePath).size;
    } catch (error) {
      vscode.window.showErrorMessage(`probeX: Cannot read file. ${error instanceof Error ? error.message : String(error)}`);
      view.webview.postMessage({ type: 'sendFileProgress', phase: 'error', message: error instanceof Error ? error.message : String(error) });
      return;
    }

    const abort = { aborted: false };
    this.sendFileAbort = abort;

    view.webview.postMessage({ type: 'sendFileProgress', phase: 'start', path: filePath, total });

    const chunkSize = 1024;
    const stream = fs.createReadStream(filePath, { highWaterMark: chunkSize });
    let sent = 0;
    let cancelled = false;

    try {
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const finish = (error?: Error) => {
          if (settled) { return; }
          settled = true;
          stream.destroy();
          if (error) { reject(error); } else { resolve(); }
        };
        const onBridgeClosed = () => finish(new Error('Serial connection closed during transfer.'));
        bridge.stdin.once('error', onBridgeClosed);
        bridge.stdin.once('close', onBridgeClosed);
        bridge.once('exit', onBridgeClosed);
        bridge.once('close', onBridgeClosed);

        stream.on('data', (chunk: Buffer | string) => {
          if (abort.aborted) {
            cancelled = true;
            finish();
            return;
          }
          if (!bridge.stdin.writable) {
            onBridgeClosed();
            return;
          }
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          const frame = encodeBridgeWriteFrame(buf);
          const ok = bridge.stdin.write(frame);
          sent += buf.length;
          view.webview.postMessage({ type: 'sendFileProgress', phase: 'progress', sent, total });
          if (!ok) {
            stream.pause();
            bridge.stdin.once('drain', () => stream.resume());
          }
        });
        stream.on('end', () => {
          bridge.stdin.removeListener('error', onBridgeClosed);
          bridge.stdin.removeListener('close', onBridgeClosed);
          bridge.removeListener('exit', onBridgeClosed);
          bridge.removeListener('close', onBridgeClosed);
          finish();
        });
        stream.on('error', (error) => finish(error instanceof Error ? error : new Error(String(error))));
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      view.webview.postMessage({ type: 'sendFileProgress', phase: 'error', message });
      vscode.window.showErrorMessage(`probeX: Send file failed. ${message}`);
      return;
    } finally {
      if (this.sendFileAbort === abort) {
        this.sendFileAbort = undefined;
      }
    }

    if (cancelled) {
      view.webview.postMessage({ type: 'sendFileProgress', phase: 'cancelled' });
      return;
    }

    view.webview.postMessage({ type: 'sendFileProgress', phase: 'done', sent, total });
  }

  private async sendPortList(view: vscode.WebviewView, force = false): Promise<void> {
    try {
      // Fast pass: show the pyserial port list immediately, before the slow WMI
      // module-name enrichment runs. This keeps the dropdown responsive.
      const fast = annotatePortSessions(await loadPortTreeData({ force, enrich: false }), this.port);
      view.webview.postMessage({ type: 'refreshPorts', ports: fast.ports, groups: fast.groups });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      view.webview.postMessage({ type: 'refreshPorts', ports: [], groups: [], error: message });
      vscode.window.showWarningMessage(`probeX: Failed to refresh serial ports. ${message}`);
      return;
    }

    // Enrich pass: resolve precise module names in the background, then re-render
    // the list in place. This is best-effort — a failure keeps the fast list.
    void loadPortTreeData({ enrich: true })
      .then((enriched) => {
        if (this.view !== view) { return; }
        const annotated = annotatePortSessions(enriched, this.port);
        view.webview.postMessage({ type: 'refreshPorts', ports: annotated.ports, groups: annotated.groups });
      })
      .catch(() => {
        // Enrichment is best-effort; the fast list is already visible.
      });
  }

  private async startBridge(view: vscode.WebviewView, port: string, baudrate: number, serialOptions?: SerialSessionOptions): Promise<void> {
    await this.disposeBridge();

    try {
      const cfg = getConfig();
      const resolvedOptions = normalizeSerialSessionOptions(serialOptions, cfg);
      const args = ['bridge', port, '--baud', String(baudrate)];
      appendSerialOptions(args, cfg, { includeLineEnding: false, serialOptions: resolvedOptions });
      const { command, finalArgs, env } = buildExecCommand(args, cfg, this.root);
      const bridge = cp.spawn(command, finalArgs, {
        cwd: this.root,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });

      this.bridge = bridge;
      this.port = port;
      this.baudrate = baudrate;
      this.serialOptions = resolvedOptions;
      this.sidebarBridgeErrorText = '';

      bridge.stdout?.on('data', (chunk: Buffer) => {
        if (this.bridge !== bridge) { return; }
        this.queueSidebarSerialData(view, bridge, chunk);
      });
      bridge.stderr?.on('data', (chunk: Buffer) => {
        if (this.bridge !== bridge) { return; }
        this.sidebarBridgeErrorText = `${this.sidebarBridgeErrorText}${chunk.toString('utf8')}`.slice(-4000);
        const text = normalizeBridgeErrorText(chunk.toString('utf8'));
        if (text) {
          view.webview.postMessage({ type: 'status', level: 'error', text });
        }
      });
      bridge.on('exit', (code) => {
        if (this.bridge !== bridge) { return; }
        this.flushSidebarSerialData(view, bridge);
        const reason = normalizeBridgeErrorText(this.sidebarBridgeErrorText);
        if (!reason) {
          view.webview.postMessage({ type: 'status', level: 'warn', text: `Bridge exited (${code ?? 'unknown'})` });
        }
      });
      bridge.on('close', () => {
        closedBridgeProcesses.add(bridge);
        if (this.bridge !== bridge) { return; }
        view.description = 'Disconnected';
        this.bridge = undefined;
        view.webview.postMessage({ type: 'disconnected' });
      });
      bridge.on('error', (error) => {
        if (this.bridge !== bridge) { return; }
        this.flushSidebarSerialData(view, bridge);
        view.webview.postMessage({ type: 'status', level: 'error', text: describeSpawnError(error) });
        view.description = 'Error';
        this.bridge = undefined;
        view.webview.postMessage({ type: 'disconnected' });
      });

      await rememberRecentSerialPort({
        port,
        baudrate,
        serialOptions: resolvedOptions,
      });
      if (this.bridge !== bridge) {
        return;
      }

      const initialSerialModes = getCachedSerialModes(port);
      view.description = `${port}`;
      view.webview.postMessage({
        type: 'connected',
        port,
        baudrate,
        serialOptions: resolvedOptions,
        binaryViewMode: initialSerialModes.binaryViewMode,
        debugConsoleMode: initialSerialModes.debugConsoleMode,
      });
      void resolveSerialModes(port).then((serialModes) => {
        if (this.bridge === bridge) {
          view.webview.postMessage({ type: 'serialModes', port, ...serialModes });
        }
      }, () => {
        // Keep the connected terminal responsive when metadata refresh fails.
      });
      view.webview.postMessage({ type: 'recentPorts', ports: getRecentSerialPorts() });
    } catch (error) {
      const text = describeSpawnError(error);
      view.webview.postMessage({ type: 'status', level: 'error', text: `Connect failed: ${text}` });
      view.description = 'Disconnected';
      view.webview.postMessage({ type: 'disconnected' });
    }
  }

  private async disposeBridge(): Promise<void> {
    const bridge = this.bridge;
    if (bridge) {
      // Force disconnect should stop the stream immediately, so drop any
      // buffered serial data instead of flushing it to the webview.
      this.clearSidebarSerialDataQueue();
      this.bridge = undefined;
      await stopBridgeProcess(bridge);
    }
  }

  private detachBridge(): DetachedSerialBridge {
    if (!this.bridge || !this.port || !this.baudrate) {
      throw new Error('No active sidebar serial bridge to transfer.');
    }
    const bridge = this.bridge;
    if (this.view) {
      this.flushSidebarSerialData(this.view, bridge);
    } else {
      this.clearSidebarSerialDataQueue();
    }
    bridge.stdout?.removeAllListeners();
    bridge.stderr?.removeAllListeners();
    bridge.removeAllListeners();
    this.bridge = undefined;
    return {
      bridge,
      port: this.port,
      baudrate: this.baudrate,
      serialOptions: this.serialOptions ?? getDefaultSerialSessionOptions(getConfig()),
    };
  }

  private async attachTransferredBridge(view: vscode.WebviewView, detached: DetachedSerialBridge): Promise<void> {
    await this.disposeBridge();
    const bridge = detached.bridge;
    this.bridge = bridge;
    this.port = detached.port;
    this.baudrate = detached.baudrate;
    this.serialOptions = detached.serialOptions;
    this.sidebarBridgeErrorText = '';

    bridge.stdout?.on('data', (chunk: Buffer) => {
      if (this.bridge !== bridge) { return; }
      this.queueSidebarSerialData(view, bridge, chunk);
    });
    bridge.stderr?.on('data', (chunk: Buffer) => {
      if (this.bridge !== bridge) { return; }
      this.sidebarBridgeErrorText = `${this.sidebarBridgeErrorText}${chunk.toString('utf8')}`.slice(-4000);
      const text = normalizeBridgeErrorText(chunk.toString('utf8'));
      if (text) {
        view.webview.postMessage({ type: 'status', level: 'error', text });
      }
    });
    bridge.on('exit', (code) => {
      if (this.bridge !== bridge) { return; }
      this.flushSidebarSerialData(view, bridge);
      const reason = normalizeBridgeErrorText(this.sidebarBridgeErrorText);
      if (!reason) {
        view.webview.postMessage({ type: 'status', level: 'warn', text: `Bridge exited (${code ?? 'unknown'})` });
      }
    });
    bridge.on('close', () => {
      closedBridgeProcesses.add(bridge);
      if (this.bridge !== bridge) { return; }
      view.description = 'Disconnected';
      this.bridge = undefined;
      view.webview.postMessage({ type: 'disconnected' });
    });
    bridge.on('error', (error) => {
      if (this.bridge !== bridge) { return; }
      this.flushSidebarSerialData(view, bridge);
      view.webview.postMessage({ type: 'status', level: 'error', text: describeSpawnError(error) });
      view.description = 'Error';
      this.bridge = undefined;
      view.webview.postMessage({ type: 'disconnected' });
    });

    view.description = detached.port;
    const initialSerialModes = getCachedSerialModes(detached.port);
    view.webview.postMessage({
      type: 'connected',
      port: detached.port,
      baudrate: detached.baudrate,
      serialOptions: detached.serialOptions,
      binaryViewMode: initialSerialModes.binaryViewMode,
      debugConsoleMode: initialSerialModes.debugConsoleMode,
    });
    void resolveSerialModes(detached.port).then((serialModes) => {
      if (this.bridge === bridge) {
        view.webview.postMessage({ type: 'serialModes', port: detached.port, ...serialModes });
      }
    }, () => {
      // Keep the handed-back terminal responsive when metadata refresh fails.
    });
    view.webview.postMessage({ type: 'recentPorts', ports: getRecentSerialPorts() });
    view.webview.postMessage({ type: 'status', level: 'info', text: 'Port handed back to sidebar.', transient: true });
  }

  async acceptPanelBridge(detached: DetachedSerialBridge): Promise<boolean> {
    if (!this.view) {
      return false;
    }
    await this.attachTransferredBridge(this.view, detached);
    await this.reveal();
    return true;
  }

  private queueSidebarSerialData(view: vscode.WebviewView, bridge: cp.ChildProcessWithoutNullStreams, chunk: Buffer): void {
    this.sidebarDataQueue.push(chunk);
    if (this.sidebarDataTimer) {
      return;
    }
    this.sidebarDataTimer = setTimeout(() => {
      this.flushSidebarSerialData(view, bridge);
    }, 16);
  }

  private flushSidebarSerialData(view: vscode.WebviewView, bridge: cp.ChildProcessWithoutNullStreams): void {
    if (this.sidebarDataTimer) {
      clearTimeout(this.sidebarDataTimer);
      this.sidebarDataTimer = undefined;
    }
    if (this.bridge !== bridge) {
      this.sidebarDataQueue = [];
      return;
    }
    if (this.sidebarDataQueue.length === 0) {
      return;
    }
    const data = Buffer.concat(this.sidebarDataQueue).toString('base64');
    this.sidebarDataQueue = [];
    view.webview.postMessage({ type: 'serialData', data });
  }

  private clearSidebarSerialDataQueue(): void {
    if (this.sidebarDataTimer) {
      clearTimeout(this.sidebarDataTimer);
      this.sidebarDataTimer = undefined;
    }
    this.sidebarDataQueue = [];
  }

  getBridge(): cp.ChildProcessWithoutNullStreams | undefined {
    return this.bridge;
  }

  async dispose(): Promise<void> {
    await this.disposeBridge();
    for (const w of this.watchers) { w.dispose(); }
    this.watchers = [];
  }

  postRunScript(data: ScriptFileData): void {
    if (this.view) {
      this.view.webview.postMessage({ type: 'runScript', lines: data.lines, delay: data.delay, filename: data.filename });
    }
  }

  async reveal(): Promise<void> {
    if (this.view) {
      this.view.show();
      return;
    }
    await vscode.commands.executeCommand(`${SIDEBAR_VIEW_ID}.focus`);
  }

  async collectLog(): Promise<boolean> {
    await this.reveal();
    if (!this.view) {
      return false;
    }
    await this.view.webview.postMessage({ type: 'collectLog' });
    return true;
  }
}

function normalizeBridgeErrorText(raw: string): string {
  return raw
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .join(' ');
}

function describeSpawnError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const code = (error as NodeJS.ErrnoException).code;
  if (code === 'EPERM') {
    return `${message}. The CLI could not be started. On Windows the bundled probex.exe path is disabled; check probex.projectRoot and probex.pythonPath. On Linux check the bundled binary is executable.`;
  }
  if (code === 'EACCES') {
    return `${message}. The CLI binary is not executable. Run "npm run update:installed" or chmod +x the bundled binary.`;
  }
  if (code === 'ENOENT') {
    return `${message}. The CLI binary or Python interpreter was not found. Run "npm run update:installed" or set probex.pythonPath.`;
  }
  return message;
}

async function stopBridgeProcess(bridge: cp.ChildProcessWithoutNullStreams): Promise<void> {
  if (closedBridgeProcesses.has(bridge)) {
    return;
  }

  bridge.stdout?.removeAllListeners();
  bridge.stderr?.removeAllListeners();
  bridge.stdin?.removeAllListeners();
  bridge.removeAllListeners();

  await new Promise<void>((resolve) => {
    let settled = false;
    let forceTimer: NodeJS.Timeout | undefined;
    const finish = () => {
      if (settled) {
        return;
      }
      settled = true;
      if (forceTimer) {
        clearTimeout(forceTimer);
      }
      bridge.removeListener('exit', finish);
      bridge.removeListener('close', finish);
      bridge.removeListener('error', finish);
      closedBridgeProcesses.add(bridge);
      resolve();
    };

    bridge.once('close', finish);
    bridge.once('error', finish);

    try {
      if (bridge.stdin?.writable) {
        bridge.stdin.end();
      }
    } catch {
      // Best-effort cleanup before killing the bridge.
    }

    try {
      bridge.kill();
    } catch {
      finish();
      return;
    }

    forceTimer = setTimeout(() => {
      if (process.platform !== 'win32' && bridge.exitCode === null && bridge.signalCode === null) {
        try { bridge.kill('SIGKILL'); } catch { /* ignore */ }
      }
      finish();
    }, BRIDGE_STOP_TIMEOUT_MS);
  });
}

async function doctorCurrentPort(): Promise<void> {
  const port = await askPort();
  if (!port) {
    return;
  }
  await showCliOutput(`probeX Doctor - ${port}`, ['doctor', port]);
}

async function openWebviewSerialTerminal(
  initialPort?: string,
  initialBaudrate?: number,
  options: { transferredBridge?: DetachedSerialBridge; serialOptions?: SerialSessionOptions } = {},
): Promise<void> {
  const cfg = getConfig();
  const root = resolveProjectRoot(cfg);
  const port = options.transferredBridge?.port || initialPort || await askPort();
  if (!port) {
    return;
  }
  const baud = options.transferredBridge?.baudrate || initialBaudrate || await askBaudrate();
  if (!baud) {
    return;
  }
  const serialOptions = normalizeSerialSessionOptions(
    options.transferredBridge?.serialOptions ?? options.serialOptions,
    cfg,
  );

  const args = ['bridge', port, '--baud', String(baud)];
  appendSerialOptions(args, cfg, { includeLineEnding: false, serialOptions });
  const { command, finalArgs, env } = buildExecCommand(args, cfg, root);
  let bridge = options.transferredBridge?.bridge ?? cp.spawn(command, finalArgs, {
    cwd: root,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let earlyPanelBridgeError: Error | undefined;
  const captureEarlyPanelBridgeError = (error: Error): void => {
    earlyPanelBridgeError = error;
  };
  bridge.once('error', captureEarlyPanelBridgeError);
  const panel = vscode.window.createWebviewPanel(
    'probexWebviewTerminal',
    `probeX Terminal ${port}`,
    vscode.ViewColumn.Active,
    {
      enableScripts: true,
      enableFindWidget: true,
      retainContextWhenHidden: true,
      localResourceRoots: [extensionContextRef?.extensionUri ?? vscode.Uri.file(__dirname)],
    },
  );
  setSerialPanelIcon(panel, true);
  let panelBridgeTransferredOut = false;
  let panelBridgeStoppedByUser = false;
  let panelBridgeErrorText = '';
  const openedFromSidebarTransfer = Boolean(options.transferredBridge);
  activeWebviewSerialSession = {
    webview: panel.webview,
    bridge,
    port,
    baudrate: baud,
    serialOptions,
    root,
    owner: panel,
    reveal: () => panel.reveal(vscode.ViewColumn.Active, true),
    detachBridge: () => {
      if (panelBridgeTransferredOut || bridge.killed || bridge.stdin.destroyed) {
        return undefined;
      }
      panelBridgeTransferredOut = true;
      bridge.stdout?.removeAllListeners();
      bridge.stderr?.removeAllListeners();
      bridge.removeAllListeners();
      const detached: DetachedSerialBridge = { bridge, port, baudrate: baud, serialOptions };
      if (activeWebviewSerialSession?.owner === panel) {
        activeWebviewSerialSession = undefined;
      }
      panel.dispose();
      return detached;
    },
  };
  await rememberRecentSerialPort({
    port,
    baudrate: baud,
    serialOptions,
  });

  const quickFile = ensureQuickCommandFile(resolveQuickCommandFilePath(cfg, root));
  const quickCommands = loadQuickCommandsForWebview(quickFile);
  const highlightRules = cfg.webviewHighlightRules;
  const terminalFont = getTerminalFontSettings();
  const quickPanelOpen = extensionContextRef?.workspaceState.get<boolean>(QUICK_PANEL_OPEN_KEY, false) ?? false;
  const quickPanelPos = readQuickPanelPos();
  const initialSerialModes = getCachedSerialModes(port);
  panel.webview.html = buildWebviewTerminalHtml(
    panel.webview,
    port,
    baud,
    quickCommands,
    vscode.window.activeColorTheme.kind,
    terminalFont,
    quickPanelOpen,
    quickPanelPos,
    cfg.defaultQuickFile,
    highlightRules,
    cfg.webviewScrollback,
    cfg.webviewImeSafeMode,
    cfg.trackWindowSize,
    initialSerialModes.atEchoMode,
    initialSerialModes.binaryViewMode,
    initialSerialModes.debugConsoleMode,
  );
  void resolveSerialModes(port).then((serialModes) => {
    panel.webview.postMessage({ type: 'serialModes', ...serialModes });
  }, () => {
    // The terminal is usable with conservative defaults when metadata is unavailable.
  });
  setTimeout(() => {
    panel.webview.postMessage({ type: 'focusTerminal' });
  }, 250);

  // Send error codes from the user-maintained knowledge/error-codes.md, falling back
  // to the generic reference bundled with the extension.
  try {
    const errorCodesPath = resolveErrorCodesFilePath(getConfig());
    const errorCodes = errorCodesPath ? parseErrorCodesMarkdown(errorCodesPath) : {};
    panel.webview.postMessage({ type: 'errorCodes', codes: errorCodes });
  } catch {
    // If the file is missing or malformed, send an empty map.
    panel.webview.postMessage({ type: 'errorCodes', codes: {} });
  }

  // Push theme changes to the webview
  const themeListener = vscode.window.onDidChangeActiveColorTheme((theme) => {
    panel.webview.postMessage({ type: 'themeChange', themeKind: theme.kind });
  });
  // Push font config changes to the webview.
  const configListener = vscode.workspace.onDidChangeConfiguration((event) => {
    if (
      event.affectsConfiguration('terminal.integrated.fontFamily')
      || event.affectsConfiguration('terminal.integrated.fontSize')
      || event.affectsConfiguration('editor.fontFamily')
      || event.affectsConfiguration('editor.fontSize')
      || event.affectsConfiguration('probex.webviewFontFamily')
      || event.affectsConfiguration('probex.webviewFontSize')
    ) {
      const updatedFont = getTerminalFontSettings();
      panel.webview.postMessage({ type: 'fontChange', fontFamily: updatedFont.fontFamily, fontSize: updatedFont.fontSize });
    }
    if (event.affectsConfiguration('probex.defaultQuickFile')) {
      const updatedCfg = getConfig();
      const updatedQuickFile = ensureQuickCommandFile(resolveQuickCommandFilePath(updatedCfg, root));
      panel.webview.postMessage({
        type: 'refreshCommands',
        commands: loadQuickCommandsForWebview(updatedQuickFile),
        quickFile: updatedCfg.defaultQuickFile,
      });
    }
    if (event.affectsConfiguration('probex.webviewHighlightRules')) {
      const updatedCfg = getConfig();
      panel.webview.postMessage({
        type: 'highlightRules',
        rules: updatedCfg.webviewHighlightRules,
      });
    }
    if (event.affectsConfiguration('probex.webviewImeSafeMode')) {
      const updatedCfg = getConfig();
      panel.webview.postMessage({ type: 'imeSafeMode', enabled: updatedCfg.webviewImeSafeMode });
    }
  });

  const stopPanelBridge = async (targetBridge: cp.ChildProcessWithoutNullStreams | undefined): Promise<void> => {
    if (!targetBridge) {
      return;
    }
    await stopBridgeProcess(targetBridge);
  };

  const attachPanelBridge = (nextBridge: cp.ChildProcessWithoutNullStreams) => {
    panelBridgeErrorText = '';
    nextBridge.stdout?.on('data', (chunk: Buffer) => {
      if (bridge !== nextBridge) { return; }
      panel.webview.postMessage({ type: 'serialData', data: chunk.toString('base64') });
    });
    nextBridge.stderr?.on('data', (chunk: Buffer) => {
      if (bridge !== nextBridge) { return; }
      panelBridgeErrorText = `${panelBridgeErrorText}${chunk.toString('utf8')}`.slice(-4000);
      const text = normalizeBridgeErrorText(chunk.toString('utf8'));
      if (text) {
        panel.webview.postMessage({ type: 'status', level: 'error', text });
      }
    });
    nextBridge.on('exit', (code) => {
      if (bridge !== nextBridge) { return; }
      const detail = normalizeBridgeErrorText(panelBridgeErrorText);
      setSerialPanelIcon(panel, false);
      panel.webview.postMessage({ type: 'status', level: 'warn', text: detail || `Serial bridge exited (${code ?? 'unknown'})` });
      panel.webview.postMessage({ type: 'disconnected' });
    });
    nextBridge.on('close', () => {
      closedBridgeProcesses.add(nextBridge);
    });
    nextBridge.on('error', (error) => {
      if (bridge !== nextBridge) { return; }
      setSerialPanelIcon(panel, false);
      panel.webview.postMessage({ type: 'status', level: 'error', text: describeSpawnError(error) });
      panel.webview.postMessage({ type: 'disconnected' });
    });
  };

  bridge.removeListener('error', captureEarlyPanelBridgeError);
  attachPanelBridge(bridge);
  if (earlyPanelBridgeError) {
    setSerialPanelIcon(panel, false);
    panel.webview.postMessage({ type: 'status', level: 'error', text: describeSpawnError(earlyPanelBridgeError) });
    panel.webview.postMessage({ type: 'disconnected' });
  }

  panel.webview.onDidReceiveMessage(async (message: unknown) => {
    if (!isWebviewTerminalMessage(message)) {
      return;
    }
    if (message.type === 'input') {
      if (bridge.stdin?.writable) {
        bridge.stdin.write(Buffer.from(message.data, 'utf8'));
      } else {
        panel.webview.postMessage({ type: 'status', level: 'error', text: 'Serial bridge input is not writable. Try Reconnect.' });
      }
      return;
    }
    if (message.type === 'hexInput') {
      if (bridge.stdin?.writable) {
        const hex = message.hex.replace(/\s+/g, '');
        bridge.stdin.write(Buffer.from(hex, 'hex'));
      } else {
        panel.webview.postMessage({ type: 'status', level: 'error', text: 'Serial bridge input is not writable. Try Reconnect.' });
      }
      return;
    }
    if (message.type === 'quick') {
      if (bridge.stdin?.writable) {
        bridge.stdin.write(Buffer.from(`${message.command}\r\n`, 'utf8'));
      } else {
        panel.webview.postMessage({ type: 'status', level: 'error', text: 'Serial bridge input is not writable. Try Reconnect.' });
      }
      return;
    }
    if (message.type === 'disconnect') {
      panelBridgeStoppedByUser = true;
      // Reflect the disconnect in the UI immediately, then tear the bridge
      // down in the background. Waiting for the child process 'close' event
      // (which can take a couple seconds with a one-file CLI or a busy port)
      // made the button feel stuck on "Disconnecting...".
      setSerialPanelIcon(panel, false);
      panel.webview.postMessage({ type: 'status', level: 'warn', text: 'Disconnected by user.' });
      panel.webview.postMessage({ type: 'disconnected' });
      void stopPanelBridge(bridge);
      return;
    }
    if (message.type === 'reconnect') {
      panel.webview.postMessage({ type: 'status', level: 'info', text: `Reconnecting to ${port} @ ${baud}...` });
      await stopPanelBridge(bridge);
      try {
        panelBridgeStoppedByUser = false;
        bridge = cp.spawn(command, finalArgs, {
          cwd: root,
          env,
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        });
        if (activeWebviewSerialSession?.owner === panel) {
          activeWebviewSerialSession.bridge = bridge;
        }
        attachPanelBridge(bridge);
        setSerialPanelIcon(panel, true);
        panel.webview.postMessage({ type: 'connected', port, baudrate: baud, serialOptions });
      } catch (error) {
        const text = describeSpawnError(error);
        setSerialPanelIcon(panel, false);
        panel.webview.postMessage({ type: 'status', level: 'error', text: `Reconnect failed: ${text}` });
        panel.webview.postMessage({ type: 'disconnected' });
      }
      return;
    }
    if (message.type === 'requestAddQuick') {
      const currentCfg = getConfig();
      const quickFilePath = ensureQuickCommandFile(resolveQuickCommandFilePath(currentCfg, root));
      try {
        const added = await promptAndAddQuickCommand(quickFilePath);
        if (added) {
          const updatedCommands = loadQuickCommandsForWebview(quickFilePath);
          panel.webview.postMessage({ type: 'refreshCommands', commands: updatedCommands });
          panel.webview.postMessage({ type: 'status', level: 'info', text: `Quick command saved: ${added.name}` });
        }
      } catch (error) {
        const text = error instanceof Error ? error.message : String(error);
        vscode.window.showErrorMessage(`probeX: Failed to save quick command: ${text}`);
        panel.webview.postMessage({ type: 'status', level: 'error', text });
      }
      return;
    }
    if (message.type === 'requestDeleteQuick') {
      const currentCfg = getConfig();
      const quickFilePath = ensureQuickCommandFile(resolveQuickCommandFilePath(currentCfg, root));
      try {
        const deleted = await confirmAndDeleteQuickCommand(quickFilePath, message.name, message.command);
        if (deleted) {
          const updatedCommands = loadQuickCommandsForWebview(quickFilePath);
          panel.webview.postMessage({ type: 'refreshCommands', commands: updatedCommands });
          panel.webview.postMessage({ type: 'status', level: 'warn', text: `Quick command deleted: ${message.name}` });
        }
      } catch (error) {
        const text = error instanceof Error ? error.message : String(error);
        vscode.window.showErrorMessage(`probeX: Failed to delete quick command: ${text}`);
        panel.webview.postMessage({ type: 'status', level: 'error', text });
      }
      return;
    }
    if (message.type === 'requestReloadQuick') {
      const currentCfg = getConfig();
      const quickFilePath = ensureQuickCommandFile(resolveQuickCommandFilePath(currentCfg, root));
      panel.webview.postMessage({
        type: 'refreshCommands',
        commands: loadQuickCommandsForWebview(quickFilePath),
        quickFile: currentCfg.defaultQuickFile,
      });
      return;
    }
    if (message.type === 'requestOpenQuickFile') {
      await openQuickFile();
      return;
    }
    if (message.type === 'openHighlightSettings') {
      await vscode.commands.executeCommand('probex.openHighlightSettings');
      return;
    }
    if (message.type === 'exportLog') {
      await exportWebviewLogContent(root, port, baud, message.content, message.ranges);
      return;
    }
    if (message.type === 'trackReport') {
      await saveTrackingReport(root, message.content);
      return;
    }
    if (message.type === 'exportLogToAi') {
      await sendLogContentToAi(root, message.content, { port, baudrate: baud });
      return;
    }
    if (message.type === 'quickAsk') {
      await sendLogContentToAi(root, message.selection, { port, baudrate: baud }, { skipPluginPick: true, quickAsk: true });
      return;
    }
    if (message.type === 'quickPanelVisibility') {
      await extensionContextRef?.workspaceState.update(QUICK_PANEL_OPEN_KEY, message.visible);
      return;
    }
    if (message.type === 'quickPanelPos') {
      if (Number.isFinite(message.left) && Number.isFinite(message.top)) {
        await extensionContextRef?.workspaceState.update(QUICK_PANEL_POS_KEY, { left: message.left, top: message.top });
      }
      return;
    }
    if (message.type === 'requestRunScript') {
      const scriptData = await pickAndReadScriptFile();
      if (scriptData) {
        panel.webview.postMessage({ type: 'runScript', lines: scriptData.lines, delay: scriptData.delay, filename: scriptData.filename });
      }
      return;
    }
    if (message.type === 'requestRunObserve') {
      await runObserveCommand({ port, baudrate: baud, disconnectCurrent: () => {
        panelBridgeStoppedByUser = true;
        stopPanelBridge(bridge);
        panel.webview.postMessage({ type: 'status', level: 'warn', text: 'Disconnected before Observe.' });
        panel.webview.postMessage({ type: 'disconnected' });
      } });
      return;
    }
    if (message.type === 'runCommand') {
      if (isSidebarAllowedCommand(message.command)) {
        await vscode.commands.executeCommand(message.command);
      }
      return;
    }
  });
  panel.onDidDispose(() => {
    themeListener.dispose();
    configListener.dispose();
    if (activeWebviewSerialSession?.owner === panel) {
      activeWebviewSerialSession = undefined;
    }
    if (
      openedFromSidebarTransfer
      && !panelBridgeTransferredOut
      && !panelBridgeStoppedByUser
      && !bridge.killed
      && bridge.exitCode === null
      && bridge.signalCode === null
      && !bridge.stdin.destroyed
    ) {
      panelBridgeTransferredOut = true;
      bridge.stdout?.removeAllListeners();
      bridge.stderr?.removeAllListeners();
      bridge.removeAllListeners();
      const detached: DetachedSerialBridge = { bridge, port, baudrate: baud, serialOptions };
      void sidebarProviderInstance?.acceptPanelBridge(detached).then((accepted) => {
        if (!accepted) {
          stopPanelBridge(bridge);
        }
      }, () => {
        stopPanelBridge(bridge);
      });
      return;
    }
    if (!panelBridgeTransferredOut) {
      stopPanelBridge(bridge);
    }
  });
}

async function exportActiveWebviewLog(): Promise<void> {
  const session = activeWebviewSerialSession;
  if (session && !session.bridge.killed) {
    await session.reveal();
    await session.webview.postMessage({ type: 'collectLog' });
    return;
  }
  if (await sidebarProviderInstance?.collectLog()) {
    return;
  }
  vscode.window.showErrorMessage('Please open an probeX Webview terminal before exporting logs.');
  return;
}

async function exportToAiPlugin(): Promise<void> {
  const session = activeWebviewSerialSession;
  if (session && !session.bridge.killed && !session.bridge.stdin.destroyed) {
    await session.reveal();
    await session.webview.postMessage({ type: 'collectLogForAi' });
    return;
  }

  const root = resolveProjectRoot(getConfig());
  const log = await pickLogFile(root);
  if (!log) {
    return;
  }
  const content = fs.readFileSync(log.fsPath, 'utf8');
  await sendLogContentToAi(root, content, { logFilePath: log.fsPath });
}

async function exportWebviewLogContent(root: string, port: string, baudrate: number, content: string, ranges?: { start: number; end: number }[]): Promise<void> {
  const cfg = getConfig();
  const logDir = resolveLogDir(cfg);
  try {
    fs.mkdirSync(logDir, { recursive: true });
  } catch {
    // The save dialog can still export to another local/remote URI.
  }
  const defaultName = `webview_${sanitizeName(port)}_${formatFileTimestamp(new Date())}.log`;
  const target = await vscode.window.showSaveDialog({
    title: 'probeX: Export Webview Log',
    defaultUri: vscode.Uri.file(path.join(logDir, defaultName)),
    filters: { Logs: ['log'], Text: ['txt'], All: ['*'] },
    saveLabel: 'Export',
  });
  if (!target) {
    return;
  }
  const headerLines = [
    `# probeX Webview Log`,
    `# Port: ${port}`,
    `# Baudrate: ${baudrate}`,
    `# Exported: ${new Date().toISOString()}`,
  ];
  if (ranges && ranges.length > 0) {
    headerLines.push(`# Export Mode: range (${ranges.length} range${ranges.length > 1 ? 's' : ''})`);
    for (let i = 0; i < ranges.length; i++) {
      headerLines.push(`#   Range ${i + 1}: lines ${ranges[i].start + 1}-${ranges[i].end + 1}`);
    }
  }
  headerLines.push('');
  const header = headerLines.join('\n');
  const exportedContent = `${header}${content.trimEnd()}\n`;
  try {
    await vscode.workspace.fs.writeFile(target, Buffer.from(exportedContent, 'utf8'));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    vscode.window.showErrorMessage(`probeX: Failed to export log: ${message}`);
    return;
  }
  const outputLabel = target.scheme === 'file' ? target.fsPath : target.toString();
  vscode.window.showInformationMessage('probeX: Send exported log to AI assistant?', 'Send to AI').then((picked) => {
    if (picked === 'Send to AI') {
      sendLogContentToAi(root, exportedContent, { logFilePath: outputLabel, port, baudrate });
    }
  });
  vscode.window.showInformationMessage(`probeX: Log exported to ${outputLabel}`, 'Open').then((picked) => {
    if (picked === 'Open') {
      vscode.workspace.openTextDocument(target).then((doc) => vscode.window.showTextDocument(doc));
    }
  });
}

async function sendLogContentToAi(
  root: string,
  content: string,
  metadata: { logFilePath?: string; port?: string; baudrate?: number } = {},
  options: { skipPluginPick?: boolean; quickAsk?: boolean } = {},
): Promise<void> {
  const quickAskAttachment = options.quickAsk
    ? await confirmAndSaveQuickAskAttachment(root, content, metadata)
    : undefined;
  if (options.quickAsk && !quickAskAttachment) {
    return;
  }

  const prompt = options.quickAsk
    ? buildQuickAskPrompt(content, quickAskAttachment?.attachmentPath)
    : buildAiPrompt({
        logContent: content,
        logFilePath: metadata.logFilePath,
        port: metadata.port,
        baudrate: metadata.baudrate,
        workspacePaths: collectWorkspacePaths(root),
      });
  const plugins = await detectAiPlugins();
  const detectedPlugins = plugins.filter((plugin) => plugin.detected);

  if (detectedPlugins.length === 0) {
    const promptPath = saveAiPromptFile(root, prompt);
    const doc = await vscode.workspace.openTextDocument(promptPath);
    await vscode.window.showTextDocument(doc);
    await vscode.env.clipboard.writeText(prompt);
    vscode.window.showWarningMessage('probeX: No supported AI assistant command detected. Prompt file opened and copied to clipboard.');
    return;
  }

  if (options.skipPluginPick) {
    await sendToAiPlugin(resolveDefaultAiPlugin(detectedPlugins), prompt);
    return;
  }

  const items: Array<vscode.QuickPickItem & { plugin?: AiPluginInfo; openFile?: boolean }> = detectedPlugins.map((plugin) => ({
    label: plugin.displayName,
    description: plugin.chatCommand,
    plugin,
  }));
  items.push({
    label: 'Open prompt file instead',
    description: 'Create a Markdown prompt file and copy it to clipboard',
    openFile: true,
  });

  const picked = await vscode.window.showQuickPick(items, {
    title: 'probeX: Send Log to AI Assistant',
    placeHolder: 'Choose an AI assistant to open, or open the prompt file',
  });
  if (!picked) {
    return;
  }
  if (picked.openFile || !picked.plugin) {
    const promptPath = saveAiPromptFile(root, prompt);
    const doc = await vscode.workspace.openTextDocument(promptPath);
    await vscode.window.showTextDocument(doc);
    await vscode.env.clipboard.writeText(prompt);
    vscode.window.showInformationMessage(`probeX: AI prompt written to ${promptPath} and copied to clipboard.`);
    return;
  }

  await sendToAiPlugin(picked.plugin, prompt);
}

async function confirmAndSaveQuickAskAttachment(
  root: string,
  content: string,
  metadata: { port?: string; baudrate?: number } = {},
): Promise<{ attachmentPath: string } | undefined> {
  const trimmed = content.trim();
  if (!trimmed) {
    vscode.window.showWarningMessage('probeX: No selected or marked log content to ask about.');
    return undefined;
  }

  const lineCount = trimmed.split(/\r?\n/).length;
  const charCount = trimmed.length;
  const choice = await vscode.window.showInformationMessage(
    `probeX: Send selected log context to the default AI assistant? (${lineCount} lines, ${charCount} chars)`,
    { modal: true, detail: 'A .txt attachment will be generated under sessions/ and opened before the AI chat is shown.' },
    'Send to Agent',
    'Open TXT Only',
    'Cancel',
  );
  if (!choice || choice === 'Cancel') {
    return undefined;
  }

  const attachmentPath = saveQuickAskAttachmentFile(root, content, metadata);
  const doc = await vscode.workspace.openTextDocument(attachmentPath);
  await vscode.window.showTextDocument(doc, { preview: false });
  if (choice === 'Open TXT Only') {
    return undefined;
  }
  return { attachmentPath };
}

function saveQuickAskAttachmentFile(
  root: string,
  content: string,
  metadata: { port?: string; baudrate?: number } = {},
): string {
  const sessionsDir = resolveSessionsDir(getConfig());
  fs.mkdirSync(sessionsDir, { recursive: true });
  const portPart = metadata.port ? `_${sanitizeName(metadata.port)}` : '';
  const output = path.join(sessionsDir, `quick_ask${portPart}_${formatFileTimestamp(new Date())}.txt`);
  const header = [
    '# probeX Quick Ask Context',
    metadata.port ? `# Port: ${metadata.port}${metadata.baudrate ? ` @ ${metadata.baudrate}` : ''}` : '',
    `# Exported: ${new Date().toISOString()}`,
    '',
  ].filter((line) => line !== '').join('\n');
  fs.writeFileSync(output, `${header}${content.trimEnd()}\n`, 'utf8');
  return output;
}

function resolveDefaultAiPlugin(detectedPlugins: AiPluginInfo[]): AiPluginInfo {
  const preferredId = getConfig().defaultAiPlugin.trim().toLowerCase();
  if (preferredId && preferredId !== 'first') {
    const preferred = detectedPlugins.find((plugin) => plugin.id.toLowerCase() === preferredId);
    if (preferred) {
      return preferred;
    }
    vscode.window.showWarningMessage(`probeX: Default AI plugin '${preferredId}' was not detected; using ${detectedPlugins[0].displayName}.`);
  }
  return detectedPlugins[0];
}

function collectWorkspacePaths(root: string): string[] {
  const workspacePaths = (vscode.workspace.workspaceFolders ?? []).map((folder) => folder.uri.fsPath);
  if (!workspacePaths.includes(root)) {
    workspacePaths.push(root);
  }
  return workspacePaths;
}

function saveAiPromptFile(root: string, prompt: string): string {
  const sessionsDir = resolveSessionsDir(getConfig());
  fs.mkdirSync(sessionsDir, { recursive: true });
  const output = path.join(sessionsDir, `ai_prompt_${formatFileTimestamp(new Date())}.md`);
  fs.writeFileSync(output, prompt, 'utf8');
  return output;
}

async function saveTrackingReport(root: string, content: string): Promise<void> {
  const cfg = getConfig();
  const configuredDir = (cfg.trackReportDir || '').trim();
  const defaultName = `track-${formatFileTimestamp(new Date())}.md`;

  if (!configuredDir) {
    // No configured directory: let the user choose a save location.
    const sessionsDir = resolveSessionsDir(getConfig());
    try {
      fs.mkdirSync(sessionsDir, { recursive: true });
    } catch {
      // The save dialog can still export to another location.
    }
    const target = await vscode.window.showSaveDialog({
      title: 'probeX: Save Tracking Report',
      defaultUri: vscode.Uri.file(path.join(sessionsDir, defaultName)),
      filters: { Markdown: ['md'], 'All Files': ['*'] },
      saveLabel: 'Save',
    });
    if (!target) {
      return;
    }
    await vscode.workspace.fs.writeFile(target, Buffer.from(content, 'utf8'));
    vscode.window.showInformationMessage(`probeX: Tracking report saved to ${target.fsPath}`, 'Open').then((picked) => {
      if (picked === 'Open') {
        vscode.workspace.openTextDocument(target).then((doc) => vscode.window.showTextDocument(doc));
      }
    });
    return;
  }

  const outputDir = path.isAbsolute(configuredDir) ? expandHome(configuredDir) : path.join(resolveReportsDir(cfg), configuredDir);
  fs.mkdirSync(outputDir, { recursive: true });
  const output = path.join(outputDir, defaultName);
  fs.writeFileSync(output, content, 'utf8');
  vscode.window.showInformationMessage(`probeX: Tracking report saved to ${output}`, 'Open').then((picked) => {
    if (picked === 'Open') {
      vscode.workspace.openTextDocument(output).then((doc) => vscode.window.showTextDocument(doc));
    }
  });
}

function loadQuickCommandsForWebview(filePath: string): QuickCommandEntry[] {
  try {
    return loadQuickCommands(filePath);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    vscode.window.showWarningMessage(`probeX: Failed to read quick command file; opening terminal with an empty list. ${message}`);
    return [];
  }
}

async function openRemoteTool(): Promise<void> {
  const picked = await vscode.window.showQuickPick<RemoteToolPickItem>(
    [
      { label: 'SSH', description: 'Run a remote command', toolKind: 'ssh' },
      { label: 'Telnet', description: 'Run a remote command', toolKind: 'telnet' },
      { label: 'RDP', description: 'Open remote desktop', toolKind: 'rdp' },
      { label: 'FTP', description: 'List, upload, download, or delete files', toolKind: 'ftp' },
      { label: 'SFTP', description: 'Secure file transfer', toolKind: 'sftp' },
    ],
    {
      title: 'probeX: Open Remote Tool',
      placeHolder: 'Choose a remote tool to open from Ctrl+Shift+P',
    },
  );
  if (!picked) {
    return;
  }
  await openRemoteToolByKind(picked.toolKind);
}

async function openRemoteToolByKind(kind: RemoteToolKind): Promise<void> {
  await openRemoteToolWebview(kind);
}

async function openRemoteToolWebview(initialKind: RemoteToolKind): Promise<void> {
  const panel = vscode.window.createWebviewPanel(
    `probexRemoteTool.${initialKind}`,
    `${remoteToolLabel(initialKind)} Tool`,
    vscode.ViewColumn.Active,
    {
      enableScripts: true,
      retainContextWhenHidden: true,
    },
  );

  panel.webview.html = buildRemoteToolHtml(initialKind, panel.webview);
  await panel.reveal(vscode.ViewColumn.Active, false);

  panel.webview.onDidReceiveMessage(async (message: unknown) => {
    if (isRemoteSshShellStartMessage(message)) {
      try {
        await openInteractiveSshShellPanel(message.fields);
        panel.webview.postMessage({ type: 'sshShellPanelOpened' });
      } catch (error) {
        panel.webview.postMessage({
          type: 'sshShellError',
          text: error instanceof Error ? error.message : String(error),
        });
      }
      return;
    }

    if (isRemoteTelnetShellStartMessage(message)) {
      try {
        await openInteractiveTelnetShellPanel(message.fields);
        panel.webview.postMessage({ type: 'telnetShellPanelOpened' });
      } catch (error) {
        panel.webview.postMessage({
          type: 'telnetShellError',
          text: error instanceof Error ? error.message : String(error),
        });
      }
      return;
    }

    if (isRemoteToolRunMessage(message)) {
      const commandLine = formatRemoteCommand(buildRemoteToolArgs(message.kind, message.fields));
      panel.webview.postMessage({ type: 'remoteToolStarted', command: commandLine });
      try {
        const args = buildRemoteToolArgs(message.kind, message.fields);
        const output = await runCli(args);
        panel.webview.postMessage({
          type: 'remoteToolResult',
          ok: true,
          command: formatRemoteCommand(args),
          output: output || '(no output)',
        });
      } catch (error) {
        panel.webview.postMessage({
          type: 'remoteToolResult',
          ok: false,
          command: commandLine,
          output: error instanceof Error ? error.message : String(error),
        });
      }
      return;
    }

    if (isRemoteToolPickFileMessage(message)) {
      if (message.type === 'pickRemoteLocalFile') {
        const picked = await vscode.window.showOpenDialog({
          title: 'Select local file',
          canSelectMany: false,
          canSelectFiles: true,
          canSelectFolders: false,
          defaultUri: vscode.Uri.file(resolveProjectRoot(getConfig())),
        });
        if (picked?.[0]) {
          panel.webview.postMessage({ type: 'remoteFilePicked', field: message.field, value: picked[0].fsPath });
        }
        return;
      }

      const root = resolveProjectRoot(getConfig());
      const defaultName = sanitizeName(message.defaultName || 'download.bin');
      const target = await vscode.window.showSaveDialog({
        title: 'Choose local save path',
        defaultUri: vscode.Uri.file(path.join(root, defaultName)),
      });
      if (target) {
        panel.webview.postMessage({ type: 'remoteFilePicked', field: message.field, value: target.fsPath });
      }
    }

    if (isRemoteSaveSessionMessage(message)) {
      await rememberRecentRemoteSession(message.kind, message.fields);
      panel.webview.postMessage({ type: 'remoteSessions', sessions: getRecentRemoteSessions(message.kind) });
      return;
    }

    if (isRemoteDeleteSessionMessage(message)) {
      await deleteRecentRemoteSession(message.kind, message.index);
      panel.webview.postMessage({ type: 'remoteSessions', sessions: getRecentRemoteSessions(message.kind) });
    }
  });
}

function remoteToolLabel(kind: RemoteToolKind): string {
  return kind.toUpperCase();
}

function isRemoteToolRunMessage(value: unknown): value is RemoteToolRunMessage {
  if (!value || typeof value !== 'object') {
    return false;
  }
  const message = value as { type?: unknown; kind?: unknown; fields?: unknown };
  return message.type === 'runRemoteTool'
    && isRemoteToolKind(message.kind)
    && Boolean(message.fields)
    && typeof message.fields === 'object';
}

function isRemoteSshShellStartMessage(value: unknown): value is RemoteSshShellStartMessage {
  if (!value || typeof value !== 'object') {
    return false;
  }
  const message = value as { type?: unknown; fields?: unknown };
  return message.type === 'startSshShell'
    && Boolean(message.fields)
    && typeof message.fields === 'object';
}

function isRemoteTelnetShellStartMessage(value: unknown): value is RemoteTelnetShellStartMessage {
  if (!value || typeof value !== 'object') {
    return false;
  }
  const message = value as { type?: unknown; fields?: unknown };
  return message.type === 'startTelnetShell'
    && Boolean(message.fields)
    && typeof message.fields === 'object';
}

function isRemoteSshShellInputMessage(value: unknown): value is RemoteSshShellInputMessage {
  if (!value || typeof value !== 'object') {
    return false;
  }
  const message = value as { type?: unknown; data?: unknown };
  return message.type === 'sshShellInput' && typeof message.data === 'string';
}

function isRemoteSshShellStopMessage(value: unknown): value is { type: 'stopSshShell' } {
  return Boolean(value && typeof value === 'object' && (value as { type?: unknown }).type === 'stopSshShell');
}

function isRemoteToolPickFileMessage(value: unknown): value is RemoteToolPickFileMessage {
  if (!value || typeof value !== 'object') {
    return false;
  }
  const message = value as { type?: unknown; field?: unknown; defaultName?: unknown };
  return (message.type === 'pickRemoteLocalFile' || message.type === 'pickRemoteSaveFile')
    && typeof message.field === 'string'
    && (message.defaultName === undefined || typeof message.defaultName === 'string');
}

function isRemoteToolKind(value: unknown): value is RemoteToolKind {
  return value === 'ssh' || value === 'telnet' || value === 'rdp' || value === 'ftp' || value === 'sftp';
}

function isRemoteSaveSessionMessage(value: unknown): value is { type: 'saveRemoteSession'; kind: RemoteToolKind; fields: Record<string, unknown> } {
  if (!value || typeof value !== 'object') {
    return false;
  }
  const message = value as { type?: unknown; kind?: unknown; fields?: unknown };
  return message.type === 'saveRemoteSession'
    && isRemoteToolKind(message.kind)
    && Boolean(message.fields)
    && typeof message.fields === 'object';
}

function isRemoteDeleteSessionMessage(value: unknown): value is { type: 'deleteRemoteSession'; kind: RemoteToolKind; index: number } {
  if (!value || typeof value !== 'object') {
    return false;
  }
  const message = value as { type?: unknown; kind?: unknown; index?: unknown };
  return message.type === 'deleteRemoteSession'
    && isRemoteToolKind(message.kind)
    && typeof message.index === 'number';
}

function startInteractiveSshShell(fields: Record<string, unknown>): InteractiveSshSession {
  const host = getRequiredRemoteField(fields, 'host');
  const port = getRemoteNumber(fields, 'port', 22);
  const user = getRemoteString(fields, 'user');
  const password = getRemoteString(fields, 'password');
  const timeout = getRemoteNumber(fields, 'timeout', 10);
  const strictHostKeyChecking = getRemoteBool(fields, 'strictHostKeyChecking');
  const keyFile = getRemoteString(fields, 'keyFile');
  const target = user ? `${user}@${host}` : host;
  const knownHostsFile = process.platform === 'win32' ? 'NUL' : '/dev/null';
  const args = [
    '-tt',
    '-p',
    String(port),
    '-o',
    `ConnectTimeout=${Math.max(1, Math.trunc(timeout))}`,
    '-o',
    `StrictHostKeyChecking=${strictHostKeyChecking ? 'yes' : 'no'}`,
  ];
  if (!strictHostKeyChecking) {
    args.push('-o', `UserKnownHostsFile=${knownHostsFile}`);
    args.push('-o', `GlobalKnownHostsFile=${knownHostsFile}`);
  }
  if (password) {
    args.push('-o', 'NumberOfPasswordPrompts=1');
    if (!keyFile) {
      args.push('-o', 'PreferredAuthentications=password,keyboard-interactive');
      args.push('-o', 'PubkeyAuthentication=no');
      args.push('-o', 'IdentityAgent=none');
    }
  }
  if (keyFile) {
    args.push('-i', keyFile);
  }
  args.push(target);

  const env = { ...process.env };
  let cleanup = (): void => undefined;
  if (password) {
    const askpass = createSshAskpass(password);
    cleanup = askpass.cleanup;
    env.SSH_ASKPASS = askpass.command;
    env.SSH_ASKPASS_REQUIRE = 'force';
    env.DISPLAY = env.DISPLAY || 'probex';
    env.PROBEX_SSH_PASSWORD = password;
  }

  const child = cp.spawn('ssh', args, {
    cwd: resolveProjectRoot(getConfig()),
    env,
    windowsHide: true,
  });
  const displayArgs = args.map((arg) => shellQuoteForDisplay(arg)).join(' ');
  return {
    child,
    cleanup,
    displayCommand: `ssh ${displayArgs}`,
  };
}

async function openInteractiveSshShellPanel(fields: Record<string, unknown>): Promise<void> {
  const host = getRequiredRemoteField(fields, 'host');
  const user = getRemoteString(fields, 'user');
  const title = `SSH ${user ? `${user}@` : ''}${host}`;
  const session = startInteractiveSshShell(fields);
  const panel = vscode.window.createWebviewPanel(
    'probexSshShell',
    title,
    vscode.ViewColumn.Active,
    {
      enableScripts: true,
      retainContextWhenHidden: true,
    },
  );

  let stopped = false;
  const stopSession = (): void => {
    if (stopped) {
      return;
    }
    stopped = true;
    unregisterRemoteShellStopper(stopSession);
    if (!session.child.killed) {
      session.child.kill();
    }
    session.cleanup();
  };

  registerRemoteShellStopper(stopSession);
  panel.webview.html = buildSshShellHtml(panel.webview, title, session.displayCommand);
  await panel.reveal(vscode.ViewColumn.Active, false);
  panel.onDidDispose(stopSession);

  session.child.stdout.on('data', (chunk: Buffer) => {
    panel.webview.postMessage({ type: 'sshShellData', data: chunk.toString('base64') });
  });
  session.child.stderr.on('data', (chunk: Buffer) => {
    panel.webview.postMessage({ type: 'sshShellData', data: chunk.toString('base64') });
  });
  session.child.on('exit', (code) => {
    stopped = true;
    unregisterRemoteShellStopper(stopSession);
    session.cleanup();
    panel.webview.postMessage({ type: 'sshShellClosed', code });
  });
  session.child.on('error', (error) => {
    stopped = true;
    unregisterRemoteShellStopper(stopSession);
    session.cleanup();
    panel.webview.postMessage({ type: 'sshShellError', text: error.message });
  });

  panel.webview.onDidReceiveMessage((message: unknown) => {
    if (isRemoteSshShellInputMessage(message)) {
      if (session.child.stdin.writable) {
        session.child.stdin.write(Buffer.from(message.data, 'utf8'));
      }
      return;
    }
    if (isRemoteSshShellStopMessage(message)) {
      stopSession();
      panel.webview.postMessage({ type: 'sshShellClosed', code: null });
    }
  });
}

async function openInteractiveTelnetShellPanel(fields: Record<string, unknown>): Promise<void> {
  const host = getRequiredRemoteField(fields, 'host');
  const port = getRemoteNumber(fields, 'port', 23);
  const user = getRemoteString(fields, 'user');
  const password = getRemoteString(fields, 'password');
  const timeout = getRemoteNumber(fields, 'timeout', 10);
  const loginPrompt = getRemoteString(fields, 'loginPrompt') || 'login: ';
  const passwordPrompt = getRemoteString(fields, 'passwordPrompt') || 'Password: ';
  const encoding = getRemoteString(fields, 'encoding') || 'utf-8';
  const session = startInteractiveTelnetShell(host, port, timeout);
  const title = `Telnet ${host}`;
  const panel = vscode.window.createWebviewPanel(
    'probexTelnetShell',
    title,
    vscode.ViewColumn.Active,
    {
      enableScripts: true,
      retainContextWhenHidden: true,
    },
  );

  let stopped = false;
  const stopSession = (): void => {
    if (stopped) {
      return;
    }
    stopped = true;
    unregisterRemoteShellStopper(stopSession);
    session.socket.destroy();
  };

  registerRemoteShellStopper(stopSession);
  panel.webview.html = buildSshShellHtml(panel.webview, title, session.displayCommand, 'Telnet');
  await panel.reveal(vscode.ViewColumn.Active, false);
  panel.onDidDispose(stopSession);

  let loginSent = false;
  let passwordSent = false;
  let promptBuffer = '';
  session.socket.on('data', (chunk: Buffer) => {
    const output = stripTelnetControlBytes(chunk, session.socket);
    if (output.length === 0) {
      return;
    }
    panel.webview.postMessage({ type: 'sshShellData', data: output.toString('base64') });
    promptBuffer = `${promptBuffer}${output.toString(encoding as BufferEncoding)}`.slice(-4000);
    if (user && !loginSent && promptBuffer.includes(loginPrompt)) {
      loginSent = true;
      session.socket.write(Buffer.from(`${user}\r\n`, 'utf8'));
    }
    if (password && !passwordSent && promptBuffer.includes(passwordPrompt)) {
      passwordSent = true;
      session.socket.write(Buffer.from(`${password}\r\n`, 'utf8'));
    }
  });
  session.socket.on('close', () => {
    stopped = true;
    unregisterRemoteShellStopper(stopSession);
    panel.webview.postMessage({ type: 'sshShellClosed', code: null });
  });
  session.socket.on('error', (error) => {
    stopped = true;
    unregisterRemoteShellStopper(stopSession);
    panel.webview.postMessage({ type: 'sshShellError', text: error.message });
  });

  panel.webview.onDidReceiveMessage((message: unknown) => {
    if (isRemoteSshShellInputMessage(message)) {
      if (!session.socket.destroyed) {
        session.socket.write(Buffer.from(message.data, 'utf8'));
      }
      return;
    }
    if (isRemoteSshShellStopMessage(message)) {
      stopSession();
      panel.webview.postMessage({ type: 'sshShellClosed', code: null });
    }
  });
}

function startInteractiveTelnetShell(host: string, port: number, timeout: number): InteractiveTelnetSession {
  const socket = net.createConnection({ host, port, timeout: Math.max(1, timeout) * 1000 });
  socket.setNoDelay(true);
  socket.on('timeout', () => {
    socket.destroy(new Error(`Telnet connection timed out after ${Math.max(1, timeout)}s`));
  });
  return {
    socket,
    displayCommand: `telnet ${shellQuoteForDisplay(host)} ${port}`,
  };
}

function stripTelnetControlBytes(chunk: Buffer, socket: net.Socket): Buffer {
  const output: number[] = [];
  const replies: number[] = [];
  const IAC = 255;
  const DONT = 254;
  const DO = 253;
  const WONT = 252;
  const WILL = 251;
  const SB = 250;
  const SE = 240;
  const ECHO = 1;
  const SUPPRESS_GO_AHEAD = 3;

  for (let index = 0; index < chunk.length; index += 1) {
    const byte = chunk[index];
    if (byte !== IAC) {
      output.push(byte);
      continue;
    }

    const command = chunk[index + 1];
    if (command === undefined) {
      break;
    }
    index += 1;
    if (command === IAC) {
      output.push(IAC);
      continue;
    }
    if (command === SB) {
      while (index + 1 < chunk.length) {
        index += 1;
        if (chunk[index] === IAC && chunk[index + 1] === SE) {
          index += 1;
          break;
        }
      }
      continue;
    }
    if (command === DO || command === DONT || command === WILL || command === WONT) {
      const option = chunk[index + 1];
      if (option === undefined) {
        break;
      }
      index += 1;
      if (command === WILL) {
        replies.push(IAC, option === ECHO || option === SUPPRESS_GO_AHEAD ? DO : DONT, option);
      } else if (command === DO) {
        replies.push(IAC, option === SUPPRESS_GO_AHEAD ? WILL : WONT, option);
      }
    }
  }

  if (replies.length > 0 && !socket.destroyed) {
    socket.write(Buffer.from(replies));
  }
  return Buffer.from(output);
}

function buildSshShellHtml(webview: vscode.Webview, title: string, displayCommand: string, protocolLabel = 'SSH'): string {
  const nonce = Buffer.from(String(Date.now()) + String(Math.random())).toString('base64');
  const extensionUri = extensionContextRef?.extensionUri ?? vscode.Uri.file(__dirname);
  const terminalFont = getTerminalFontSettings();
  const xtermJs = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'node_modules', '@xterm', 'xterm', 'lib', 'xterm.js'));
  const xtermCss = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'node_modules', '@xterm', 'xterm', 'css', 'xterm.css'));
  const fitAddonJs = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'node_modules', '@xterm', 'addon-fit', 'lib', 'addon-fit.js'));
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';">
  <link rel="stylesheet" href="${xtermCss}">
  <title>${escapeHtml(title)}</title>
  <style>
    :root {
      --bg-primary: var(--vscode-terminal-background, var(--vscode-editor-background, #0c0c0c));
      --bg-secondary: var(--vscode-sideBar-background, var(--vscode-editorWidget-background, #181818));
      --bg-tertiary: var(--vscode-button-secondaryBackground, var(--vscode-input-background, #252526));
      --fg-primary: var(--vscode-terminal-foreground, var(--vscode-editor-foreground, #cccccc));
      --fg-secondary: var(--vscode-descriptionForeground, #8a8a8a);
      --border-primary: var(--vscode-panel-border, var(--vscode-editorWidget-border, #333333));
      --border-secondary: var(--vscode-button-border, var(--vscode-input-border, #555555));
      --button-hover: var(--vscode-button-secondaryHoverBackground, var(--vscode-toolbar-hoverBackground, #333333));
    }
    html, body { width: 100%; height: 100%; margin: 0; background: var(--bg-primary); color: var(--fg-primary); overflow: hidden; box-sizing: border-box; }
    *, *::before, *::after { box-sizing: inherit; }
    body { display: grid; grid-template-rows: auto minmax(0, 1fr); min-width: 0; min-height: 0; font-family: var(--vscode-font-family); }
    .toolbar {
      display: grid;
      grid-template-columns: auto minmax(0, 1fr) auto;
      align-items: center;
      gap: 10px;
      padding: 7px 9px;
      border-bottom: 1px solid var(--border-primary);
      background: var(--bg-secondary);
      min-width: 0;
    }
    .title { font-weight: 600; white-space: nowrap; }
    .command {
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      color: var(--fg-secondary);
      font-family: var(--vscode-editor-font-family, monospace);
      font-size: 12px;
    }
    button {
      border: 1px solid var(--border-secondary);
      background: var(--bg-tertiary);
      color: var(--fg-primary);
      padding: 4px 10px;
      border-radius: 3px;
      cursor: pointer;
      white-space: nowrap;
    }
    button:hover { background: var(--button-hover); }
    #terminal { min-width: 0; min-height: 0; padding: 4px 4px 8px; overflow: hidden; }
    #terminal .xterm { width: 100%; height: 100%; }
    #terminal .xterm-viewport { overflow-y: scroll !important; scrollbar-width: thin; }
    #terminal .xterm-viewport::-webkit-scrollbar { width: 8px; }
    #terminal .xterm-viewport::-webkit-scrollbar-track { background: rgba(128, 128, 128, 0.1); }
    #terminal .xterm-viewport::-webkit-scrollbar-thumb {
      background: rgba(140, 140, 140, 0.9);
      border-radius: 999px;
      border: 1px solid var(--bg-primary);
    }
  </style>
</head>
<body>
  <div class="toolbar">
    <div class="title">${escapeHtml(title)}</div>
    <div class="command">${escapeHtml(displayCommand)}</div>
    <button id="disconnect">Disconnect</button>
  </div>
  <div id="terminal"></div>
  <script nonce="${nonce}" src="${xtermJs}"></script>
  <script nonce="${nonce}" src="${fitAddonJs}"></script>
  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    const terminalElement = document.getElementById('terminal');
    const disconnectBtn = document.getElementById('disconnect');
    let connected = true;
    function getTerminalClass() {
      var globalObject = typeof globalThis !== 'undefined' ? globalThis : window;
      var exportsObject = typeof exports !== 'undefined' ? exports : undefined;
      var ctor = window.Terminal || (exportsObject && exportsObject.Terminal) || (window.Xterm && window.Xterm.Terminal) || (globalObject && globalObject.Terminal);
      if (typeof ctor !== 'function') {
        throw new Error('xterm.js did not expose Terminal');
      }
      return ctor;
    }

    const TerminalClass = getTerminalClass();
    const term = new TerminalClass({
      cursorBlink: true,
      scrollback: 10000,
      convertEol: true,
      fontFamily: ${JSON.stringify(terminalFont.fontFamily)},
      fontSize: ${terminalFont.fontSize},
      theme: {
        background: readColor('--vscode-terminal-background', readColor('--vscode-editor-background', '#0c0c0c')),
        foreground: readColor('--vscode-terminal-foreground', readColor('--vscode-editor-foreground', '#cccccc')),
        cursor: readColor('--vscode-terminalCursor-foreground', '#ffffff')
      }
    });
    const xtermExports = typeof exports !== 'undefined' ? exports : undefined;
    const FitAddonClass = (window.FitAddon && window.FitAddon.FitAddon) || window.FitAddon || (xtermExports && xtermExports.FitAddon);
    const fitAddon = typeof FitAddonClass === 'function' ? new FitAddonClass() : undefined;
    if (fitAddon) {
      term.loadAddon(fitAddon);
    }
    term.open(terminalElement);
    term.writeln('\\x1b[36mConnecting ${escapeJs(protocolLabel)} shell...\\x1b[0m');
    term.onData((data) => {
      if (connected) {
        vscode.postMessage({ type: 'sshShellInput', data });
      }
    });
    disconnectBtn.addEventListener('click', () => {
      if (!connected) {
        return;
      }
      connected = false;
      disconnectBtn.disabled = true;
      vscode.postMessage({ type: 'stopSshShell' });
    });
    new ResizeObserver(() => fitTerminal()).observe(terminalElement);
    window.addEventListener('resize', fitTerminal);
    window.addEventListener('message', (event) => {
      const msg = event.data || {};
      if (msg.type === 'sshShellData') {
        writeBase64(msg.data || '');
        return;
      }
      if (msg.type === 'sshShellClosed') {
        connected = false;
        disconnectBtn.disabled = true;
        term.writeln('\\r\\n\\x1b[33m${escapeJs(protocolLabel)} shell closed' + (msg.code === null || msg.code === undefined ? '' : ' with exit code ' + msg.code) + '.\\x1b[0m');
        return;
      }
      if (msg.type === 'sshShellError') {
        connected = false;
        disconnectBtn.disabled = true;
        term.writeln('\\r\\n\\x1b[31m' + String(msg.text || '${escapeJs(protocolLabel)} shell failed') + '\\x1b[0m');
      }
    });
    setTimeout(() => {
      fitTerminal();
      try { term.focus(); } catch (error) { /* ignore */ }
    }, 0);

    function fitTerminal() {
      if (fitAddon) {
        try { fitAddon.fit(); } catch (error) { /* ignore */ }
      }
    }

    function writeBase64(data) {
      const binary = atob(data);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) {
        bytes[i] = binary.charCodeAt(i);
      }
      term.write(new TextDecoder('utf-8', { fatal: false }).decode(bytes));
    }

    function readColor(name, fallback) {
      const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
      return value || fallback;
    }
  </script>
</body>
</html>`;
}

function createSshAskpass(password: string): { command: string; cleanup: () => void } {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'probex-ssh-'));
  const scriptPath = path.join(tempDir, process.platform === 'win32' ? 'askpass.cmd' : 'askpass.sh');
  if (process.platform === 'win32') {
    fs.writeFileSync(
      scriptPath,
      '@echo off\r\npowershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "[Console]::Out.WriteLine($env:PROBEX_SSH_PASSWORD)"\r\n',
      'utf8',
    );
  } else {
    fs.writeFileSync(scriptPath, '#!/bin/sh\nprintf "%s\\n" "$PROBEX_SSH_PASSWORD"\n', 'utf8');
    fs.chmodSync(scriptPath, 0o700);
  }
  return {
    command: scriptPath,
    cleanup: () => {
      try {
        fs.rmSync(tempDir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup for a short-lived askpass helper.
      }
    },
  };
}

function buildRemoteToolArgs(kind: RemoteToolKind, fields: Record<string, unknown>): string[] {
  const host = getRequiredRemoteField(fields, 'host');
  const port = getRemoteNumber(fields, 'port', defaultRemotePort(kind));
  const user = getRemoteString(fields, 'user');
  const password = getRemoteString(fields, 'password');
  const timeout = getRemoteNumber(fields, 'timeout', 10);
  const args = ['tool', kind];

  if (kind === 'ssh') {
    args.push(host, '--port', String(port), '--timeout', String(timeout), '--command', getRequiredRemoteField(fields, 'command'));
    pushOptionalArg(args, '--user', user);
    pushOptionalArg(args, '--password', password);
    pushOptionalArg(args, '--key-file', getRemoteString(fields, 'keyFile'));
    if (getRemoteBool(fields, 'strictHostKeyChecking')) {
      args.push('--strict-host-key-checking');
    }
    if (getRemoteBool(fields, 'getPty')) {
      args.push('--get-pty');
    }
    return args;
  }

  if (kind === 'telnet') {
    args.push(host, '--port', String(port), '--timeout', String(timeout), '--command', getRequiredRemoteField(fields, 'command'));
    pushOptionalArg(args, '--user', user);
    pushOptionalArg(args, '--password', password);
    pushOptionalArg(args, '--prompt', getRemoteString(fields, 'prompt') || '# ');
    pushOptionalArg(args, '--login-prompt', getRemoteString(fields, 'loginPrompt') || 'login: ');
    pushOptionalArg(args, '--password-prompt', getRemoteString(fields, 'passwordPrompt') || 'Password: ');
    pushOptionalArg(args, '--encoding', getRemoteString(fields, 'encoding') || 'utf-8');
    return args;
  }

  if (kind === 'rdp') {
    args.push(host, '--port', String(port));
    pushOptionalArg(args, '--user', user);
    pushOptionalArg(args, '--password', password);
    if (getRemoteBool(fields, 'fullscreen')) {
      args.push('--fullscreen');
    }
    if (getRemoteBool(fields, 'printCommand')) {
      args.push('--print-command');
    }
    return args;
  }

  const action = normalizeRemoteFileAction(getRemoteString(fields, 'action'));
  args.push(action, host, '--port', String(port), '--timeout', String(timeout));
  pushOptionalArg(args, '--user', user);
  pushOptionalArg(args, '--password', password);
  if (kind === 'ftp' && !getRemoteBool(fields, 'passive', true)) {
    args.push('--active');
  }
  if (kind === 'sftp') {
    pushOptionalArg(args, '--key-file', getRemoteString(fields, 'keyFile'));
    if (getRemoteBool(fields, 'strictHostKeyChecking')) {
      args.push('--strict-host-key-checking');
    }
  }

  if (action === 'ls') {
    args.push('--path', getRemoteString(fields, 'remotePath') || '.');
  } else if (action === 'upload') {
    args.push(getRequiredRemoteField(fields, 'localPath'), getRequiredRemoteField(fields, 'remotePath'));
  } else if (action === 'download') {
    args.push(getRequiredRemoteField(fields, 'remotePath'), getRequiredRemoteField(fields, 'localPath'));
  } else {
    args.push(getRequiredRemoteField(fields, 'remotePath'));
  }
  return args;
}

function defaultRemotePort(kind: RemoteToolKind): number {
  if (kind === 'ssh' || kind === 'sftp') {
    return 22;
  }
  if (kind === 'telnet') {
    return 23;
  }
  if (kind === 'ftp') {
    return 21;
  }
  return 3389;
}

function normalizeRemoteFileAction(value: string): RemoteFileAction {
  return value === 'upload' || value === 'download' || value === 'delete' ? value : 'ls';
}

function getRemoteString(fields: Record<string, unknown>, name: string): string {
  const value = fields[name];
  return typeof value === 'string' ? value.trim() : '';
}

function getRequiredRemoteField(fields: Record<string, unknown>, name: string): string {
  const value = getRemoteString(fields, name);
  if (!value) {
    throw new Error(`Missing required field: ${name}`);
  }
  return value;
}

function getRemoteNumber(fields: Record<string, unknown>, name: string, fallback: number): number {
  const value = fields[name];
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function getRemoteBool(fields: Record<string, unknown>, name: string, fallback = false): boolean {
  const value = fields[name];
  return typeof value === 'boolean' ? value : fallback;
}

function pushOptionalArg(args: string[], name: string, value: string): void {
  if (value) {
    args.push(name, value);
  }
}

function formatRemoteCommand(args: string[]): string {
  const masked = args.map((arg, index) => {
    const previous = args[index - 1];
    return previous === '--password' ? '******' : arg;
  });
  return `probex ${masked.map(shellQuoteForDisplay).join(' ')}`;
}

function shellQuoteForDisplay(value: string): string {
  return /^[a-zA-Z0-9_./:@=-]+$/.test(value) ? value : `"${value.replace(/"/g, '\\"')}"`;
}

function buildRemoteToolHtml(initialKind: RemoteToolKind, webview: vscode.Webview): string {
  const initial = JSON.stringify(initialKind);
  const recentSessions = JSON.stringify(getRecentRemoteSessions(initialKind));
  const nonce = Buffer.from(String(Date.now()) + String(Math.random())).toString('base64');
  const extensionUri = extensionContextRef?.extensionUri ?? vscode.Uri.file(__dirname);
  const terminalFont = getTerminalFontSettings();
  const xtermJs = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'node_modules', '@xterm', 'xterm', 'lib', 'xterm.js'));
  const xtermCss = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'node_modules', '@xterm', 'xterm', 'css', 'xterm.css'));
  const fitAddonJs = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'node_modules', '@xterm', 'addon-fit', 'lib', 'addon-fit.js'));
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';">
<link rel="stylesheet" href="${xtermCss}">
<title>probeX Remote Tools</title>
<style>
  * { box-sizing: border-box; }
  body {
    margin: 0;
    color: var(--vscode-foreground);
    background: var(--vscode-editor-background);
    font-family: var(--vscode-font-family);
    font-size: var(--vscode-font-size);
  }
  .shell { min-height: 100vh; display: grid; grid-template-rows: auto 1fr; }
  .topbar {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 10px 14px;
    border-bottom: 1px solid var(--vscode-panel-border);
    background: var(--vscode-sideBar-background);
  }
  .title { font-weight: 700; margin-right: 8px; white-space: nowrap; }
  .topbar-spacer { flex: 1; }
  .main {
    display: grid;
    grid-template-columns: minmax(300px, 420px) minmax(320px, 1fr);
    gap: 14px;
    padding: 14px;
    min-height: 0;
  }
  .main.collapsed { grid-template-columns: minmax(0, 1fr); }
  .main.collapsed .form-pane { display: none; }
  .form-pane, .output-pane {
    min-width: 0;
    border: 1px solid var(--vscode-panel-border);
    border-radius: 6px;
    background: var(--vscode-editorWidget-background, var(--vscode-sideBar-background));
  }
  .form-pane { display: grid; grid-template-rows: auto minmax(0, 1fr); overflow: hidden; }
  .pane-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 8px 12px;
    border-bottom: 1px solid var(--vscode-panel-border);
  }
  .pane-title { font-weight: 600; font-size: 12px; color: var(--vscode-descriptionForeground); }
  .form-body { padding: 14px; overflow: auto; }
  .recent-row { display: grid; grid-template-columns: 1fr auto; gap: 6px; }
  .output-pane { display: grid; grid-template-rows: auto minmax(0, 1fr); }
  .grid { display: grid; grid-template-columns: 1fr 112px; gap: 10px; }
  .field { margin-bottom: 10px; }
  .field.inline { display: flex; align-items: center; gap: 8px; margin: 6px 0; }
  label { display: block; margin-bottom: 4px; font-size: 12px; color: var(--vscode-descriptionForeground); }
  input, select, textarea {
    width: 100%;
    color: var(--vscode-input-foreground);
    background: var(--vscode-input-background);
    border: 1px solid var(--vscode-input-border, var(--vscode-panel-border));
    border-radius: 4px;
    padding: 6px 7px;
    font: inherit;
  }
  textarea { min-height: 88px; resize: vertical; font-family: var(--vscode-editor-font-family, monospace); }
  input[type="checkbox"] { width: auto; }
  .path-row { display: grid; grid-template-columns: 1fr auto auto; gap: 6px; }
  button {
    color: var(--vscode-button-foreground);
    background: var(--vscode-button-background);
    border: 0;
    border-radius: 4px;
    padding: 6px 12px;
    cursor: pointer;
    font: inherit;
  }
  button:hover { background: var(--vscode-button-hoverBackground); }
  button.secondary {
    color: var(--vscode-button-secondaryForeground);
    background: var(--vscode-button-secondaryBackground);
  }
  button.secondary:hover { background: var(--vscode-button-secondaryHoverBackground); }
  .actions { display: flex; gap: 8px; align-items: center; margin-top: 14px; }
  .status { color: var(--vscode-descriptionForeground); min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .output-head {
    display: grid;
    grid-template-columns: 1fr auto;
    gap: 8px;
    padding: 10px 12px;
    border-bottom: 1px solid var(--vscode-panel-border);
  }
  .command {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--vscode-descriptionForeground);
    font-family: var(--vscode-editor-font-family, monospace);
  }
  pre {
    margin: 0;
    padding: 12px;
    overflow: auto;
    white-space: pre-wrap;
    word-break: break-word;
    font-family: var(--vscode-editor-font-family, monospace);
    line-height: 1.45;
  }
  #shell-terminal {
    display: none;
    min-width: 0;
    min-height: 0;
    padding: 4px;
    overflow: hidden;
  }
  #shell-terminal.active { display: block; }
  #shell-terminal .xterm { width: 100%; height: 100%; }
  #shell-terminal .xterm-viewport { overflow-y: scroll !important; }
  .output-pane.shell-mode { grid-template-rows: auto minmax(0, 1fr); }
  .output-pane.shell-mode pre { display: none; }
  .ok { color: var(--vscode-testing-iconPassed, #2ea043); }
  .error { color: var(--vscode-errorForeground, #f85149); }
  @media (max-width: 760px) {
    .main { grid-template-columns: 1fr; }
    .grid { grid-template-columns: 1fr; }
  }
</style>
</head>
<body>
<div class="shell">
  <div class="topbar">
    <div class="title">${remoteToolLabel(initialKind)} Tool</div>
    <div class="topbar-spacer"></div>
    <button id="toggle-form" class="secondary">Hide Settings</button>
  </div>
  <div class="main">
    <div class="form-pane">
      <div class="pane-head">
        <span class="pane-title">Settings</span>
      </div>
      <div class="form-body">
        <div class="field" id="recent-field">
          <label>Recent session</label>
          <div class="recent-row">
            <select id="recent-session"><option value="">New session…</option></select>
            <button id="remove-session" class="secondary" title="Remove selected session" disabled>&times;</button>
          </div>
        </div>
        ${buildRemoteToolPanel(initialKind)}
      </div>
    </div>
    <div class="output-pane">
      <div class="output-head">
        <div id="command" class="command">Ready.</div>
        <button id="clear-output" class="secondary">Clear</button>
      </div>
      <pre id="output">Open a tool, fill in the target, then run it here.</pre>
      <div id="shell-terminal"></div>
    </div>
  </div>
</div>
<script nonce="${nonce}" src="${xtermJs}"></script>
<script nonce="${nonce}" src="${fitAddonJs}"></script>
<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  const kind = ${initial};
  const output = document.getElementById('output');
  const command = document.getElementById('command');
  const outputPane = document.querySelector('.output-pane');
  const shellTerminalEl = document.getElementById('shell-terminal');
  const panel = document.querySelector('.panel');
  const runButton = panel.querySelector('.run');
  const shellRunButton = panel.querySelector('.shell-run');
  const status = panel.querySelector('.status');
  const main = document.querySelector('.main');
  const toggleFormBtn = document.getElementById('toggle-form');
  const recentSelect = document.getElementById('recent-session');
  const removeSessionBtn = document.getElementById('remove-session');
  const recentField = document.getElementById('recent-field');
  let recentSessions = ${recentSessions};
  let lastRunFields = null;
  let shellRunning = false;
  let term;
  let fitAddon;

  function initTerminal() {
    if (term) { return term; }
    term = new Terminal({
      cursorBlink: true,
      scrollback: 5000,
      convertEol: true,
      fontFamily: ${JSON.stringify(terminalFont.fontFamily)},
      fontSize: ${terminalFont.fontSize},
      theme: {
        background: getCssColor('--vscode-terminal-background', getCssColor('--vscode-editor-background', '#1e1e1e')),
        foreground: getCssColor('--vscode-terminal-foreground', getCssColor('--vscode-editor-foreground', '#cccccc')),
        cursor: getCssColor('--vscode-terminalCursor-foreground', '#ffffff')
      }
    });
    const FitAddonClass = (window.FitAddon && window.FitAddon.FitAddon) || window.FitAddon;
    if (typeof FitAddonClass === 'function') {
      fitAddon = new FitAddonClass();
      term.loadAddon(fitAddon);
    }
    term.open(shellTerminalEl);
    term.onData((data) => {
      if (shellRunning) {
        vscode.postMessage({ type: 'sshShellInput', data });
      }
    });
    new ResizeObserver(() => fitTerminal()).observe(shellTerminalEl);
    return term;
  }

  function fitTerminal() {
    if (fitAddon && shellTerminalEl.classList.contains('active')) {
      try { fitAddon.fit(); } catch (error) { /* ignore */ }
    }
  }

  function getCssColor(name, fallback) {
    const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
    return value || fallback;
  }

  function writeTerminalBase64(data) {
    const binary = atob(data || '');
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    initTerminal().write(new TextDecoder('utf-8', { fatal: false }).decode(bytes));
  }

  function showShellTerminal() {
    initTerminal();
    outputPane.classList.add('shell-mode');
    shellTerminalEl.classList.add('active');
    setTimeout(() => {
      fitTerminal();
      try { term.focus(); } catch (error) { /* ignore */ }
    }, 0);
  }

  function showTextOutput() {
    outputPane.classList.remove('shell-mode');
    shellTerminalEl.classList.remove('active');
  }

  function collectFields() {
    const fields = {};
    panel.querySelectorAll('[name]').forEach((input) => {
      if (input.type === 'checkbox') {
        fields[input.name] = input.checked;
      } else if (input.type === 'number') {
        fields[input.name] = Number(input.value);
      } else {
        fields[input.name] = input.value;
      }
    });
    return fields;
  }

  function validate(fields) {
    if (!fields.host || !String(fields.host).trim()) { return 'Host is required.'; }
    if ((kind === 'ssh' || kind === 'telnet') && !String(fields.command || '').trim()) {
      return 'Command is required.';
    }
    if ((kind === 'ftp' || kind === 'sftp')) {
      const action = fields.action || 'ls';
      if ((action === 'upload' || action === 'download') && !String(fields.localPath || '').trim()) {
        return 'Local path is required.';
      }
      if (action !== 'ls' && !String(fields.remotePath || '').trim()) {
        return 'Remote path is required.';
      }
    }
    return '';
  }

  function setStatus(text, level) {
    status.textContent = text || '';
    status.className = 'status ' + (level || '');
  }

  function syncFileFields() {
    const action = panel.querySelector('[name="action"]')?.value || 'ls';
    const local = panel.querySelector('.local-field');
    const remote = panel.querySelector('.remote-field');
    const pickLocal = panel.querySelector('.pick-local');
    const pickSave = panel.querySelector('.pick-save');
    if (local) { local.style.display = (action === 'upload' || action === 'download') ? '' : 'none'; }
    if (remote) { remote.querySelector('label').textContent = action === 'ls' ? 'Remote directory' : 'Remote path'; }
    if (pickLocal) { pickLocal.style.display = action === 'upload' ? '' : 'none'; }
    if (pickSave) { pickSave.style.display = action === 'download' ? '' : 'none'; }
  }

  function escapeHtml(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function sessionLabel(session) {
    const fields = (session && session.fields) || {};
    const host = String(fields.host || '');
    const user = String(fields.user || '');
    const port = fields.port !== undefined && fields.port !== '' ? ':' + String(fields.port) : '';
    const target = user ? user + '@' + host : host;
    return (target + port) || 'Unnamed';
  }

  function renderRecentSessions() {
    const current = recentSelect.value;
    recentSelect.innerHTML = '<option value="">New session…</option>'
      + recentSessions.map(function (session, index) {
        return '<option value="' + index + '">' + escapeHtml(sessionLabel(session)) + '</option>';
      }).join('');
    const restored = Number(current);
    if (Number.isInteger(restored) && recentSessions[restored]) {
      recentSelect.value = String(restored);
    }
    removeSessionBtn.disabled = recentSessions.length === 0;
    recentField.style.display = recentSessions.length === 0 ? 'none' : '';
  }

  function prefillSession(session) {
    if (!session || !session.fields) { return; }
    const fields = session.fields;
    panel.querySelectorAll('[name]').forEach((input) => {
      if (input.type === 'checkbox') {
        input.checked = Boolean(fields[input.name]);
      } else if (fields[input.name] !== undefined && fields[input.name] !== null) {
        input.value = String(fields[input.name]);
      } else {
        input.value = '';
      }
    });
    syncFileFields();
  }

  function setFormCollapsed(collapsed) {
    main.classList.toggle('collapsed', collapsed);
    toggleFormBtn.textContent = collapsed ? 'Show Settings' : 'Hide Settings';
  }

  toggleFormBtn.addEventListener('click', () => {
    setFormCollapsed(!main.classList.contains('collapsed'));
  });

  recentSelect.addEventListener('change', () => {
    if (!recentSelect.value) { return; }
    const index = Number(recentSelect.value);
    if (Number.isInteger(index) && recentSessions[index]) {
      prefillSession(recentSessions[index]);
    }
  });

  removeSessionBtn.addEventListener('click', () => {
    if (!recentSelect.value) { return; }
    const index = Number(recentSelect.value);
    if (!Number.isInteger(index) || !recentSessions[index]) { return; }
    vscode.postMessage({ type: 'deleteRemoteSession', kind, index });
  });

  renderRecentSessions();

  panel.querySelectorAll('[name="action"]').forEach((select) => {
    select.addEventListener('change', syncFileFields);
  });
  panel.querySelectorAll('.pick-local').forEach((button) => {
    button.addEventListener('click', () => vscode.postMessage({ type: 'pickRemoteLocalFile', field: button.dataset.field }));
  });
  panel.querySelectorAll('.pick-save').forEach((button) => {
    button.addEventListener('click', () => {
      const remotePath = panel.querySelector('[name="remotePath"]')?.value || 'download.bin';
      vscode.postMessage({ type: 'pickRemoteSaveFile', field: button.dataset.field, defaultName: remotePath.split(/[\\\\/]/).pop() || 'download.bin' });
    });
  });
  runButton.addEventListener('click', () => {
    const fields = collectFields();
    const error = validate(fields);
    if (error) {
      setStatus(error, 'error');
      return;
    }
    runButton.disabled = true;
    setStatus('Running...', '');
    showTextOutput();
    lastRunFields = fields;
    vscode.postMessage({ type: 'runRemoteTool', kind, fields });
  });
  if (shellRunButton) {
    shellRunButton.addEventListener('click', () => {
      const fields = collectFields();
      if (!fields.host || !String(fields.host).trim()) {
        setStatus('Host is required.', 'error');
        return;
      }
      shellRunButton.disabled = true;
      setStatus('Opening shell panel...', '');
      lastRunFields = fields;
      vscode.postMessage({
        type: kind === 'telnet' ? 'startTelnetShell' : 'startSshShell',
        fields
      });
    });
  }
  document.getElementById('clear-output').addEventListener('click', () => {
    command.textContent = 'Ready.';
    if (shellTerminalEl.classList.contains('active') && term) {
      term.clear();
    } else {
      output.textContent = '';
      output.className = '';
    }
  });
  window.addEventListener('message', (event) => {
    const msg = event.data || {};
    if (msg.type === 'remoteToolStarted') {
      command.textContent = msg.command || 'Running...';
      output.textContent = 'Running...';
      output.className = '';
      return;
    }
    if (msg.type === 'remoteToolResult') {
      showTextOutput();
      command.textContent = msg.command || '';
      output.textContent = msg.output || '';
      output.className = msg.ok ? 'ok' : 'error';
      runButton.disabled = false;
      setStatus(msg.ok ? 'Done.' : 'Failed.', msg.ok ? 'ok' : 'error');
      if (msg.ok && lastRunFields) {
        setFormCollapsed(true);
        vscode.postMessage({ type: 'saveRemoteSession', kind, fields: lastRunFields });
      }
      return;
    }
    if (msg.type === 'remoteSessions') {
      recentSessions = Array.isArray(msg.sessions) ? msg.sessions : [];
      renderRecentSessions();
      return;
    }
    if (msg.type === 'sshShellPanelOpened') {
      if (shellRunButton) { shellRunButton.disabled = false; }
      setStatus('Shell panel opened.', 'ok');
      if (lastRunFields) {
        vscode.postMessage({ type: 'saveRemoteSession', kind, fields: lastRunFields });
      }
      return;
    }
    if (msg.type === 'telnetShellPanelOpened') {
      if (shellRunButton) { shellRunButton.disabled = false; }
      setStatus('Shell panel opened.', 'ok');
      if (lastRunFields) {
        vscode.postMessage({ type: 'saveRemoteSession', kind, fields: lastRunFields });
      }
      return;
    }
    if (msg.type === 'sshShellStarted') {
      command.textContent = msg.command || 'ssh shell';
      showShellTerminal();
      setStatus('Shell connected.', 'ok');
      return;
    }
    if (msg.type === 'sshShellData') {
      showShellTerminal();
      writeTerminalBase64(msg.data || '');
      return;
    }
    if (msg.type === 'sshShellClosed') {
      shellRunning = false;
      if (shellRunButton) { shellRunButton.textContent = 'Start Shell'; }
      if (term) { term.writeln('\\r\\n\\x1b[33mSSH shell closed' + (msg.code === null || msg.code === undefined ? '' : ' with exit code ' + msg.code) + '.\\x1b[0m'); }
      setStatus('Shell closed.', '');
      return;
    }
    if (msg.type === 'sshShellError') {
      shellRunning = false;
      if (shellRunButton) {
        shellRunButton.textContent = 'Start Shell';
        shellRunButton.disabled = false;
      }
      setStatus('Shell failed.', 'error');
      showTextOutput();
      command.textContent = 'SSH shell failed';
      output.textContent = String(msg.text || 'SSH shell failed');
      output.className = 'error';
      return;
    }
    if (msg.type === 'telnetShellError') {
      if (shellRunButton) {
        shellRunButton.textContent = 'Start Shell';
        shellRunButton.disabled = false;
      }
      setStatus('Shell failed.', 'error');
      showTextOutput();
      command.textContent = 'Telnet shell failed';
      output.textContent = String(msg.text || 'Telnet shell failed');
      output.className = 'error';
      return;
    }
    if (msg.type === 'remoteFilePicked') {
      const input = panel.querySelector('[name="' + msg.field + '"]');
      if (input) { input.value = msg.value || ''; }
    }
  });
  syncFileFields();
</script>
</body>
</html>`;
}

function buildRemoteToolPanel(kind: RemoteToolKind): string {
  switch (kind) {
    case 'ssh':
      return buildRemoteToolPanelHtml('ssh', 'root', 22, `
        <div class="field"><label>Command</label><textarea name="command">uname -a</textarea></div>
        <div class="field"><label>Private key</label><input name="keyFile" placeholder="Optional key path"></div>
        <label class="field inline"><input type="checkbox" name="getPty"> Request PTY</label>
        <label class="field inline"><input type="checkbox" name="strictHostKeyChecking"> Strict host key checking</label>
      `);
    case 'telnet':
      return buildRemoteToolPanelHtml('telnet', 'admin', 23, `
        <div class="field"><label>Command</label><textarea name="command">help</textarea></div>
        <div class="grid">
          <div class="field"><label>Shell prompt</label><input name="prompt" value="# "></div>
          <div class="field"><label>Encoding</label><input name="encoding" value="utf-8"></div>
        </div>
        <div class="grid">
          <div class="field"><label>Login prompt</label><input name="loginPrompt" value="login: "></div>
          <div class="field"><label>Password prompt</label><input name="passwordPrompt" value="Password: "></div>
        </div>
      `);
    case 'rdp':
      return buildRemoteToolPanelHtml('rdp', 'Administrator', 3389, `
        <label class="field inline"><input type="checkbox" name="fullscreen"> Fullscreen</label>
        <label class="field inline"><input type="checkbox" name="printCommand"> Print native command only</label>
      `, false);
    case 'ftp':
      return buildRemoteToolPanelHtml('ftp', 'demo', 21, buildRemoteFileFieldsHtml('ftp'));
    case 'sftp':
      return buildRemoteToolPanelHtml('sftp', 'root', 22, `
        ${buildRemoteFileFieldsHtml('sftp')}
        <div class="field"><label>Private key</label><input name="keyFile" placeholder="Optional key path"></div>
        <label class="field inline"><input type="checkbox" name="strictHostKeyChecking"> Strict host key checking</label>
      `);
  }
}

function buildRemoteToolPanelHtml(kind: RemoteToolKind, defaultUser: string, defaultPort: number, body: string, includeTimeout = true): string {
  const shellButton = kind === 'ssh' || kind === 'telnet'
    ? '<button class="shell-run" type="button">Start Shell</button>'
    : '';
  return `<div class="panel" data-kind="${kind}">
    <div class="grid">
      <div class="field"><label>Host</label><input name="host" value="192.168.0.1" placeholder="IP or hostname"></div>
      <div class="field"><label>Port</label><input name="port" type="number" min="1" value="${defaultPort}"></div>
    </div>
    <div class="grid">
      <div class="field"><label>User</label><input name="user" value="${escapeHtml(defaultUser)}" placeholder="Optional"></div>
      <div class="field"><label>Password</label><input name="password" type="password" placeholder="Optional"></div>
    </div>
    ${includeTimeout ? '<div class="field"><label>Timeout seconds</label><input name="timeout" type="number" min="1" value="10"></div>' : ''}
    ${body}
    <div class="actions">
      <button class="run">Run ${remoteToolLabel(kind)}</button>
      ${shellButton}
      <span class="status"></span>
    </div>
  </div>`;
}

function buildRemoteFileFieldsHtml(kind: 'ftp' | 'sftp'): string {
  const defaultRemote = kind === 'ftp' ? '/upload' : '/tmp';
  return `<div class="field">
      <label>Action</label>
      <select name="action">
        <option value="ls">List directory</option>
        <option value="upload">Upload file</option>
        <option value="download">Download file</option>
        <option value="delete">Delete file</option>
      </select>
    </div>
    ${kind === 'ftp' ? '<label class="field inline"><input type="checkbox" name="passive" checked> Passive mode</label>' : ''}
    <div class="field remote-field"><label>Remote directory</label><input name="remotePath" value="${defaultRemote}"></div>
    <div class="field local-field">
      <label>Local path</label>
      <div class="path-row">
        <input name="localPath" placeholder="Choose or type a local path">
        <button class="secondary pick-local" data-field="localPath" type="button">Browse</button>
        <button class="secondary pick-save" data-field="localPath" type="button">Save As</button>
      </div>
    </div>`;
}

async function openSshTool(): Promise<void> {
  const target = await askRemoteHost({
    title: 'probeX: Open SSH Tool',
    hostPrompt: 'Enter SSH host, for example 192.168.1.10',
    defaultPort: 22,
    defaultUser: 'root',
  });
  if (!target) {
    return;
  }
  const command = await vscode.window.showInputBox({
    title: 'probeX: Open SSH Tool',
    prompt: '输入要执行的远程命令',
    value: 'uname -a',
  });
  if (!command) {
    return;
  }
  const keyFile = await vscode.window.showInputBox({
    title: 'probeX: Open SSH Tool',
    prompt: 'Optional: enter private key path. Leave empty to skip -i.',
    value: '',
  });
  const password = !keyFile?.trim()
    ? await vscode.window.showInputBox({
      title: 'probeX: Open SSH Tool',
      prompt: 'Optional: enter SSH password. Leave empty for interactive or key-based login.',
      password: true,
      value: '',
    })
    : '';
  const args = ['tool', 'ssh', target.host, '--port', String(target.port), '--command', command];
  if (target.user) {
    args.push('--user', target.user);
  }
  if (keyFile?.trim()) {
    args.push('--key-file', keyFile.trim());
  } else if (password?.trim()) {
    args.push('--password', password.trim());
  }
  await openCliTerminalForArgs(`probeX SSH ${target.host}`, args);
}

async function openTelnetTool(): Promise<void> {
  const target = await askRemoteHost({
    title: 'probeX: Open Telnet Tool',
    hostPrompt: 'Enter Telnet host, for example 192.168.1.20',
    defaultPort: 23,
    defaultUser: 'admin',
  });
  if (!target) {
    return;
  }
  const command = await vscode.window.showInputBox({
    title: 'probeX: Open Telnet Tool',
    prompt: 'Enter the remote command to run',
    value: 'help',
  });
  if (!command) {
    return;
  }
  const prompt = await vscode.window.showInputBox({
    title: 'probeX: Open Telnet Tool',
    prompt: 'Enter the device shell prompt used to detect command completion',
    value: '# ',
  });
  if (prompt === undefined) {
    return;
  }
  const password = await vscode.window.showInputBox({
    title: 'probeX: Open Telnet Tool',
    prompt: 'Optional Telnet password. Leave empty if not needed.',
    password: true,
    value: '',
  });
  const args = ['tool', 'telnet', target.host, '--port', String(target.port), '--command', command, '--prompt', prompt];
  if (target.user) {
    args.push('--user', target.user);
  }
  if (password?.trim()) {
    args.push('--password', password.trim());
  }
  await openCliTerminalForArgs(`probeX Telnet ${target.host}`, args);
}

async function openRdpTool(): Promise<void> {
  const target = await askRemoteHost({
    title: 'probeX: Open RDP Tool',
    hostPrompt: 'Enter RDP host, for example 192.168.1.30',
    defaultPort: 3389,
    defaultUser: 'Administrator',
  });
  if (!target) {
    return;
  }
  const mode = await vscode.window.showQuickPick(
    [
      { label: 'Launch now', value: 'launch' },
      { label: 'Print mstsc command only', value: 'print' },
    ],
    {
      title: 'probeX: Open RDP Tool',
      placeHolder: '选择如何打开 RDP 工具',
    },
  );
  if (!mode) {
    return;
  }
  const fullscreen = await vscode.window.showQuickPick(
    [
      { label: '窗口模式', value: 'windowed' },
      { label: '全屏模式', value: 'fullscreen' },
    ],
    {
      title: 'probeX: Open RDP Tool',
      placeHolder: '选择 RDP 打开模式',
    },
  );
  if (!fullscreen) {
    return;
  }
  const args = ['tool', 'rdp', target.host, '--port', String(target.port)];
  if (target.user) {
    args.push('--user', target.user);
  }
  if (fullscreen.value === 'fullscreen') {
    args.push('--fullscreen');
  }
  if (mode.value === 'print') {
    args.push('--print-command');
  }
  await openCliTerminalForArgs(`probeX RDP ${target.host}`, args);
}

async function openFtpTool(): Promise<void> {
  await openFileTransferTool('ftp');
}

async function openSftpTool(): Promise<void> {
  await openFileTransferTool('sftp');
}

async function openFileTransferTool(kind: 'ftp' | 'sftp'): Promise<void> {
  const target = await askRemoteHost({
    title: `probeX: Open ${kind.toUpperCase()} Tool`,
    hostPrompt: `Enter ${kind.toUpperCase()} host, for example 192.168.1.${kind === 'ftp' ? '40' : '50'}` ,
    defaultPort: kind === 'ftp' ? 21 : 22,
    defaultUser: kind === 'ftp' ? 'demo' : 'root',
  });
  if (!target) {
    return;
  }
  const action = await vscode.window.showQuickPick(
    [
      { label: 'List directory', value: 'ls' },
      { label: 'Upload file', value: 'upload' },
      { label: 'Download file', value: 'download' },
      { label: 'Delete file', value: 'delete' },
    ],
    {
      title: `probeX: Open ${kind.toUpperCase()} Tool`,
      placeHolder: '选择要执行的文件操作',
    },
  );
  if (!action) {
    return;
  }
  const password = await vscode.window.showInputBox({
    title: `probeX: Open ${kind.toUpperCase()} Tool`,
    prompt: `Optional: enter ${kind.toUpperCase()} password. Leave empty to omit it.`,
    password: true,
    value: '',
  });
  const args = ['tool', kind, action.value, target.host, '--port', String(target.port)];
  if (target.user) {
    args.push('--user', target.user);
  }
  if (password?.trim()) {
    args.push('--password', password.trim());
  }
  if (kind === 'sftp') {
    const keyFile = await vscode.window.showInputBox({
      title: `probeX: Open ${kind.toUpperCase()} Tool`,
      prompt: 'Optional: enter private key path. Leave empty to skip -i.',
      value: '',
    });
    if (keyFile?.trim()) {
      args.push('--key-file', keyFile.trim());
    }
  }

  if (action.value === 'ls') {
    const remotePath = await vscode.window.showInputBox({
      title: `probeX: Open ${kind.toUpperCase()} Tool`,
      prompt: '输入远程目录路径',
      value: '.',
    });
    if (!remotePath) {
      return;
    }
    args.push('--path', remotePath);
  } else if (action.value === 'upload') {
    const localFile = await vscode.window.showOpenDialog({
      title: `Select local file for ${kind.toUpperCase()} upload`,
      canSelectMany: false,
      canSelectFiles: true,
      canSelectFolders: false,
    });
    if (!localFile?.length) {
      return;
    }
    const remotePath = await vscode.window.showInputBox({
      title: `probeX: Open ${kind.toUpperCase()} Tool`,
      prompt: '输入远程目标文件路径',
      value: kind === 'ftp' ? '/upload/file.bin' : '/tmp/file.bin',
    });
    if (!remotePath) {
      return;
    }
    args.push(localFile[0].fsPath, remotePath);
  } else if (action.value === 'download') {
    const remotePath = await vscode.window.showInputBox({
      title: `probeX: Open ${kind.toUpperCase()} Tool`,
      prompt: '输入远程文件路径',
      value: kind === 'ftp' ? '/upload/result.txt' : '/tmp/result.txt',
    });
    if (!remotePath) {
      return;
    }
    const localPath = await vscode.window.showInputBox({
      title: `probeX: Open ${kind.toUpperCase()} Tool`,
      prompt: '输入本地保存路径',
      value: path.join(resolveProjectRoot(getConfig()), path.basename(remotePath)),
    });
    if (!localPath) {
      return;
    }
    args.push(remotePath, localPath);
  } else {
    const remotePath = await vscode.window.showInputBox({
      title: `probeX: Open ${kind.toUpperCase()} Tool`,
      prompt: '输入要删除的远程文件路径',
      value: kind === 'ftp' ? '/upload/old.txt' : '/tmp/old.txt',
    });
    if (!remotePath) {
      return;
    }
    args.push(remotePath);
  }

  await openCliTerminalForArgs(`probeX ${kind.toUpperCase()} ${target.host}`, args);
}

async function sendAtCommand(): Promise<void> {
  const port = await askPort();
  if (!port) {
    return;
  }
  const command = await vscode.window.showInputBox({
    title: 'probeX: Send AT Command',
    prompt: '输入要发送的 AT/文本命令',
    value: 'AT+CSQ',
  });
  if (!command) {
    return;
  }
  const baud = await askBaudrate();
  if (!baud) {
    return;
  }
  const cfg = getConfig();
  const args = ['send', port, command, '--baud', String(baud)];
  appendSerialOptions(args, cfg, { includeLineEnding: true });
  await showCliOutput(`probeX Send - ${port}`, args);
}

async function sendHexBytes(): Promise<void> {
  const port = await askPort();
  if (!port) {
    return;
  }
  const hex = await vscode.window.showInputBox({
    title: 'probeX: Send HEX Bytes',
    prompt: '例如: 41 54 0D 0A',
    value: '41 54 0D 0A',
  });
  if (!hex) {
    return;
  }
  const baud = await askBaudrate();
  if (!baud) {
    return;
  }
  const cfg = getConfig();
  const args = ['send', port, hex, '--baud', String(baud), '--hex'];
  appendSerialOptions(args, cfg, { includeLineEnding: false });
  await showCliOutput(`probeX Send HEX - ${port}`, args);
}

async function sendCommandFile(): Promise<void> {
  const port = await askPort();
  if (!port) {
    return;
  }
  await sendFileOnPort(port);
}

async function sendFileOnPort(port: string, baudrate?: number): Promise<void> {
  const cfg = getConfig();
  const root = resolveProjectRoot(cfg);
  const mode = await vscode.window.showQuickPick(
    [
      {
        label: 'Command file',
        description: 'Send one text command per line',
        protocol: 'commands',
      },
      {
        label: 'Raw bytes',
        description: 'Stream the local file directly to serial',
        protocol: 'raw',
      },
      {
        label: 'XMODEM',
        description: 'Wait for receiver handshake, then send XMODEM blocks',
        protocol: 'xmodem',
      },
      {
        label: 'YMODEM',
        description: 'Send filename and size with YMODEM single-file transfer',
        protocol: 'ymodem',
      },
      {
        label: 'ZMODEM',
        description: 'Use external sz/lrzsz through the serial port',
        protocol: 'zmodem',
      },
    ],
    {
      title: 'probeX: Send File',
      placeHolder: 'Choose how to send the local file',
    },
  );
  if (!mode) {
    return;
  }
  const files = await vscode.window.showOpenDialog({
    title: mode.protocol === 'commands' ? 'Select command file' : 'Select local file to transfer',
    defaultUri: vscode.Uri.file(root),
    canSelectMany: false,
    filters: mode.protocol === 'commands' ? { Text: ['txt', 'at', 'cmd'], All: ['*'] } : { All: ['*'] },
  });
  if (!files?.length) {
    return;
  }
  const baud = baudrate ?? await askBaudrate();
  if (!baud) {
    return;
  }
  const args = mode.protocol === 'commands'
    ? ['send-file', port, files[0].fsPath, '--baud', String(baud)]
    : ['transfer-file', port, files[0].fsPath, '--baud', String(baud), '--protocol', mode.protocol];
  appendSerialOptions(args, cfg, { includeLineEnding: mode.protocol === 'commands' });
  const terminal = createCliTerminal(`probeX Send File ${port}`, root);
  terminal.show();
  terminal.sendText(buildTerminalCommand(args, cfg, root));
}

async function captureLogs(): Promise<void> {
  const cfg = getConfig();
  const root = resolveProjectRoot(cfg);
  const port = await askPort();
  if (!port) {
    return;
  }
  const baud = await askBaudrate();
  if (!baud) {
    return;
  }
  const duration = await vscode.window.showInputBox({
    title: 'probeX: Capture Logs',
    prompt: '閲囬泦绉掓暟锛涚暀绌鸿〃绀烘墜鍔?Ctrl+C 鍋滄',
    value: '60',
    validateInput: (value) => value === '' || Number(value) > 0 ? undefined : '请输入正数或留空',
  });
  if (duration === undefined) {
    return;
  }
  const logDir = resolveLogDir(cfg);
  fs.mkdirSync(logDir, { recursive: true });
  const output = path.join(logDir, `capture_${sanitizeName(port)}_${Date.now()}.log`);
  const args = ['capture', port, '--baud', String(baud), '-o', output];
  appendSerialOptions(args, cfg, { includeLineEnding: false });
  if (duration.trim()) {
    args.push('--duration', duration.trim());
  }
  const terminal = createCliTerminal(`probeX Capture ${port}`, root);
  terminal.show();
  terminal.sendText(buildTerminalCommand(args, cfg, root));
}

async function packLogContext(): Promise<void> {
  const root = resolveProjectRoot(getConfig());
  const log = await pickLogFile(root);
  if (!log) {
    return;
  }
  const output = path.join(root, 'sessions', `context_${Date.now()}.md`);
  await showCliOutput('probeX Pack Context', ['pack-context', log.fsPath, '-o', output]);
  const doc = await vscode.workspace.openTextDocument(output);
  await vscode.window.showTextDocument(doc);
}

async function scanLog(): Promise<void> {
  const root = resolveProjectRoot(getConfig());
  const log = await pickLogFile(root);
  if (!log) {
    return;
  }
  await showCliOutput(`probeX Scan - ${path.basename(log.fsPath)}`, ['scan', log.fsPath]);
}

async function skillSearch(): Promise<void> {
  const query = await vscode.window.showInputBox({
    title: 'probeX: Search Skill KB',
    prompt: '输入 API/AT/错误码关键词',
    value: 'Ql_UART_Open',
  });
  if (!query) {
    return;
  }
  await showCliOutput(`probeX Skill Search - ${query}`, ['skill-search', query]);
}

async function openQuickCommandPanel(): Promise<void> {
  const session = activeWebviewSerialSession;
  if (!session || session.bridge.killed || session.bridge.stdin.destroyed) {
    vscode.window.showErrorMessage(
      'Please open probeX: Open Webview Serial Terminal before using the AT command panel.'
    );
    return;
  }

  const cfg = getConfig();
  const filePath = ensureQuickCommandFile(resolveQuickCommandFilePath(cfg, session.root));
  let commands: QuickCommandEntry[];
  try {
    commands = loadQuickCommands(filePath);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    vscode.window.showErrorMessage(`probeX: Failed to read AT command list: ${message}`);
    return;
  }

  if (commands.length === 0) {
    vscode.window.showWarningMessage(`probeX: ${cfg.defaultQuickFile} 中没有可用的 AT 命令。`);
    return;
  }

  const recentNames = getRecentQuickCommandNames();
  const items = buildQuickCommandPickItems(commands, recentNames);
  const picked = await vscode.window.showQuickPick(items, {
    title: `probeX: AT Command Panel (${session.port} @ ${session.baudrate})`,
    placeHolder: 'Select an AT command and send it directly to the current Webview serial terminal',
    matchOnDescription: true,
    matchOnDetail: true,
  });

  if (!isQuickCommandPickItem(picked)) {
    return;
  }

  await session.reveal();
  session.bridge.stdin.write(Buffer.from(`${picked.entry.command}\r\n`, 'utf8'));
  await rememberRecentQuickCommand(picked.entry.name);
  vscode.window.setStatusBarMessage(
    `probeX 已发送 ${picked.entry.name}: ${picked.entry.command}`,
    3000
  );
}

async function openQuickFile(rootOverride?: string): Promise<void> {
  const cfg = getConfig();
  const filePath = ensureQuickCommandFile(resolveQuickCommandFilePath(cfg, rootOverride));
  const doc = await vscode.workspace.openTextDocument(filePath);
  await vscode.window.showTextDocument(doc);
}

async function openHighlightSettings(): Promise<void> {
  await vscode.commands.executeCommand('workbench.action.openSettings', 'probex.webviewHighlightRules');
}

async function openLogsFolder(): Promise<void> {
  const cfg = getConfig();
  const root = resolveProjectRoot(cfg);
  const logDir = resolveLogDir(cfg);
  fs.mkdirSync(logDir, { recursive: true });
  await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(logDir), { forceNewWindow: false });
}

async function openDataDir(): Promise<void> {
  const dir = resolveDataDir(getConfig());
  fs.mkdirSync(dir, { recursive: true });
  await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(dir), { forceNewWindow: false });
}

interface ConfigBundle {
  kind: 'probex-config';
  version: 1;
  exportedAt: string;
  quickCommands: Array<{ name: string; command: string; group: string }>;
  webviewHighlightRules: WebviewHighlightRule[];
  settings: Record<string, unknown>;
}

const CONFIG_BUNDLE_SETTING_KEYS: Array<keyof ExtensionConfig> = [
  'defaultBaudrate',
  'defaultBytesize',
  'defaultParity',
  'defaultStopbits',
  'defaultLineEnding',
  'defaultXonxoff',
  'defaultRtscts',
  'defaultDsrdtr',
  'defaultDtr',
  'defaultRts',
  'webviewFontFamily',
  'webviewFontSize',
  'webviewScrollback',
  'trackReportDir',
  'trackWindowSize',
  'webviewImeSafeMode',
  'recentSerialLimit',
  'scriptLineDelay',
  'defaultAiPlugin',
];

function resolveBackupsDir(cfg: ExtensionConfig): string {
  const dir = workspaceSubdir(cfg, BACKUPS_DIR_NAME);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function renderQuickCommandsToText(entries: Array<{ name: string; command: string; group: string }>): string {
  const byGroup = new Map<string, Array<{ name: string; command: string }>>();
  for (const entry of entries) {
    const group = entry.group || 'Basic';
    const list = byGroup.get(group) ?? [];
    list.push({ name: entry.name, command: entry.command });
    byGroup.set(group, list);
  }
  const sections: string[] = ['# Quick AT Commands'];
  for (const [group, commands] of byGroup.entries()) {
    sections.push('', `## ${group}`, '');
    for (const command of commands) {
      sections.push(`- ${command.name}=${command.command}`);
    }
  }
  return `${sections.join('\n')}\n`;
}

async function exportConfig(): Promise<void> {
  try {
    const cfg = getConfig();
    const quickFile = ensureQuickCommandFile(resolveQuickCommandFilePath(cfg), cfg);
    const quickCommands = loadQuickCommandsForWebview(quickFile).map((entry) => ({
      name: entry.name,
      command: entry.command,
      group: entry.group,
    }));

    const settings: Record<string, unknown> = {};
    for (const key of CONFIG_BUNDLE_SETTING_KEYS) {
      settings[key] = cfg[key];
    }

    const bundle: ConfigBundle = {
      kind: 'probex-config',
      version: 1,
      exportedAt: new Date().toISOString(),
      quickCommands,
      webviewHighlightRules: cfg.webviewHighlightRules,
      settings,
    };

    const filePath = path.join(resolveBackupsDir(cfg), `probex-config-${formatFileTimestamp(new Date())}.json`);
    fs.writeFileSync(filePath, JSON.stringify(bundle, null, 2), 'utf8');
    const picked = await vscode.window.showInformationMessage(
      `probeX: Config exported (${quickCommands.length} commands).`,
      'Reveal File',
    );
    if (picked === 'Reveal File') {
      await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(filePath));
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    vscode.window.showErrorMessage(`probeX: Failed to export config: ${message}`);
  }
}

async function importConfig(): Promise<void> {
  const files = await vscode.window.showOpenDialog({
    title: 'probeX: Import Config',
    filters: { 'probeX Config': ['json'], 'All Files': ['*'] },
    canSelectMany: false,
  });
  if (!files || files.length === 0) {
    return;
  }

  let bundle: unknown;
  try {
    bundle = JSON.parse(fs.readFileSync(files[0].fsPath, 'utf8'));
  } catch {
    vscode.window.showErrorMessage('probeX: Invalid config file (not valid JSON).');
    return;
  }

  if (!bundle || typeof bundle !== 'object' || !CONFIG_BUNDLE_KINDS.includes((bundle as ConfigBundle).kind)) {
    vscode.window.showErrorMessage('probeX: Unsupported config file (missing probex-config marker).');
    return;
  }

  const parsed = bundle as Partial<ConfigBundle>;
  const quickCommands = Array.isArray(parsed.quickCommands) ? parsed.quickCommands : [];
  const highlightRules = Array.isArray(parsed.webviewHighlightRules) ? parsed.webviewHighlightRules : [];
  const settings = (parsed.settings && typeof parsed.settings === 'object') ? parsed.settings : {};

  const confirm = await vscode.window.showWarningMessage(
    `probeX: Import will overwrite your quick commands and highlight rules. A backup of the current state is saved first. Continue?`,
    { modal: true },
    'Import',
  );
  if (confirm !== 'Import') {
    return;
  }

  try {
    const cfg = getConfig();
    const backupsDir = resolveBackupsDir(cfg);

    // Back up current state before overwriting.
    const quickFile = resolveQuickCommandFilePath(cfg);
    if (fs.existsSync(quickFile)) {
      fs.copyFileSync(quickFile, path.join(backupsDir, `pre-import-quick-${formatFileTimestamp(new Date())}.txt`));
    }
    if (cfg.webviewHighlightRules.length > 0) {
      fs.writeFileSync(
        path.join(backupsDir, `pre-import-highlights-${formatFileTimestamp(new Date())}.json`),
        JSON.stringify(cfg.webviewHighlightRules, null, 2),
        'utf8',
      );
    }

    // Overwrite quick commands.
    fs.mkdirSync(path.dirname(quickFile), { recursive: true });
    fs.writeFileSync(quickFile, renderQuickCommandsToText(quickCommands), 'utf8');

    // Apply highlight rules and settings.
    const config = vscode.workspace.getConfiguration('probex');
    await config.update('webviewHighlightRules', highlightRules, vscode.ConfigurationTarget.Global);
    for (const [key, value] of Object.entries(settings)) {
      if (CONFIG_BUNDLE_SETTING_KEYS.includes(key as keyof ExtensionConfig)) {
        await config.update(key, value, vscode.ConfigurationTarget.Global);
      }
    }

    const picked = await vscode.window.showInformationMessage(
      `probeX: Config imported (${quickCommands.length} commands, ${highlightRules.length} highlight rules).`,
      'Open Data Directory',
    );
    if (picked === 'Open Data Directory') {
      await openDataDir();
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    vscode.window.showErrorMessage(`probeX: Failed to import config: ${message}`);
  }
}

interface ScriptFileData {
  lines: string[];
  delay: number;
  filename: string;
}

async function pickAndReadScriptFile(): Promise<ScriptFileData | undefined> {
  const files = await vscode.window.showOpenDialog({
    title: 'probeX: Select Script File',
    filters: { 'Script Files': ['txt'], 'All Files': ['*'] },
    canSelectMany: false,
  });
  if (!files || files.length === 0) {
    return undefined;
  }
  const filePath = files[0].fsPath;
  const raw = fs.readFileSync(filePath, 'utf8');
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#'));
  if (lines.length === 0) {
    vscode.window.showWarningMessage('probeX: Script file is empty or contains only comments.');
    return undefined;
  }
  const cfg = getConfig();
  return {
    lines,
    delay: cfg.scriptLineDelay,
    filename: path.basename(filePath),
  };
}

async function runScriptCommand(): Promise<void> {
  // Check for active sidebar bridge
  const sidebarBridge = sidebarProviderInstance?.getBridge();
  if (sidebarBridge && !sidebarBridge.killed) {
    const scriptData = await pickAndReadScriptFile();
    if (scriptData) {
      sidebarProviderInstance?.postRunScript(scriptData);
    }
    return;
  }
  // Check for active webview panel session
  const session = activeWebviewSerialSession;
  if (session && !session.bridge.killed) {
    const scriptData = await pickAndReadScriptFile();
    if (scriptData) {
      session.webview.postMessage({ type: 'runScript', lines: scriptData.lines, delay: scriptData.delay, filename: scriptData.filename });
    }
    return;
  }
  vscode.window.showWarningMessage('No active serial connection. Connect to a serial port first.');
}

async function pickObserveConfigFile(): Promise<string | undefined> {
  const cfg = getConfig();
  const root = resolveProjectRoot(cfg);
  const files = await vscode.window.showOpenDialog({
    title: 'probeX: Select observe.yaml',
    defaultUri: vscode.Uri.file(root),
    filters: { 'Observe YAML': ['yaml', 'yml'], 'All Files': ['*'] },
    canSelectMany: false,
  });
  return files?.[0]?.fsPath;
}

async function runObserveCommand(options: {
  port?: string;
  baudrate?: number;
  disconnectCurrent?: () => void;
} = {}): Promise<void> {
  const configPath = await pickObserveConfigFile();
  if (!configPath) {
    return;
  }

  if (options.disconnectCurrent) {
    const choice = await vscode.window.showWarningMessage(
      'probeX Observe opens the serial port in a separate terminal. The current Webview connection may block it.',
      'Disconnect and Observe',
      'Run Anyway',
      'Cancel',
    );
    if (!choice || choice === 'Cancel') {
      return;
    }
    if (choice === 'Disconnect and Observe') {
      options.disconnectCurrent();
    }
  }

  const args = ['observe', '--config', configPath];
  if (options.port) {
    args.push('--port', options.port);
  }
  if (options.baudrate) {
    args.push('--baud', String(options.baudrate));
  }
  await openCliTerminalForArgs('probeX Observe', args);
}

async function openCliTerminalForArgs(name: string, args: string[]): Promise<void> {
  const cfg = getConfig();
  const root = resolveProjectRoot(cfg);
  const terminal = createCliTerminal(name, root);
  terminal.show();
  terminal.sendText(buildTerminalCommand(args, cfg, root));
}

async function askRemoteHost(options: {
  title: string;
  hostPrompt: string;
  defaultPort: number;
  defaultUser: string;
}): Promise<{ host: string; port: number; user: string } | undefined> {
  const host = await vscode.window.showInputBox({
    title: options.title,
    prompt: options.hostPrompt,
    value: '192.168.1.10',
  });
  if (!host?.trim()) {
    return undefined;
  }
  const portText = await vscode.window.showInputBox({
    title: options.title,
    prompt: 'Enter port number',
    value: String(options.defaultPort),
    validateInput: (value) => Number(value) > 0 ? undefined : 'Enter a valid port number',
  });
  if (!portText) {
    return undefined;
  }
  const user = await vscode.window.showInputBox({
    title: options.title,
    prompt: 'Optional: enter username. Leave empty to omit --user.',
    value: options.defaultUser,
  });
  if (user === undefined) {
    return undefined;
  }
  return { host: host.trim(), port: Number(portText), user: user.trim() };
}

async function showCliOutput(title: string, args: string[]): Promise<void> {
  try {
    const output = await runCli(args);
    const doc = await vscode.workspace.openTextDocument({
      language: 'text',
      content: output || '(no output)',
    });
    await vscode.window.showTextDocument(doc, { preview: false });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    vscode.window.showErrorMessage(`${title} failed: ${message}`);
  }
}

async function appHealth(): Promise<void> {
  try {
    const response = await postAppJson('/api/health', undefined, 'GET');
    vscode.window.showInformationMessage(`probeX App is online: ${response.appName ?? 'probeX'} ${response.version ?? ''}`.trim());
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    vscode.window.showErrorMessage(`probeX App health check failed: ${message}`);
  }
}

async function sendCurrentFileToApp(): Promise<void> {
  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    vscode.window.showWarningMessage('probeX: Open a file before sending it to the desktop app.');
    return;
  }

  const document = editor.document;
  const payload = {
    source: 'vscode',
    workspaceKind: vscode.env.remoteName ? `remote-${vscode.env.remoteName}` : 'local',
    workspaceName: vscode.workspace.name ?? '',
    path: document.uri.fsPath,
    uri: document.uri.toString(),
    language: document.languageId,
    content: document.getText(),
    selection: null,
    metadata: await buildBridgeMetadata(document.uri),
  };

  await sendContextPayload('/api/context/file', payload, 'current file');
}

async function sendSelectionToApp(): Promise<void> {
  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    vscode.window.showWarningMessage('probeX: Select code or log text before sending it to the desktop app.');
    return;
  }

  const selection = editor.selection;
  const selectedText = editor.document.getText(selection);
  if (!selectedText.trim()) {
    vscode.window.showWarningMessage('probeX: Selection is empty.');
    return;
  }

  const payload = {
    source: 'vscode',
    workspaceKind: vscode.env.remoteName ? `remote-${vscode.env.remoteName}` : 'local',
    workspaceName: vscode.workspace.name ?? '',
    path: editor.document.uri.fsPath,
    uri: editor.document.uri.toString(),
    language: editor.document.languageId,
    content: selectedText,
    range: {
      startLine: selection.start.line + 1,
      startCharacter: selection.start.character,
      endLine: selection.end.line + 1,
      endCharacter: selection.end.character,
    },
    metadata: await buildBridgeMetadata(editor.document.uri),
  };

  await sendContextPayload('/api/context/selection', payload, 'selection');
}

async function sendWorkspaceContextToApp(): Promise<void> {
  const openFiles = vscode.workspace.textDocuments
    .filter((document) => document.uri.scheme !== 'output' && document.uri.scheme !== 'debug')
    .map((document) => document.uri.fsPath);
  const diagnostics = vscode.languages.getDiagnostics()
    .flatMap(([uri, items]) => items.slice(0, 20).map((item) => ({
      path: uri.fsPath,
      severity: vscode.DiagnosticSeverity[item.severity],
      message: item.message,
      line: item.range.start.line + 1,
    })))
    .slice(0, 200);
  const payload = {
    source: 'vscode',
    workspaceKind: vscode.env.remoteName ? `remote-${vscode.env.remoteName}` : 'local',
    workspaceName: vscode.workspace.name ?? '',
    rootPaths: (vscode.workspace.workspaceFolders ?? []).map((folder) => folder.uri.fsPath),
    openFiles,
    diagnostics,
  };

  await sendContextPayload('/api/context/workspace', payload, 'workspace context');
}

async function sendContextPayload(pathname: string, payload: unknown, label: string): Promise<void> {
  try {
    const response = await postAppJson(pathname, payload);
    vscode.window.showInformationMessage(`probeX: Sent ${label} to desktop app (${response.contextId ?? 'accepted'}).`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    vscode.window.showErrorMessage(`probeX: Failed to send ${label} to desktop app. ${message}`);
  }
}

async function buildBridgeMetadata(uri: vscode.Uri): Promise<Record<string, unknown>> {
  const folder = vscode.workspace.getWorkspaceFolder(uri);
  return {
    remoteName: vscode.env.remoteName ?? '',
    workspaceFolder: folder?.uri.fsPath ?? '',
    extensionHostKind: vscode.env.remoteName ? 'remote-workspace' : 'local-ui',
  };
}

function postAppJson(pathname: string, payload?: unknown, method: 'GET' | 'POST' = 'POST'): Promise<Record<string, unknown>> {
  const cfg = getConfig();
  const body = payload === undefined ? '' : JSON.stringify(payload);
  const headers: Record<string, string | number> = {
    'x-probex-client': 'vscode-bridge',
  };
  if (body) {
    headers['content-type'] = 'application/json';
    headers['content-length'] = Buffer.byteLength(body);
  }
  if (cfg.appToken) {
    headers['x-probex-token'] = cfg.appToken;
  }

  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: cfg.appHost || '127.0.0.1',
      port: cfg.appPort || 38471,
      path: pathname,
      method,
      headers,
      timeout: 5000,
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let parsed: Record<string, unknown>;
        try {
          parsed = text ? JSON.parse(text) as Record<string, unknown> : {};
        } catch (error) {
          reject(new Error(`Invalid app response: ${error instanceof Error ? error.message : String(error)}`));
          return;
        }
        if ((res.statusCode ?? 500) >= 400) {
          const appError = parsed.error as { message?: string } | undefined;
          reject(new Error(appError?.message || `HTTP ${res.statusCode}`));
          return;
        }
        resolve(parsed);
      });
    });
    req.on('timeout', () => {
      req.destroy(new Error('Desktop app request timed out'));
    });
    req.on('error', reject);
    if (body) {
      req.write(body);
    }
    req.end();
  });
}

function runCli(args: string[]): Promise<string> {
  const cfg = getConfig();
  const root = resolveProjectRoot(cfg);
  const { command, finalArgs, env } = buildExecCommand(args, cfg, root);
  return new Promise((resolve, reject) => {
    cp.execFile(command, finalArgs, { cwd: root, env, timeout: CLI_EXEC_TIMEOUT_MS, windowsHide: true }, (error, stdout, stderr) => {
      const output = [stdout, stderr].filter(Boolean).join('\n');
      if (error) {
        reject(new Error(output || error.message));
        return;
      }
      resolve(stdout || stderr);
    });
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function loadPortTreeData(options: { force?: boolean; enrich?: boolean } = {}): Promise<{ ports: SerialPortInfo[]; groups: SerialPortGroup[] }> {
  const enrich = options.enrich !== false;
  const cfg = getConfig();
  const root = resolveProjectRoot(cfg);
  const key = JSON.stringify({
    root,
    pythonPath: cfg.pythonPath,
    useInstalledCli: cfg.useInstalledCli,
    activateVenv: cfg.activateVenv,
    enrich,
  });
  const now = Date.now();
  if (!options.force && portTreeCache && portTreeCache.key === key) {
    if (now - portTreeCache.timestamp < PORT_TREE_CACHE_TTL_MS) {
      return { ports: portTreeCache.ports, groups: portTreeCache.groups };
    }
    void refreshPortTreeData(key, enrich).catch(() => {
      // A stale cache is still better than blocking the terminal open path.
    });
    return { ports: portTreeCache.ports, groups: portTreeCache.groups };
  }

  if (!options.force && portTreeRefreshInFlight?.key === key) {
    return portTreeRefreshInFlight.promise;
  }

  return refreshPortTreeData(key, enrich);
}

async function refreshPortTreeData(key: string, enrich: boolean): Promise<{ ports: SerialPortInfo[]; groups: SerialPortGroup[] }> {
  if (portTreeRefreshInFlight?.key === key) {
    return portTreeRefreshInFlight.promise;
  }
  const promise = scanPortTreeData(key, enrich);
  portTreeRefreshInFlight = { key, promise };
  try {
    return await promise;
  } finally {
    if (portTreeRefreshInFlight?.promise === promise) {
      portTreeRefreshInFlight = undefined;
    }
  }
}

async function scanPortTreeData(key: string, enrich: boolean): Promise<{ ports: SerialPortInfo[]; groups: SerialPortGroup[] }> {
  let cliData: { ports: SerialPortInfo[]; groups: SerialPortGroup[] } | undefined;
  let cliError: Error | undefined;
  try {
    const listArgs = enrich ? ['list', '--json', '--device-tree'] : ['list', '--json', '--device-tree', '--no-enrich'];
    const output = await runCli(listArgs);
    cliData = normalizePortTreePayload(JSON.parse(output.trim()) as { ports?: SerialPortInfo[]; groups?: SerialPortGroup[] } | SerialPortInfo[]);
  } catch (error) {
    cliError = error instanceof Error ? error : new Error(String(error));
  }

  // Only fall back to the (slow, WMI-backed) native scan when the CLI produced
  // no ports. On Windows the CLI already enumerates via pyserial and enriches
  // each port with its own module lookup, so running the native WMI scan on top
  // doubled enumeration time without adding new ports.
  const nativeData = !cliData || cliData.ports.length === 0
    ? await loadNativePortTreeData()
    : undefined;
  const result = mergePortTreeData(cliData, nativeData);
  if (result.ports.length > 0 || cliData) {
    portTreeCache = { key, timestamp: Date.now(), ports: result.ports, groups: result.groups };
    return result;
  }

  if (portTreeCache?.key === key && portTreeCache.ports.length > 0) {
    return { ports: portTreeCache.ports, groups: portTreeCache.groups };
  }

  throw cliError ?? new Error('No serial ports found by CLI or native system scan.');
}

function normalizePortTreePayload(parsed: { ports?: SerialPortInfo[]; groups?: SerialPortGroup[] } | SerialPortInfo[]): { ports: SerialPortInfo[]; groups: SerialPortGroup[] } {
  const rawPorts = Array.isArray(parsed) ? parsed : (Array.isArray(parsed.ports) ? parsed.ports : []);
  const ports = normalizeSerialPortInfos(rawPorts);
  const rawGroups = !Array.isArray(parsed) && Array.isArray(parsed.groups) ? parsed.groups : [];
  const groups = rawGroups.length > 0
    ? rawGroups.map((group) => ({
      name: typeof group.name === 'string' && group.name.trim() ? group.name : 'Serial Ports',
      ports: normalizeSerialPortInfos(group.ports || []),
    })).filter((group) => group.ports.length > 0)
    : buildSerialPortGroups(ports);
  return { ports, groups: groups.length > 0 ? groups : buildSerialPortGroups(ports) };
}

function normalizeSerialPortInfos(values: unknown[]): SerialPortInfo[] {
  const byIdentity = new Map<string, SerialPortInfo>();
  for (const item of values
    .filter((item): item is SerialPortInfo => Boolean(item) && typeof item === 'object' && typeof (item as SerialPortInfo).device === 'string')
    .map((item) => ({
      ...item,
      device: String(item.device || '').trim(),
      aliases: normalizeSerialPortAliases((item as { aliases?: unknown }).aliases),
      sort_key: item.sort_key || serialPortSortKey(item.device),
    }))
    .filter((item) => item.device.length > 0)) {
    const key = normalizePortDeviceKey(item.device);
    byIdentity.set(key, mergeSerialPortInfo(byIdentity.get(key), item));
  }
  return Array.from(byIdentity.values())
    .sort((a, b) => String(a.sort_key || a.device).localeCompare(String(b.sort_key || b.device), undefined, { numeric: true, sensitivity: 'base' }));
}

async function loadNativePortTreeData(): Promise<{ ports: SerialPortInfo[]; groups: SerialPortGroup[] } | undefined> {
  const attempts = process.platform === 'win32' ? 3 : 1;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const ports = process.platform === 'win32'
        ? await listWindowsSerialPortsNative()
        : listUnixSerialPortsNative();
      if (ports.length > 0) {
        return { ports, groups: buildSerialPortGroups(ports) };
      }
    } catch {
      // Hot-plug enumeration can briefly fail on Windows while the device stack settles.
    }
    if (attempt < attempts - 1) {
      await sleep(350 + attempt * 450);
    }
  }
  return undefined;
}

function mergePortTreeData(
  cliData: { ports: SerialPortInfo[]; groups: SerialPortGroup[] } | undefined,
  nativeData: { ports: SerialPortInfo[]; groups: SerialPortGroup[] } | undefined,
): { ports: SerialPortInfo[]; groups: SerialPortGroup[] } {
  const byDevice = new Map<string, SerialPortInfo>();
  for (const port of nativeData?.ports ?? []) {
    byDevice.set(normalizePortDeviceKey(port.device), mergeSerialPortInfo(byDevice.get(normalizePortDeviceKey(port.device)), port));
  }
  for (const port of cliData?.ports ?? []) {
    const key = normalizePortDeviceKey(port.device);
    byDevice.set(key, mergeSerialPortInfo(byDevice.get(key), port));
  }
  const ports = normalizeSerialPortInfos(Array.from(byDevice.values()));
  return { ports, groups: buildSerialPortGroups(ports) };
}

function annotatePortSessions(
  data: { ports: SerialPortInfo[]; groups: SerialPortGroup[] },
  sidebarPort?: string,
): { ports: SerialPortInfo[]; groups: SerialPortGroup[] } {
  const usageByPort = new Map<string, string[]>();
  const addUsage = (port: string | undefined, label: string) => {
    if (!port) { return; }
    const key = normalizePortDeviceKey(port);
    usageByPort.set(key, [...(usageByPort.get(key) ?? []), label]);
  };
  addUsage(sidebarPort, 'Sidebar');
  addUsage(activeWebviewSerialSession?.port, 'Main');

  const annotate = (port: SerialPortInfo): SerialPortInfo => {
    const session_use = usageByPort.get(normalizePortDeviceKey(port.device))?.join(', ');
    return session_use ? { ...port, session_use } : { ...port, session_use: undefined };
  };
  const byKey = new Map<string, SerialPortInfo>();
  for (const port of data.ports.map(annotate)) {
    byKey.set(normalizePortDeviceKey(port.device), port);
  }
  const ports = normalizeSerialPortInfos(Array.from(byKey.values()));
  const groups = data.groups.map((group) => ({
    name: group.name,
    ports: normalizeSerialPortInfos(group.ports.map((port) => byKey.get(normalizePortDeviceKey(port.device)) ?? annotate(port))),
  })).filter((group) => group.ports.length > 0);
  return { ports, groups: groups.length > 0 ? groups : buildSerialPortGroups(ports) };
}

async function listWindowsSerialPortsNative(): Promise<SerialPortInfo[]> {
  const script = `
$ErrorActionPreference = 'SilentlyContinue'
function Read-DeviceRegistryValue($literalPath, $names) {
  try { $props = Get-ItemProperty -LiteralPath $literalPath -ErrorAction SilentlyContinue } catch { $props = $null }
  if (-not $props) { return "" }
  foreach ($name in $names) {
    $value = $props.$name
    if ($value) { return [string]$value }
  }
  return ""
}
function Find-UsbParentInfo($instanceId) {
  $empty = [pscustomobject]@{ name = ""; location = "" }
  if (-not $instanceId -or $instanceId -notmatch '(?i)^USB\\\\(VID_[0-9A-F]{4}&PID_[0-9A-F]{4})(?:&MI_[0-9A-F]{2})?\\\\(.+)$') {
    return $empty
  }
  $vidPid = $Matches[1].ToUpperInvariant()
  $tail = $Matches[2]
  $parentTail = ($tail -replace '&[0-9A-Fa-f]{4}$', '')
  $paths = @(
    "HKLM:\\SYSTEM\\CurrentControlSet\\Enum\\USB\\$vidPid\\$parentTail",
    "HKLM:\\SYSTEM\\CurrentControlSet\\Enum\\USB\\$vidPid\\$tail"
  )
  foreach ($path in $paths) {
    $name = Read-DeviceRegistryValue $path @('BusReportedDeviceDesc', 'FriendlyName', 'DeviceDesc', 'Mfg')
    if ($name) {
      $location = Read-DeviceRegistryValue $path @('LocationInformation')
      return [pscustomobject]@{ name = $name; location = $location }
    }
  }
  return $empty
}
$items = @()
Get-CimInstance Win32_SerialPort -ErrorAction SilentlyContinue | ForEach-Object {
  $parent = Find-UsbParentInfo ([string]$_.PNPDeviceID)
  $items += [pscustomobject]@{
    device = [string]$_.DeviceID
    friendly_name = [string]$_.Caption
    description = [string]$_.Description
    manufacturer = [string]$_.Manufacturer
    product = [string]$_.Description
    hwid = [string]$_.PNPDeviceID
    module_model = [string]$parent.name
    location_info = [string]$parent.location
  }
}
Get-CimInstance Win32_PnPEntity -ErrorAction SilentlyContinue | Where-Object {
  ($_.Name -match '\\(COM[0-9]+\\)') -or ($_.Caption -match '\\(COM[0-9]+\\)')
} | ForEach-Object {
  $text = (([string]$_.Name), ([string]$_.Caption), ([string]$_.Description), ([string]$_.DeviceID)) -join ' '
  if ($text -match '(?i)\\bCOM[0-9]+\\b') {
    $parent = Find-UsbParentInfo ([string]$_.PNPDeviceID)
    $items += [pscustomobject]@{
      device = $Matches[0].ToUpperInvariant()
      friendly_name = [string]$_.Name
      description = [string]$_.Description
      manufacturer = [string]$_.Manufacturer
      product = [string]$_.Description
      hwid = [string]$_.PNPDeviceID
      module_model = [string]$parent.name
      location_info = [string]$parent.location
    }
  }
}
$items | Where-Object { $_.device } | ConvertTo-Json -Compress
`;
  const output = await execFileText(resolveWindowsShell(), ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', script], { timeout: 8000 });
  const parsed = JSON.parse(output.trim() || '[]');
  const rows = Array.isArray(parsed) ? parsed : [parsed];
  return normalizeSerialPortInfos(rows.map((row) => {
    const port = row as Record<string, unknown>;
    const hwid = String(port.hwid || '');
    const vid = extractWindowsHardwareId(hwid, 'VID');
    const pid = extractWindowsHardwareId(hwid, 'PID');
    const description = String(port.description || '');
    const manufacturer = String(port.manufacturer || '');
    const moduleModel = cleanWindowsUsbModuleName(String(port.module_model || ''));
    const locationPath = parseWindowsLocationInformation(String(port.location_info || ''));
    const groupName = moduleModel || manufacturer || description || 'Serial Ports';
    return {
      device: String(port.device || '').toUpperCase(),
      friendly_name: String(port.friendly_name || ''),
      description,
      manufacturer,
      product: String(port.product || ''),
      serial_number: extractWindowsSerialNumber(hwid),
      vid,
      pid,
      hwid,
      location_path: locationPath,
      tree_group: locationPath ? `${groupName} @ USB ${locationPath}` : groupName,
      module_model: moduleModel,
      sort_key: serialPortSortKey(String(port.device || '')),
    };
  }));
}

function listUnixSerialPortsNative(): SerialPortInfo[] {
  const candidates = new Set<string>();
  for (const pattern of [/^ttyUSB[0-9]+$/, /^ttyACM[0-9]+$/, /^ttyAMA[0-9]+$/, /^ttyGS[0-9]+$/, /^rfcomm[0-9]+$/]) {
    let entries: string[] = [];
    try {
      entries = fs.readdirSync('/dev');
    } catch {
      return [];
    }
    for (const entry of entries) {
      if (pattern.test(entry)) {
        candidates.add(path.join('/dev', entry));
      }
    }
  }
  return normalizeSerialPortInfos(Array.from(candidates).map((device) => ({
    device,
    description: '',
    hwid: '',
    manufacturer: '',
    product: '',
    serial_number: '',
    vid: '',
    pid: '',
    location_path: '',
    tree_group: 'Serial Ports',
    sort_key: serialPortSortKey(device),
  })));
}

function buildSerialPortGroups(ports: SerialPortInfo[]): SerialPortGroup[] {
  const grouped = new Map<string, SerialPortInfo[]>();
  for (const port of ports) {
    const name = firstMeaningfulPortText(port.tree_group, port.manufacturer, port.product) || 'Serial Ports';
    grouped.set(name, [...(grouped.get(name) ?? []), port]);
  }
  return Array.from(grouped.entries()).map(([name, groupPorts]) => ({ name, ports: groupPorts }));
}

function normalizePortDeviceKey(device: string): string {
  const text = String(device || '');
  if (process.platform === 'win32') {
    return (text.startsWith('\\\\.\\') ? text.slice(4) : text).toUpperCase();
  }
  try {
    return fs.realpathSync.native(text);
  } catch {
    return text;
  }
}

function serialPortSortKey(device: string): string {
  const normalized = normalizePortDeviceKey(device);
  const match = /^COM([0-9]+)$/i.exec(normalized);
  return match ? `windows-com-${String(Number(match[1])).padStart(5, '0')}` : normalized.toLowerCase();
}

function extractWindowsHardwareId(hwid: string, key: 'VID' | 'PID'): string {
  const match = new RegExp(`${key}_([0-9A-F]{4})`, 'i').exec(hwid || '');
  return match ? `0x${match[1].toLowerCase()}` : '';
}

function extractWindowsSerialNumber(hwid: string): string {
  const parts = String(hwid || '').split('\\');
  return parts.length > 2 ? parts[parts.length - 1] : '';
}

function parseWindowsLocationInformation(locationInfo: string): string {
  const numbers = String(locationInfo || '').match(/\d+/g)?.map((part) => Number.parseInt(part, 10)) ?? [];
  const ports = numbers.slice(3);
  while (ports.length > 0 && ports[ports.length - 1] === 0) {
    ports.pop();
  }
  return ports.length > 0 ? `1-${ports.join('.')}` : '';
}

function cleanWindowsUsbModuleName(value: string): string {
  let text = String(value || '').trim();
  if (!text) {
    return '';
  }
  if (text.startsWith('@') && text.includes(';')) {
    text = text.split(';').pop()?.trim() ?? text;
  }
  return text
    .replace(/\s+USB\s+Composite\s+Device$/i, '')
    .replace(/\s+\(COM\d+\)$/i, '')
    .trim();
}

function execFileText(command: string, args: string[], options: { timeout?: number } = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    cp.execFile(command, args, { windowsHide: true, timeout: options.timeout }, (error, stdout, stderr) => {
      if (error) {
        reject(new Error(stderr || stdout || error.message));
        return;
      }
      resolve(stdout || stderr);
    });
  });
}

async function askPort(): Promise<string | undefined> {
  return askPortWithTree();
}

async function askPortWithTree(): Promise<string | undefined> {
  const cfg = getConfig();
  const fallbackPort = cfg.defaultPort || (process.platform === 'win32' ? 'COM3' : '/dev/ttyUSB0');

  let groups: SerialPortGroup[] = [];
  try {
    groups = (await loadPortTreeData({ force: true })).groups;
  } catch {
    // Fall back to flat list
    const ports = await listPortsForPicker();
    if (ports.length > 0) {
      groups = [{ name: 'Serial Ports', ports }];
    }
  }

  const totalPorts = groups.reduce((sum, g) => sum + (g.ports?.length ?? 0), 0);
  if (totalPorts === 0) {
    const manual = await vscode.window.showInputBox({
      title: 'probeX: Serial Port',
      prompt: process.platform === 'win32'
        ? 'No serial port was auto-detected; enter a Windows COM port, for example COM83'
        : '未自动发现串口；请输入串口设备，例如 /dev/ttyUSB0',
      value: fallbackPort,
    });
    return manual?.trim() || undefined;
  }

  // Single group -> flat QuickPick (same as before but enhanced)
  if (groups.length === 1) {
    return askPortFlat(groups[0].name, groups[0].ports || [], fallbackPort);
  }

  // Multiple groups -> two-level QuickPick
  return askPortGrouped(groups, fallbackPort);
}

async function askPortFlat(groupName: string, ports: SerialPortInfo[], fallbackPort: string): Promise<string | undefined> {
  const items: (vscode.QuickPickItem & { port?: string })[] = ports.map((port) => ({
    label: port.device,
    description: describePort(port),
    detail: port.hwid || port.location_path || undefined,
    port: port.device,
  }));

  items.push({
    label: '$(edit) 手动输入串口...',
    description: process.platform === 'win32' ? '例如 COM83' : '例如 /dev/ttyUSB0',
    port: '__manual__',
  });

  const picked = await vscode.window.showQuickPick(items, {
    title: `probeX: Select Serial Port - ${groupName}`,
    placeHolder: process.platform === 'win32' ? '选择 Windows COM 串口' : '选择串口设备',
    matchOnDescription: true,
    matchOnDetail: true,
  });
  if (!picked) {
    return undefined;
  }
  if (picked.port !== '__manual__') {
    return picked.port;
  }

  const manual = await vscode.window.showInputBox({
    title: 'probeX: Serial Port',
    prompt: process.platform === 'win32' ? 'Enter Windows COM port, for example COM83' : 'Enter serial device, for example /dev/ttyUSB0',
    value: fallbackPort,
  });
  return manual?.trim() || undefined;
}

async function askPortGrouped(groups: SerialPortGroup[], fallbackPort: string): Promise<string | undefined> {
  // First level: pick a USB hub/controller group
  const groupItems: (vscode.QuickPickItem & { groupIndex: number })[] = groups.map((g, index) => ({
    label: `$(device-desktop) ${g.name}`,
    description: `${(g.ports || []).length} port(s)`,
    detail: (g.ports || []).map(p => p.device).join(', '),
    groupIndex: index,
  }));

  groupItems.push({
    label: '$(edit) 手动输入串口...',
    description: process.platform === 'win32' ? '例如 COM83' : '例如 /dev/ttyUSB0',
    detail: '直接输入 COM 端口号或设备路径',
    groupIndex: -1,
  });

  const pickedGroup = await vscode.window.showQuickPick(groupItems, {
    title: 'probeX: Select USB Hub / Device Group',
    placeHolder: 'Select the USB hub group that contains the serial port',
    matchOnDescription: true,
    matchOnDetail: true,
  });
  if (!pickedGroup) {
    return undefined;
  }
  if (pickedGroup.groupIndex === -1) {
    const manual = await vscode.window.showInputBox({
      title: 'probeX: Serial Port',
      prompt: process.platform === 'win32' ? 'Enter Windows COM port, for example COM83' : 'Enter serial device, for example /dev/ttyUSB0',
      value: fallbackPort,
    });
    return manual?.trim() || undefined;
  }

  // Second level: pick a specific port within the group
  const selectedGroup = groups[pickedGroup.groupIndex];
  const portItems: (vscode.QuickPickItem & { port: string })[] = (selectedGroup.ports || []).map((port) => ({
    label: port.device,
    description: describePort(port),
    detail: port.hwid || port.location_path || undefined,
    port: port.device,
  }));

  portItems.push({
    label: '$(arrow-left) 返回分组选择',
    description: '回到 USB Hub 分组列表',
    port: '__back__',
  });
  portItems.push({
    label: '$(edit) 手动输入串口...',
    description: process.platform === 'win32' ? '例如 COM83' : '例如 /dev/ttyUSB0',
    port: '__manual__',
  });

  const pickedPort = await vscode.window.showQuickPick(portItems, {
    title: `probeX: Select Port - ${selectedGroup.name}`,
    placeHolder: process.platform === 'win32' ? '选择 Windows COM 串口' : '选择串口设备',
    matchOnDescription: true,
    matchOnDetail: true,
  });
  if (!pickedPort) {
    return undefined;
  }
  if (pickedPort.port === '__back__') {
    return askPortGrouped(groups, fallbackPort);
  }
  if (pickedPort.port !== '__manual__') {
    return pickedPort.port;
  }

  const manual = await vscode.window.showInputBox({
    title: 'probeX: Serial Port',
    prompt: process.platform === 'win32' ? 'Enter Windows COM port, for example COM83' : 'Enter serial device, for example /dev/ttyUSB0',
    value: fallbackPort,
  });
  return manual?.trim() || undefined;
}

async function listPortsForPicker(): Promise<SerialPortInfo[]> {
  if (portTreeCache && Date.now() - portTreeCache.timestamp < PORT_TREE_CACHE_TTL_MS) {
    return portTreeCache.ports;
  }
  try {
    const output = await runCli(['list', '--json']);
    const parsed = JSON.parse(output.trim()) as SerialPortInfo[];
    return Array.isArray(parsed) ? parsed.filter((item) => typeof item.device === 'string' && item.device.length > 0) : [];
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    vscode.window.showWarningMessage(`probeX: Failed to read serial port list; you can enter the port manually. ${message}`);
    return [];
  }
}

function getCachedSerialModes(port: string): SerialModeState {
  const info = findCachedSerialPortInfo(port);
  return info ? detectSerialModesFromInfo(info) : { atEchoMode: false, binaryViewMode: false, debugConsoleMode: false };
}

async function resolveSerialModes(port: string): Promise<SerialModeState> {
  const normalizedPort = String(port || '').toLowerCase();
  if (!normalizedPort) {
    return { atEchoMode: false, binaryViewMode: false, debugConsoleMode: false };
  }
  const cachedInfo = findCachedSerialPortInfo(port);
  if (cachedInfo) {
    void loadPortTreeData().catch(() => {
      // Keep cached mode detection cheap; a later explicit refresh can retry.
    });
    return detectSerialModesFromInfo(cachedInfo);
  }
  const { ports } = await loadPortTreeData();
  const info = ports.find((item) => String(item.device || '').toLowerCase() === normalizedPort);
  return info ? detectSerialModesFromInfo(info) : { atEchoMode: false, binaryViewMode: false, debugConsoleMode: false };
}

function findCachedSerialPortInfo(port: string): SerialPortInfo | undefined {
  const normalizedPort = String(port || '').toLowerCase();
  if (!normalizedPort || !portTreeCache) {
    return undefined;
  }
  return portTreeCache.ports.find((item) => String(item.device || '').toLowerCase() === normalizedPort);
}

function detectSerialModesFromInfo(info: SerialPortInfo): SerialModeState {
  const binaryViewMode = isLikelyBinarySerialPort(info);
  const atEchoMode = !binaryViewMode && isLikelyAtSerialPort(info);
  return {
    atEchoMode,
    binaryViewMode,
    debugConsoleMode: !binaryViewMode && !atEchoMode && isLikelyDebugConsolePort(info),
  };
}

async function shouldUseAtEchoMode(port: string): Promise<boolean> {
  try {
    return (await resolveSerialModes(port)).atEchoMode;
  } catch {
    // Keep the terminal default conservative when port metadata is unavailable.
  }
  return false;
}

async function shouldUseBinaryViewMode(port: string): Promise<boolean> {
  try {
    return (await resolveSerialModes(port)).binaryViewMode;
  } catch {
    // Text mode remains the safest default when metadata is unavailable.
  }
  return false;
}

async function shouldUseDebugConsoleMode(port: string): Promise<boolean> {
  try {
    return (await resolveSerialModes(port)).debugConsoleMode;
  } catch {
    // Keep local echo disabled when metadata is unavailable.
  }
  return false;
}

function isLikelyAtSerialPort(port: SerialPortInfo): boolean {
  const text = [
    port.device,
    port.description,
    port.friendly_name,
    port.manufacturer,
    port.product,
    port.tree_group,
    port.hwid,
  ].filter(Boolean).join(' ').toLowerCase();
  if (!text) {
    return false;
  }
  if (isLikelyBinarySerialPort(port) || /\b(debug|diag|diagnostic|dm|qdss|trace|log|shell|uart bridge|pl2303|cp210|ch34|ft23)\b/.test(text)) {
    return false;
  }
  return /\b(?:usb\s+)?at(?:\s+port)?\b/.test(text)
    || /\bmodem(?:\s+port)?\b/.test(text);
}

function isLikelyBinarySerialPort(port: SerialPortInfo): boolean {
  const text = [
    port.device,
    port.description,
    port.friendly_name,
    port.manufacturer,
    port.product,
    port.tree_group,
    port.hwid,
  ].filter(Boolean).join(' ').toLowerCase();
  if (!text) {
    return false;
  }
  return /\b(diag|diagnostic|dm|qdss|trace|dump|edl|sahara|firehose)\b/.test(text)
    || text.includes('usb diag');
}

function isLikelyDebugConsolePort(port: SerialPortInfo): boolean {
  const text = [
    port.device,
    port.description,
    port.friendly_name,
    port.manufacturer,
    port.product,
    port.tree_group,
    port.hwid,
  ].filter(Boolean).join(' ').toLowerCase();
  if (!text || isLikelyBinarySerialPort(port) || isLikelyAtSerialPort(port)) {
    return false;
  }
  return /\b(debug|shell|console|uart|pl2303|prolific|cp210|ch34|ch340|ftdi|ft23)\b/.test(text)
    || text.includes('usb serial')
    || text.includes('uart bridge');
}

function describePort(port: SerialPortInfo): string {
  const vidPid = [port.vid, port.pid].filter(Boolean).join(':');
  const parts: string[] = [];
  pushMeaningfulPortText(parts, port.friendly_name);
  pushMeaningfulPortText(parts, port.description);
  pushMeaningfulPortText(parts, port.manufacturer);
  if (port.product && port.product !== port.description) {
    pushMeaningfulPortText(parts, port.product);
  }
  if (vidPid) {
    parts.push(vidPid);
  }
  if (port.location_path) {
    parts.push(port.location_path);
  }
  if (port.aliases?.length) {
    parts.push(...port.aliases);
  }
  return parts.join(' | ');
}

function normalizeSerialPortAliases(value: unknown): string[] {
  const aliases = Array.isArray(value)
    ? value
    : typeof value === 'string'
      ? value.split('|')
      : [];
  const unique: string[] = [];
  for (const raw of aliases) {
    const alias = String(raw || '').trim();
    if (!alias || unique.includes(alias)) {
      continue;
    }
    unique.push(alias);
  }
  return unique;
}

function mergeSerialPortInfo(existing: SerialPortInfo | undefined, incoming: SerialPortInfo): SerialPortInfo {
  if (!existing) {
    return incoming;
  }
  const merged: SerialPortInfo = { ...existing, ...incoming, device: preferPortDevicePath(existing.device, incoming.device) };
  const mergedRecord = merged as unknown as Record<string, unknown>;
  for (const key of ['friendly_name', 'tree_group', 'product', 'module_model'] as const) {
    const better = chooseBetterPortLabel(existing[key], incoming[key]);
    if (better) {
      mergedRecord[key] = better;
    }
  }
  for (const [key, value] of Object.entries(existing) as [keyof SerialPortInfo, unknown][]) {
    if (key === 'aliases' || key === 'device') {
      continue;
    }
    if (!hasMeaningfulPortValue(mergedRecord[key]) && hasMeaningfulPortValue(value)) {
      mergedRecord[key] = value;
    }
  }
  const aliases = new Set<string>([
    ...normalizeSerialPortAliases(existing.aliases),
    existing.device,
    ...normalizeSerialPortAliases(incoming.aliases),
    incoming.device,
  ]);
  aliases.delete(merged.device);
  merged.aliases = Array.from(aliases);
  merged.sort_key = merged.sort_key || serialPortSortKey(merged.device);
  return merged;
}

function chooseBetterPortLabel(existing: unknown, incoming: unknown): string {
  const current = hasMeaningfulPortValue(existing) ? String(existing).trim() : '';
  const next = hasMeaningfulPortValue(incoming) ? String(incoming).trim() : '';
  if (!current) {
    return next;
  }
  if (!next) {
    return current;
  }
  const currentSpecific = looksLikeSpecificUsbModuleLabel(current);
  const nextSpecific = looksLikeSpecificUsbModuleLabel(next);
  if (currentSpecific && !nextSpecific) {
    return current;
  }
  if (nextSpecific && !currentSpecific) {
    return next;
  }
  return next;
}

function looksLikeSpecificUsbModuleLabel(value: string): boolean {
  const text = cleanWindowsUsbModuleName(value);
  if (!text) {
    return false;
  }
  if (/^USB Composite Device$/i.test(text) || /^Quectel USB (?:AT|DIAG|LOG|Modem) Port/i.test(text)) {
    return false;
  }
  return /\b(?:Quectel\s+)?(?:EC|EG|EP|EM|RG|RM|BG|BC)[0-9A-Z-]{2,}\b/i.test(text);
}

function hasMeaningfulPortValue(value: unknown): boolean {
  if (value === undefined || value === null) {
    return false;
  }
  const text = String(value).trim();
  if (!text) {
    return false;
  }
  if (looksLikeReplacementGarbage(text)) {
    return false;
  }
  return !['n/a', 'na', 'none', 'null', 'unknown', '<unknown>', '-', '--'].includes(text.toLowerCase());
}

function firstMeaningfulPortText(...values: unknown[]): string {
  for (const value of values) {
    if (hasMeaningfulPortValue(value)) {
      return String(value).trim();
    }
  }
  return '';
}

function pushMeaningfulPortText(parts: string[], value: unknown): void {
  if (hasMeaningfulPortValue(value)) {
    parts.push(String(value).trim());
  }
}

function looksLikeReplacementGarbage(text: string): boolean {
  const matches = text.match(/\uFFFD/g);
  if (!matches) {
    return false;
  }
  if (matches.length >= 2) {
    return true;
  }
  return text.trim().length <= 4;
}

function preferPortDevicePath(current: string, candidate: string): string {
  const currentText = String(current || '').trim();
  const candidateText = String(candidate || '').trim();
  if (!currentText) {
    return candidateText;
  }
  if (!candidateText) {
    return currentText;
  }
  if (process.platform === 'win32') {
    return currentText;
  }
  const currentIsAlias = currentText.includes('/dev/serial/');
  const candidateIsAlias = candidateText.includes('/dev/serial/');
  if (currentIsAlias && !candidateIsAlias) {
    return candidateText;
  }
  if (candidateIsAlias && !currentIsAlias) {
    return currentText;
  }
  return currentText.length <= candidateText.length ? currentText : candidateText;
}

const BAUD_RATES = [
  '300', '600', '1200', '2400', '4800', '9600',
  '14400', '19200', '28800', '38400', '56000', '57600',
  '115200', '128000', '230400', '256000', '460800',
  '576000', '921600', '1000000', '1500000', '2000000',
  '3000000', '4000000',
];

async function askBaudrate(): Promise<number | undefined> {
  const cfg = getConfig();
  const defaultBaud = String(cfg.defaultBaudrate);
  const lastBaud = extensionContextRef?.workspaceState.get<number>(LAST_BAUDRATE_KEY);
  const lastBaudText = typeof lastBaud === 'number' && lastBaud > 0 ? String(lastBaud) : undefined;
  const customInputLabel = '手动输入...';
  const preferredBaud = lastBaudText ?? defaultBaud;
  const baseBaudRates = BAUD_RATES.includes(preferredBaud)
    ? [preferredBaud, ...BAUD_RATES.filter((b) => b !== preferredBaud)]
    : [preferredBaud, ...BAUD_RATES];
  const quickPickValues = [...baseBaudRates, customInputLabel];

  const picked = await vscode.window.showQuickPick(quickPickValues, {
    title: 'probeX: Baudrate',
    placeHolder: lastBaudText
      ? `Last baudrate: ${lastBaudText}; default: ${defaultBaud}`
      : `Select serial baudrate (default ${defaultBaud})`,
  });
  if (!picked) {
    return undefined;
  }
  if (picked === customInputLabel) {
    const value = await vscode.window.showInputBox({
      title: 'probeX: Baudrate',
      prompt: '输入自定义波特率',
      value: defaultBaud,
      validateInput: (input) => Number(input) > 0 ? undefined : '请输入有效波特率',
    });
    if (!value) {
      return undefined;
    }
    const baudrate = Number(value);
    if (extensionContextRef) {
      await extensionContextRef.workspaceState.update(LAST_BAUDRATE_KEY, baudrate);
    }
    return baudrate;
  }
  const baudrate = Number(picked);
  if (extensionContextRef) {
    await extensionContextRef.workspaceState.update(LAST_BAUDRATE_KEY, baudrate);
  }
  return baudrate;
}

async function pickLogFile(root: string): Promise<vscode.Uri | undefined> {
  const logDir = resolveLogDir(getConfig());
  const files = await vscode.window.showOpenDialog({
    title: 'Select serial log file',
    defaultUri: vscode.Uri.file(fs.existsSync(logDir) ? logDir : root),
    canSelectMany: false,
    filters: { Logs: ['log', 'txt'], All: ['*'] },
  });
  return files?.[0];
}

function getConfig(): ExtensionConfig {
  const cfg = vscode.workspace.getConfiguration('probex');
  return {
    projectRoot: cfg.get<string>('projectRoot', ''),
    dataDir: cfg.get<string>('dataDir', ''),
    pythonPath: cfg.get<string>('pythonPath', 'python'),
    useInstalledCli: cfg.get<boolean>('useInstalledCli', false),
    defaultPort: cfg.get<string>('defaultPort', process.platform === 'win32' ? 'COM3' : '/dev/ttyUSB0'),
    defaultBaudrate: cfg.get<number>('defaultBaudrate', 115200),
    defaultBytesize: cfg.get<number>('defaultBytesize', 8),
    defaultParity: cfg.get<string>('defaultParity', 'N'),
    defaultStopbits: cfg.get<number>('defaultStopbits', 1),
    defaultLineEnding: cfg.get<string>('defaultLineEnding', 'crlf'),
    defaultXonxoff: cfg.get<boolean>('defaultXonxoff', false),
    defaultRtscts: cfg.get<boolean>('defaultRtscts', false),
    defaultDsrdtr: cfg.get<boolean>('defaultDsrdtr', false),
    defaultDtr: cfg.get<boolean | null>('defaultDtr', null),
    defaultRts: cfg.get<boolean | null>('defaultRts', null),
    defaultQuickFile: cfg.get<string>('defaultQuickFile', DEFAULT_QUICK_COMMAND_FILE),
    defaultLogDir: cfg.get<string>('defaultLogDir', 'logs'),
    trackReportDir: cfg.get<string>('trackReportDir', ''),
    trackWindowSize: clampTrackWindowSize(cfg.get<number>('trackWindowSize', DEFAULT_TRACK_WINDOW_SIZE)),
    webviewHighlightRules: normalizeConfiguredHighlightRules(cfg.get<unknown[]>('webviewHighlightRules', [])),
    webviewFontFamily: cfg.get<string>('webviewFontFamily', ''),
    webviewFontSize: cfg.get<number>('webviewFontSize', 0),
    webviewScrollback: clampWebviewScrollback(cfg.get<number>('webviewScrollback', DEFAULT_WEBVIEW_SCROLLBACK)),
    webviewImeSafeMode: cfg.get<boolean>('webviewImeSafeMode', true),
    recentSerialLimit: clampRecentSerialLimit(cfg.get<number>('recentSerialLimit', DEFAULT_RECENT_SERIAL_LIMIT)),
    activateVenv: cfg.get<boolean>('activateVenv', true),
    scriptLineDelay: Math.max(0, cfg.get<number>('scriptLineDelay', 200)),
    aiApiKey: cfg.get<string>('aiApiKey', ''),
    defaultAiPlugin: cfg.get<string>('defaultAiPlugin', 'copilot'),
    appHost: cfg.get<string>('appHost', '127.0.0.1'),
    appPort: cfg.get<number>('appPort', 38471),
    appToken: cfg.get<string>('appToken', ''),
  };
}

function getExtensionVersion(): string {
  const version = extensionContextRef?.extension.packageJSON?.version;
  return typeof version === 'string' ? version : 'dev';
}

function getDefaultSerialSessionOptions(cfg: ExtensionConfig): SerialSessionOptions {
  let flowControl: SerialSessionOptions['flowControl'] = 'none';
  if (cfg.defaultXonxoff) {
    flowControl = 'xonxoff';
  } else if (cfg.defaultRtscts) {
    flowControl = 'rtscts';
  } else if (cfg.defaultDsrdtr) {
    flowControl = 'dsrdtr';
  }
  return {
    bytesize: cfg.defaultBytesize,
    parity: normalizeParity(cfg.defaultParity),
    stopbits: cfg.defaultStopbits,
    flowControl,
    dtr: cfg.defaultDtr,
    rts: cfg.defaultRts,
  };
}

function normalizeSerialSessionOptions(value: unknown, cfg: ExtensionConfig): SerialSessionOptions {
  const defaults = getDefaultSerialSessionOptions(cfg);
  if (!value || typeof value !== 'object') {
    return defaults;
  }
  const raw = value as Partial<Record<keyof SerialSessionOptions, unknown>>;
  const bytesize = Number(raw.bytesize);
  const stopbits = Number(raw.stopbits);
  const parity = typeof raw.parity === 'string' ? normalizeParity(raw.parity) : defaults.parity;
  const flowControl = typeof raw.flowControl === 'string' && isFlowControl(raw.flowControl)
    ? raw.flowControl
    : defaults.flowControl;
  return {
    bytesize: [5, 6, 7, 8].includes(bytesize) ? bytesize : defaults.bytesize,
    parity,
    stopbits: [1, 1.5, 2].includes(stopbits) ? stopbits : defaults.stopbits,
    flowControl,
    dtr: typeof raw.dtr === 'boolean' ? raw.dtr : (raw.dtr === null ? null : defaults.dtr),
    rts: typeof raw.rts === 'boolean' ? raw.rts : (raw.rts === null ? null : defaults.rts),
  };
}

function normalizeParity(value: string): string {
  const normalized = value.trim().toUpperCase();
  return ['N', 'E', 'O', 'M', 'S'].includes(normalized) ? normalized : 'N';
}

function isFlowControl(value: string): value is SerialSessionOptions['flowControl'] {
  return value === 'none' || value === 'xonxoff' || value === 'rtscts' || value === 'dsrdtr';
}

function encodeBridgeControlFrame(payload: { dtr?: boolean | null; rts?: boolean | null }): Buffer {
  return Buffer.from('\x1dPROBEX_CONTROL ' + JSON.stringify(payload) + '\n', 'utf8');
}

function encodeBridgeWriteFrame(payload: Buffer): Buffer {
  return Buffer.from('\x1dPROBEX_WRITE ' + payload.toString('base64') + '\n', 'utf8');
}

function appendSerialOptions(
  args: string[],
  cfg: ExtensionConfig,
  options: { includeLineEnding?: boolean; serialOptions?: SerialSessionOptions } = {},
): void {
  const serialOptions = options.serialOptions ?? getDefaultSerialSessionOptions(cfg);
  args.push('--bytesize', String(serialOptions.bytesize));
  args.push('--parity', serialOptions.parity);
  args.push('--stopbits', String(serialOptions.stopbits));
  if (serialOptions.flowControl === 'xonxoff') {
    args.push('--xonxoff');
  }
  if (serialOptions.flowControl === 'rtscts') {
    args.push('--rtscts');
  }
  if (serialOptions.flowControl === 'dsrdtr') {
    args.push('--dsrdtr');
  }
  if (serialOptions.dtr !== null) {
    args.push(serialOptions.dtr ? '--dtr' : '--no-dtr');
  }
  if (serialOptions.rts !== null) {
    args.push(serialOptions.rts ? '--rts' : '--no-rts');
  }
  if (options.includeLineEnding) {
    args.push('--line-ending', cfg.defaultLineEnding);
  }
}

function resolveProjectRoot(cfg: ExtensionConfig): string {
  if (cfg.projectRoot.trim()) {
    return expandHome(cfg.projectRoot.trim());
  }

  const candidates = new Set<string>();
  for (const folder of vscode.workspace.workspaceFolders ?? []) {
    candidates.add(folder.uri.fsPath);
  }

  const activeEditorPath = vscode.window.activeTextEditor?.document.uri.fsPath;
  if (activeEditorPath) {
    candidates.add(path.dirname(activeEditorPath));
  }

  candidates.add(process.cwd());

  for (const candidate of candidates) {
    const root = discoverProjectRoot(candidate, 6);
    if (root) {
      return root;
    }
  }

  const fallback = resolveWorkspaceRoot();
  if (fallback) {
    return fallback;
  }

  const storagePath = extensionContextRef?.globalStorageUri.fsPath;
  if (storagePath) {
    fs.mkdirSync(storagePath, { recursive: true });
    return storagePath;
  }

  return os.homedir();
}

function resolveQuickCommandFilePath(cfg: ExtensionConfig, _rootOverride?: string): string {
  const configured = (cfg.defaultQuickFile || DEFAULT_QUICK_COMMAND_FILE).trim() || DEFAULT_QUICK_COMMAND_FILE;
  if (path.isAbsolute(configured)) {
    return configured;
  }
  return path.join(resolveDataDir(cfg), COMMANDS_DIR_NAME, configured);
}

/** Candidates to migrate commands from, in priority order, when the configured file is missing. */
function resolveLegacyQuickCommandFilePaths(cfg: ExtensionConfig, filePath: string): string[] {
  const configured = (cfg.defaultQuickFile || DEFAULT_QUICK_COMMAND_FILE).trim() || DEFAULT_QUICK_COMMAND_FILE;
  if (path.isAbsolute(configured)) {
    return [];
  }

  // Renaming the default file to quick-at.md, and then moving it under commands/,
  // would otherwise strand the commands of everyone who already had the older file.
  const renamedSibling = (candidate: string): string | undefined =>
    (path.extname(candidate).toLowerCase() === '.md' ? candidate.replace(/\.md$/i, '.txt') : undefined);

  const candidates: string[] = [];
  const push = (candidate: string) => {
    if (candidate !== filePath && !candidates.includes(candidate)) {
      candidates.push(candidate);
    }
  };

  // The workspace and project root used to hold the file flat; the per-user directory
  // was where it lived before the workspace default moved into the project.
  const bases = [
    resolveDataDir(cfg),
    resolveProjectRoot(cfg),
    extensionContextRef?.globalStorageUri.fsPath || path.join(os.homedir(), GLOBAL_WORKSPACE_DIR_NAME),
  ];
  for (const base of bases) {
    const flat = path.join(base, configured);
    push(flat);
    const renamedFlat = renamedSibling(flat);
    if (renamedFlat) {
      push(renamedFlat);
    }
  }
  return candidates;
}

function ensureQuickCommandFile(filePath: string, cfg?: ExtensionConfig): string {
  if (fs.existsSync(filePath)) {
    return filePath;
  }

  // Migrate an earlier quick command file — a previous quick-at.txt, the previous
  // project-root layout, or the per-user data directory — so existing users keep
  // their commands.
  const config = cfg ?? getConfig();
  for (const legacyPath of resolveLegacyQuickCommandFilePaths(config, filePath)) {
    if (!fs.existsSync(legacyPath)) {
      continue;
    }
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.copyFileSync(legacyPath, filePath);
      return filePath;
    } catch {
      // Fall through and create from the built-in template.
    }
  }

  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, DEFAULT_QUICK_COMMAND_TEMPLATE, 'utf8');
    return filePath;
  } catch {
    const fallback = resolveGlobalQuickCommandFilePath();
    fs.mkdirSync(path.dirname(fallback), { recursive: true });
    if (!fs.existsSync(fallback)) {
      fs.writeFileSync(fallback, DEFAULT_QUICK_COMMAND_TEMPLATE, 'utf8');
    }
    return fallback;
  }
}

function resolveGlobalQuickCommandFilePath(): string {
  const storagePath = extensionContextRef?.globalStorageUri.fsPath
    || path.join(os.homedir(), GLOBAL_WORKSPACE_DIR_NAME);
  return path.join(storagePath, DEFAULT_QUICK_COMMAND_FILE);
}

/**
 * Copy files that older releases kept in the project root into the workspace layout.
 *
 * Only fills in missing destinations, so a populated workspace is never overwritten
 * and repeated calls are safe. The original files are left in place for the user to
 * review before deleting.
 */
function migrateLegacyWorkspaceEntries(cfg: ExtensionConfig): void {
  const workspace = resolveDataDir(cfg);
  const projectRoot = tryResolveProjectRoot(cfg);

  const legacyEntries: Array<[string | undefined, string]> = [
    // Quick command presets moved from the project root into commands/.
    [projectRoot && path.join(projectRoot, DEFAULT_QUICK_COMMAND_FILE), path.join(workspace, COMMANDS_DIR_NAME, DEFAULT_QUICK_COMMAND_FILE)],
    [projectRoot && path.join(projectRoot, 'quick-at.txt'), path.join(workspace, COMMANDS_DIR_NAME, DEFAULT_QUICK_COMMAND_FILE)],
    // The error-code reference and the knowledge base moved under knowledge/.
    [projectRoot && path.join(projectRoot, DEFAULT_ERROR_CODES_FILE), path.join(resolveKnowledgeDir(cfg), DEFAULT_ERROR_CODES_FILE)],
    [projectRoot && path.join(projectRoot, SKILLS_DIR_NAME), path.join(resolveKnowledgeDir(cfg), SKILLS_DIR_NAME)],
  ];

  for (const [source, destination] of legacyEntries) {
    if (!source || source === destination || !fs.existsSync(source) || fs.existsSync(destination)) {
      continue;
    }
    try {
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      fs.cpSync(source, destination, { recursive: true });
    } catch {
      // A failed migration just means the file is recreated from defaults later.
    }
  }
}

function ensureWorkspaceLayout(cfg: ExtensionConfig): void {
  for (const name of [COMMANDS_DIR_NAME, KNOWLEDGE_DIR_NAME, LOGS_DIR_NAME, SESSIONS_DIR_NAME, BACKUPS_DIR_NAME, REPORTS_DIR_NAME]) {
    try {
      fs.mkdirSync(workspaceSubdir(cfg, name), { recursive: true });
    } catch {
      // A read-only workspace is reported by the caller that actually needs the directory.
    }
  }
  migrateLegacyWorkspaceEntries(cfg);
}

function resolveDataDir(cfg: ExtensionConfig): string {
  const configured = (cfg.dataDir || '').trim();
  if (configured) {
    return expandHome(configured);
  }
  // Everything the tool stores lives in one workspace directory so the project root
  // stays free of runtime files. Without a project root — an installed extension used
  // on an unrelated folder — fall back to the per-user directory.
  const root = tryResolveProjectRoot(cfg);
  if (root) {
    return path.join(root, WORKSPACE_DIR_NAME);
  }
  return path.join(os.homedir(), GLOBAL_WORKSPACE_DIR_NAME);
}

/** resolveProjectRoot, but returning undefined instead of falling back to the workspace root. */
function tryResolveProjectRoot(cfg: ExtensionConfig): string | undefined {
  if (cfg.projectRoot.trim()) {
    const configured = expandHome(cfg.projectRoot.trim());
    return fs.existsSync(configured) ? configured : undefined;
  }
  const candidates = new Set<string>();
  for (const folder of vscode.workspace.workspaceFolders ?? []) {
    candidates.add(folder.uri.fsPath);
  }
  const activeEditorPath = vscode.window.activeTextEditor?.document.uri.fsPath;
  if (activeEditorPath) {
    candidates.add(path.dirname(activeEditorPath));
  }
  candidates.add(process.cwd());

  for (const candidate of candidates) {
    const found = discoverProjectRoot(candidate, 6);
    if (found) {
      return found;
    }
  }
  return undefined;
}

function workspaceSubdir(cfg: ExtensionConfig, name: string): string {
  return path.join(resolveDataDir(cfg), name);
}

function resolveKnowledgeDir(cfg: ExtensionConfig): string {
  return workspaceSubdir(cfg, KNOWLEDGE_DIR_NAME);
}

/**
 * The generic read-only corpus shipped with the extension, or undefined when it is
 * not present — an unbundled checkout without the vendored Python tree, for instance.
 */
function resolveBundledKnowledgeDir(cfg: ExtensionConfig): string | undefined {
  const candidates: string[] = [];
  const extensionRoot = extensionContextRef?.extensionPath;
  if (extensionRoot) {
    candidates.push(path.join(extensionRoot, BUNDLED_KNOWLEDGE_RELATIVE));
    candidates.push(path.join(extensionRoot, PACKAGE_KNOWLEDGE_RELATIVE));
  }
  const projectRoot = tryResolveProjectRoot(cfg);
  if (projectRoot) {
    candidates.push(path.join(projectRoot, PACKAGE_KNOWLEDGE_RELATIVE));
  }
  return candidates.find((candidate) => fs.existsSync(candidate));
}

/**
 * The error-code reference to read, or undefined when none exists anywhere.
 *
 * A file the user keeps in the workspace wins, so local additions survive; otherwise
 * the generic reference bundled with the extension is used, which means error codes
 * work out of the box without the workspace holding a copy.
 */
function resolveErrorCodesFilePath(cfg: ExtensionConfig): string | undefined {
  const workspaceCopy = path.join(resolveKnowledgeDir(cfg), DEFAULT_ERROR_CODES_FILE);
  if (fs.existsSync(workspaceCopy)) {
    return workspaceCopy;
  }
  const bundledDir = resolveBundledKnowledgeDir(cfg);
  if (!bundledDir) {
    return undefined;
  }
  const bundledCopy = path.join(bundledDir, DEFAULT_ERROR_CODES_FILE);
  return fs.existsSync(bundledCopy) ? bundledCopy : undefined;
}

function resolveSessionsDir(cfg: ExtensionConfig): string {
  return workspaceSubdir(cfg, SESSIONS_DIR_NAME);
}

function resolveReportsDir(cfg: ExtensionConfig): string {
  return workspaceSubdir(cfg, REPORTS_DIR_NAME);
}

/** Logs default to the workspace, but an absolute `probex.defaultLogDir` still wins. */
function resolveLogDir(cfg: ExtensionConfig): string {
  const configured = (cfg.defaultLogDir || LOGS_DIR_NAME).trim() || LOGS_DIR_NAME;
  const expanded = expandHome(configured);
  if (path.isAbsolute(expanded)) {
    return expanded;
  }
  return path.join(resolveDataDir(cfg), expanded);
}

function discoverProjectRoot(startPath: string, maxDepth = 6): string | undefined {
  const seen = new Set<string>();

  let current = startPath;
  for (let depth = 0; current && depth <= maxDepth; depth += 1) {
    if (seen.has(current)) {
      break;
    }
    seen.add(current);

    if (isCliProjectRoot(current)) {
      return current;
    }

    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }

  const queue: Array<{ dir: string; depth: number }> = [{ dir: startPath, depth: 0 }];
  while (queue.length > 0) {
    const { dir, depth } = queue.shift()!;
    if (seen.has(dir)) {
      continue;
    }
    seen.add(dir);

    if (isCliProjectRoot(dir)) {
      return dir;
    }
    if (depth >= maxDepth) {
      continue;
    }

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (!entry.isDirectory()) {
        continue;
      }
      if (entry.name.startsWith('.') || entry.name === 'node_modules' || entry.name === 'dist' || entry.name === 'out') {
        continue;
      }
      queue.push({ dir: path.join(dir, entry.name), depth: depth + 1 });
    }
  }

  return undefined;
}

function isCliProjectRoot(candidate: string): boolean {
  return fs.existsSync(path.join(candidate, 'src', 'cli.py'));
}

function resolveWorkspaceRoot(): string | undefined {
  const activeEditorPath = vscode.window.activeTextEditor?.document.uri.fsPath;
  if (activeEditorPath) {
    const activeFolder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(activeEditorPath));
    if (activeFolder) {
      return activeFolder.uri.fsPath;
    }
  }
  return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
}

interface CliInvocation {
  command: string;
  args: string[];
  mode: 'bundled' | 'installed' | 'python';
  sourceRoot?: string;
}

function buildExecCommand(args: string[], cfg: ExtensionConfig, root: string): { command: string; finalArgs: string[]; env: NodeJS.ProcessEnv } {
  const cli = resolveCliInvocation(args, cfg, root);
  assertAllowedCliInvocation(cli);
  const env = buildEnv(cli.sourceRoot ?? root);
  return { command: cli.command, finalArgs: cli.args, env };
}

function buildTerminalCommand(args: string[], cfg: ExtensionConfig, root: string): string {
  const cli = resolveCliInvocation(args, cfg, root);
  assertAllowedCliInvocation(cli);
  const useWindows = isWindowsWorkspace(root);

  if (useWindows) {
    const setUtf8Console = '[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false); [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); chcp 65001 > $null;';
    const setPythonUtf8 = "$env:PYTHONUTF8 = '1'; $env:PYTHONIOENCODING = 'utf-8';";
    const cliRoot = cli.sourceRoot ?? root;
    const setPyPath = cli.mode === 'python'
      ? `$env:PYTHONPATH = ${shellQuote(resolveSourcePythonPath(cliRoot))};`
      : '';
    const pythonModule = cli.mode === 'python' ? ' -m src.cli' : '';
    const pythonArgs = cli.mode === 'python' ? cli.args.slice(2) : cli.args;
    const commandCall = `& ${shellQuote(cli.command)}${pythonModule}`;
    const command = [setUtf8Console, setPyPath, setPythonUtf8, `Set-Location -Path ${shellQuote(root)};`, commandCall, ...pythonArgs.map((arg) => shellQuote(arg))]
      .filter(Boolean)
      .join(' ');
    return command;
  }

  if (cli.mode === 'python') {
    const pythonPath = cli.command;
    const cliRoot = cli.sourceRoot ?? root;
    const envPrefix = `PYTHONPATH=${shellQuote(resolveSourcePythonPath(cliRoot))} `;
    const activate = cfg.activateVenv && shouldActivatePosixVenv(cliRoot)
      ? `source ${shellQuote(path.join(cliRoot, '.venv', 'bin', 'activate'))} && `
      : '';
    return `cd ${shellQuote(root)} && ${activate}${envPrefix}${[pythonPath, ...cli.args].map(shellQuote).join(' ')}`;
  }

  return `cd ${shellQuote(root)} && ${[cli.command, ...cli.args].map(shellQuote).join(' ')}`;
}

function resolveCliInvocation(args: string[], cfg: ExtensionConfig, root: string): CliInvocation {
  if (cfg.useInstalledCli && process.platform !== 'win32') {
    return { command: resolveInstalledCliCommand(root), args, mode: 'installed' };
  }

  const sourceRoot = resolveCliSourceRoot(root);
  if (sourceRoot) {
    return {
      command: resolvePython(cfg, sourceRoot),
      args: ['-m', 'src.cli', ...args],
      mode: 'python',
      sourceRoot,
    };
  }

  // Fall back to the Python source bundled with the extension. This is the
  // supported path on Windows, where probex.exe startup is blocked by policy
  // and the target machine may not have a source checkout of the tool. The
  // bundled tree is synced into extension/python/ by `npm run sync:python`
  // before packaging, and mirrors the source project layout (python/src/...).
  const bundledSourceRoot = resolveBundledSourceRoot();
  if (bundledSourceRoot) {
    return {
      command: resolvePython(cfg, bundledSourceRoot),
      args: ['-m', 'src.cli', ...args],
      mode: 'python',
      sourceRoot: bundledSourceRoot,
    };
  }

  if (process.platform === 'win32') {
    throw new Error(
      'Windows probex.exe startup is disabled by policy. Set probex.projectRoot to the source project containing the src package, or rebuild the extension with the bundled Python source (npm run package:vsix). Set probex.pythonPath if Python is not on PATH.'
    );
  }

  const bundled = resolveBundledCliPath();
  if (bundled) {
    return { command: bundled, args, mode: 'bundled' };
  }

  const installed = resolveAutoInstalledCliCommand(root);
  if (installed) {
    return { command: installed, args, mode: 'installed' };
  }

  throw new Error(
    `Cannot find bundled probex CLI for ${process.platform}-${process.arch} or Python source CLI. Open the source project that contains src/cli.py, install probex so it is available on PATH, or package the CLI under app/vscode-extension/bin/<platform>-<arch>/.`
  );
}

function resolveCliSourceRoot(root: string): string | undefined {
  const candidates = new Set<string>([root]);
  for (const folder of vscode.workspace.workspaceFolders ?? []) {
    candidates.add(folder.uri.fsPath);
  }

  const activeEditorPath = vscode.window.activeTextEditor?.document.uri.fsPath;
  if (activeEditorPath) {
    candidates.add(path.dirname(activeEditorPath));
  }

  const extensionRoot = extensionContextRef?.extensionPath;
  if (extensionRoot) {
    candidates.add(extensionRoot);
    candidates.add(path.dirname(extensionRoot));
  }

  candidates.add(process.cwd());

  for (const candidate of candidates) {
    const sourceRoot = discoverProjectRoot(candidate, 6);
    if (sourceRoot) {
      return sourceRoot;
    }
  }

  return undefined;
}

function resolveInstalledCliCommand(root: string): string {
  if (isWindowsWorkspace(root)) {
    // The launcher shim lives under system-script/windows/; it used to sit in the
    // repo root, so keep that as a fallback for older checkouts.
    const candidates = [
      path.join(root, 'system-script', 'windows', 'probex.cmd'),
      path.join(root, 'probex.cmd'),
    ];
    const localCmd = candidates.find((candidate) => fs.existsSync(candidate));
    if (localCmd) {
      return localCmd;
    }
    throw new Error(
      'probex.useInstalledCli is enabled, but Windows probex.exe startup is disabled by policy.'
    );
  }
  return 'probex';
}

function resolveAutoInstalledCliCommand(root: string): string | undefined {
  const command = resolveInstalledCliCommand(root);
  if (path.isAbsolute(command) && fs.existsSync(command)) {
    return command;
  }
  return commandExists(command) ? command : undefined;
}

function commandExists(command: string): boolean {
  if (command.includes('/') || command.includes('\\')) {
    return fs.existsSync(command);
  }

  const pathValue = process.env.PATH ?? '';
  const pathExts = process.platform === 'win32'
    ? (process.env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';')
    : [''];

  for (const dir of pathValue.split(path.delimiter)) {
    if (!dir) {
      continue;
    }
    for (const ext of pathExts) {
      const candidate = path.join(dir, `${command}${ext}`);
      try {
        const stat = fs.statSync(candidate);
        if (stat.isFile()) {
          return true;
        }
      } catch {
        // Continue searching PATH.
      }
    }
  }

  return false;
}

function assertAllowedCliInvocation(cli: CliInvocation): void {
  if (process.platform !== 'win32') {
    return;
  }

  const commandName = path.basename(cli.command).toLowerCase();
  if (commandName === WINDOWS_BLOCKED_CLI_NAME) {
    throw new Error(
      'Refusing to start probex.exe on Windows. Configure probex.projectRoot so the extension can run python -m src.cli.'
    );
  }
}

function resolveBundledSourceRoot(): string | undefined {
  const extensionRoot = extensionContextRef?.extensionPath;
  if (!extensionRoot) {
    return undefined;
  }
  const candidate = path.join(extensionRoot, 'python');
  return isCliProjectRoot(candidate) ? candidate : undefined;
}

function resolveBundledCliPath(): string | undefined {
  const extensionRoot = extensionContextRef?.extensionPath;
  if (!extensionRoot) {
    return undefined;
  }

  const executableName = process.platform === 'win32' ? 'probex.exe' : 'probex';
  const candidates = [
    path.join(extensionRoot, 'bin', `${process.platform}-${process.arch}`, executableName),
    path.join(extensionRoot, 'bin', process.platform, executableName),
    path.join(extensionRoot, 'bin', executableName),
  ];
  const resolved = candidates.find((candidate) => fs.existsSync(candidate));
  if (resolved && process.platform !== 'win32') {
    ensureExecutableFile(resolved);
  }
  return resolved;
}

function ensureExecutableFile(filePath: string): void {
  try {
    const stat = fs.statSync(filePath);
    if ((stat.mode & 0o111) === 0) {
      fs.chmodSync(filePath, stat.mode | 0o755);
    }
  } catch {
    // The later spawn error is more useful than a permission-fix warning here.
  }
}

function resolveSourcePythonPath(sourceRoot: string): string {
  const paths = [sourceRoot];
  const vendor = path.join(sourceRoot, 'vendor');
  if (fs.existsSync(vendor)) {
    paths.push(vendor);
  }
  return paths.join(path.delimiter);
}

function buildEnv(root: string): NodeJS.ProcessEnv {
  const env = { ...process.env };
  const pythonPath = resolveSourcePythonPath(root);
  env.PYTHONPATH = env.PYTHONPATH ? `${pythonPath}${path.delimiter}${env.PYTHONPATH}` : pythonPath;
  env.PYTHONUTF8 = '1';
  env.PYTHONIOENCODING = 'utf-8';
  return env;
}

function createCliTerminal(name: string, cwd: string): vscode.Terminal {
  if (!isWindowsWorkspace(cwd)) {
    return vscode.window.createTerminal({ name, cwd });
  }

  return vscode.window.createTerminal({
    name,
    cwd,
    shellPath: resolveWindowsShell(),
  });
}

function resolveWindowsShell(): string {
  const systemRoot = process.env.SystemRoot ?? 'C:\\Windows';
  const candidates = [
    process.env.PWSH_PATH,
    process.env.POWERSHELL_PATH,
    path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    'powershell.exe',
  ].filter((item): item is string => Boolean(item));

  for (const candidate of candidates) {
    if (!candidate.includes('\\') && !candidate.includes('/')) {
      return candidate;
    }
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }

  return 'powershell.exe';
}

function resolvePython(cfg: ExtensionConfig, root: string): string {
  if (cfg.activateVenv && cfg.pythonPath === 'python') {
    for (const candidate of venvPythonCandidates(root)) {
      if (isRunnablePythonCandidate(candidate)) {
        return candidate;
      }
    }
  }
  return expandHome(cfg.pythonPath);
}

function venvPythonCandidates(root: string): string[] {
  if (isWindowsWorkspace(root)) {
    return [
      path.join(root, '.venv', 'Scripts', 'python.exe'),
      path.join(root, '.venv', 'bin', 'python.exe'),
      path.join(root, '.venv', 'Scripts', 'python'),
      path.join(root, '.venv', 'bin', 'python'),
    ];
  }

  return [
    path.join(root, '.venv', 'bin', 'python'),
    path.join(root, '.venv', 'bin', 'python3'),
    path.join(root, '.venv', 'bin', 'python.exe'),
    path.join(root, '.venv', 'Scripts', 'python.exe'),
  ];
}

function shouldActivatePosixVenv(root: string): boolean {
  return fs.existsSync(path.join(root, '.venv', 'bin', 'activate'))
    && isRunnablePythonCandidate(path.join(root, '.venv', 'bin', 'python'));
}

function isRunnablePythonCandidate(candidate: string): boolean {
  if (!fs.existsSync(candidate)) {
    return false;
  }
  if (process.platform !== 'win32' && path.extname(candidate).toLowerCase() === '.exe') {
    return false;
  }
  try {
    const stat = fs.statSync(candidate);
    if (!stat.isFile()) {
      return false;
    }
    if (process.platform !== 'win32') {
      fs.accessSync(candidate, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

function isWindowsWorkspace(root: string): boolean {
  return process.platform === 'win32' || /^[a-zA-Z]:[\\/]/.test(root) || root.startsWith('\\\\');
}

function expandHome(value: string): string {
  if (value === '~') {
    return process.env.HOME ?? value;
  }
  if (value.startsWith('~/')) {
    return path.join(process.env.HOME ?? '~', value.slice(2));
  }
  return value;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function sanitizeName(value: string): string {
  return value.replace(/[^a-zA-Z0-9_.-]+/g, '_');
}

function setSerialPanelIcon(panel: vscode.WebviewPanel, connected: boolean): void {
  const extensionUri = extensionContextRef?.extensionUri ?? vscode.Uri.file(__dirname);
  const iconName = connected ? 'serial-terminal-active.svg' : 'serial-terminal-inactive.svg';
  panel.iconPath = vscode.Uri.joinPath(extensionUri, 'media', iconName);
}

function readQuickPanelPos(): { left: number; top: number } | null {
  const raw = extensionContextRef?.workspaceState.get<{ left: number; top: number } | undefined>(QUICK_PANEL_POS_KEY);
  if (raw && Number.isFinite(raw.left) && Number.isFinite(raw.top)) {
    return { left: raw.left, top: raw.top };
  }
  return null;
}

function formatFileTimestamp(value: Date): string {
  const pad = (part: number) => String(part).padStart(2, '0');
  return [
    value.getFullYear(),
    pad(value.getMonth() + 1),
    pad(value.getDate()),
    '_',
    pad(value.getHours()),
    pad(value.getMinutes()),
    pad(value.getSeconds()),
  ].join('');
}

function getTerminalFontSettings(): TerminalFontSettings {
  const probexConfig = vscode.workspace.getConfiguration('probex');
  const terminalConfig = vscode.workspace.getConfiguration('terminal.integrated');
  const editorConfig = vscode.workspace.getConfiguration('editor');
  const webviewFontFamily = probexConfig.get<string>('webviewFontFamily', '').trim();
  const webviewFontSize = probexConfig.get<number>('webviewFontSize', 0);
  const terminalFontFamily = terminalConfig.get<string>('fontFamily', '').trim();
  const editorFontFamily = editorConfig.get<string>('fontFamily', 'Consolas, "Courier New", monospace').trim();
  const terminalFontSize = terminalConfig.get<number>('fontSize', 0);
  const editorFontSize = editorConfig.get<number>('fontSize', 14);

  return {
    fontFamily: webviewFontFamily || terminalFontFamily || editorFontFamily || 'Consolas, "Courier New", monospace',
    fontSize: typeof webviewFontSize === 'number' && webviewFontSize > 0
      ? webviewFontSize
      : typeof terminalFontSize === 'number' && terminalFontSize > 0
        ? terminalFontSize
        : editorFontSize,
  };
}

async function promptAndAddQuickCommand(filePath: string): Promise<QuickCommandEntry | undefined> {
  const input = await vscode.window.showInputBox({
    title: 'probeX: Add Quick AT Command',
    prompt: '输入快捷命令，格式：name=command',
    placeHolder: 'csq=AT+CSQ',
    validateInput: (value) => {
      const parsed = parseQuickCommandInput(value);
      if (!parsed) {
        return 'Enter name=command, for example csq=AT+CSQ';
      }
      return undefined;
    },
  });
  if (!input) {
    return undefined;
  }
  const parsed = parseQuickCommandInput(input);
  if (!parsed) {
    return undefined;
  }
  addQuickCommandToFile(filePath, parsed.name, parsed.command);
  return { ...parsed, group: inferQuickCommandGroup(parsed.name, parsed.command) };
}

async function confirmAndDeleteQuickCommand(filePath: string, name: string, command: string): Promise<boolean> {
  const answer = await vscode.window.showWarningMessage(
    `删除快捷 AT 命令 "${name}"？`,
    { modal: true, detail: command },
    '删除',
  );
  if (answer !== '删除') {
    return false;
  }
  deleteQuickCommandFromFile(filePath, name, command);
  return true;
}

function parseQuickCommandInput(value: string): { name: string; command: string } | undefined {
  const line = value.trim();
  const separatorIndex = line.indexOf('=');
  if (separatorIndex <= 0 || separatorIndex === line.length - 1) {
    return undefined;
  }
  const name = line.slice(0, separatorIndex).trim();
  const command = line.slice(separatorIndex + 1).trim();
  if (!name || !command || /[\r\n]/.test(name) || /[\r\n]/.test(command)) {
    return undefined;
  }
  return { name, command };
}

/** Read name/command back out of a file line, ignoring any Markdown list marker. */
function readQuickCommandLine(rawLine: string): { name: string; command: string } | undefined {
  let line = rawLine.trim();
  if (!line) {
    return undefined;
  }
  if (QUICK_COMMAND_LIST_MARKER_RE.test(line)) {
    line = line.replace(QUICK_COMMAND_LIST_MARKER_RE, '').trim();
  }
  const separatorIndex = line.indexOf('=');
  if (separatorIndex <= 0) {
    return undefined;
  }
  const name = line.slice(0, separatorIndex).trim();
  const command = line.slice(separatorIndex + 1).trim();
  if (!name || !command) {
    return undefined;
  }
  return { name, command };
}

/** Match the file's own format when writing an entry back. */
function formatQuickCommandLine(filePath: string, name: string, command: string): string {
  const prefix = path.extname(filePath).toLowerCase() === '.md' ? '- ' : '';
  return `${prefix}${name}=${command}`;
}

const QUICK_COMMAND_SECTION_RE = /^(#{1,6})\s*(.*)$/;

/**
 * Add a new entry to the end of the section named after its group, creating that
 * section when the file has none. Plain files just get the line appended.
 */
function appendQuickCommandLine(
  lines: string[],
  nextLine: string,
  name: string,
  command: string,
  filePath: string,
): void {
  if (path.extname(filePath).toLowerCase() !== '.md' || !lines.some((line) => QUICK_COMMAND_HEADING_RE.test(line.trim()))) {
    lines.push(nextLine);
    return;
  }

  const group = inferQuickCommandGroup(name, command).toLowerCase();
  const headingIndex = lines.findIndex((line) => {
    const match = QUICK_COMMAND_SECTION_RE.exec(line.trim());
    return match !== null && match[2].trim().toLowerCase() === group;
  });

  if (headingIndex < 0) {
    if (lines.length > 0 && lines[lines.length - 1].trim() !== '') {
      lines.push('');
    }
    lines.push(`## ${inferQuickCommandGroup(name, command)}`, '', nextLine);
    return;
  }

  // Stop at the next heading, and stay before the blank line that separates it.
  let insertAt = lines.length;
  for (let index = headingIndex + 1; index < lines.length; index += 1) {
    if (QUICK_COMMAND_HEADING_RE.test(lines[index].trim())) {
      insertAt = index;
      break;
    }
  }
  while (insertAt > headingIndex + 1 && lines[insertAt - 1].trim() === '') {
    insertAt -= 1;
  }
  lines.splice(insertAt, 0, nextLine);
}

function addQuickCommandToFile(filePath: string, name: string, command: string): void {
  const parsed = parseQuickCommandInput(`${name}=${command}`);
  if (!parsed) {
    throw new Error('Invalid quick command. Use name=command.');
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const nextLine = formatQuickCommandLine(filePath, parsed.name, parsed.command);
  let lines: string[];
  try {
    lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
  } catch {
    lines = [];
  }
  const updated: string[] = [];
  let replaced = false;

  for (const rawLine of lines) {
    const current = readQuickCommandLine(rawLine);
    if (current && current.name === parsed.name) {
      if (!replaced) {
        updated.push(nextLine);
        replaced = true;
      }
      continue;
    }
    // Keep the file's own layout — blank lines separate the Markdown sections.
    updated.push(rawLine);
  }

  while (updated.length > 0 && updated[updated.length - 1].trim() === '') {
    updated.pop();
  }

  if (!replaced) {
    appendQuickCommandLine(updated, nextLine, parsed.name, parsed.command, filePath);
  }
  fs.writeFileSync(filePath, `${updated.join('\n')}\n`, 'utf8');
}

function deleteQuickCommandFromFile(filePath: string, name: string, command?: string): void {
  if (!fs.existsSync(filePath)) {
    return;
  }
  const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
  const filtered = lines.filter((rawLine) => {
    const current = readQuickCommandLine(rawLine);
    if (!current) {
      return true;
    }
    return current.name !== name || (command !== undefined && current.command !== command);
  });
  fs.writeFileSync(filePath, `${filtered.filter((line, index) => line.length > 0 || index < filtered.length - 1).join('\n')}\n`, 'utf8');
}

const HIGHLIGHT_STYLE_PRESETS: Record<WebviewHighlightStyle, Pick<WebviewHighlightRule, 'foreground' | 'background' | 'bold'>> = {
  danger: { foreground: '#ffffff', background: '#cc3333', bold: true },
  warning: { foreground: '#ffcc66', bold: true },
  success: { foreground: '#7ee787', bold: true },
  info: { foreground: '#79c0ff', bold: true },
  accent: { foreground: '#d2a8ff', bold: true },
  muted: { foreground: '#8b949e' },
};

// CSS Level 4 named colors lookup table
const CSS_NAMED_COLORS: Record<string, string> = {
  aliceblue: '#f0f8ff', antiquewhite: '#faebd7', aqua: '#00ffff', aquamarine: '#7fffd4',
  azure: '#f0ffff', beige: '#f5f5dc', bisque: '#ffe4c4', black: '#000000',
  blanchedalmond: '#ffebcd', blue: '#0000ff', blueviolet: '#8a2be2', brown: '#a52a2a',
  burlywood: '#deb887', cadetblue: '#5f9ea0', chartreuse: '#7fff00', chocolate: '#d2691e',
  coral: '#ff7f50', cornflowerblue: '#6495ed', cornsilk: '#fff8dc', crimson: '#dc143c',
  cyan: '#00ffff', darkblue: '#00008b', darkcyan: '#008b8b', darkgoldenrod: '#b8860b',
  darkgray: '#a9a9a9', darkgreen: '#006400', darkgrey: '#a9a9a9', darkkhaki: '#bdb76b',
  darkmagenta: '#8b008b', darkolivegreen: '#556b2f', darkorange: '#ff8c00', darkorchid: '#9932cc',
  darkred: '#8b0000', darksalmon: '#e9967a', darkseagreen: '#8fbc8f', darkslateblue: '#483d8b',
  darkslategray: '#2f4f4f', darkslategrey: '#2f4f4f', darkturquoise: '#00ced1', darkviolet: '#9400d3',
  deeppink: '#ff1493', deepskyblue: '#00bfff', dimgray: '#696969', dimgrey: '#696969',
  dodgerblue: '#1e90ff', firebrick: '#b22222', floralwhite: '#fffaf0', forestgreen: '#228b22',
  fuchsia: '#ff00ff', gainsboro: '#dcdcdc', ghostwhite: '#f8f8ff', gold: '#ffd700',
  goldenrod: '#daa520', gray: '#808080', green: '#008000', greenyellow: '#adff2f',
  grey: '#808080', honeydew: '#f0fff0', hotpink: '#ff69b4', indianred: '#cd5c5c',
  indigo: '#4b0082', ivory: '#fffff0', khaki: '#f0e68c', lavender: '#e6e6fa',
  lavenderblush: '#fff0f5', lawngreen: '#7cfc00', lemonchiffon: '#fffacd', lightblue: '#add8e6',
  lightcoral: '#f08080', lightcyan: '#e0ffff', lightgoldenrodyellow: '#fafad2', lightgray: '#d3d3d3',
  lightgreen: '#90ee90', lightgrey: '#d3d3d3', lightpink: '#ffb6c1', lightsalmon: '#ffa07a',
  lightseagreen: '#20b2aa', lightskyblue: '#87cefa', lightslategray: '#778899', lightslategrey: '#778899',
  lightsteelblue: '#b0c4de', lightyellow: '#ffffe0', lime: '#00ff00', limegreen: '#32cd32',
  linen: '#faf0e6', magenta: '#ff00ff', maroon: '#800000', mediumaquamarine: '#66cdaa',
  mediumblue: '#0000cd', mediumorchid: '#ba55d3', mediumpurple: '#9370db', mediumseagreen: '#3cb371',
  mediumslateblue: '#7b68ee', mediumspringgreen: '#00fa9a', mediumturquoise: '#48d1cc', mediumvioletred: '#c71585',
  midnightblue: '#191970', mintcream: '#f5fffa', mistyrose: '#ffe4e1', moccasin: '#ffe4b5',
  navajowhite: '#ffdead', navy: '#000080', oldlace: '#fdf5e6', olive: '#808000',
  olivedrab: '#6b8e23', orange: '#ffa500', orangered: '#ff4500', orchid: '#da70d6',
  palegoldenrod: '#eee8aa', palegreen: '#98fb98', paleturquoise: '#afeeee', palevioletred: '#db7093',
  papayawhip: '#ffefd5', peachpuff: '#ffdab9', peru: '#cd853f', pink: '#ffc0cb',
  plum: '#dda0dd', powderblue: '#b0e0e6', purple: '#800080', rebeccapurple: '#663399',
  red: '#ff0000', rosybrown: '#bc8f8f', royalblue: '#4169e1', saddlebrown: '#8b4513',
  salmon: '#fa8072', sandybrown: '#f4a460', seagreen: '#2e8b57', seashell: '#fff5ee',
  sienna: '#a0522d', silver: '#c0c0c0', skyblue: '#87ceeb', slateblue: '#6a5acd',
  slategray: '#708090', slategrey: '#708090', snow: '#fffafa', springgreen: '#00ff7f',
  steelblue: '#4682b4', tan: '#d2b48c', teal: '#008080', thistle: '#d8bfd8',
  tomato: '#ff6347', turquoise: '#40e0d0', violet: '#ee82ee', wheat: '#f5deb3',
  white: '#ffffff', whitesmoke: '#f5f5f5', yellow: '#ffff00', yellowgreen: '#9acd32',
};

function normalizeColor(value: string): string | undefined {
  if (isHexColor(value)) {
    return value.toLowerCase();
  }
  const key = value.toLowerCase().trim();
  return CSS_NAMED_COLORS[key];
}

function normalizeConfiguredHighlightRules(values: unknown[] | undefined): WebviewHighlightRule[] {
  if (!Array.isArray(values)) {
    return [];
  }
  try {
    return values
      .map((item, index) => normalizeHighlightRule(item, index))
      .filter((item): item is WebviewHighlightRule => Boolean(item));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    vscode.window.showWarningMessage(`probeX: Invalid probex.webviewHighlightRules setting. ${message}`);
    return [];
  }
}

function normalizeHighlightRule(value: unknown, index: number): WebviewHighlightRule | undefined {
  if (!value || typeof value !== 'object') {
    throw new Error(`Highlight rule #${index + 1} must be an object.`);
  }
  const raw = value as Record<string, unknown>;
  const text = typeof raw.text === 'string' ? raw.text : '';
  if (!text.trim()) {
    return undefined;
  }
  const rule: WebviewHighlightRule = { text: text.trim() };
  if (typeof raw.style === 'string' && isHighlightStyle(raw.style)) {
    Object.assign(rule, HIGHLIGHT_STYLE_PRESETS[raw.style]);
    rule.style = raw.style;
  }
  if (typeof raw.foreground === 'string') {
    const color = normalizeColor(raw.foreground);
    if (color) {
      rule.foreground = color;
    }
  }
  if (typeof raw.background === 'string') {
    const color = normalizeColor(raw.background);
    if (color) {
      rule.background = color;
    }
  }
  if (typeof raw.bold === 'boolean') {
    rule.bold = raw.bold;
  }
  if (typeof raw.caseSensitive === 'boolean') {
    rule.caseSensitive = raw.caseSensitive;
  }
  if (typeof raw.wholeWord === 'boolean') {
    rule.wholeWord = raw.wholeWord;
  }
  return rule;
}

function isHighlightStyle(value: string): value is WebviewHighlightStyle {
  return Object.prototype.hasOwnProperty.call(HIGHLIGHT_STYLE_PRESETS, value);
}

function isHexColor(value: string): boolean {
  return /^#[0-9a-fA-F]{6}$/.test(value);
}

type WebviewTerminalMessage =
  | { type: 'input'; data: string }
  | { type: 'hexInput'; hex: string }
  | { type: 'quick'; command: string }
  | { type: 'disconnect' }
  | { type: 'requestAddQuick' }
  | { type: 'requestDeleteQuick'; name: string; command: string }
  | { type: 'requestReloadQuick' }
  | { type: 'requestOpenQuickFile' }
  | { type: 'openHighlightSettings' }
  | { type: 'exportLog'; content: string; ranges?: { start: number; end: number }[] }
  | { type: 'exportLogToAi'; content: string }
  | { type: 'quickAsk'; selection: string }
  | { type: 'trackReport'; content: string }
  | { type: 'quickPanelVisibility'; visible: boolean }
  | { type: 'quickPanelPos'; left: number; top: number }
  | { type: 'reconnect' }
  | { type: 'requestRunScript' }
  | { type: 'requestRunObserve' }
  | { type: 'runCommand'; command: string };

type SidebarBridgeMessage =
  | { type: 'sidebarReady' }
  | { type: 'connect'; port: string; baudrate: number; serialOptions?: unknown }
  | { type: 'disconnect' }
  | { type: 'reconnect'; port?: string; baudrate?: number; serialOptions?: unknown }
  | { type: 'deleteRecentPort'; index: number }
  | { type: 'renameRecentPort'; index: number }
  | { type: 'input'; data: string }
  | { type: 'rawInput'; data: string }
  | { type: 'quick'; command: string }
  | { type: 'hexInput'; hex: string }
  | { type: 'requestPortList'; force?: boolean }
  | { type: 'requestReloadQuick' }
  | { type: 'requestAddQuick' }
  | { type: 'requestDeleteQuick'; name: string; command: string }
  | { type: 'requestOpenQuickFile' }
  | { type: 'openHighlightSettings' }
  | { type: 'requestOpenPanel'; mode?: 'selected' | 'current'; port?: string; baudrate?: number; serialOptions?: unknown }
  | { type: 'setModemLines'; dtr: boolean | null; rts: boolean | null }
  | { type: 'exportLog'; content: string }
  | { type: 'exportLogToAi'; content: string }
  | { type: 'quickAsk'; selection: string }
  | { type: 'openSettings' }
  | { type: 'openRemoteTool' }
  | { type: 'scanLog' }
  | { type: 'selectFile' }
  | { type: 'sendFile' }
  | { type: 'cancelSendFile' }
  | { type: 'runCommand'; command: string }
  | { type: 'quickPanelVisibility'; visible: boolean }
  | { type: 'requestRunScript' }
  | { type: 'requestRunSidebarScript' };

const SIDEBAR_ALLOWED_COMMANDS = new Set<string>([
  'probex.listPorts',
  'probex.doctor',
  'probex.webviewTerminal',
  'probex.openRemoteTool',
  'probex.toolSsh',
  'probex.toolTelnet',
  'probex.toolRdp',
  'probex.toolFtp',
  'probex.toolSftp',
  'probex.sendCommand',
  'probex.sendHex',
  'probex.sendFile',
  'probex.capture',
  'probex.packContext',
  'probex.scanLog',
  'probex.skillSearch',
  'probex.quickCommands',
  'probex.exportWebviewLog',
  'probex.exportToAiPlugin',
  'probex.smsPduCodec',
  'probex.openQuickFile',
  'probex.openHighlightSettings',
  'probex.openLogsFolder',
  'probex.openDataDir',
  'probex.exportConfig',
  'probex.importConfig',
]);

function isSidebarAllowedCommand(command: string): boolean {
  return SIDEBAR_ALLOWED_COMMANDS.has(command);
}

function isSidebarBridgeMessage(value: unknown): value is SidebarBridgeMessage {
  if (!value || typeof value !== 'object') {
    return false;
  }
  const msg = value as { type?: unknown; data?: unknown; command?: unknown; hex?: unknown; port?: unknown; baudrate?: unknown; visible?: unknown; content?: unknown; force?: unknown; dtr?: unknown; rts?: unknown; index?: unknown; selection?: unknown };
  if (msg.type === 'connect') {
    return typeof msg.port === 'string' && typeof msg.baudrate === 'number';
  }
  if (msg.type === 'input' || msg.type === 'rawInput') {
    return typeof msg.data === 'string';
  }
  if (msg.type === 'quick') {
    return typeof msg.command === 'string';
  }
  if (msg.type === 'hexInput') {
    return typeof msg.hex === 'string';
  }
  if (msg.type === 'quickPanelVisibility') {
    return typeof msg.visible === 'boolean';
  }
  if (msg.type === 'sidebarReady' || msg.type === 'requestPortList') {
    return msg.force === undefined || typeof msg.force === 'boolean';
  }
  if (msg.type === 'deleteRecentPort' || msg.type === 'renameRecentPort') {
    return typeof msg.index === 'number' && Number.isInteger(msg.index) && msg.index >= 0;
  }
  if (msg.type === 'requestOpenPanel') {
    return (msg.port === undefined || typeof msg.port === 'string')
      && (msg.baudrate === undefined || typeof msg.baudrate === 'number');
  }
  if (msg.type === 'setModemLines') {
    return (typeof msg.dtr === 'boolean' || msg.dtr === null)
      && (typeof msg.rts === 'boolean' || msg.rts === null);
  }
  if (msg.type === 'exportLog' || msg.type === 'exportLogToAi') {
    return typeof msg.content === 'string';
  }
  if (msg.type === 'quickAsk') {
    return typeof msg.selection === 'string';
  }
  if (msg.type === 'runCommand') {
    return typeof msg.command === 'string' && isSidebarAllowedCommand(msg.command);
  }
  return msg.type === 'disconnect'
    || msg.type === 'reconnect'
    || msg.type === 'sidebarReady'
    || msg.type === 'deleteRecentPort'
    || msg.type === 'renameRecentPort'
    || msg.type === 'requestPortList'
    || msg.type === 'requestReloadQuick'
    || msg.type === 'requestOpenQuickFile'
    || msg.type === 'openHighlightSettings'
    || msg.type === 'openSettings'
    || msg.type === 'openRemoteTool'
    || msg.type === 'scanLog'
    || msg.type === 'selectFile'
    || msg.type === 'sendFile'
    || msg.type === 'cancelSendFile'
    || msg.type === 'requestRunScript'
    || msg.type === 'requestRunSidebarScript';
}

function isWebviewTerminalMessage(value: unknown): value is WebviewTerminalMessage {
  if (!value || typeof value !== 'object') {
    return false;
  }
  const message = value as { type?: unknown; data?: unknown; command?: unknown; name?: unknown; content?: unknown; visible?: unknown; ranges?: unknown; selection?: unknown; hex?: unknown; left?: unknown; top?: unknown };
  if (message.type === 'input') {
    return typeof message.data === 'string';
  }
  if (message.type === 'hexInput') {
    return typeof message.hex === 'string';
  }
  if (message.type === 'quick') {
    return typeof message.command === 'string';
  }
  if (message.type === 'requestAddQuick') {
    return true;
  }
  if (message.type === 'requestDeleteQuick') {
    return typeof message.name === 'string' && message.name.length > 0
      && typeof message.command === 'string';
  }
  if (
    message.type === 'requestReloadQuick'
    || message.type === 'requestOpenQuickFile'
    || message.type === 'openHighlightSettings'
  ) {
    return true;
  }
  if (message.type === 'exportLogToAi') {
    return typeof message.content === 'string';
  }
  if (message.type === 'quickAsk') {
    return typeof message.selection === 'string';
  }
  if (message.type === 'trackReport') {
    return typeof message.content === 'string';
  }
  if (message.type === 'exportLog') {
    if (typeof message.content !== 'string') { return false; }
    if (message.ranges !== undefined) {
      if (!Array.isArray(message.ranges)) { return false; }
      return message.ranges.every((r: unknown) => {
        if (!r || typeof r !== 'object') { return false; }
        const range = r as { start?: unknown; end?: unknown };
        return typeof range.start === 'number' && typeof range.end === 'number';
      });
    }
    return true;
  }
  if (message.type === 'quickPanelVisibility') {
    return typeof message.visible === 'boolean';
  }
  if (message.type === 'quickPanelPos') {
    return typeof message.left === 'number' && typeof message.top === 'number';
  }
  if (message.type === 'requestRunScript') {
    return true;
  }
  if (message.type === 'requestRunObserve') {
    return true;
  }
  if (message.type === 'runCommand') {
    return typeof message.command === 'string';
  }
  return message.type === 'disconnect'
    || message.type === 'reconnect';
}

function buildSidebarTerminalHtml(
  webview: vscode.Webview,
  quickCommands: QuickCommandEntry[],
  highlightRules: WebviewHighlightRule[],
  recentPorts: RecentSerialPortRecord[],
  quickFileLabel: string,
  scrollback: number,
  extensionVersion: string,
  defaultSerialOptions: SerialSessionOptions,
): string {
  const nonce = Buffer.from(String(Date.now()) + String(Math.random())).toString('base64');
  const extensionUri = extensionContextRef?.extensionUri ?? vscode.Uri.file(__dirname);
  const xtermJs = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'node_modules', '@xterm', 'xterm', 'lib', 'xterm.js'));
  const xtermCss = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'node_modules', '@xterm', 'xterm', 'css', 'xterm.css'));
  const fitAddonJs = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'node_modules', '@xterm', 'addon-fit', 'lib', 'addon-fit.js'));
  const searchAddonJs = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'node_modules', '@xterm', 'addon-search', 'lib', 'addon-search.js'));
  const commandRows = renderSidebarQuickRows(quickCommands);
  const defaultBytesize = [5, 6, 7, 8].includes(defaultSerialOptions.bytesize) ? defaultSerialOptions.bytesize : 8;
  const defaultStopbits = [1, 1.5, 2].includes(defaultSerialOptions.stopbits) ? defaultSerialOptions.stopbits : 1;
  const defaultParity = ['N', 'E', 'O', 'M', 'S'].includes(defaultSerialOptions.parity) ? defaultSerialOptions.parity : 'N';
  const defaultFlow = isFlowControl(defaultSerialOptions.flowControl) ? defaultSerialOptions.flowControl : 'none';

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';">
  <link rel="stylesheet" href="${xtermCss}">
  <style>
    :root {
      --bg-primary: var(--vscode-terminal-background, var(--vscode-editor-background, #0c0c0c));
      --bg-secondary: var(--vscode-sideBar-background, var(--vscode-editorWidget-background, #181818));
      --bg-tertiary: var(--vscode-button-secondaryBackground, var(--vscode-input-background, #252526));
      --fg-primary: var(--vscode-terminal-foreground, var(--vscode-editor-foreground, #cccccc));
      --fg-secondary: var(--vscode-descriptionForeground, #8a8a8a);
      --border-primary: var(--vscode-panel-border, var(--vscode-editorWidget-border, #333333));
      --border-secondary: var(--vscode-button-border, var(--vscode-input-border, #555555));
      --button-hover: var(--vscode-button-secondaryHoverBackground, var(--vscode-toolbar-hoverBackground, #333333));
      --accent: var(--vscode-button-background, #0e639c);
      --accent-fg: var(--vscode-button-foreground, #ffffff);
      --ok: #3fb950;
      --warn: #d29922;
      --err: #f85149;
    }
    html, body { width: 100%; height: 100%; margin: 0; padding: 0; background: var(--bg-primary); color: var(--fg-primary); overflow: hidden; box-sizing: border-box; }
    *, *::before, *::after { box-sizing: inherit; }
    body { display: flex; flex-direction: column; min-width: 0; min-height: 0; font-family: var(--vscode-font-family); font-size: 12px; }
    .conn-section {
      flex: 0 0 auto;
      border-bottom: 1px solid var(--border-primary);
      background: var(--bg-secondary);
      padding: 6px;
      position: relative;
    }
    .section-heading {
      display: flex;
      align-items: center;
      justify-content: flex-start;
      gap: 8px;
      margin-bottom: 6px;
      color: var(--fg-secondary);
      font-size: 10px;
      letter-spacing: 0;
      text-transform: uppercase;
    }
    .section-heading strong {
      color: var(--fg-primary);
      font-size: 11px;
      font-weight: 600;
    }
    .conn-bar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 4px;
    }
    .session-summary {
      display: grid;
      grid-template-columns: auto minmax(0, 1fr);
      gap: 4px 8px;
      margin: 0 0 6px;
      padding: 5px 7px;
      border: 1px solid var(--border-primary);
      border-radius: 6px;
      background: var(--bg-primary);
      color: var(--fg-secondary);
      font-size: 11px;
      line-height: 1.35;
    }
    .session-summary strong {
      color: var(--fg-primary);
      font-weight: 600;
    }
    .session-summary span {
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .send-progress {
      display: flex;
      align-items: center;
      gap: 7px;
      margin: 0 0 6px;
      padding: 5px 8px;
      border: 1px solid var(--border-primary);
      border-radius: 6px;
      background: var(--bg-primary);
    }
    .send-progress.hidden { display: none; }
    .send-progress-track {
      flex: 1 1 auto;
      height: 6px;
      border-radius: 999px;
      background: var(--bg-tertiary);
      overflow: hidden;
    }
    .send-progress-fill {
      height: 100%;
      width: 0%;
      border-radius: 999px;
      background: var(--accent, var(--vscode-focusBorder, #0a84ff));
      transition: width 0.15s ease;
    }
    .send-progress-label {
      flex: 0 0 auto;
      min-width: 40px;
      text-align: right;
      color: var(--fg-secondary);
      font-size: 10px;
      font-variant-numeric: tabular-nums;
      white-space: nowrap;
    }
    #send-file-send:disabled {
      opacity: 0.45;
    }
    .conn-bar select {
      background: var(--bg-tertiary);
      color: var(--fg-primary);
      border: 1px solid var(--border-secondary);
      border-radius: 999px;
      padding: 3px 10px;
      font: inherit;
      font-size: 11px;
      flex: 1 1 auto;
      min-width: 0;
      max-width: 140px;
      transition: background-color 140ms ease, border-color 140ms ease;
    }
    .conn-bar select:focus { border-color: var(--vscode-focusBorder, var(--border-secondary)); }
    #port-select {
      min-width: 148px;
      max-width: 220px;
    }
    .conn-bar button {
      border: 1px solid var(--border-secondary);
      background: var(--bg-tertiary);
      color: var(--fg-primary);
      padding: 2px 6px;
      border-radius: 6px;
      cursor: pointer;
      font: inherit;
      font-size: 11px;
      white-space: nowrap;
    }
    .conn-bar button, .tool-btn, .action-btn, .mini-button, .recent-action, .input-bar button, .quick-item {
      transition: transform 0.07s ease, background-color 0.12s ease, filter 0.07s ease, box-shadow 0.07s ease, color 0.12s ease;
    }
    .conn-bar button:hover, .tool-btn:hover, .action-btn:hover, .mini-button:hover { background: var(--button-hover); }
    .conn-bar button:active, .tool-btn:active, .action-btn:active, .mini-button:active,
    .recent-action:active,
    .input-bar button:active, .quick-item:active {
      transform: translateY(1px) scale(0.94);
      filter: brightness(0.8);
      box-shadow: inset 0 1px 3px rgba(0, 0, 0, 0.4);
    }
    #conn-btn.primary { background: var(--accent); color: var(--accent-fg); border-color: var(--accent); }
    .conn-bar button.connected { background: #a33; border-color: #a33; }
    .conn-bar button.connected:hover { background: #c44; }
    .conn-bar button.conn-open-main {
      border-radius: 999px;
      color: var(--vscode-button-foreground, #ffffff);
      background: var(--vscode-button-secondaryBackground, var(--bg-tertiary));
      border-color: var(--vscode-button-secondaryBackground, var(--border-secondary));
      padding: 2px 10px;
    }
    .conn-bar button.conn-open-main:disabled { opacity: 0.4; cursor: default; }
    .conn-label { font-size: 10px; color: var(--fg-secondary); white-space: nowrap; }
    .recent-section {
      margin-top: 6px;
      padding-top: 6px;
      border-top: 1px solid var(--border-primary);
    }
    .recent-header {
      margin-bottom: 4px;
      color: var(--fg-secondary);
      font-size: 10px;
      text-transform: uppercase;
    }
    .recent-list {
      position: relative;
    }
    .recent-toggle {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      min-width: 0;
      width: 100%;
      border: 1px solid var(--border-secondary);
      background: var(--bg-tertiary);
      color: var(--fg-primary);
      border-radius: 999px;
      padding: 3px 8px;
      font: inherit;
      font-size: 11px;
      transition: background-color 140ms ease, border-color 140ms ease;
      text-align: left;
    }
    .recent-toggle:hover {
      background: var(--button-hover);
      color: var(--fg-primary);
    }
    .recent-toggle:focus { border-color: var(--vscode-focusBorder, var(--border-secondary)); }
    .recent-toggle-label {
      min-width: 0;
      overflow: hidden;
      white-space: nowrap;
      text-overflow: ellipsis;
    }
    .recent-toggle-caret {
      flex: 0 0 auto;
      color: var(--fg-secondary);
      font-size: 10px;
    }
    .recent-popover {
      position: absolute;
      left: 0;
      top: calc(100% + 4px);
      z-index: 60;
      width: min(100%, 420px);
      max-height: min(280px, calc(100vh - 180px));
      display: flex;
      flex-direction: column;
      gap: 2px;
      padding: 6px;
      border: 1px solid var(--border-primary);
      background: var(--vscode-dropdown-background, var(--bg-secondary));
      color: var(--fg-primary);
      border-radius: 12px;
      box-shadow: 0 8px 24px rgba(0, 0, 0, 0.35);
      overflow: auto;
      scrollbar-width: thin;
    }
    .recent-popover.hidden { display: none; }
    .recent-item {
      display: grid;
      grid-template-columns: minmax(0, 1fr) auto;
      align-items: center;
      gap: 6px;
      width: 100%;
      border: none;
      background: transparent;
      color: var(--fg-primary);
      cursor: pointer;
      font: inherit;
      font-size: 11px;
      padding: 5px 6px;
      white-space: nowrap;
      border-radius: 999px;
      text-align: left;
    }
    .recent-item:hover { background: var(--button-hover); }
    .recent-item.hidden { display: none; }
    .recent-item-main {
      min-width: 0;
      display: flex;
      flex-direction: column;
      gap: 2px;
      overflow: hidden;
    }
    .recent-item-title {
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      font-weight: 600;
    }
    .recent-item-meta {
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      color: var(--fg-secondary);
      font-size: 10px;
    }
    .recent-item-actions {
      display: inline-flex;
      align-items: center;
      gap: 2px;
      flex: 0 0 auto;
    }
    .recent-icon-btn {
      border: 1px solid transparent;
      background: transparent;
      color: var(--fg-secondary);
      cursor: pointer;
      font: inherit;
      font-size: 12px;
      line-height: 1;
      padding: 2px 4px;
      border-radius: 999px;
      flex: 0 0 auto;
    }
    .recent-icon-btn:hover {
      color: var(--fg-primary);
      background: var(--button-hover);
      border-color: var(--border-secondary);
    }
    .recent-empty {
      color: var(--fg-secondary);
      font-size: 11px;
      padding: 4px 6px;
    }
    .version-badge {
      flex: 0 0 auto;
      font-family: var(--vscode-editor-font-family, var(--vscode-font-family, monospace));
      font-size: 10px;
      font-weight: 500;
      line-height: 1.3;
      letter-spacing: 0.2px;
      padding: 2px 7px;
      color: var(--fg-secondary);
      background: var(--bg-tertiary);
      border: 1px solid var(--border-secondary);
      border-radius: 999px;
      white-space: nowrap;
    }
    .status-row {
      display: flex;
      align-items: center;
      gap: 5px;
      flex: 1 1 auto;
      min-width: 0;
      color: var(--fg-secondary);
      font-size: 10px;
      line-height: 1.3;
      text-transform: none;
      overflow: hidden;
      white-space: nowrap;
    }
    #status-text {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .status-dot {
      width: 6px;
      height: 6px;
      border-radius: 50%;
      background: var(--fg-secondary);
      flex: 0 0 auto;
    }
    .status-row.ok .status-dot { background: var(--ok); }
    .status-row.warn .status-dot { background: var(--warn); }
    .status-row.error .status-dot { background: var(--err); }
    .data-section {
      flex: 1 1 auto;
      min-height: 0;
      display: flex;
      flex-direction: column;
      border-bottom: 1px solid var(--border-primary);
    }
    .serial-popover {
      position: absolute;
      top: 100%;
      right: 6px;
      z-index: 40;
      display: flex;
      flex-direction: column;
      min-width: 230px;
      border: 1px solid var(--border-primary);
      border-radius: 8px;
      background: var(--vscode-editorWidget-background, var(--bg-secondary));
      box-shadow: 0 8px 22px rgba(0, 0, 0, 0.35);
      overflow: hidden;
    }
    .serial-popover.hidden { display: none; }
    .serial-popover-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 6px 10px;
      border-bottom: 1px solid var(--border-primary);
    }
    .serial-popover-title {
      font-size: 11px;
      font-weight: 600;
      letter-spacing: 0.02em;
      text-transform: uppercase;
      color: var(--fg-secondary);
    }
    .serial-popover-close {
      border: 0;
      background: transparent;
      color: var(--fg-secondary);
      font-size: 16px;
      line-height: 1;
      padding: 0 2px;
      cursor: pointer;
    }
    .serial-popover-close:hover { color: var(--fg-primary); }
    .serial-popover-grid {
      display: grid;
      grid-template-columns: auto minmax(78px, 1fr);
      gap: 6px 8px;
      padding: 8px 10px;
    }
    .serial-popover label {
      align-self: center;
      color: var(--fg-secondary);
      font-size: 11px;
      white-space: nowrap;
    }
    .serial-popover select {
      min-width: 0;
      background: var(--bg-tertiary);
      color: var(--fg-primary);
      border: 1px solid var(--border-secondary);
      border-radius: 999px;
      padding: 3px 10px;
      font: inherit;
      font-size: 11px;
      transition: background-color 140ms ease, border-color 140ms ease;
    }
    .serial-popover select:focus { border-color: var(--vscode-focusBorder, var(--border-secondary)); }
    .track-panel {
      position: absolute;
      top: 38px;
      left: 8px;
      z-index: 50;
      width: min(460px, calc(100vw - 16px));
      max-height: min(360px, calc(100vh - 56px));
      display: flex;
      flex-direction: column;
      gap: 8px;
      padding: 10px;
      border: 1px solid var(--border-primary);
      background: var(--vscode-dropdown-background, var(--bg-secondary));
      color: var(--fg-primary);
      box-shadow: 0 8px 24px rgba(0, 0, 0, 0.35);
      overflow: auto;
      scrollbar-width: thin;
    }
    .track-panel.hidden { display: none; }
    .track-panel-header {
      display: grid;
      grid-template-columns: minmax(0, 1fr) auto auto;
      align-items: center;
      gap: 6px;
    }
    .track-panel-title {
      min-width: 0;
      color: var(--fg-secondary);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      font-size: 12px;
    }
    .track-status-badge {
      display: inline-block;
      padding: 1px 8px;
      border-radius: 10px;
      font-size: 10px;
      font-weight: 600;
      background: var(--bg-tertiary);
      color: var(--fg-secondary);
    }
    .track-status-badge.active {
      background: var(--accent, var(--vscode-button-background, #0e639c));
      color: var(--vscode-button-foreground, #fff);
    }
    .track-status-badge.warn {
      background: #d4a72c;
      color: #000;
    }
    .track-config, .track-live {
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .track-live.hidden { display: none; }
    .track-config-row {
      display: grid;
      grid-template-columns: 72px minmax(0, 1fr) auto;
      align-items: start;
      gap: 6px;
    }
    .track-config-row label {
      color: var(--fg-secondary);
      font-size: 12px;
      white-space: nowrap;
      padding-top: 6px;
    }
    .track-input {
      min-width: 0;
      border: 1px solid var(--vscode-input-border, var(--border-secondary));
      background: var(--vscode-input-background, var(--bg-primary));
      color: var(--vscode-input-foreground, var(--fg-primary));
      padding: 5px 7px;
      outline: none;
      font: inherit;
      font-size: 12px;
    }
    .track-input-group {
      display: grid;
      grid-template-columns: minmax(0, 1fr) auto;
      align-items: center;
      gap: 8px;
    }
    .track-check {
      display: flex;
      align-items: center;
      gap: 5px;
      font-size: 12px;
      color: var(--fg-secondary);
      cursor: pointer;
      white-space: nowrap;
      padding-top: 5px;
    }
    .track-check input[type="checkbox"] { margin: 0; }
    .track-config-actions {
      display: flex;
      justify-content: flex-end;
      gap: 6px;
    }
    .track-start-btn, .track-stop-btn {
      padding: 4px 12px;
      font-size: 12px;
      font-weight: 600;
    }
    .track-start-btn {
      background: var(--accent, var(--vscode-button-background, #0e639c));
      color: var(--vscode-button-foreground, #fff);
      border-color: var(--accent, var(--vscode-button-background, #0e639c));
    }
    .track-stop-btn {
      background: #a1260d;
      color: #fff;
      border-color: #a1260d;
    }
    .track-live-stats {
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 8px;
    }
    .track-stat {
      display: flex;
      flex-direction: column;
      gap: 4px;
      min-width: 0;
      padding: 8px;
      background: var(--bg-primary);
      border-radius: 4px;
      border: 1px solid var(--border-primary);
    }
    .track-stat-label {
      font-size: 11px;
      text-transform: uppercase;
      color: var(--fg-secondary);
      letter-spacing: 0.04em;
    }
    .track-stat-value {
      min-width: 0;
      font-size: 12px;
      font-weight: 600;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .track-rail {
      position: absolute;
      top: 4px;
      right: 18px;
      bottom: 8px;
      left: 0;
      z-index: 24;
      pointer-events: none;
      overflow: visible;
    }
    .track-rail.hidden { display: none; }
    .track-bracket {
      position: absolute;
      right: 0;
      width: 100%;
      min-height: 18px;
      border: 0;
      background: transparent;
      padding: 0;
      pointer-events: none;
    }
    .track-bracket::before,
    .track-bracket::after {
      content: '';
      position: absolute;
      left: 0;
      right: 30px;
      border-top: 2px solid var(--vscode-terminal-ansiMagenta, #c586c0);
      opacity: 0.42;
    }
    .track-bracket::before { top: 0; }
    .track-bracket::after { bottom: 0; }
    .track-bracket-line {
      position: absolute;
      top: 0;
      right: 10px;
      bottom: 0;
      width: 22px;
      border: 2px solid var(--vscode-terminal-ansiMagenta, #c586c0);
      border-left: 0;
      border-radius: 0 16px 16px 0;
      filter: drop-shadow(0 0 5px rgba(197, 134, 192, 0.35));
      opacity: 0.9;
    }
    .track-hit-line {
      position: absolute;
      right: 30px;
      left: 0;
      border-top: 2px solid var(--vscode-terminal-ansiMagenta, #c586c0);
      transform: translateY(-50%);
      opacity: 0.68;
    }
    .track-bracket-dot {
      position: absolute;
      right: -2px;
      width: 14px;
      height: 14px;
      padding: 0;
      border: 0;
      outline: none;
      cursor: pointer;
      pointer-events: auto;
      background: transparent;
      transform: translateY(-50%);
    }
    .track-bracket-dot::before {
      content: '';
      display: block;
      width: 14px;
      height: 14px;
      border: 2px solid var(--vscode-terminal-ansiMagenta, #c586c0);
      border-radius: 999px;
      background: var(--bg-secondary);
      box-shadow: 0 0 8px rgba(197, 134, 192, 0.55);
    }
    .track-bracket-dot.active::before,
    .track-bracket-dot:hover::before,
    .track-bracket-dot:focus-visible::before {
      background: var(--vscode-terminal-ansiMagenta, #c586c0);
    }
    .track-bracket-dot:hover,
    .track-bracket-dot:focus-visible,
    .track-bracket-dot:active {
      background: transparent;
      border-color: transparent;
      transform: translateY(-50%);
    }
    .track-bracket.active::before,
    .track-bracket.active::after,
    .track-bracket.active .track-hit-line,
    .track-bracket.active .track-bracket-line {
      opacity: 1;
    }
    #track-toggle.track-active {
      background: var(--accent, var(--vscode-button-background, #0e639c));
      color: var(--vscode-button-foreground, #ffffff);
      border-color: var(--accent, var(--vscode-button-background, #0e639c));
    }
    #track-toggle.track-warn {
      background: #d4a72c;
      color: #000;
      border-color: #d4a72c;
    }
    .data-toolbar {
      flex: 0 0 auto;
      display: grid;
      grid-template-columns: minmax(0, 1fr) auto auto auto auto;
      gap: 4px;
      padding: 5px 6px;
      background: var(--bg-secondary);
      border-bottom: 1px solid var(--border-primary);
    }
    .filter-input {
      min-width: 0;
      background: var(--bg-tertiary);
      color: var(--fg-primary);
      border: 1px solid var(--border-secondary);
      border-radius: 6px;
      padding: 3px 6px;
      font: inherit;
      font-size: 11px;
    }
    .tool-btn, .action-btn, .mini-button {
      border: 1px solid var(--border-secondary);
      background: var(--bg-tertiary);
      color: var(--fg-primary);
      border-radius: 6px;
      cursor: pointer;
      font: inherit;
      font-size: 11px;
      white-space: nowrap;
    }
    .tool-btn {
      padding: 3px 6px;
      min-width: 28px;
    }
    .tool-btn.active, .action-btn.active {
      background: var(--accent);
      color: var(--accent-fg);
      border-color: var(--accent);
    }
    #terminal { flex: 1 1 auto; min-width: 0; min-height: 0; padding: 2px 2px 6px 1px; overflow: hidden; position: relative; box-sizing: border-box; }
    #terminal .xterm { width: 100%; min-width: 100%; height: 100%; }
    #terminal .xterm .xterm-viewport { overflow-y: scroll !important; scrollbar-width: thin; }
    #terminal .xterm .xterm-viewport::-webkit-scrollbar { width: 8px; }
    #terminal .xterm .xterm-viewport::-webkit-scrollbar-track { background: rgba(128, 128, 128, 0.1); }
    #terminal .xterm .xterm-viewport::-webkit-scrollbar-thumb { background: rgba(140, 140, 140, 0.9); }
    #terminal .xterm .xterm-scrollable-element > .scrollbar {
      width: 8px !important;
      opacity: 1 !important;
      visibility: visible !important;
      z-index: 12 !important;
      background: rgba(128, 128, 128, 0.1);
    }
    #terminal .xterm .xterm-scrollable-element > .scrollbar.vertical { right: 0 !important; }
    #terminal .xterm .xterm-scrollable-element > .scrollbar > .slider {
      width: 8px !important;
      border-radius: 999px;
      opacity: 1 !important;
      background: rgba(140, 140, 140, 0.9) !important;
    }
    #terminal .xterm .xterm-scrollable-element > .invisible {
      opacity: 1 !important;
      pointer-events: auto !important;
    }
    .input-bar {
      flex: 0 0 auto;
      display: flex;
      align-items: center;
      gap: 4px;
      padding: 4px 6px;
      border-top: 1px solid var(--border-primary);
      background: var(--bg-secondary);
    }
    .input-bar input {
      flex: 1 1 auto;
      min-width: 0;
      background: var(--bg-tertiary);
      color: var(--fg-primary);
      border: 1px solid var(--border-secondary);
      border-radius: 6px;
      padding: 3px 6px;
      font: inherit;
      font-size: 12px;
    }
    .input-bar input:disabled { opacity: 0.4; }
    button:disabled { opacity: 0.4; cursor: default; }
    .input-bar button {
      padding: 3px 8px;
      font-size: 12px;
      border: 1px solid var(--border-secondary);
      background: var(--bg-tertiary);
      color: var(--fg-primary);
      border-radius: 6px;
      cursor: pointer;
    }
    .input-bar button.hex-active { background: var(--button-hover); font-weight: bold; }
    .action-bar {
      flex: 0 0 auto;
      display: grid;
      grid-template-columns: repeat(4, minmax(0, 1fr));
      gap: 4px;
      padding: 5px 6px;
      border-top: 1px solid var(--border-primary);
      background: var(--bg-secondary);
    }
    .group-label {
      grid-column: 1 / -1;
      color: var(--fg-secondary);
      font-size: 10px;
      text-transform: uppercase;
      line-height: 1;
      padding-top: 2px;
    }
    .action-btn {
      padding: 4px 5px;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .tool-grid {
      flex: 0 0 auto;
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 4px;
      padding: 0 6px 5px;
      background: var(--bg-secondary);
    }
    .workspace-tabs-sidebar {
      flex: 0 0 auto;
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 4px;
      padding: 0 6px 5px;
      background: var(--bg-secondary);
    }
    .workspace-tabs-sidebar .mini-button {
      border-radius: 999px;
    }
    .workspace-tabs-sidebar .mini-button:first-of-type {
      color: var(--fg-primary);
      border-bottom-color: var(--vscode-focusBorder, var(--accent));
    }
    .tool-launcher {
      flex: 0 0 auto;
      display: grid;
      grid-template-columns: minmax(0, 1fr) auto;
      gap: 4px;
      padding: 0 6px 6px;
      background: var(--bg-secondary);
    }
    .tool-launcher select {
      min-width: 0;
      background: var(--bg-tertiary);
      color: var(--fg-primary);
      border: 1px solid var(--border-secondary);
      border-radius: 6px;
      padding: 3px 5px;
      font: inherit;
      font-size: 11px;
    }
    .mini-button {
      padding: 4px 4px;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .quick-section {
      flex: 0 0 auto;
      border-top: 1px solid var(--border-primary);
      background: var(--bg-secondary);
      max-height: 150px;
      overflow: hidden;
      display: flex;
      flex-direction: column;
    }
    .quick-section.collapsed .quick-body, .quick-section.collapsed .quick-search { display: none; }
    .quick-header {
      display: flex;
      align-items: center;
      gap: 4px;
      padding: 2px 6px;
      cursor: pointer;
      user-select: none;
    }
    .quick-header:hover { background: var(--button-hover); }
    .quick-header .arrow { font-size: 10px; transition: transform 0.15s; }
    .quick-section.collapsed .arrow { transform: rotate(-90deg); }
    .quick-header .label { flex: 1; font-size: 11px; color: var(--fg-secondary); }
    .quick-header .icon-btn {
      background: none;
      border: none;
      color: var(--fg-secondary);
      cursor: pointer;
      padding: 2px 4px;
      font-size: 12px;
      line-height: 1;
    }
    .quick-header .icon-btn:hover { color: var(--fg-primary); }
    .quick-search {
      margin: 0 6px 4px;
      min-width: 0;
      background: var(--vscode-input-background, var(--bg-tertiary));
      color: var(--vscode-input-foreground, var(--fg-primary));
      border: 1px solid var(--vscode-input-border, var(--border-secondary));
      border-radius: 6px;
      padding: 4px 6px;
      font: inherit;
      font-size: 11px;
      outline: none;
    }
    .quick-search:focus { border-color: var(--vscode-focusBorder, var(--border-secondary)); }
    .quick-body { overflow-y: auto; padding: 2px 6px 4px; }
    .quick-item {
      display: grid;
      grid-template-columns: minmax(42px, 0.42fr) minmax(0, 1fr) auto;
      align-items: center;
      gap: 5px;
      width: 100%;
      text-align: left;
      background: none;
      border: none;
      color: var(--fg-primary);
      cursor: pointer;
      padding: 2px 4px;
      font: inherit;
      font-size: 11px;
      border-radius: 4px;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .quick-item:hover { background: var(--button-hover); }
    .quick-item.hidden { display: none; }
    .quick-item .qname { font-weight: 600; margin-right: 4px; overflow: hidden; text-overflow: ellipsis; }
    .quick-item .qcmd { color: var(--fg-secondary); overflow: hidden; text-overflow: ellipsis; }
    .quick-item .qdel { color: var(--fg-secondary); padding: 0 4px; border-radius: 2px; }
    .quick-item .qdel:hover { color: #fff; background: var(--err); }
    .quick-empty { padding: 4px; font-size: 11px; color: var(--fg-secondary); text-align: center; }
    .placeholder {
      width: 100%;
      height: 100%;
      display: flex;
      align-items: center;
      justify-content: center;
      color: var(--fg-secondary);
      font-size: 12px;
    }
    .terminal-container {
      flex: 1 1 auto;
      min-width: 0;
      min-height: 0;
      display: flex;
      overflow: hidden;
      position: relative;
    }
    #gutter {
      flex: 0 0 var(--gutter-width, 34px);
      width: var(--gutter-width, 34px);
      overflow: hidden;
      background: var(--vscode-editorGutter-background, var(--bg-secondary));
      border-right: 1px solid var(--border-primary);
      user-select: none;
      cursor: pointer;
      position: relative;
      z-index: 5;
      box-sizing: border-box;
      padding-top: 2px;
      --gutter-row-height: 16px;
    }
    .gutter-row {
      display: grid;
      grid-template-columns: 6px minmax(0, 1fr);
      align-items: center;
      box-sizing: border-box;
      height: var(--gutter-row-height);
      line-height: var(--gutter-row-height);
      color: var(--vscode-editorLineNumber-foreground, var(--fg-secondary));
      font-size: 11px;
      font-family: var(--vscode-editor-font-family, monospace);
      font-variant-numeric: tabular-nums;
      white-space: nowrap;
      position: relative;
    }
    .gutter-row:hover { background: var(--vscode-list-hoverBackground, rgba(127, 127, 127, 0.12)); }
    .gutter-marker {
      grid-column: 1;
      justify-self: center;
      width: 5px;
      height: 5px;
      border-radius: 50%;
      box-sizing: border-box;
      opacity: 0;
    }
    .gutter-row.range-start .gutter-marker,
    .gutter-row.range-end .gutter-marker {
      opacity: 1;
      background: var(--range-color, #e51400);
      border: 1px solid rgba(255, 255, 255, 0.22);
      box-shadow: 0 0 0 1px rgba(0, 0, 0, 0.18);
    }
    .gutter-row.in-range .gutter-marker {
      opacity: 0.55;
      width: 4px;
      height: 100%;
      border-radius: 0;
      background: var(--range-color, #e51400);
    }
    .gutter-row.pending-start .gutter-marker {
      opacity: 1;
      background: transparent;
      border: 2px solid var(--vscode-debugIcon-breakpointForeground, #e51400);
      box-shadow: 0 0 0 2px rgba(229, 20, 0, 0.18);
    }
    .gutter-ln {
      grid-column: 2;
      text-align: right;
      padding-right: 2px;
      overflow: hidden;
    }
    .gutter-row.range-start .gutter-ln,
    .gutter-row.range-end .gutter-ln { color: var(--vscode-editorLineNumber-activeForeground, var(--fg-primary)); }
    .gutter-row.range-start,
    .gutter-row.range-end { background: var(--range-bg, rgba(229, 20, 0, 0.11)); }
    .gutter-row.in-range { background: var(--range-bg-soft, rgba(229, 20, 0, 0.055)); }
    .gutter-row.pending-start {
      background: rgba(229, 20, 0, 0.09);
      animation: gutter-pulse 1.5s ease-in-out infinite;
    }
    @keyframes gutter-pulse {
      0%, 100% { background: rgba(229, 20, 0, 0.09); }
      50% { background: rgba(229, 20, 0, 0.18); }
    }
    .gutter-row.r0 { --range-color: #e53935; --range-bg: rgba(229, 57, 53, 0.11); --range-bg-soft: rgba(229, 57, 53, 0.055); }
    .gutter-row.r1 { --range-color: #fb8c00; --range-bg: rgba(251, 140, 0, 0.11); --range-bg-soft: rgba(251, 140, 0, 0.055); }
    .gutter-row.r2 { --range-color: #fdd835; --range-bg: rgba(253, 216, 53, 0.11); --range-bg-soft: rgba(253, 216, 53, 0.055); }
    .gutter-row.r3 { --range-color: #43a047; --range-bg: rgba(67, 160, 71, 0.11); --range-bg-soft: rgba(67, 160, 71, 0.055); }
    .gutter-row.r4 { --range-color: #1e88e5; --range-bg: rgba(30, 136, 229, 0.11); --range-bg-soft: rgba(30, 136, 229, 0.055); }
    .gutter-row.r5 { --range-color: #3949ab; --range-bg: rgba(57, 73, 171, 0.11); --range-bg-soft: rgba(57, 73, 171, 0.055); }
    .gutter-row.r6 { --range-color: #8e24aa; --range-bg: rgba(142, 36, 170, 0.11); --range-bg-soft: rgba(142, 36, 170, 0.055); }
  </style>
</head>
<body>
  <div class="conn-section">
    <div class="section-heading">
      <strong>probeX</strong>
      <span class="version-badge" title="Extension version">v${escapeHtml(extensionVersion)}</span>
      <div id="conn-status" class="status-row"><span class="status-dot"></span><span id="status-text">Not connected</span></div>
    </div>
    <div class="session-summary">
      <strong>Sidebar Session</strong>
      <span id="sidebar-session-label">Not connected</span>
      <strong>Open port</strong>
      <span id="open-port-label">Select a port below</span>
    </div>
    <div id="send-file-progress" class="send-progress hidden">
      <div class="send-progress-track"><div id="send-file-bar" class="send-progress-fill"></div></div>
      <span id="send-file-progress-label">0%</span>
    </div>
    <div class="conn-bar">
      <span class="conn-label">Open</span>
      <select id="port-select" title="Serial port"><option value="">--</option></select>
      <button id="refresh-ports" title="Refresh port list">&#x21BB;</button>
      <span class="conn-label">Baud</span>
      <select id="baud-select" title="Baudrate">
        <option value="1200">1200</option>
        <option value="2400">2400</option>
        <option value="4800">4800</option>
        <option value="9600">9600</option>
        <option value="19200">19200</option>
        <option value="38400">38400</option>
        <option value="57600">57600</option>
        <option value="115200" selected>115200</option>
        <option value="230400">230400</option>
        <option value="460800">460800</option>
        <option value="921600">921600</option>
        <option value="1000000">1M</option>
        <option value="2000000">2M</option>
        <option value="3000000">3M</option>
      </select>
      <button id="serial-settings-toggle" class="tool-btn" title="Serial frame and flow control settings">&#x2699;</button>
      <button id="conn-btn" class="primary" title="Connect or disconnect">Connect</button>
      <button id="open-panel" class="conn-open-main" title="Open the selected port directly in the wide terminal panel">Open in Main</button>
    </div>
    <div id="serial-popover" class="serial-popover hidden">
      <div class="serial-popover-header">
        <span class="serial-popover-title">Serial Settings</span>
        <button id="serial-popover-close" class="serial-popover-close" title="Close" aria-label="Close">&#x00D7;</button>
      </div>
      <div class="serial-popover-grid">
        <label for="bytesize-select">Bytes</label>
        <select id="bytesize-select" title="Data bits">
          <option value="5"${defaultBytesize === 5 ? ' selected' : ''}>5</option>
          <option value="6"${defaultBytesize === 6 ? ' selected' : ''}>6</option>
          <option value="7"${defaultBytesize === 7 ? ' selected' : ''}>7</option>
          <option value="8"${defaultBytesize === 8 ? ' selected' : ''}>8</option>
        </select>
        <label for="parity-select">Parity</label>
        <select id="parity-select" title="Parity">
          <option value="N"${defaultParity === 'N' ? ' selected' : ''}>None</option>
          <option value="E"${defaultParity === 'E' ? ' selected' : ''}>Even</option>
          <option value="O"${defaultParity === 'O' ? ' selected' : ''}>Odd</option>
          <option value="M"${defaultParity === 'M' ? ' selected' : ''}>Mark</option>
          <option value="S"${defaultParity === 'S' ? ' selected' : ''}>Space</option>
        </select>
        <label for="stopbits-select">Stop</label>
        <select id="stopbits-select" title="Stop bits">
          <option value="1"${defaultStopbits === 1 ? ' selected' : ''}>1</option>
          <option value="1.5"${defaultStopbits === 1.5 ? ' selected' : ''}>1.5</option>
          <option value="2"${defaultStopbits === 2 ? ' selected' : ''}>2</option>
        </select>
        <label for="flow-select">Flow</label>
        <select id="flow-select" title="Flow control">
          <option value="none"${defaultFlow === 'none' ? ' selected' : ''}>None</option>
          <option value="xonxoff"${defaultFlow === 'xonxoff' ? ' selected' : ''}>XON/XOFF</option>
          <option value="rtscts"${defaultFlow === 'rtscts' ? ' selected' : ''}>RTS/CTS</option>
          <option value="dsrdtr"${defaultFlow === 'dsrdtr' ? ' selected' : ''}>DSR/DTR</option>
        </select>
      </div>
    </div>
    <div class="recent-section">
      <div class="recent-header">Recent</div>
      <div id="recent-ports" class="recent-list">
        <button id="recent-toggle" class="recent-toggle" type="button" title="Open recent ports">
          <span id="recent-toggle-label" class="recent-toggle-label">Select a recent port...</span>
          <span class="recent-toggle-caret" aria-hidden="true">&#x25BC;</span>
        </button>
        <div id="recent-popover" class="recent-popover hidden" role="menu" aria-label="Recent ports"></div>
      </div>
    </div>
  </div>
  <div class="data-section">
    <div class="data-toolbar">
      <input id="log-filter" class="filter-input" placeholder="Filter logs..." title="Filter rendered log lines" />
      <button id="timestamp-toggle" class="tool-btn" title="Toggle timestamps">TS</button>
      <button id="hex-view-toggle" class="tool-btn" title="Show received data in HEX">HEX</button>
      <button id="pause-scroll" class="tool-btn" title="Pause or resume auto scroll">Pause</button>
      <button id="clear-toolbar" class="tool-btn" title="Clear terminal log">Clear</button>
    </div>
    <div class="terminal-container">
      <div id="gutter"></div>
      <div id="terminal"><div class="placeholder">Not connected. Select a port and click Connect.</div></div>
    </div>
  </div>
  <div class="input-bar">
    <input id="cmd-input" placeholder="AT command..." disabled />
    <button id="hex-toggle" title="Toggle HEX mode">HEX</button>
    <button id="send-btn" disabled>Send</button>
  </div>
  <div class="action-bar">
    <div class="group-label">Terminal Actions</div>
    <button id="export-log" class="action-btn" title="Export sidebar log">Export</button>
    <button id="dtr-toggle" class="action-btn" title="Toggle DTR">DTR</button>
    <button id="rts-toggle" class="action-btn" title="Toggle RTS">RTS</button>
    <button id="open-settings" class="action-btn" title="Open probeX settings">&#x2699;</button>
  </div>
  <div class="workspace-tabs-sidebar">
    <button id="popout-panel" class="mini-button" title="Move the currently connected port to the wide terminal panel" disabled>Move to Main</button>
    <button id="export-ai" class="mini-button" title="Send log to AI assistant">AI Assistant</button>
    <button id="open-remote" class="mini-button" title="Open remote debug tools">Remote</button>
    <button id="scan-log" class="mini-button" title="Scan saved log for failure patterns">Scan</button>
    <button id="send-file-select" class="mini-button" title="Choose a local file to send over the serial port">Select File</button>
    <button id="send-file-send" class="mini-button" title="Send the selected file over the connected serial port" disabled>Send File</button>
  </div>
  <div class="tool-grid">
    <div class="group-label">Tools</div>
    <button id="run-script-btn" class="mini-button" title="Run a script file against the serial port" disabled>Run Script</button>
    <button id="edit-highlights-side" class="mini-button" title="Edit highlight rules in settings">Edit Rules</button>
  </div>
  <div class="tool-launcher">
    <select id="tool-select" title="More probeX tools">
      <option value="">More tools...</option>
      <option value="probex.doctor">Doctor current port</option>
      <option value="probex.capture">Capture logs</option>
      <option value="probex.sendFile">Send file (firmware / FOTA)</option>
      <option value="probex.packContext">Pack log context</option>
      <option value="probex.skillSearch">Search skill KB</option>
      <option value="probex.smsPduCodec">SMS PDU codec</option>
      <option value="probex.openQuickFile">Edit AT list</option>
      <option value="probex.openHighlightSettings">Edit highlight rules</option>
      <option value="probex.openDataDir">Open data directory</option>
      <option value="probex.exportConfig">Export config (backup)</option>
      <option value="probex.importConfig">Import config</option>
      <option value="probex.listPorts">List ports tree</option>
      <option value="probex.toolSsh">SSH tool</option>
      <option value="probex.toolTelnet">Telnet tool</option>
      <option value="probex.toolRdp">RDP tool</option>
      <option value="probex.toolFtp">FTP tool</option>
      <option value="probex.toolSftp">SFTP tool</option>
    </select>
    <button id="run-tool" class="mini-button" title="Run selected tool">Run</button>
  </div>
  <div class="quick-section collapsed">
    <div class="quick-header" id="quick-toggle">
      <span class="arrow">&#x25BC;</span>
      <span class="label">Quick Commands (${quickFileLabel})</span>
      <button class="icon-btn" id="add-quick" title="Add">+</button>
      <button class="icon-btn" id="reload-quick" title="Reload">&#x21BB;</button>
      <button class="icon-btn" id="edit-quick" title="Edit">&#x270E;</button>
    </div>
    <input id="quick-search-side" class="quick-search" placeholder="Search commands..." />
    <div class="quick-body" id="quick-body">${commandRows || '<div class="quick-empty">No AT commands. Edit the quick file.</div>'}</div>
  </div>
  <script nonce="${nonce}">
    (function() {
      const vscode = acquireVsCodeApi();
      window.probexVscode = vscode;
      window.probexSidebarPortBootstrap = true;

      const portSelect = document.getElementById('port-select');
      const refreshBtn = document.getElementById('refresh-ports');
      const statusRow = document.getElementById('conn-status');
      const statusText = document.getElementById('status-text');
      const sidebarSessionLabel = document.getElementById('sidebar-session-label');
      const openPortLabel = document.getElementById('open-port-label');
      const connBtn = document.getElementById('conn-btn');
      const popoutPanelBtn = document.getElementById('popout-panel');
      const baudSelect = document.getElementById('baud-select');
      const cmdInput = document.getElementById('cmd-input');
      const sendBtn = document.getElementById('send-btn');
      const hexToggle = document.getElementById('hex-toggle');
      const terminalEl = document.getElementById('terminal');
      const serialPopover = document.getElementById('serial-popover');
      const bytesizeSelect = document.getElementById('bytesize-select');
      const paritySelect = document.getElementById('parity-select');
      const stopbitsSelect = document.getElementById('stopbits-select');
      const flowSelect = document.getElementById('flow-select');
      const recentPortsEl = document.getElementById('recent-ports');
      const recentToggle = document.getElementById('recent-toggle');
      const recentToggleLabel = document.getElementById('recent-toggle-label');
      const recentPopover = document.getElementById('recent-popover');
      const quickBodyEl = document.getElementById('quick-body');
      const sendFileSelectBtn = document.getElementById('send-file-select');
      const sendFileSendBtn = document.getElementById('send-file-send');
      let fallbackRecentPorts = ${JSON.stringify(recentPorts)};
      let selectedRecentPort = '';
      let fallbackConnected = false;
      let fallbackBusy = false;
      let fallbackSessionPort = '';
      let fallbackSessionBaudrate = '';
      let fallbackHexMode = false;
      let fallbackDtr = ${JSON.stringify(defaultSerialOptions.dtr)};
      let fallbackRts = ${JSON.stringify(defaultSerialOptions.rts)};

      function setStatus(level, text) {
        if (statusRow) { statusRow.className = 'status-row' + (level ? ' ' + level : ''); }
        if (statusText) { statusText.textContent = text || ''; }
      }

      setStatus('', 'Sidebar JS ready');

      if (bytesizeSelect) { bytesizeSelect.value = ${JSON.stringify(String(defaultBytesize))}; }
      if (paritySelect) { paritySelect.value = ${JSON.stringify(defaultParity)}; }
      if (stopbitsSelect) { stopbitsSelect.value = ${JSON.stringify(String(defaultStopbits))}; }
      if (flowSelect) { flowSelect.value = ${JSON.stringify(defaultFlow)}; }

      function escapeHtmlJs(s) {
        return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
      }

      function isMeaningfulPortText(s) {
        var text = String(s || '').trim();
        if (!text) { return false; }
        var bad = text.match(/\\uFFFD/g);
        if (bad && (bad.length >= 2 || text.length <= 4)) { return false; }
        return ['n/a', 'na', 'none', 'null', 'unknown', '<unknown>', '-', '--'].indexOf(text.toLowerCase()) === -1;
      }

      function renderPortOption(p, selected) {
        var details = [p.friendly_name, p.description, p.location_path].filter(isMeaningfulPortText).join(' - ');
        var usage = isMeaningfulPortText(p.session_use) ? ' [' + p.session_use + ']' : '';
        var label = p.device + usage + (details ? ' - ' + details : '');
        return '<option value="' + escapeHtmlJs(p.device) + '"' + (p.device === selected ? ' selected' : '') + '>' + escapeHtmlJs(label) + '</option>';
      }

      function syncFallbackSessionLabels() {
        if (sidebarSessionLabel) {
          sidebarSessionLabel.textContent = fallbackConnected
            ? (fallbackSessionPort + ' @ ' + fallbackSessionBaudrate + ' · Connected')
            : 'Not connected';
          sidebarSessionLabel.title = sidebarSessionLabel.textContent;
        }
        if (openPortLabel) {
          var selectedPort = portSelect && portSelect.value ? portSelect.value : 'No port selected';
          var selectedBaud = baudSelect && baudSelect.value ? baudSelect.value : '';
          openPortLabel.textContent = selectedBaud ? selectedPort + ' @ ' + selectedBaud : selectedPort;
          openPortLabel.title = openPortLabel.textContent;
        }
        syncFallbackRecentToggle();
        syncFallbackRecentPopover();
        if (popoutPanelBtn) {
          popoutPanelBtn.disabled = !fallbackConnected || fallbackBusy;
        }
        var fallbackOpenPanelBtn = document.getElementById('open-panel');
        if (fallbackOpenPanelBtn) {
          fallbackOpenPanelBtn.disabled = fallbackConnected
            && Boolean(portSelect && portSelect.value)
            && portSelect.value === fallbackSessionPort;
        }
      }

      function getFallbackRecentItemLabel(item) {
        var defaultLabel = String(item.port || '') + ' @ ' + String(item.baudrate || '');
        var displayLabel = String(item.label || '').trim() || defaultLabel;
        return {
          label: displayLabel,
          meta: displayLabel === defaultLabel ? '' : defaultLabel
        };
      }

      function renderPortOptions(ports, groups, selected) {
        if (Array.isArray(groups) && groups.length > 0) {
          return groups.map(function(group) {
            var options = (group.ports || []).map(function(p) { return renderPortOption(p, selected); }).join('');
            return '<optgroup label="' + escapeHtmlJs(isMeaningfulPortText(group.name) ? group.name : 'Serial Ports') + '">' + options + '</optgroup>';
          }).join('') || '<option value="">--</option>';
        }
        return (ports || []).map(function(p) { return renderPortOption(p, selected); }).join('') || '<option value="">--</option>';
      }

      function applyPortList(msg) {
        if (!portSelect) { return; }
        var incomingPorts = Array.isArray(msg.ports) ? msg.ports : [];
        var incomingGroups = Array.isArray(msg.groups) ? msg.groups : [];
        if (msg.error && incomingPorts.length === 0 && incomingGroups.length === 0 && portSelect.options.length > 0) {
          setStatus('warn', 'Port refresh failed; keeping previous list. ' + String(msg.error));
          return;
        }
        var selected = portSelect.value;
        portSelect.innerHTML = renderPortOptions(incomingPorts, incomingGroups, selected);
        if (!portSelect.value && portSelect.options.length > 0) {
          portSelect.selectedIndex = 0;
        }
        if (connBtn) { connBtn.disabled = !portSelect.value; }
        syncFallbackSessionLabels();
        if (msg.error) {
          setStatus('error', 'Port list failed: ' + String(msg.error));
        } else {
          setStatus('', 'Port list refreshed.');
        }
      }

      function syncFallbackRecentToggle() {
        if (!recentToggleLabel) { return; }
        var items = Array.isArray(fallbackRecentPorts) ? fallbackRecentPorts : [];
        var item = null;
        if (selectedRecentPort) {
          for (var i = 0; i < items.length; i += 1) {
            if (items[i] && items[i].port === selectedRecentPort) {
              item = items[i];
              break;
            }
          }
        }
        var fallbackLabel = item
          ? getFallbackRecentItemLabel(item).label
          : (fallbackConnected && fallbackSessionPort ? (fallbackSessionPort + (fallbackSessionBaudrate ? ' @ ' + fallbackSessionBaudrate : '')) : 'Select a recent port...');
        recentToggleLabel.textContent = fallbackLabel;
        recentToggleLabel.title = item
          ? (item.label || item.port)
          : (fallbackConnected && fallbackSessionPort ? (fallbackSessionPort + ' @ ' + fallbackSessionBaudrate) : 'Select a recent port');
      }

      function syncFallbackRecentPopover() {
        if (!recentPopover) { return; }
        var items = Array.isArray(fallbackRecentPorts) ? fallbackRecentPorts : [];
        if (items.length === 0) {
          recentPopover.innerHTML = '<div class="recent-empty">No recent ports yet.</div>';
          return;
        }
        recentPopover.innerHTML = items.map(function(item) {
          var labelParts = getFallbackRecentItemLabel(item);
          return ''
            + '<div class="recent-item" role="menuitem" tabindex="0" data-port="' + escapeHtmlJs(item.port) + '">'
            +   '<div class="recent-item-main">'
            +     '<div class="recent-item-title">' + escapeHtmlJs(labelParts.label) + '</div>'
            +     '<div class="recent-item-meta">' + escapeHtmlJs(labelParts.meta) + '</div>'
            +   '</div>'
            +   '<div class="recent-item-actions">'
            +     '<button type="button" class="recent-icon-btn" data-action="open-main" title="Open in Main" aria-label="Open in Main">&#x2197;</button>'
            +     '<button type="button" class="recent-icon-btn" data-action="rename" title="Rename" aria-label="Rename">&#x270E;</button>'
            +     '<button type="button" class="recent-icon-btn" data-action="delete" title="Delete" aria-label="Delete">&times;</button>'
            +   '</div>'
            + '</div>';
        }).join('');
      }

      function openFallbackRecentMenu() {
        if (!recentPopover || !recentToggle) { return; }
        syncFallbackRecentPopover();
        var section = recentPortsEl ? recentPortsEl.closest('.recent-section') : null;
        if (section) {
          var sectionRect = section.getBoundingClientRect();
          var toggleRect = recentToggle.getBoundingClientRect();
          recentPopover.style.top = (toggleRect.bottom - sectionRect.top + 4) + 'px';
          recentPopover.style.left = '0px';
          recentPopover.style.width = Math.max(240, Math.round(sectionRect.width)) + 'px';
        }
        recentPopover.classList.remove('hidden');
      }

      function closeFallbackRecentMenu() {
        if (recentPopover) {
          recentPopover.classList.add('hidden');
        }
      }

      function toggleFallbackRecentMenu() {
        if (!recentPopover) { return; }
        if (recentPopover.classList.contains('hidden')) {
          openFallbackRecentMenu();
        } else {
          closeFallbackRecentMenu();
        }
      }

      function fallbackOpenRecentFromPort(port) {
        var index = fallbackRecentIndexByPort(port);
        if (index < 0) { return; }
        connectFallbackRecentPort(index);
      }

      function requestPorts(force) {
        setStatus('warn', force ? 'Refreshing ports...' : 'Loading ports...');
        vscode.postMessage({ type: 'requestPortList', force: force === true });
      }

      function ensureBaudOption(value) {
        if (!baudSelect || !value) { return; }
        var wanted = String(value);
        for (var i = 0; i < baudSelect.options.length; i += 1) {
          if (baudSelect.options[i].value === wanted) { return; }
        }
        var option = document.createElement('option');
        option.value = wanted;
        option.textContent = wanted;
        baudSelect.appendChild(option);
      }

      function ensurePortOption(value) {
        if (!portSelect || !value) { return; }
        for (var i = 0; i < portSelect.options.length; i += 1) {
          if (portSelect.options[i].value === value) { return; }
        }
        var option = document.createElement('option');
        option.value = value;
        option.textContent = value;
        portSelect.appendChild(option);
      }

      function renderFallbackRecentPorts() {
        var items = Array.isArray(fallbackRecentPorts) ? fallbackRecentPorts : [];
        syncFallbackRecentToggle();
        syncFallbackRecentPopover();
      }

      function fallbackRecentIndexByPort(port) {
        var items = Array.isArray(fallbackRecentPorts) ? fallbackRecentPorts : [];
        for (var i = 0; i < items.length; i += 1) {
          if (items[i] && items[i].port === port) { return i; }
        }
        return -1;
      }

      function connectFallbackRecentPortByPort(port) {
        var index = fallbackRecentIndexByPort(port);
        if (index < 0) { return; }
        connectFallbackRecentPort(index);
      }

      function connectFallbackRecentPort(index) {
        var item = Array.isArray(fallbackRecentPorts) ? fallbackRecentPorts[index] : undefined;
        if (!item || !item.port) { return; }
        ensurePortOption(item.port);
        ensureBaudOption(item.baudrate);
        if (portSelect) { portSelect.value = item.port; }
        if (baudSelect) { baudSelect.value = String(item.baudrate || 115200); }
        fallbackDtr = item.serialOptions ? item.serialOptions.dtr : fallbackDtr;
        fallbackRts = item.serialOptions ? item.serialOptions.rts : fallbackRts;
        fallbackConnect();
      }

      function renderFallbackQuickCommands(commands) {
        if (!quickBodyEl) { return; }
        if (!Array.isArray(commands) || commands.length === 0) {
          quickBodyEl.innerHTML = '<div class="quick-empty">No AT commands. Edit the quick file.</div>';
          return;
        }
        quickBodyEl.innerHTML = commands.map(function(c) {
          return '<button class="quick-item" data-command="' + escapeHtmlJs(c.command) + '" data-name="' + escapeHtmlJs(c.name) + '" data-search="' + escapeHtmlJs((c.name + ' ' + c.command + ' ' + c.group).toLowerCase()) + '"><span class="qname">' + escapeHtmlJs(c.name) + '</span><span class="qcmd">' + escapeHtmlJs(c.command) + '</span><span class="qdel" title="Delete">&times;</span></button>';
        }).join('');
        var quickSection = document.querySelector('.quick-section');
        if (quickSection) { quickSection.classList.remove('collapsed'); }
      }

      function fallbackQuickCommand(command) {
        command = String(command || '');
        if (!command) { return; }
        if (cmdInput) {
          cmdInput.value = command;
          setStatus(fallbackConnected ? 'ok' : 'warn', fallbackConnected ? 'AT command copied to input.' : 'AT command copied to input; connect a port to send.');
        }
      }

      function fallbackSerialOptions() {
        return {
          bytesize: parseInt(bytesizeSelect && bytesizeSelect.value, 10) || 8,
          parity: (paritySelect && paritySelect.value) || 'N',
          stopbits: parseFloat(stopbitsSelect && stopbitsSelect.value) || 1,
          flowControl: (flowSelect && flowSelect.value) || 'none',
          dtr: fallbackDtr,
          rts: fallbackRts
        };
      }

      function setFallbackBusy(text) {
        fallbackBusy = true;
        if (connBtn) {
          connBtn.disabled = true;
          connBtn.textContent = text || 'Working...';
        }
        if (cmdInput) { cmdInput.disabled = true; }
        if (sendBtn) { sendBtn.disabled = true; }
        if (sendFileSendBtn) { sendFileSendBtn.disabled = true; }
        setStatus('warn', text || 'Working...');
      }

      function setFallbackConnected(value, port, baudrate) {
        fallbackConnected = value === true;
        fallbackBusy = false;
        fallbackSessionPort = fallbackConnected ? String(port || (portSelect && portSelect.value) || '') : '';
        fallbackSessionBaudrate = fallbackConnected ? String(baudrate || (baudSelect && baudSelect.value) || '') : '';
        if (connBtn) {
          connBtn.disabled = false;
          connBtn.textContent = fallbackConnected ? ('Disconnect ' + fallbackSessionPort) : 'Connect';
          connBtn.className = fallbackConnected ? 'connected' : 'primary';
        }
        if (cmdInput) { cmdInput.disabled = !fallbackConnected; }
        if (sendBtn) { sendBtn.disabled = !fallbackConnected; }
        if (sendFileSendBtn) { sendFileSendBtn.disabled = !fallbackConnected; }
        if (fallbackConnected) {
          clearFallbackPlaceholder();
          selectedRecentPort = fallbackSessionPort;
          renderFallbackRecentPorts();
          setStatus('ok', 'Connected to ' + (port || (portSelect && portSelect.value) || '') + ' @ ' + (baudrate || (baudSelect && baudSelect.value) || ''));
        } else {
          setStatus('', 'Not connected');
        }
        syncFallbackSessionLabels();
      }

      function fallbackConnect() {
        if (fallbackBusy) { return; }
        if (fallbackConnected) {
          setFallbackBusy('Disconnecting...');
          vscode.postMessage({ type: 'disconnect' });
          return;
        }
        var port = portSelect && portSelect.value;
        var baudrate = parseInt(baudSelect && baudSelect.value, 10) || 115200;
        if (!port) {
          setStatus('error', 'Select a port first.');
          return;
        }
        setFallbackBusy('Connecting...');
        vscode.postMessage({ type: 'connect', port: port, baudrate: baudrate, serialOptions: fallbackSerialOptions() });
      }

      function fallbackSendInput() {
        if (!fallbackConnected || !cmdInput) { return; }
        var value = String(cmdInput.value || '');
        if (!value) { return; }
        if (fallbackHexMode) {
          vscode.postMessage({ type: 'hexInput', hex: value });
        } else {
          vscode.postMessage({ type: 'input', data: value });
        }
      }

      function appendFallbackTerminal(text) {
        if (!terminalEl || !text) { return; }
        clearFallbackPlaceholder();
        var pre = terminalEl.querySelector('[data-fallback-log]');
        if (!pre) {
          pre = document.createElement('pre');
          pre.setAttribute('data-fallback-log', '1');
          pre.style.margin = '0';
          pre.style.whiteSpace = 'pre-wrap';
          pre.style.font = 'inherit';
          terminalEl.appendChild(pre);
        }
        pre.textContent += text;
        terminalEl.scrollTop = terminalEl.scrollHeight;
      }

      function clearFallbackPlaceholder() {
        var placeholder = terminalEl && terminalEl.querySelector ? terminalEl.querySelector('.placeholder') : null;
        if (placeholder) { placeholder.remove(); }
      }

      function decodeBase64Text(value) {
        try {
          var raw = atob(String(value || ''));
          var bytes = new Uint8Array(raw.length);
          for (var i = 0; i < raw.length; i++) { bytes[i] = raw.charCodeAt(i); }
          return new TextDecoder('utf-8').decode(bytes);
        } catch (_) {
          return '';
        }
      }

      function lineStateLabel(value) {
        return value === true ? 'on' : (value === false ? 'off' : 'default');
      }

      function runFallbackCommand(id, event) {
        if (window.probexMainReady) { return false; }
        if (!id) { return false; }
        if (event) {
          event.preventDefault();
          event.stopPropagation();
          if (event.stopImmediatePropagation) { event.stopImmediatePropagation(); }
        }
        if (id === 'conn-btn') { fallbackConnect(); return true; }
        if (id === 'send-btn') { fallbackSendInput(); return true; }
        if (id === 'hex-toggle') {
          fallbackHexMode = !fallbackHexMode;
          if (hexToggle) { hexToggle.classList.toggle('hex-active', fallbackHexMode); }
          if (cmdInput) { cmdInput.placeholder = fallbackHexMode ? 'HEX (e.g. 41 54 0D 0A)...' : 'AT command...'; }
          return true;
        }
        if (id === 'dtr-toggle' || id === 'rts-toggle') {
          if (id === 'dtr-toggle') { fallbackDtr = fallbackDtr === true ? false : true; }
          if (id === 'rts-toggle') { fallbackRts = fallbackRts === true ? false : true; }
          if (fallbackConnected) {
            vscode.postMessage({ type: 'setModemLines', dtr: fallbackDtr, rts: fallbackRts });
          }
          setStatus('ok', 'DTR ' + lineStateLabel(fallbackDtr) + ', RTS ' + lineStateLabel(fallbackRts));
          return true;
        }
        if (id === 'serial-settings-toggle') {
          if (serialPopover) {
            var willOpen = serialPopover.classList.contains('hidden');
            if (willOpen) {
              var section = event && event.target ? event.target.closest('.conn-section') : null;
              if (section) {
                var sectionRect = section.getBoundingClientRect();
                var btnRect = event.target.getBoundingClientRect();
                serialPopover.style.top = (btnRect.bottom - sectionRect.top + 4) + 'px';
                serialPopover.style.right = (sectionRect.right - btnRect.right) + 'px';
              }
            }
            serialPopover.classList.toggle('hidden', !willOpen);
          }
          return true;
        }
        if (id === 'serial-popover-close') {
          if (serialPopover) { serialPopover.classList.add('hidden'); }
          return true;
        }
        if (id === 'open-panel') {
          if (fallbackConnected && portSelect && portSelect.value && portSelect.value === fallbackSessionPort) {
            setStatus('warn', 'This port is already in the sidebar. Use "Move to Main" to move it to Main.');
            return true;
          }
          vscode.postMessage({ type: 'requestOpenPanel', mode: 'selected', port: portSelect && portSelect.value || undefined, baudrate: parseInt(baudSelect && baudSelect.value, 10) || undefined, serialOptions: fallbackSerialOptions() });
          return true;
        }
        if (id === 'popout-panel') {
          if (!fallbackConnected) { return true; }
          vscode.postMessage({ type: 'requestOpenPanel', mode: 'current', serialOptions: fallbackSerialOptions() });
          return true;
        }
        if (id === 'open-settings') { vscode.postMessage({ type: 'openSettings' }); return true; }
        if (id === 'open-remote') { vscode.postMessage({ type: 'openRemoteTool' }); return true; }
        if (id === 'scan-log') { vscode.postMessage({ type: 'scanLog' }); return true; }
        if (id === 'send-file-select') { vscode.postMessage({ type: 'selectFile' }); return true; }
        if (id === 'send-file-send') { if (fallbackConnected) { vscode.postMessage({ type: 'sendFile' }); } return true; }
        if (id === 'reload-quick') { vscode.postMessage({ type: 'requestReloadQuick' }); return true; }
        if (id === 'add-quick') { vscode.postMessage({ type: 'requestAddQuick' }); return true; }
        if (id === 'edit-quick') { vscode.postMessage({ type: 'requestOpenQuickFile' }); return true; }
        if (id === 'edit-highlights-side') { vscode.postMessage({ type: 'openHighlightSettings' }); return true; }
        if (id === 'run-script-btn') { vscode.postMessage({ type: 'requestRunSidebarScript' }); return true; }
        if (id === 'export-log') { vscode.postMessage({ type: 'exportLog', content: terminalEl ? terminalEl.innerText : '' }); return true; }
        if (id === 'export-ai') { vscode.postMessage({ type: 'exportLogToAi', content: terminalEl ? terminalEl.innerText : '' }); return true; }
        if (id === 'run-tool') {
          var select = document.getElementById('tool-select');
          var command = select && select.value;
          if (command) { vscode.postMessage({ type: 'runCommand', command: command }); }
          return true;
        }
        return false;
      }

      window.addEventListener('message', function(event) {
        var msg = event.data || {};
        if (msg.type === 'refreshPorts') {
          applyPortList(msg);
        } else if (msg.type === 'recentPorts') {
          fallbackRecentPorts = Array.isArray(msg.ports) ? msg.ports : [];
          renderFallbackRecentPorts();
        } else if (msg.type === 'refreshCommands') {
          renderFallbackQuickCommands(msg.commands || []);
        } else if (!window.probexMainReady && msg.type === 'connected') {
          setFallbackConnected(true, msg.port, msg.baudrate);
        } else if (!window.probexMainReady && msg.type === 'disconnected') {
          setFallbackConnected(false);
        } else if (!window.probexMainReady && msg.type === 'status') {
          setStatus(msg.level === 'error' ? 'error' : (msg.level === 'warn' ? 'warn' : ''), String(msg.text || ''));
        } else if (!window.probexMainReady && msg.type === 'serialData') {
          if (!fallbackConnected) { return; }
          appendFallbackTerminal(decodeBase64Text(msg.data));
        }
      });

      window.addEventListener('error', function(event) {
        setStatus('error', 'Sidebar script error: ' + String(event.message || event.error || 'unknown'));
      });
      window.addEventListener('unhandledrejection', function(event) {
        setStatus('error', 'Sidebar async error: ' + String(event.reason || 'unknown'));
      });

      if (refreshBtn) {
        refreshBtn.addEventListener('click', function(event) {
          event.preventDefault();
          event.stopPropagation();
          requestPorts(true);
        });
      }
      if (portSelect) {
        portSelect.addEventListener('change', syncFallbackSessionLabels);
      }
      if (baudSelect) {
        baudSelect.addEventListener('change', syncFallbackSessionLabels);
      }
      syncFallbackSessionLabels();
      var lastAutoPortRefresh = 0;
      if (portSelect) {
        portSelect.addEventListener('mousedown', function() {
          var now = Date.now();
          if (now - lastAutoPortRefresh < 1500) { return; }
          lastAutoPortRefresh = now;
          // Use the cached port list so the dropdown opens immediately; a stale
          // cache refreshes in the background. The explicit refresh button still
          // forces a full re-scan.
          requestPorts(false);
        });
      }
      if (cmdInput) {
        cmdInput.addEventListener('keydown', function(event) {
          if (!window.probexMainReady && event.key === 'Enter') {
            event.preventDefault();
            fallbackSendInput();
          }
        }, true);
      }
      renderFallbackRecentPorts();
      if (recentToggle) {
        recentToggle.addEventListener('click', function(event) {
          if (window.probexMainReady) { return; }
          event.preventDefault();
          event.stopPropagation();
          toggleFallbackRecentMenu();
        });
      }
      document.addEventListener('click', function(event) {
        var quickItem = event.target && event.target.closest ? event.target.closest('.quick-item') : undefined;
        if (!window.probexMainReady && quickItem) {
          event.preventDefault();
          event.stopPropagation();
          if (event.stopImmediatePropagation) { event.stopImmediatePropagation(); }
          if (event.target && event.target.closest && event.target.closest('.qdel')) {
            vscode.postMessage({
              type: 'requestDeleteQuick',
              name: quickItem.getAttribute('data-name') || '',
              command: quickItem.getAttribute('data-command') || ''
            });
            return;
          }
          fallbackQuickCommand(quickItem.getAttribute('data-command'));
          return;
        }
        var recentMenuItem = event.target && event.target.closest ? event.target.closest('.recent-item') : undefined;
        if (!window.probexMainReady && recentMenuItem) {
          event.preventDefault();
          event.stopPropagation();
          if (event.target && event.target.closest && event.target.closest('[data-action]')) {
            var actionBtn = event.target.closest('[data-action]');
            var action = actionBtn.getAttribute('data-action');
            var recentPort = recentMenuItem.getAttribute('data-port') || '';
            var recentIdx = fallbackRecentIndexByPort(String(recentPort));
            if (recentIdx >= 0) {
              if (action === 'open-main') {
                vscode.postMessage({
                  type: 'requestOpenPanel',
                  mode: 'selected',
                  port: fallbackRecentPorts[recentIdx].port,
                  baudrate: Number(fallbackRecentPorts[recentIdx].baudrate),
                  serialOptions: fallbackRecentPorts[recentIdx].serialOptions || fallbackSerialOptions()
                });
                closeFallbackRecentMenu();
              } else if (action === 'rename') {
                vscode.postMessage({ type: 'renameRecentPort', index: recentIdx });
              } else if (action === 'delete') {
                vscode.postMessage({ type: 'deleteRecentPort', index: recentIdx });
              }
            }
            return;
          }
          var openIdx = fallbackRecentIndexByPort(String(recentMenuItem.getAttribute('data-port') || ''));
          if (openIdx >= 0) {
            selectedRecentPort = String(recentMenuItem.getAttribute('data-port') || '');
            renderFallbackRecentPorts();
            connectFallbackRecentPort(openIdx);
            closeFallbackRecentMenu();
          }
          return;
        }
        var recentToggleClose = event.target && event.target.closest ? event.target.closest('#recent-toggle') : undefined;
        if (!window.probexMainReady && recentToggleClose) {
          event.preventDefault();
          event.stopPropagation();
          toggleFallbackRecentMenu();
          return;
        }
        var outsideRecent = event.target && event.target.closest ? event.target.closest('#recent-ports') : undefined;
        if (!outsideRecent) {
          closeFallbackRecentMenu();
        }
        var target = event.target && event.target.closest ? event.target.closest('button, select, input') : undefined;
        if (target) {
          setStatus('warn', 'Clicked: ' + String(target.id || target.tagName || 'control'));
          runFallbackCommand(target.id, event);
        }
      }, true);
      document.addEventListener('keydown', function(event) {
        if (window.probexMainReady) { return; }
        if (event.key === 'Escape') {
          closeFallbackRecentMenu();
        }
      }, true);
      vscode.postMessage({ type: 'sidebarReady' });
    })();
  </script>
  <script nonce="${nonce}" src="${xtermJs}"></script>
  <script nonce="${nonce}" src="${fitAddonJs}"></script>
  <script nonce="${nonce}" src="${searchAddonJs}"></script>
  <script nonce="${nonce}">
    const vscode = window.probexVscode || acquireVsCodeApi();
    const TERM_COLS = 80;
    const MIN_TERM_COLS = 24;

    let connected = false;
    let connectionBusy = false;
    let hexMode = false;
    let sendHistory = [];
    let historyIndex = -1;
    let customHighlightRules = compileHighlightRules(${JSON.stringify(highlightRules)});
    let customHighlightCarryLength = computeHighlightCarryLength(${JSON.stringify(highlightRules)});
    let serialOptions = ${JSON.stringify(defaultSerialOptions)};
    let recentPorts = ${JSON.stringify(recentPorts)};
    let selectedRecentPort = '';
    let showHexView = false;
    let debugConsoleMode = false;
    let dtrState = serialOptions.dtr === true ? true : (serialOptions.dtr === false ? false : null);
    let rtsState = serialOptions.rts === true ? true : (serialOptions.rts === false ? false : null);
    let wasEverConnected = false;
    let lastConnectedPort = '';
    let lastConnectedBaudrate = 0;

    const portSelect = document.getElementById('port-select');
    const baudSelect = document.getElementById('baud-select');
    const serialSettingsToggle = document.getElementById('serial-settings-toggle');
    const serialPopover = document.getElementById('serial-popover');
    const bytesizeSelect = document.getElementById('bytesize-select');
    const paritySelect = document.getElementById('parity-select');
    const stopbitsSelect = document.getElementById('stopbits-select');
    const flowSelect = document.getElementById('flow-select');
    const connBtn = document.getElementById('conn-btn');
    const refreshBtn = document.getElementById('refresh-ports');
    const terminalEl = document.getElementById('terminal');
    const cmdInput = document.getElementById('cmd-input');
    const hexToggle = document.getElementById('hex-toggle');
    const sendBtn = document.getElementById('send-btn');
    const statusRow = document.getElementById('conn-status');
    const statusText = document.getElementById('status-text');
    const sidebarSessionLabel = document.getElementById('sidebar-session-label');
    const openPortLabel = document.getElementById('open-port-label');
    const recentPortsEl = document.getElementById('recent-ports');
    const recentToggle = document.getElementById('recent-toggle');
    const recentToggleLabel = document.getElementById('recent-toggle-label');
    const recentPopover = document.getElementById('recent-popover');
    const filterInput = document.getElementById('log-filter');
    const timestampToggle = document.getElementById('timestamp-toggle');
    const hexViewToggle = document.getElementById('hex-view-toggle');
    const pauseScrollBtn = document.getElementById('pause-scroll');
    const clearToolbarBtn = document.getElementById('clear-toolbar');
    const exportLogBtn = document.getElementById('export-log');
    const exportAiBtn = document.getElementById('export-ai');
    const dtrToggle = document.getElementById('dtr-toggle');
    const rtsToggle = document.getElementById('rts-toggle');
    const openPanelBtn = document.getElementById('open-panel');
    const popoutPanelBtn = document.getElementById('popout-panel');
    const sendFileSelectBtn = document.getElementById('send-file-select');
    const sendFileSendBtn = document.getElementById('send-file-send');
    const sendFileProgressEl = document.getElementById('send-file-progress');
    const sendFileBar = document.getElementById('send-file-bar');
    const sendFileProgressLabel = document.getElementById('send-file-progress-label');

    let logEntries = [];
    let timestampsEnabled = false;
    let autoScrollPaused = false;
    let filterQuery = '';
    var scriptRunningSidebar = false;
    var scriptTimerSidebar = undefined;
    var lastSidebarExportAt = 0;
    var sidebarInteractiveUntil = 0;
    var pendingRxText = '';
    var pendingRxHexParts = [];
    var pendingRxTimer = undefined;
    var pendingTerminalFrame = undefined;
    var pendingGutterFrame = undefined;
    var pendingPreserveViewport = false;
    var pendingFirstVisibleRow = 0;
    var sidebarPortHandlersInstalled = false;
    var transientStatusTimer = undefined;
    var suppressedSidebarEchoText = '';
    var suppressedSidebarEchoAt = 0;
    var sidebarLocalEchoColumns = 0;
    var sendingFile = false;
    var selectedFilePath = '';
    var selectedFileSize = 0;

    installSidebarPortHandlers();

    bytesizeSelect.value = String(serialOptions.bytesize || 8);
    paritySelect.value = serialOptions.parity || 'N';
    stopbitsSelect.value = String(serialOptions.stopbits || 1);
    flowSelect.value = serialOptions.flowControl || 'none';
    renderRecentPorts();
    syncSessionLabels();

    function getSidebarXtermExports() {
      return typeof exports !== 'undefined' ? exports : undefined;
    }

    function getSidebarTerminalClass() {
      var globalObject = typeof globalThis !== 'undefined' ? globalThis : window;
      var exportsObject = getSidebarXtermExports();
      var ctor = window.Terminal || (exportsObject && exportsObject.Terminal) || (window.Xterm && window.Xterm.Terminal) || (globalObject && globalObject.Terminal);
      if (typeof ctor !== 'function') {
        throw new Error('xterm.js did not expose Terminal');
      }
      return ctor;
    }

    const xtermExports = getSidebarXtermExports();
    const TerminalClass = getSidebarTerminalClass();
    const term = new TerminalClass({
      cols: TERM_COLS,
      rows: 24,
      scrollback: ${scrollback},
      convertEol: false,
      allowProposedApi: true,
      allowTransparency: false,
      fontSize: 12,
      fontFamily: 'var(--vscode-editor-font-family, monospace)',
      lineHeight: 1.15,
      theme: {
        background: getComputedStyle(document.documentElement).getPropertyValue('--bg-primary').trim() || '#0c0c0c',
        foreground: getComputedStyle(document.documentElement).getPropertyValue('--fg-primary').trim() || '#cccccc',
        cursor: '#cccccc',
        selectionBackground: '#264f78',
      },
    });
    const FitAddonClass = (window.FitAddon && window.FitAddon.FitAddon) || window.FitAddon || (xtermExports && xtermExports.FitAddon);
    const fitAddon = typeof FitAddonClass === 'function' ? new FitAddonClass() : undefined;
    if (fitAddon) {
      term.loadAddon(fitAddon);
    }
    const SearchAddonClass = (window.SearchAddon && window.SearchAddon.SearchAddon) || window.SearchAddon || (xtermExports && xtermExports.SearchAddon);
    const searchAddon = typeof SearchAddonClass === 'function' ? new SearchAddonClass() : undefined;
    if (searchAddon) {
      term.loadAddon(searchAddon);
    }
    term.open(terminalEl);
    scheduleFitTerminal();

    const observer = new ResizeObserver(() => scheduleFitTerminal());
    observer.observe(terminalEl);
    term.onData(function(data) {
      if (!connected || connectionBusy || !data) { return; }
      markSidebarInteractiveEcho(data);
      vscode.postMessage({ type: 'rawInput', data: data });
    });
    if (typeof term.attachCustomKeyEventHandler === 'function') {
      term.attachCustomKeyEventHandler(function(event) {
        return !handleSidebarTerminalShortcut(event);
      });
    }
    syncLineToggleButtons();

    function setStatus(level, text) {
      if (transientStatusTimer !== undefined) {
        clearTimeout(transientStatusTimer);
        transientStatusTimer = undefined;
      }
      statusRow.className = 'status-row' + (level ? ' ' + level : '');
      statusText.textContent = text || '';
    }

    function setTransientStatus(level, text) {
      if (transientStatusTimer !== undefined) {
        clearTimeout(transientStatusTimer);
      }
      statusRow.className = 'status-row' + (level ? ' ' + level : '');
      statusText.textContent = text || '';
      transientStatusTimer = setTimeout(function() {
        transientStatusTimer = undefined;
        if (connectionBusy) {
          return;
        }
        if (connected) {
          var modeLabel = showHexView ? ' (HEX View)' : (debugConsoleMode ? ' (Debug Console)' : '');
          setStatus('ok', 'Connected to ' + lastConnectedPort + ' @ ' + lastConnectedBaudrate + modeLabel);
        } else {
          setStatus('', 'Not connected');
        }
      }, 2200);
    }

    function installSidebarPortHandlers() {
      if (sidebarPortHandlersInstalled) { return; }
      sidebarPortHandlersInstalled = true;
      if (window.probexSidebarPortBootstrap) { return; }
      refreshBtn.addEventListener('click', () => requestSidebarPortList(true));
      let lastAutoPortRefresh = 0;
      portSelect.addEventListener('mousedown', () => {
        const now = Date.now();
        if (now - lastAutoPortRefresh < 1500) { return; }
        lastAutoPortRefresh = now;
        requestSidebarPortList(true);
      });
      window.addEventListener('message', (event) => {
        const msg = event.data || {};
        if (msg.type === 'refreshPorts') {
          applySidebarPortList(msg);
        }
      });
      vscode.postMessage({ type: 'sidebarReady' });
    }

    function requestSidebarPortList(force) {
      setStatus('warn', force ? 'Refreshing ports...' : 'Loading ports...');
      vscode.postMessage({ type: 'requestPortList', force: force === true });
    }

    function applySidebarPortList(msg) {
      const incomingPorts = Array.isArray(msg.ports) ? msg.ports : [];
      const incomingGroups = Array.isArray(msg.groups) ? msg.groups : [];
      if (msg.error && incomingPorts.length === 0 && incomingGroups.length === 0 && portSelect.options.length > 0) {
        setStatus('warn', 'Port refresh failed; keeping previous list. ' + String(msg.error));
        return;
      }
      const sel = portSelect.value;
      portSelect.innerHTML = renderPortOptions(incomingPorts, incomingGroups, sel);
      if (!portSelect.value && portSelect.options.length > 0) {
        portSelect.selectedIndex = 0;
      }
      updateConnectionButton();
      syncSessionLabels();
      if (msg.error) {
        setStatus('error', 'Port list failed: ' + String(msg.error));
      } else {
        setStatus(connected ? 'ok' : '', connected ? statusText.textContent : 'Port list refreshed.');
      }
    }

    function getSelectedPort() {
      return String(portSelect.value || '');
    }

    function getSelectedBaudrate() {
      return parseInt(baudSelect.value, 10) || 0;
    }

    function isReconnectTargetSelected() {
      return wasEverConnected && getSelectedPort() === lastConnectedPort && getSelectedBaudrate() === lastConnectedBaudrate;
    }

    function updateConnectionButton() {
      if (connectionBusy) { return; }
      connBtn.textContent = connected ? ('Disconnect ' + (lastConnectedPort || 'Port')) : (isReconnectTargetSelected() ? 'Reconnect' : 'Connect');
      connBtn.className = connected ? 'connected' : 'primary';
      connBtn.disabled = false;
      syncSessionLabels();
    }

    function syncSessionLabels() {
      if (sidebarSessionLabel) {
        var modeLabel = showHexView ? 'HEX View' : (debugConsoleMode ? 'Debug Console' : 'Text');
        sidebarSessionLabel.textContent = connected
          ? (lastConnectedPort + ' @ ' + lastConnectedBaudrate + ' · ' + modeLabel + ' · Connected')
          : 'Not connected';
        sidebarSessionLabel.title = sidebarSessionLabel.textContent;
      }
      if (openPortLabel) {
        var selectedPort = getSelectedPort() || 'No port selected';
        var selectedBaud = getSelectedBaudrate();
        openPortLabel.textContent = selectedBaud ? (selectedPort + ' @ ' + selectedBaud) : selectedPort;
        openPortLabel.title = openPortLabel.textContent;
      }
      if (popoutPanelBtn) {
        popoutPanelBtn.disabled = !connected || connectionBusy;
      }
      if (sendFileSendBtn) {
        sendFileSendBtn.disabled = !connected || connectionBusy || sendingFile || !selectedFilePath;
      }
      if (sendFileSelectBtn) {
        sendFileSelectBtn.textContent = sendingFile ? 'Cancel' : selectedFileButtonLabel();
        sendFileSelectBtn.title = selectedFilePath
          ? selectedFilePath + ' (' + selectedFileSize.toLocaleString('en-US') + ' bytes)'
          : 'Choose a local file to send over the serial port';
        sendFileSelectBtn.disabled = connectionBusy && !sendingFile;
      }
      if (openPanelBtn) {
        openPanelBtn.disabled = connected && getSelectedPort() === lastConnectedPort;
      }
    }

    function getTerminalCellSize() {
      var dimensions = term && term._core && term._core._renderService && term._core._renderService.dimensions;
      var cell = dimensions && dimensions.css && dimensions.css.cell;
      if (cell && cell.width > 0 && cell.height > 0) {
        return { width: cell.width, height: cell.height };
      }
      var measure = document.createElement('span');
      measure.textContent = 'W';
      measure.style.position = 'absolute';
      measure.style.visibility = 'hidden';
      measure.style.fontFamily = 'var(--vscode-editor-font-family, monospace)';
      measure.style.fontSize = '12px';
      terminalEl.appendChild(measure);
      var rect = measure.getBoundingClientRect();
      measure.remove();
      return { width: rect.width || 7, height: rect.height || 14 };
    }

    function resizeTerminalFallback() {
      var rect = terminalEl.getBoundingClientRect();
      var cell = getTerminalCellSize();
      if (!rect.width || !rect.height || !cell.width || !cell.height) { return; }
      var cols = Math.max(MIN_TERM_COLS, Math.floor((rect.width - 12) / cell.width));
      var rows = Math.max(4, Math.floor((rect.height - 8) / cell.height));
      if (cols !== term.cols || rows !== term.rows) {
        try { term.resize(cols, rows); } catch (_) {}
      }
    }

    function fitTerminalLayout() {
      if (fitAddon) {
        try { fitAddon.fit(); } catch (_) {}
      }
      if (!fitAddon || term.cols < MIN_TERM_COLS) {
        resizeTerminalFallback();
      }
      if (typeof gutterEl !== 'undefined' && gutterEl) {
        renderGutter();
      }
    }

    function scheduleFitTerminal() {
      fitTerminalLayout();
      setTimeout(fitTerminalLayout, 0);
      setTimeout(fitTerminalLayout, 100);
    }

    function renderRecentPorts() {
      if (!recentToggleLabel || !recentPopover) { return; }
      var items = Array.isArray(recentPorts) ? recentPorts : [];
      var selectedItem = null;
      if (selectedRecentPort) {
        for (var i = 0; i < items.length; i += 1) {
          if (items[i] && items[i].port === selectedRecentPort) {
            selectedItem = items[i];
            break;
          }
        }
      }
      var selectedLabel = selectedItem ? buildRecentItemLabel(selectedItem).label : 'Select a recent port...';
      if (!selectedItem && selectedRecentPort) {
        selectedLabel = selectedRecentPort + (connected && lastConnectedBaudrate ? ' @ ' + lastConnectedBaudrate : '');
      }
      recentToggleLabel.textContent = selectedLabel;
      recentToggleLabel.title = selectedItem
        ? (selectedItem.label || selectedItem.port)
        : (selectedRecentPort ? selectedRecentPort + (connected && lastConnectedBaudrate ? ' @ ' + lastConnectedBaudrate : '') : 'Select a recent port');
      if (items.length === 0) {
        recentPopover.innerHTML = '<div class="recent-empty">No recent ports yet.</div>';
      } else {
        recentPopover.innerHTML = items.map(function(item) {
          var parts = buildRecentItemLabel(item);
          var isSelected = item.port === selectedRecentPort;
          return ''
            + '<div class="recent-item' + (isSelected ? ' selected' : '') + '" role="menuitem" tabindex="0" data-port="' + escapeHtmlJs(item.port) + '">'
            +   '<span class="recent-item-main">'
            +     '<span class="recent-item-title">' + escapeHtmlJs(parts.label) + '</span>'
            +     '<span class="recent-item-meta">' + escapeHtmlJs(parts.meta) + '</span>'
            +   '</span>'
            +   '<span class="recent-item-actions">'
            +     '<button type="button" class="recent-icon-btn" data-action="open-main" title="Open in Main" aria-label="Open in Main">&#x2197;</button>'
            +     '<button type="button" class="recent-icon-btn" data-action="rename" title="Rename" aria-label="Rename">&#x270E;</button>'
            +     '<button type="button" class="recent-icon-btn" data-action="delete" title="Delete" aria-label="Delete">&times;</button>'
            +   '</span>'
            + '</div>';
        }).join('');
      }
    }

    function openRecentPortInMain(item) {
      if (!item || !item.port) { return; }
      closeRecentMenu();
      vscode.postMessage({
        type: 'requestOpenPanel',
        mode: 'selected',
        port: item.port,
        baudrate: Number(item.baudrate),
        serialOptions: item.serialOptions || readSerialOptionsFromUi()
      });
    }

    function buildRecentItemLabel(item) {
      var defaultLabel = String(item.port || '') + ' @ ' + String(item.baudrate || '');
      var displayLabel = String(item.label || '').trim() || defaultLabel;
      return {
        label: displayLabel,
        meta: displayLabel === defaultLabel ? '' : defaultLabel
      };
    }

    function setRecentMenuPosition() {
      if (!recentPopover || !recentToggle) { return; }
      var section = recentPortsEl ? recentPortsEl.closest('.recent-section') : null;
      if (!section) { return; }
      var sectionRect = section.getBoundingClientRect();
      var toggleRect = recentToggle.getBoundingClientRect();
      recentPopover.style.top = (toggleRect.bottom - sectionRect.top + 4) + 'px';
      recentPopover.style.left = '0px';
      recentPopover.style.width = Math.max(240, Math.round(sectionRect.width)) + 'px';
    }

    function openRecentMenu() {
      if (!recentPopover) { return; }
      renderRecentPorts();
      setRecentMenuPosition();
      recentPopover.classList.remove('hidden');
    }

    function closeRecentMenu() {
      if (recentPopover) {
        recentPopover.classList.add('hidden');
      }
    }

    function toggleRecentMenu() {
      if (!recentPopover) { return; }
      if (recentPopover.classList.contains('hidden')) {
        openRecentMenu();
      } else {
        closeRecentMenu();
      }
    }

    function ensureBaudOption(value) {
      if (!value) { return; }
      var wanted = String(value);
      for (var i = 0; i < baudSelect.options.length; i += 1) {
        if (baudSelect.options[i].value === wanted) {
          return;
        }
      }
      var option = document.createElement('option');
      option.value = wanted;
      option.textContent = wanted;
      baudSelect.appendChild(option);
    }

    function ensurePortOption(value) {
      if (!value) { return; }
      for (var i = 0; i < portSelect.options.length; i += 1) {
        if (portSelect.options[i].value === value) {
          return;
        }
      }
      var option = document.createElement('option');
      option.value = value;
      option.textContent = value;
      portSelect.appendChild(option);
    }

    function applySerialOptionsToUi(options) {
      if (!options || typeof options !== 'object') { return; }
      bytesizeSelect.value = String(options.bytesize || 8);
      paritySelect.value = options.parity || 'N';
      stopbitsSelect.value = String(options.stopbits || 1);
      flowSelect.value = options.flowControl || 'none';
      dtrState = options.dtr === true ? true : (options.dtr === false ? false : null);
      rtsState = options.rts === true ? true : (options.rts === false ? false : null);
      serialOptions = readSerialOptionsFromUi();
      syncLineToggleButtons();
    }

    function connectRecentPort(index) {
      var item = Array.isArray(recentPorts) ? recentPorts[index] : undefined;
      if (!item || !item.port) { return; }
      selectedRecentPort = item.port;
      ensurePortOption(item.port);
      portSelect.value = item.port;
      ensureBaudOption(item.baudrate);
      baudSelect.value = String(item.baudrate);
      applySerialOptionsToUi(item.serialOptions);
      var reconnectTarget = connected && item.port === lastConnectedPort && Number(item.baudrate) === lastConnectedBaudrate;
      setConnectionBusy(reconnectTarget ? 'Reconnecting...' : 'Connecting...');
      vscode.postMessage({
        type: reconnectTarget ? 'reconnect' : 'connect',
        port: item.port,
        baudrate: Number(item.baudrate),
        serialOptions: item.serialOptions || readSerialOptionsFromUi()
      });
    }

    function setConnected(val) {
      connected = val;
      connectionBusy = false;
      sendingFile = false;
      hideSendFileBar();
      sidebarLocalEchoColumns = 0;
      connBtn.disabled = false;
      if (val) { wasEverConnected = true; }
      updateConnectionButton();
      cmdInput.disabled = !val;
      sendBtn.disabled = !val;
      syncSidebarRunButton();
      clearAllRangeMarkers();
      if (val) {
        clearPlaceholder();
      }
      if (val) {
        setTimeout(function() { try { term.focus(); } catch (_) {} }, 0);
      }
      if (!val) {
        cancelSidebarScript('Connection closed');
        setStatus('', 'Not connected');
        if (logEntries.length === 0) {
          showPlaceholder('Not connected. Select a port and click Connect.');
        }
      }
      syncSessionLabels();
    }

    function showPlaceholder(text) {
      clearPlaceholder();
      term.reset();
      term.write('\\x1b[2m' + String(text || '') + '\\x1b[0m\\r\\n');
      scheduleFitTerminal();
    }

    function clearPlaceholder() {
      const placeholder = terminalEl.querySelector('.placeholder');
      if (placeholder) { placeholder.remove(); }
    }

    function writeTerminal(text, preserveViewport) {
      clearPlaceholder();
      var firstVisible = getFirstVisibleBufferRow();
      term.write(text);
      scheduleTerminalViewportUpdate(preserveViewport, firstVisible);
    }

    function writeSessionSeparator(label) {
      var cols = 76;
      try {
        if (term && typeof term.cols === 'number' && term.cols > 0) {
          cols = term.cols;
        }
      } catch (_) { /* fall back to a fixed-width separator */ }
      var fill = '─';
      var text = label ? String(label) : '';
      var center = text.length > 0 ? text.length + 2 : 0;
      var left = Math.max(0, Math.floor((cols - center) / 2));
      var right = Math.max(0, cols - left - center);
      var line = '';
      var i;
      for (i = 0; i < left; i += 1) { line += fill; }
      if (text.length > 0) { line += ' ' + text + ' '; }
      for (i = 0; i < right; i += 1) { line += fill; }
      writeTerminal('\\r\\n\\x1b[2m' + line + '\\x1b[0m\\r\\n');
    }

    function writeSidebarLocalEcho(data) {
      var rendered = '';
      for (var char of Array.from(String(data || ''))) {
        if (char === '\\r' || char === '\\n') {
          sidebarLocalEchoColumns = 0;
          continue;
        }
        if (char === '\\x7f' || char === '\\b') {
          if (sidebarLocalEchoColumns > 0) {
            rendered += '\\b \\b';
            sidebarLocalEchoColumns -= 1;
          }
          continue;
        }
        var text = sanitizeDecodedSerialText(char);
        if (text) {
          rendered += text;
          sidebarLocalEchoColumns += Math.max(1, Array.from(text).length);
        }
      }
      if (!rendered) { return; }
      term.write(rendered);
      rememberSidebarLocalEcho(extractEchoSuppressText(rendered));
      scheduleRenderGutter();
    }

    function isAnsiControlSequence(value) {
      return String(value || '').charAt(0) === '\\x1b';
    }

    function rememberSidebarLocalEcho(text) {
      text = String(text || '');
      if (!text) { return; }
      suppressedSidebarEchoText = (suppressedSidebarEchoText + text).slice(-512);
      suppressedSidebarEchoAt = Date.now();
    }

    function clearSidebarLocalEchoSuppression() {
      suppressedSidebarEchoText = '';
      suppressedSidebarEchoAt = 0;
      sidebarInteractiveUntil = 0;
    }

    function getElementFromEventTarget(target) {
      if (!target) { return undefined; }
      if (target.nodeType === 1) { return target; }
      if (target.parentElement) { return target.parentElement; }
      return undefined;
    }

    function isSidebarTerminalTarget(target) {
      var element = getElementFromEventTarget(target);
      return !!(element && (element.closest('#terminal') || element.classList.contains('xterm-helper-textarea')));
    }

    function isSidebarEditableElement(target) {
      var element = getElementFromEventTarget(target);
      if (!element || isSidebarTerminalTarget(element)) { return false; }
      var tagName = String(element.tagName || '').toUpperCase();
      return tagName === 'INPUT' || tagName === 'TEXTAREA' || tagName === 'SELECT' || element.isContentEditable;
    }

    function stopSidebarShortcutEvent(event) {
      if (event.preventDefault) { event.preventDefault(); }
      if (event.stopPropagation) { event.stopPropagation(); }
    }

    function copySidebarTextFallback(text) {
      var textarea = document.createElement('textarea');
      textarea.value = String(text || '');
      textarea.setAttribute('readonly', 'readonly');
      textarea.style.position = 'fixed';
      textarea.style.left = '-9999px';
      textarea.style.top = '0';
      document.body.appendChild(textarea);
      textarea.select();
      document.execCommand('copy');
      textarea.remove();
      try { term.focus(); } catch (_) {}
    }

    async function copySidebarTerminalSelection() {
      var selected = term && typeof term.getSelection === 'function' ? term.getSelection() : '';
      if (!selected) { return false; }
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          await navigator.clipboard.writeText(selected);
        } else {
          copySidebarTextFallback(selected);
        }
      } catch (error) {
        copySidebarTextFallback(selected);
      }
      return true;
    }

    function sendSidebarPastedTextToSerial(text) {
      var value = String(text || '');
      if (!value || !connected || connectionBusy) { return; }
      clearSidebarLocalEchoSuppression();
      vscode.postMessage({ type: 'rawInput', data: value });
    }

    async function pasteClipboardToSidebarSerial() {
      if (!connected || connectionBusy || !navigator.clipboard || !navigator.clipboard.readText) { return; }
      try {
        var text = await navigator.clipboard.readText();
        sendSidebarPastedTextToSerial(text);
      } catch (error) {
        setStatus('error', 'Paste clipboard failed: ' + String(error && error.message ? error.message : error));
      }
    }

    function handleSidebarTerminalShortcut(event) {
      if (!event || event.defaultPrevented) { return false; }
      if (isSidebarEditableElement(event.target)) { return false; }
      if (!isSidebarTerminalTarget(event.target) && !isSidebarTerminalTarget(document.activeElement)) { return false; }
      var key = String(event.key || '').toLowerCase();
      var ctrlOrMeta = !!(event.ctrlKey || event.metaKey);
      var shiftInsert = event.shiftKey && !event.ctrlKey && !event.metaKey && key === 'insert';
      if (ctrlOrMeta && key === 'c') {
        stopSidebarShortcutEvent(event);
        if (term && typeof term.hasSelection === 'function' && term.hasSelection()) {
          copySidebarTerminalSelection();
        } else if (connected && !connectionBusy) {
          clearSidebarLocalEchoSuppression();
          vscode.postMessage({ type: 'rawInput', data: '\\x03' });
        }
        return true;
      }
      if ((ctrlOrMeta && key === 'v') || shiftInsert) {
        stopSidebarShortcutEvent(event);
        pasteClipboardToSidebarSerial();
        return true;
      }
      if (ctrlOrMeta && key === 'l') {
        stopSidebarShortcutEvent(event);
        clearSidebarTerminal();
        return true;
      }
      if (ctrlOrMeta && event.shiftKey && key === 'a') {
        stopSidebarShortcutEvent(event);
        if (term && typeof term.hasSelection === 'function' && term.hasSelection()) {
          var quickSel = term.getSelection();
          vscode.postMessage({ type: 'quickAsk', selection: quickSel });
        } else {
          vscode.postMessage({ type: 'exportLogToAi', content: collectSidebarLog(false) });
        }
        return true;
      }
      return false;
    }

    function consumeSidebarLocalEcho(text) {
      var remaining = String(text || '');
      if (suppressedSidebarEchoText && Date.now() - suppressedSidebarEchoAt > 1500) {
        suppressedSidebarEchoText = '';
      }
      while (remaining && suppressedSidebarEchoText) {
        var linePrefix = '';
        var lineMatch = /^([\\r\\n]+)/.exec(remaining);
        if (lineMatch) {
          linePrefix = lineMatch[1];
          remaining = remaining.slice(linePrefix.length);
          if (!remaining) {
            return linePrefix;
          }
        }
        if (suppressedSidebarEchoText.startsWith(remaining)) {
          suppressedSidebarEchoText = suppressedSidebarEchoText.slice(remaining.length);
          return linePrefix;
        }
        if (remaining.startsWith(suppressedSidebarEchoText)) {
          remaining = linePrefix + remaining.slice(suppressedSidebarEchoText.length);
          suppressedSidebarEchoText = '';
          continue;
        }
        if (linePrefix) {
          return linePrefix + remaining;
        }
        break;
      }
      return remaining;
    }

    function extractEchoSuppressText(text) {
      return String(text || '').replace(/[\\r\\n\\x00-\\x1f\\x7f]/g, '');
    }

    function scheduleTerminalViewportUpdate(preserveViewport, firstVisible) {
      if (autoScrollPaused || preserveViewport) {
        pendingPreserveViewport = true;
        pendingFirstVisibleRow = firstVisible;
      } else {
        pendingPreserveViewport = false;
      }
      if (pendingTerminalFrame !== undefined) { return; }
      pendingTerminalFrame = requestAnimationFrame(function() {
        pendingTerminalFrame = undefined;
        if (autoScrollPaused || pendingPreserveViewport) {
          term.scrollToLine(pendingFirstVisibleRow);
        } else {
          term.scrollToBottom();
        }
        scheduleRenderGutter();
      });
    }

    function appendLog(kind, text, rawHex) {
      if (!text) { return; }
      if ((kind || 'rx') !== 'rx') {
        flushPendingRxLog();
      }
      logEntries.push({ kind: kind || 'rx', text: String(text), rawHex: rawHex || '', time: new Date() });
      writeLogEntry(logEntries[logEntries.length - 1]);
    }

    function appendRxLog(text, rawHex) {
      if (!text) { return; }
      pendingRxText += String(text);
      if (rawHex) {
        pendingRxHexParts.push(rawHex);
      }
      if (pendingRxTimer !== undefined) { return; }
      pendingRxTimer = setTimeout(flushPendingRxLog, isSidebarInteractiveEchoActive() ? 0 : 16);
    }

    function markSidebarInteractiveEcho(data) {
      var text = String(data || '');
      if (!text || /[\\r\\n]/.test(text) || text === '\\x03' || text === '\\x15') {
        sidebarInteractiveUntil = 0;
        return;
      }
      sidebarInteractiveUntil = Date.now() + 120;
    }

    function isSidebarInteractiveEchoActive() {
      return Date.now() < sidebarInteractiveUntil;
    }

    function flushPendingRxLog() {
      if (pendingRxTimer !== undefined) {
        clearTimeout(pendingRxTimer);
        pendingRxTimer = undefined;
      }
      if (!pendingRxText) { return; }
      var entry = {
        kind: 'rx',
        text: pendingRxText,
        rawHex: pendingRxHexParts.join(' '),
        time: new Date()
      };
      pendingRxText = '';
      pendingRxHexParts = [];
      logEntries.push(entry);
      writeLogEntry(entry);
    }

    function cancelPendingRxLog() {
      if (pendingRxTimer !== undefined) {
        clearTimeout(pendingRxTimer);
        pendingRxTimer = undefined;
      }
      pendingRxText = '';
      pendingRxHexParts = [];
    }

    function writeLogEntry(entry, preserveViewport) {
      var text = formatLogEntry(entry);
      if (text) {
        writeTerminal(text, preserveViewport);
      }
    }

    function formatLogEntry(entry) {
      var rawText = showHexView && entry.kind === 'rx' && entry.rawHex
        ? entry.rawHex
        : String(entry.text || '');
      var query = filterQuery.trim().toLowerCase();
      if (entry.kind === 'rx' && !showHexView && !timestampsEnabled && !query) {
        return rawText;
      }
      var hadLineEnding = /[\\r\\n]$/.test(rawText);
      var text = rawText.replace(/\\r\\n/g, '\\n').replace(/\\r/g, '\\n');
      var lines = text.split('\\n');
      if (hadLineEnding && lines.length > 0 && lines[lines.length - 1] === '') {
        lines.pop();
      }
      var visible = [];
      for (var i = 0; i < lines.length; i++) {
        var line = lines[i];
        if (query && line.toLowerCase().indexOf(query) === -1) { continue; }
        if (timestampsEnabled && line.length > 0) {
          line = '[' + formatTime(entry.time) + '] ' + line;
        }
        visible.push(line);
      }
      if (visible.length === 0) { return ''; }
      var rendered = visible.join('\\r\\n');
      if (entry.kind === 'rx' && !showHexView) {
        return rendered + (hadLineEnding ? '\\r\\n' : '');
      }
      return rendered + '\\r\\n';
    }

    function formatTime(value) {
      var d = value instanceof Date ? value : new Date(value);
      return String(d.getHours()).padStart(2, '0') + ':'
        + String(d.getMinutes()).padStart(2, '0') + ':'
        + String(d.getSeconds()).padStart(2, '0') + '.'
        + String(d.getMilliseconds()).padStart(3, '0');
    }

    function renderLogEntries(preserveViewport) {
      flushPendingRxLog();
      var firstVisible = getFirstVisibleBufferRow();
      term.reset();
      clearAllRangeMarkers();
      for (var i = 0; i < logEntries.length; i++) {
        var text = formatLogEntry(logEntries[i]);
        if (text) { term.write(text); }
      }
      setTimeout(function() {
        if (autoScrollPaused || preserveViewport) {
          term.scrollToLine(firstVisible);
        } else {
          term.scrollToBottom();
        }
        scheduleRenderGutter();
      }, 0);
    }

    function collectSidebarLog(visibleOnly) {
      flushPendingRxLog();
      var query = visibleOnly ? filterQuery.trim().toLowerCase() : '';
      if (!query && !timestampsEnabled && !showHexView) {
        var output = '';
        for (var k = 0; k < logEntries.length; k++) {
          var item = logEntries[k];
          if (item.kind === 'rx') {
            output += String(item.text || '');
          } else {
            output += String(item.text || '') + '\\n';
          }
        }
        return output;
      }
      var rows = [];
      for (var i = 0; i < logEntries.length; i++) {
        var entry = logEntries[i];
        var sourceText = showHexView && entry.kind === 'rx' && entry.rawHex ? entry.rawHex : String(entry.text || '');
        var lines = sourceText.replace(/\\r\\n/g, '\\n').replace(/\\r/g, '\\n').split('\\n');
        for (var j = 0; j < lines.length; j++) {
          var line = lines[j];
          if (query && line.toLowerCase().indexOf(query) === -1) { continue; }
          if (timestampsEnabled && line.length > 0) {
            line = '[' + formatTime(entry.time) + '] ' + line;
          }
          rows.push(line);
        }
      }
      return rows.join('\\n') + (rows.length ? '\\n' : '');
    }

    function sendInput() {
      const val = String(cmdInput.value || '');
      if (!val.trim() || !connected) { return; }
      if (hexMode) {
        const hex = val.replace(/\\s+/g, '');
        if (!/^([0-9a-fA-F]{2})+$/.test(hex)) {
          setStatus('error', 'Invalid HEX input. Use pairs like 41 54 0D 0A.');
          appendLog('error', '[ERROR] Invalid HEX input: ' + val);
          return;
        }
        clearSidebarLocalEchoSuppression();
        vscode.postMessage({ type: 'hexInput', hex });
        appendLog('tx', '> ' + val);
      } else {
        clearSidebarLocalEchoSuppression();
        vscode.postMessage({ type: 'input', data: val });
        appendLog('tx', '> ' + val);
      }
      if (sendHistory.length === 0 || sendHistory[sendHistory.length - 1] !== val) {
        sendHistory.push(val);
      }
      historyIndex = sendHistory.length;
    }

    function readSerialOptionsFromUi() {
      return {
        bytesize: parseInt(bytesizeSelect.value, 10) || 8,
        parity: paritySelect.value || 'N',
        stopbits: parseFloat(stopbitsSelect.value) || 1,
        flowControl: flowSelect.value || 'none',
        dtr: dtrState,
        rts: rtsState
      };
    }

    function syncLineToggleButtons() {
      dtrToggle.classList.toggle('active', dtrState === true);
      rtsToggle.classList.toggle('active', rtsState === true);
      dtrToggle.setAttribute('aria-pressed', dtrState === true ? 'true' : 'false');
      rtsToggle.setAttribute('aria-pressed', rtsState === true ? 'true' : 'false');
      dtrToggle.title = 'Toggle DTR (' + lineStateLabel(dtrState) + ')';
      rtsToggle.title = 'Toggle RTS (' + lineStateLabel(rtsState) + ')';
    }

    function applySerialOptionsFromMessage(options) {
      if (!options) { return; }
      serialOptions = options;
      bytesizeSelect.value = String(options.bytesize || bytesizeSelect.value);
      paritySelect.value = options.parity || paritySelect.value;
      stopbitsSelect.value = String(options.stopbits || stopbitsSelect.value);
      flowSelect.value = options.flowControl || flowSelect.value;
      dtrState = options.dtr === true ? true : (options.dtr === false ? false : null);
      rtsState = options.rts === true ? true : (options.rts === false ? false : null);
      syncLineToggleButtons();
    }

    function lineStateLabel(value) {
      return value === true ? 'on' : (value === false ? 'off' : 'default');
    }

    cmdInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); sendInput(); return; }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        if (sendHistory.length === 0) { return; }
        if (historyIndex === sendHistory.length) { historyIndex = sendHistory.length - 1; }
        else if (historyIndex > 0) { historyIndex--; }
        cmdInput.value = sendHistory[historyIndex];
        return;
      }
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        if (sendHistory.length === 0) { return; }
        if (historyIndex < sendHistory.length - 1) { historyIndex++; cmdInput.value = sendHistory[historyIndex]; }
        else { historyIndex = sendHistory.length; cmdInput.value = ''; }
        return;
      }
    });

    sendBtn.addEventListener('click', sendInput);

    hexToggle.addEventListener('click', () => {
      hexMode = !hexMode;
      hexToggle.classList.toggle('hex-active', hexMode);
      cmdInput.placeholder = hexMode ? 'HEX (e.g. 41 54 0D 0A)...' : 'AT command...';
    });

    function positionSerialPopover() {
      var section = serialSettingsToggle.closest('.conn-section');
      if (!section) { return; }
      var sectionRect = section.getBoundingClientRect();
      var btnRect = serialSettingsToggle.getBoundingClientRect();
      serialPopover.style.top = (btnRect.bottom - sectionRect.top + 4) + 'px';
      serialPopover.style.right = (sectionRect.right - btnRect.right) + 'px';
    }

    serialSettingsToggle.addEventListener('click', () => {
      var willOpen = serialPopover.classList.contains('hidden');
      if (willOpen) { positionSerialPopover(); }
      serialPopover.classList.toggle('hidden', !willOpen);
    });

    var serialPopoverCloseBtn = document.getElementById('serial-popover-close');
    if (serialPopoverCloseBtn) {
      serialPopoverCloseBtn.addEventListener('click', () => {
        serialPopover.classList.add('hidden');
      });
    }

    document.addEventListener('click', (e) => {
      if (serialPopover.classList.contains('hidden')) { return; }
      if (e.target.closest('#serial-popover') || e.target.closest('#serial-settings-toggle')) { return; }
      serialPopover.classList.add('hidden');
    });

    [bytesizeSelect, paritySelect, stopbitsSelect, flowSelect].forEach(function(el) {
      el.addEventListener('change', function() {
        serialOptions = readSerialOptionsFromUi();
        if (connected) {
          setStatus('warn', 'Serial frame changes apply on reconnect.');
        }
      });
    });

    filterInput.addEventListener('input', () => {
      filterQuery = filterInput.value || '';
      renderLogEntries(true);
    });

    timestampToggle.addEventListener('click', () => {
      timestampsEnabled = !timestampsEnabled;
      timestampToggle.classList.toggle('active', timestampsEnabled);
      renderLogEntries(true);
    });

    hexViewToggle.addEventListener('click', () => {
      showHexView = !showHexView;
      hexViewToggle.classList.toggle('active', showHexView);
      renderLogEntries(true);
    });

    dtrToggle.addEventListener('click', () => {
      dtrState = dtrState === true ? false : true;
      serialOptions = readSerialOptionsFromUi();
      syncLineToggleButtons();
      if (connected) {
        vscode.postMessage({ type: 'setModemLines', dtr: dtrState, rts: rtsState });
        setStatus('ok', 'DTR ' + lineStateLabel(dtrState) + ', RTS ' + lineStateLabel(rtsState));
      }
    });

    rtsToggle.addEventListener('click', () => {
      rtsState = rtsState === true ? false : true;
      serialOptions = readSerialOptionsFromUi();
      syncLineToggleButtons();
      if (connected) {
        vscode.postMessage({ type: 'setModemLines', dtr: dtrState, rts: rtsState });
        setStatus('ok', 'DTR ' + lineStateLabel(dtrState) + ', RTS ' + lineStateLabel(rtsState));
      }
    });

    pauseScrollBtn.addEventListener('click', () => {
      autoScrollPaused = !autoScrollPaused;
      pauseScrollBtn.classList.toggle('active', autoScrollPaused);
      pauseScrollBtn.textContent = autoScrollPaused ? 'Resume' : 'Pause';
      if (!autoScrollPaused) {
        term.scrollToBottom();
        scheduleRenderGutter();
      }
    });

    clearToolbarBtn.addEventListener('click', () => {
      clearSidebarTerminal();
    });

    function clearSidebarTerminal() {
      flushPendingRxLog();
      logEntries = [];
      term.reset();
      clearAllRangeMarkers();
      if (!connected) {
        showPlaceholder('Not connected. Select a port and click Connect.');
      }
      setStatus(connected ? 'ok' : '', connected ? 'Connected. Log cleared.' : 'Not connected. Log cleared.');
    }

    exportLogBtn.addEventListener('click', exportSidebarLog);

    function exportSidebarLog() {
      vscode.postMessage({ type: 'exportLog', content: collectSidebarLog(false) });
    }

    function requestSidebarLogExport() {
      var now = Date.now();
      if (now - lastSidebarExportAt < 500) { return; }
      lastSidebarExportAt = now;
      exportSidebarLog();
    }

    exportAiBtn.addEventListener('click', () => {
      vscode.postMessage({ type: 'exportLogToAi', content: collectSidebarLog(false) });
    });

    connBtn.addEventListener('click', () => {
      if (connectionBusy) { return; }
      const port = getSelectedPort();
      const baud = getSelectedBaudrate();
      if (connected) {
        setConnectionBusy('Disconnecting...');
        vscode.postMessage({ type: 'disconnect' });
        sendHistory = [];
        historyIndex = -1;
      } else if (isReconnectTargetSelected()) {
        serialOptions = readSerialOptionsFromUi();
        setConnectionBusy('Reconnecting...');
        vscode.postMessage({ type: 'reconnect', port: port || undefined, baudrate: baud || undefined, serialOptions });
      } else {
        if (!port) { return; }
        serialOptions = readSerialOptionsFromUi();
        setConnectionBusy('Connecting...');
        vscode.postMessage({ type: 'connect', port, baudrate: baud, serialOptions });
      }
    });

    document.addEventListener('keydown', (e) => {
      handleSidebarTerminalShortcut(e);
    }, true);

    document.addEventListener('paste', (e) => {
      if (isSidebarEditableElement(e.target)) { return; }
      if (!isSidebarTerminalTarget(e.target) && !isSidebarTerminalTarget(document.activeElement)) { return; }
      var text = e.clipboardData ? e.clipboardData.getData('text/plain') : '';
      if (!text) { return; }
      e.preventDefault();
      e.stopPropagation();
      sendSidebarPastedTextToSerial(text);
    }, true);

    document.addEventListener('keydown', (e) => {
      if (!connected && !connectionBusy && isReconnectTargetSelected() && String(e.key || '').toLowerCase() === 'r' && document.activeElement.tagName !== 'INPUT') {
        e.preventDefault();
        const port = getSelectedPort();
        const baud = getSelectedBaudrate();
        serialOptions = readSerialOptionsFromUi();
        setConnectionBusy('Reconnecting...');
        vscode.postMessage({ type: 'reconnect', port: port || undefined, baudrate: baud || undefined, serialOptions });
      }
    }, true);

    portSelect.addEventListener('change', function() {
      updateConnectionButton();
      syncSessionLabels();
    });
    baudSelect.addEventListener('change', function() {
      updateConnectionButton();
      syncSessionLabels();
    });
    openPanelBtn.addEventListener('click', () => {
      if (connected && getSelectedPort() === lastConnectedPort) {
        setTransientStatus('warn', 'This port is already in the sidebar. Use "Move to Main" to move it to Main.');
        return;
      }
      vscode.postMessage({
        type: 'requestOpenPanel',
        mode: 'selected',
        port: portSelect.value || undefined,
        baudrate: parseInt(baudSelect.value, 10) || undefined,
        serialOptions: readSerialOptionsFromUi()
      });
    });
    popoutPanelBtn.addEventListener('click', () => {
      if (!connected || connectionBusy) { return; }
      vscode.postMessage({
        type: 'requestOpenPanel',
        mode: 'current',
        serialOptions: readSerialOptionsFromUi()
      });
    });
    document.getElementById('open-settings').addEventListener('click', () => vscode.postMessage({ type: 'openSettings' }));
    document.getElementById('open-remote').addEventListener('click', () => vscode.postMessage({ type: 'openRemoteTool' }));
    document.getElementById('scan-log').addEventListener('click', () => vscode.postMessage({ type: 'scanLog' }));
    document.getElementById('send-file-select').addEventListener('click', () => {
      if (sendingFile) {
        vscode.postMessage({ type: 'cancelSendFile' });
        return;
      }
      if (connectionBusy) { return; }
      vscode.postMessage({ type: 'selectFile' });
    });
    document.getElementById('send-file-send').addEventListener('click', () => {
      if (!connected || connectionBusy || sendingFile || !selectedFilePath) { return; }
      vscode.postMessage({ type: 'sendFile' });
    });
    document.getElementById('run-tool').addEventListener('click', () => {
      var command = document.getElementById('tool-select').value;
      if (!command) { return; }
      vscode.postMessage({ type: 'runCommand', command: command });
    });
    if (recentToggle) {
      recentToggle.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        toggleRecentMenu();
      });
    }

    document.addEventListener('click', (e) => {
      const recentItem = e.target.closest ? e.target.closest('.recent-item') : null;
      if (recentItem && !connectionBusy) {
        const action = e.target.closest ? e.target.closest('[data-action]') : null;
        const port = recentItem.getAttribute('data-port') || '';
        const idx = Array.isArray(recentPorts) ? recentPorts.findIndex(function(x) { return x.port === port; }) : -1;
        if (action && idx >= 0) {
          e.preventDefault();
          e.stopPropagation();
          const item = recentPorts[idx];
          const op = action.getAttribute('data-action');
          if (op === 'open-main') {
            openRecentPortInMain(item);
          } else if (op === 'rename') {
            vscode.postMessage({ type: 'renameRecentPort', index: idx });
          } else if (op === 'delete') {
            vscode.postMessage({ type: 'deleteRecentPort', index: idx });
          }
          return;
        }
        selectedRecentPort = port;
        renderRecentPorts();
        connectRecentPort(idx);
        closeRecentMenu();
        return;
      }
      const recentToggleClick = e.target.closest ? e.target.closest('#recent-toggle') : null;
      if (!recentToggleClick) {
        closeRecentMenu();
      }
    }, true);

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        closeRecentMenu();
      }
    }, true);

    document.getElementById('quick-toggle').addEventListener('click', (e) => {
      if (e.target.closest('button')) { return; }
      document.querySelector('.quick-section').classList.toggle('collapsed');
    });

    document.getElementById('reload-quick').addEventListener('click', (e) => {
      e.stopPropagation();
      vscode.postMessage({ type: 'requestReloadQuick' });
    });

    document.getElementById('add-quick').addEventListener('click', (e) => {
      e.stopPropagation();
      vscode.postMessage({ type: 'requestAddQuick' });
    });

    document.getElementById('edit-quick').addEventListener('click', (e) => {
      e.stopPropagation();
      vscode.postMessage({ type: 'requestOpenQuickFile' });
    });

    document.getElementById('edit-highlights-side').addEventListener('click', () => vscode.postMessage({ type: 'openHighlightSettings' }));

    document.getElementById('quick-body').addEventListener('click', (e) => {
      const btn = e.target.closest('.quick-item');
      if (!btn) { return; }
      if (e.target.closest('.qdel')) {
        e.preventDefault();
        e.stopPropagation();
        vscode.postMessage({
          type: 'requestDeleteQuick',
          name: btn.getAttribute('data-name') || '',
          command: btn.getAttribute('data-command') || ''
        });
        return;
      }
      const cmd = btn.getAttribute('data-command');
      if (cmd) {
        cmdInput.value = cmd;
        if (connected) {
          sendInput();
        } else {
          setStatus('warn', 'AT command copied to input; connect a port to send.');
          cmdInput.focus();
        }
      }
    });

    document.getElementById('quick-search-side').addEventListener('input', () => {
      const query = String(document.getElementById('quick-search-side').value || '').trim().toLowerCase();
      for (const row of document.querySelectorAll('.quick-item')) {
        row.classList.toggle('hidden', query && !(row.getAttribute('data-search') || '').includes(query));
      }
    });

    window.addEventListener('message', (event) => {
      const msg = event.data;
      if (msg.type === 'sendFileSelected') {
        selectedFilePath = String(msg.path || '');
        selectedFileSize = Number(msg.size || 0);
        setStatus('ok', 'Selected: ' + (selectedFilePath.split(/[\\\\/]/).pop() || selectedFilePath) + ' (' + formatBytes(selectedFileSize) + ', ' + selectedFileSize.toLocaleString('en-US') + ' bytes)');
        syncSessionLabels();
      } else if (msg.type === 'sendFileProgress') {
        if (msg.phase === 'start') {
          sendingFile = true;
          if (sendFileProgressEl) { sendFileProgressEl.classList.remove('hidden'); }
          setSendFileBar(0, msg.total || 0);
        } else if (msg.phase === 'progress') {
          setSendFileBar(msg.sent || 0, msg.total || 0);
        } else if (msg.phase === 'done') {
          sendingFile = false;
          setSendFileBar(msg.sent || 0, msg.total || 0);
          setStatus('ok', 'File sent: ' + formatBytes(msg.sent || 0) + ' bytes');
          setTimeout(resetSendFileButtonWhenIdle, 1500);
        } else if (msg.phase === 'error') {
          sendingFile = false;
          hideSendFileBar();
          setStatus('error', 'Send file failed: ' + String(msg.message || ''));
        } else if (msg.phase === 'cancelled') {
          sendingFile = false;
          hideSendFileBar();
          setStatus('', 'Send cancelled.');
        }
        syncSessionLabels();
      } else if (msg.type === 'collectLog') {
        requestSidebarLogExport();
      } else if (msg.type === 'serialData') {
        if (!connected) { return; }
        var bytes = decodeBase64Bytes(msg.data);
        clearSidebarLocalEchoSuppression();
        var decoded = decodeBytesToText(bytes);
        if (decoded) {
          if (/[\\r\\n]/.test(decoded)) {
            sidebarLocalEchoColumns = 0;
          }
          appendRxLog(decoded, formatHexBytes(bytes));
        }
      } else if (msg.type === 'status') {
        var level = msg.level === 'error' ? 'error' : (msg.level === 'warn' ? 'warn' : 'status');
        if (msg.transient === true) {
          setTransientStatus(level, String(msg.text || ''));
        } else {
          setStatus(level, String(msg.text || ''));
          appendLog(level, '[' + String(msg.level || 'info').toUpperCase() + '] ' + String(msg.text || ''));
        }
      } else if (msg.type === 'connected') {
        applySerialOptionsFromMessage(msg.serialOptions);
        lastConnectedPort = String(msg.port || getSelectedPort());
        lastConnectedBaudrate = Number(msg.baudrate || getSelectedBaudrate());
        selectedRecentPort = lastConnectedPort;
        if (msg.binaryViewMode === true) {
          showHexView = true;
          hexViewToggle.classList.add('active');
        } else if (msg.binaryViewMode === false) {
          showHexView = false;
          hexViewToggle.classList.remove('active');
        }
        debugConsoleMode = msg.debugConsoleMode === true;
        setConnected(true);
        var modeLabel = showHexView ? ' (HEX View)' : (debugConsoleMode ? ' (Debug Console)' : '');
        flushPendingRxLog();
        writeSessionSeparator(String(msg.port || '') + ' @ ' + msg.baudrate);
        setStatus('ok', 'Connected to ' + msg.port + ' @ ' + msg.baudrate + modeLabel);
        if (msg.port) { appendLog('status', 'Connected to ' + msg.port + ' @ ' + msg.baudrate + modeLabel); }
        renderRecentPorts();
      } else if (msg.type === 'serialModes') {
        if (msg.port && String(msg.port) !== lastConnectedPort) {
          return;
        }
        showHexView = msg.binaryViewMode === true;
        hexViewToggle.classList.toggle('active', showHexView);
        debugConsoleMode = msg.debugConsoleMode === true;
        var detectedModeLabel = showHexView ? 'HEX View' : (debugConsoleMode ? 'Debug Console' : 'Text');
        setStatus(connected ? 'ok' : '', connected ? 'Mode: ' + detectedModeLabel : statusText.textContent);
        syncSessionLabels();
      } else if (msg.type === 'disconnected') {
        if (connected) {
          cancelPendingRxLog();
          writeSessionSeparator('Disconnected');
        }
        setConnected(false);
      } else if (msg.type === 'refreshPorts') {
        applySidebarPortList(msg);
      } else if (msg.type === 'refreshCommands') {
        const body = document.getElementById('quick-body');
        if (msg.commands && msg.commands.length > 0) {
          body.innerHTML = msg.commands.map(function(c) {
            return '<button class="quick-item" data-command="' + escapeHtmlJs(c.command) + '" data-name="' + escapeHtmlJs(c.name) + '" data-search="' + escapeHtmlJs((c.name + ' ' + c.command + ' ' + c.group).toLowerCase()) + '"><span class="qname">' + escapeHtmlJs(c.name) + '</span><span class="qcmd">' + escapeHtmlJs(c.command) + '</span><span class="qdel" title="Delete">&times;</span></button>';
          }).join('');
          document.querySelector('.quick-section').classList.remove('collapsed');
        } else {
          body.innerHTML = '<div class="quick-empty">No AT commands. Edit the quick file.</div>';
        }
      } else if (msg.type === 'highlightRules') {
        customHighlightRules = compileHighlightRules(msg.rules || []);
        customHighlightCarryLength = computeHighlightCarryLength(msg.rules || []);
      } else if (msg.type === 'recentPorts') {
        recentPorts = Array.isArray(msg.ports) ? msg.ports : [];
        renderRecentPorts();
      } else if (msg.type === 'runScript') {
        runScriptFromData(msg.lines, msg.delay, msg.filename);
      }
    });

    document.getElementById('run-script-btn').addEventListener('click', () => {
      if (!connected || connectionBusy || scriptRunningSidebar) { return; }
      vscode.postMessage({ type: 'requestRunScript' });
    });

    function syncSidebarRunButton() {
      var runBtn = document.getElementById('run-script-btn');
      if (runBtn) { runBtn.disabled = !connected || connectionBusy || scriptRunningSidebar; }
    }

    function cancelSidebarScript(reason) {
      if (!scriptRunningSidebar) { return; }
      if (scriptTimerSidebar !== undefined) {
        clearTimeout(scriptTimerSidebar);
        scriptTimerSidebar = undefined;
      }
      scriptRunningSidebar = false;
      syncSidebarRunButton();
      if (reason) {
        writeTerminal('\\r\\n\\x1b[33m--- Script cancelled: ' + reason + ' ---\\x1b[0m\\r\\n');
      }
    }

    function setConnectionBusy(text) {
      connectionBusy = true;
      connBtn.disabled = true;
      connBtn.textContent = text || 'Working...';
      cmdInput.disabled = true;
      sendBtn.disabled = true;
      syncSessionLabels();
      syncSidebarRunButton();
      setStatus('warn', text || 'Working...');
    }

    function runScriptFromData(lines, delay, filename) {
      if (!connected || connectionBusy || !lines || lines.length === 0 || scriptRunningSidebar) { return; }
      scriptRunningSidebar = true;
      syncSidebarRunButton();
      writeTerminal('\\r\\n\\x1b[2m--- Running script: ' + filename + ' ---\\x1b[0m\\r\\n');
      var startTime = Date.now();
      var i = 0;
      function sendNext() {
        if (!connected) {
          cancelSidebarScript('Connection closed');
          return;
        }
        if (i >= lines.length) {
          var elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
          writeTerminal('\\r\\n\\x1b[2m--- Script complete: ' + lines.length + ' lines, ' + elapsed + 's ---\\x1b[0m\\r\\n');
          scriptTimerSidebar = undefined;
          scriptRunningSidebar = false;
          syncSidebarRunButton();
          return;
        }
        var line = lines[i];
        writeTerminal('\\x1b[2m> ' + line + '\\x1b[0m\\r\\n');
        vscode.postMessage({ type: 'input', data: line });
        i++;
        scriptTimerSidebar = setTimeout(sendNext, delay);
      }
      sendNext();
    }

    function escapeHtmlJs(s) {
      return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    }

    function formatBytes(n) {
      var value = Number(n || 0);
      if (value < 1024) { return value + ' B'; }
      if (value < 1024 * 1024) { return (value / 1024).toFixed(1) + ' KB'; }
      if (value < 1024 * 1024 * 1024) { return (value / (1024 * 1024)).toFixed(2) + ' MB'; }
      return (value / (1024 * 1024 * 1024)).toFixed(2) + ' GB';
    }

    function selectedFileButtonLabel() {
      if (!selectedFilePath) { return 'Select File'; }
      return selectedFileSize.toLocaleString('en-US') + ' B';
    }

    function setSendFileBar(sent, total) {
      var pct = total > 0 ? Math.round((sent / total) * 100) : (sent > 0 ? 100 : 0);
      if (sendFileBar) { sendFileBar.style.width = pct + '%'; }
      if (sendFileProgressLabel) { sendFileProgressLabel.textContent = pct + '%'; }
    }

    function hideSendFileBar() {
      if (sendFileProgressEl) { sendFileProgressEl.classList.add('hidden'); }
    }

    function resetSendFileButtonWhenIdle() {
      if (sendingFile) { return; }
      hideSendFileBar();
    }

    function isMeaningfulPortText(s) {
      var text = String(s || '').trim();
      if (!text) { return false; }
      var bad = text.match(/\\uFFFD/g);
      if (bad && (bad.length >= 2 || text.length <= 4)) { return false; }
      return ['n/a', 'na', 'none', 'null', 'unknown', '<unknown>', '-', '--'].indexOf(text.toLowerCase()) === -1;
    }

    function renderPortOptions(ports, groups, selected) {
      if (Array.isArray(groups) && groups.length > 0) {
        return groups.map(function(group) {
          var options = (group.ports || []).map(function(p) { return renderPortOption(p, selected); }).join('');
          return '<optgroup label="' + escapeHtmlJs(isMeaningfulPortText(group.name) ? group.name : 'Serial Ports') + '">' + options + '</optgroup>';
        }).join('') || '<option value="">--</option>';
      }
      return (ports || []).map(function(p) { return renderPortOption(p, selected); }).join('') || '<option value="">--</option>';
    }

    function renderPortOption(p, selected) {
      var details = [p.friendly_name, p.description, p.location_path].filter(isMeaningfulPortText).join(' - ');
      var usage = isMeaningfulPortText(p.session_use) ? ' [' + p.session_use + ']' : '';
      var label = p.device + usage + (details ? ' - ' + details : '');
      return '<option value="' + escapeHtmlJs(p.device) + '"' + (p.device === selected ? ' selected' : '') + '>' + escapeHtmlJs(label) + '</option>';
    }

    function decodeBase64Bytes(b64) {
      try {
        const raw = atob(b64);
        const bytes = new Uint8Array(raw.length);
        for (let i = 0; i < raw.length; i++) { bytes[i] = raw.charCodeAt(i); }
        return bytes;
      } catch (_) { return new Uint8Array(0); }
    }

    function decodeBytesToText(bytes) {
      try { return sanitizeDecodedSerialText(new TextDecoder('utf-8').decode(bytes)); } catch (_) { return ''; }
    }

    function sanitizeDecodedSerialText(text) {
      return String(text || '').replace(/[\\x00\\ufffd]/g, function(ch) {
        return ch === '\\ufffd' ? '.' : '';
      });
    }

    function formatHexBytes(bytes) {
      var parts = [];
      for (var i = 0; i < bytes.length; i++) {
        parts.push(bytes[i].toString(16).toUpperCase().padStart(2, '0'));
      }
      return parts.join(' ');
    }

    function compileHighlightRules(rules) {
      if (!Array.isArray(rules)) { return []; }
      return rules.map(function(rule) {
        if (!rule || typeof rule.text !== 'string' || !rule.text.trim()) { return undefined; }
        var text = rule.text.trim();
        var source = rule.wholeWord ? '\\\\b' + escapeRegexJs(text) + '\\\\b' : escapeRegexJs(text);
        try {
          return {
            pattern: new RegExp(source, rule.caseSensitive ? 'g' : 'gi'),
            sgr: ruleToSgrJs(rule)
          };
        } catch (_) { return undefined; }
      }).filter(Boolean).slice(0, 200);
    }

    function computeHighlightCarryLength(rules) {
      if (!Array.isArray(rules) || rules.length === 0) {
        return 128;
      }
      var longest = 0;
      for (var i = 0; i < rules.length; i++) {
        var rule = rules[i];
        if (!rule || typeof rule.text !== 'string') {
          continue;
        }
        var text = rule.text.trim();
        if (text.length > longest) {
          longest = text.length;
        }
      }
      return Math.min(512, Math.max(128, longest + 16));
    }

    function escapeRegexJs(text) {
      return String(text).replace(/[\\\\^$.*+?()[\\]{}|]/g, '\\\\$&');
    }

    function ruleToSgrJs(rule) {
      var codes = [];
      if (rule.bold) { codes.push('1'); }
      if (typeof rule.foreground === 'string') {
        var fg = hexToRgbJs(rule.foreground);
        if (fg) { codes.push('38;2;' + fg.r + ';' + fg.g + ';' + fg.b); }
      }
      if (typeof rule.background === 'string') {
        var bg = hexToRgbJs(rule.background);
        if (bg) { codes.push('48;2;' + bg.r + ';' + bg.g + ';' + bg.b); }
      }
      return codes.length > 0 ? codes.join(';') : '1;33';
    }

    function hexToRgbJs(value) {
      var match = /^#([0-9a-fA-F]{6})$/.exec(String(value || ''));
      if (!match) { return undefined; }
      var num = parseInt(match[1], 16);
      return { r: (num >> 16) & 255, g: (num >> 8) & 255, b: num & 255 };
    }

    // ANSI escape wrapper for highlight - xterm.js handles ANSI natively
    // Custom highlights are applied by overriding terminal write
    var ansiPattern = /\\x1b(?:\\[[0-?]*[ -/]*[@-~]|\\][^\\x07]*(?:\\x07|\\x1b\\\\)|[PX^_][^\\x1b]*(?:\\x1b\\\\)|[@-Z\\\\-_])/g;
    var origWrite = term.write.bind(term);
    var writeBuffer = '';
    var writeTimer = null;
    var writeForceTimer = null;
    function afterTerminalWrite() {
      requestAnimationFrame(function() {
        handleBufferGrowth();
      });
    }
    function flushBufferedWrite(force) {
      if (writeTimer !== null) {
        clearTimeout(writeTimer);
        writeTimer = null;
      }
      if (writeForceTimer !== null) {
        clearTimeout(writeForceTimer);
        writeForceTimer = null;
      }
      if (!writeBuffer) {
        return;
      }
      if (force !== true) {
        var newlineIndex = Math.max(writeBuffer.lastIndexOf('\\n'), writeBuffer.lastIndexOf('\\r'));
        if (newlineIndex >= 0) {
          var completed = writeBuffer.slice(0, newlineIndex + 1);
          writeBuffer = writeBuffer.slice(newlineIndex + 1);
          writeBufferedTextNow(completed);
          if (writeBuffer) {
            writeForceTimer = setTimeout(function() { flushBufferedWrite(true); }, isSidebarInteractiveEchoActive() ? 90 : 180);
          }
          return;
        }

        var carryLength = customHighlightCarryLength;
        if (writeBuffer.length <= carryLength) {
          writeForceTimer = setTimeout(function() { flushBufferedWrite(true); }, isSidebarInteractiveEchoActive() ? 90 : 180);
          return;
        }

        var safeLength = writeBuffer.length - carryLength;
        var safeText = writeBuffer.slice(0, safeLength);
        writeBuffer = writeBuffer.slice(safeLength);
        writeBufferedTextNow(safeText);
        if (writeBuffer) {
          writeForceTimer = setTimeout(function() { flushBufferedWrite(true); }, isSidebarInteractiveEchoActive() ? 90 : 180);
        }
        return;
      }

      var text = writeBuffer;
      writeBuffer = '';
      writeBufferedTextNow(text);
    }
    function writeBufferedTextNow(text) {
      if (!text) {
        return;
      }
      if (customHighlightRules.length === 0) {
        origWrite(text, afterTerminalWrite);
        return;
      }
      origWrite(highlightBufferedText(text), afterTerminalWrite);
    }
    function highlightBufferedText(text) {
      return String(text || '').split(/(\\r\\n|\\r|\\n)/).map(function(part) {
        return /^\\r\\n$|^\\r$|^\\n$/.test(part) ? part : highlightBufferedTextFragment(part);
      }).join('');
    }
    function highlightBufferedTextFragment(text) {
      if (hasTerminalControlChars(text)) {
        return highlightBufferedTerminalControlText(text);
      }
      ansiPattern.lastIndex = 0;
      var firstAnsi = ansiPattern.exec(text);
      if (!firstAnsi) {
        return applyBufferedCustomHighlights(text, '');
      }
      var visibleText = stripAnsiForHighlight(text);
      if (!hasNonSgrAnsi(text) && (looksLikeShellPromptLine(visibleText) || hasVisiblePromptHighlight(visibleText))) {
        return applyBufferedCustomHighlights(visibleText, '');
      }
      var parts = [];
      var cursor = 0;
      var activeSgr = '';
      var match = firstAnsi;
      while (match) {
        if (match.index > cursor) {
          parts.push(applyBufferedCustomHighlights(text.slice(cursor, match.index), activeSgr));
        }
        parts.push(match[0]);
        activeSgr = updateActiveSgrSequence(activeSgr, match[0]);
        cursor = match.index + match[0].length;
        match = ansiPattern.exec(text);
      }
      if (cursor < text.length) {
        parts.push(applyBufferedCustomHighlights(text.slice(cursor), activeSgr));
      }
      ansiPattern.lastIndex = 0;
      return parts.join('');
    }
    function stripAnsiForHighlight(text) {
      ansiPattern.lastIndex = 0;
      var stripped = String(text || '').replace(ansiPattern, '');
      ansiPattern.lastIndex = 0;
      return stripped;
    }
    function hasTerminalControlChars(text) {
      return /[\\x01-\\x06\\x08\\x0b\\x0c\\x0e-\\x1a\\x1c-\\x1f\\x7f]/.test(String(text || ''));
    }
    function highlightBufferedTerminalControlText(text) {
      return String(text || '').split(/([\\x01-\\x06\\x08\\x0b\\x0c\\x0e-\\x1a\\x1c-\\x1f\\x7f]+)/).map(function(part) {
        return hasTerminalControlChars(part) ? part : highlightBufferedTextFragment(part);
      }).join('');
    }
    function hasNonSgrAnsi(text) {
      ansiPattern.lastIndex = 0;
      var match = ansiPattern.exec(String(text || ''));
      while (match) {
        if (!/^\\x1b\\[[0-9;:]*m$/.test(match[0])) {
          ansiPattern.lastIndex = 0;
          return true;
        }
        match = ansiPattern.exec(String(text || ''));
      }
      ansiPattern.lastIndex = 0;
      return false;
    }
    function looksLikeShellPromptLine(text) {
      return /^[^\\r\\n#]*@[^\\r\\n:]+:[^#\\r\\n]*#\\s*.*$/.test(String(text || ''));
    }
    function hasVisiblePromptHighlight(text) {
      var value = String(text || '');
      if (!/[^\\r\\n#\\s]+@[^:\\r\\n]+:/.test(value)) {
        return false;
      }
      for (var i = 0; i < customHighlightRules.length; i++) {
        var rule = customHighlightRules[i];
        rule.pattern.lastIndex = 0;
        var matched = rule.pattern.test(value);
        rule.pattern.lastIndex = 0;
        if (matched) {
          return true;
        }
      }
      return false;
    }
    function updateActiveSgrSequence(activeSgr, sequence) {
      var match = /^\\x1b\\[([0-9;:]*)m$/.exec(String(sequence || ''));
      if (!match) {
        return activeSgr || '';
      }
      var params = match[1] || '0';
      if (params === '0') {
        return '';
      }
      var next = (activeSgr || '') + sequence;
      return next.length > 512 ? next.slice(-512) : next;
    }
    function applyBufferedCustomHighlights(text, activeSgr) {
      var segments = [{ text: String(text || ''), colored: false }];
      for (var i = 0; i < customHighlightRules.length; i++) {
        var rule = customHighlightRules[i];
        var next = [];
        for (var s = 0; s < segments.length; s++) {
          var segment = segments[s];
          if (segment.colored || !segment.text) {
            next.push(segment);
            continue;
          }
          var lastIndex = 0;
          var matched = false;
          rule.pattern.lastIndex = 0;
          var match = rule.pattern.exec(segment.text);
          while (match) {
            matched = true;
            if (match.index > lastIndex) {
              next.push({ text: segment.text.slice(lastIndex, match.index), colored: false });
            }
            next.push({ text: '\\x1b[' + rule.sgr + 'm' + match[0] + '\\x1b[0m' + (activeSgr || ''), colored: true });
            lastIndex = match.index + match[0].length;
            match = rule.pattern.exec(segment.text);
          }
          if (!matched) {
            next.push(segment);
          } else if (lastIndex < segment.text.length) {
            next.push({ text: segment.text.slice(lastIndex), colored: false });
          }
        }
        segments = next;
      }
      return segments.map(function(segment) { return segment.text; }).join('');
    }
    term.write = function(data) {
      if (customHighlightRules.length === 0) {
        origWrite(data, afterTerminalWrite);
        return undefined;
      }
      writeBuffer += data;
      if (writeTimer !== null) {
        clearTimeout(writeTimer);
      }
      if (writeForceTimer !== null) {
        clearTimeout(writeForceTimer);
      }
      writeTimer = setTimeout(function() { flushBufferedWrite(false); }, isSidebarInteractiveEchoActive() ? 0 : 10);
      writeForceTimer = setTimeout(function() { flushBufferedWrite(true); }, isSidebarInteractiveEchoActive() ? 90 : 180);
      return undefined;
    };

    // --- Range marker gutter ---
    var markers = [];
    var pendingMarker = null;
    var gutterEl = document.getElementById('gutter');
    var RANGE_COLORS = 7;

    function getXtermCharHeight() {
      try {
        var dims = term._core._renderService.dimensions;
        if (dims && dims.css && dims.css.cell && dims.css.cell.height > 0) {
          return dims.css.cell.height;
        }
      } catch (_) {}
      return Math.round((term.options.fontSize || 14) * 1.2);
    }

    var GUTTER_ROW_H = getXtermCharHeight();

    function updateGutterRowHeight() {
      GUTTER_ROW_H = getXtermCharHeight();
      if (gutterEl) {
        gutterEl.style.setProperty('--gutter-row-height', GUTTER_ROW_H + 'px');
      }
    }

    function getGutterTopOffset() {
      return parseFloat(getComputedStyle(gutterEl).paddingTop) || 0;
    }

    function getVisibleTerminalRows() {
      var height = gutterEl && gutterEl.clientHeight ? gutterEl.clientHeight : terminalEl.clientHeight;
      var rows = Math.floor(Math.max(0, height - getGutterTopOffset()) / Math.max(1, GUTTER_ROW_H));
      return Math.max(1, rows || term.rows || 1);
    }

    function getFirstVisibleBufferRow() {
      var buffer = term.buffer.active;
      var maxFirst = Math.max(0, buffer.length - term.rows);
      if (typeof buffer.viewportY === 'number') {
        var origin = Math.max(0, (buffer.baseY || 0) - maxFirst);
        return Math.max(0, Math.min(maxFirst, buffer.viewportY - origin));
      }
      var viewport = term.element.querySelector('.xterm-viewport');
      if (viewport) {
        return Math.max(0, Math.min(maxFirst, Math.floor(viewport.scrollTop / GUTTER_ROW_H)));
      }
      return 0;
    }

    function clearAllRangeMarkers() {
      markers = [];
      pendingMarker = null;
      if (gutterEl) { renderGutter(); }
    }

    function findMarkerAtRow(row) {
      for (var i = 0; i < markers.length; i++) {
        var m = markers[i];
        if (m.start === row || m.end === row) { return m; }
      }
      return null;
    }

    function findMarkerContaining(row) {
      for (var i = 0; i < markers.length; i++) {
        var m = markers[i];
        if (m.end !== undefined && row > m.start && row < m.end) { return m; }
      }
      return null;
    }

    function normalizeMarkers() {
      markers = markers
        .filter(function(m) { return m && m.end !== undefined; })
        .sort(function(a, b) { return a.start === b.start ? a.end - b.end : a.start - b.start; });
      for (var i = 0; i < markers.length; i++) {
        markers[i].id = i + 1;
      }
    }

    function rangesOverlap(start, end) {
      for (var i = 0; i < markers.length; i++) {
        var m = markers[i];
        if (m.end === undefined) { continue; }
        if (!(end < m.start || start > m.end)) { return true; }
      }
      return false;
    }

    function nextRangeId() {
      return markers.length + 1;
    }

    gutterEl.addEventListener('click', function(e) {
      var rect = gutterEl.getBoundingClientRect();
      var y = e.clientY - rect.top - getGutterTopOffset();
      var row = getFirstVisibleBufferRow() + Math.floor(y / GUTTER_ROW_H);
      var buffer = term.buffer.active;
      if (row < 0 || row >= buffer.length) { return; }

      // Cancel pending marker on second click of same row
      if (pendingMarker !== null && row === pendingMarker.start) {
        pendingMarker = null;
        renderGutter();
        return;
      }

      var existingMarker = findMarkerAtRow(row);
      if (existingMarker) {
        markers = markers.filter(function(m) { return m !== existingMarker; });
        normalizeMarkers();
        pendingMarker = null;
        renderGutter();
        return;
      }

      if (findMarkerContaining(row)) {
        return;
      }

      if (pendingMarker === null) {
        pendingMarker = { id: nextRangeId(), start: row };
        renderGutter();
      } else {
        var start = pendingMarker.start;
        var end = row;
        if (end < start) { var tmp = start; start = end; end = tmp; }
        if (rangesOverlap(start, end)) {
          return;
        }
        markers.push({ id: pendingMarker.id, start: start, end: end });
        normalizeMarkers();
        pendingMarker = null;
        renderGutter();
      }
    });

    function getRowState(row) {
      if (pendingMarker !== null && row === pendingMarker.start) {
        return { className: 'pending-start', label: 'Pending range start' };
      }
      for (var i = 0; i < markers.length; i++) {
        var m = markers[i];
        if (row === m.start) { return { className: 'range-start r' + ((m.id - 1) % RANGE_COLORS), label: 'Range ' + m.id + ' start' }; }
        if (row === m.end) { return { className: 'range-end r' + ((m.id - 1) % RANGE_COLORS), label: 'Range ' + m.id + ' end' }; }
      }
      for (var i = 0; i < markers.length; i++) {
        var m2 = markers[i];
        if (m2.end !== undefined && row > m2.start && row < m2.end) {
          return { className: 'in-range r' + ((m2.id - 1) % RANGE_COLORS), label: 'Range ' + m2.id };
        }
      }
      return { className: '', label: '' };
    }

    function renderGutter() {
      if (!gutterEl) { return; }
      updateGutterRowHeight();
      var buffer = term.buffer.active;
      var visibleRows = getVisibleTerminalRows();
      var totalRows = Math.max(buffer.length || 0, term.rows || 0, visibleRows);
      updateGutterWidth(totalRows);
      var firstVisible = Math.max(0, getFirstVisibleBufferRow());
      var lastVisible = Math.min(totalRows - 1, firstVisible + visibleRows + 2);

      var html = '';

      for (var row = firstVisible; row <= lastVisible; row++) {
        var state = getRowState(row);
        var cls = state.className;
        var title = state.label ? ' title="' + state.label + ': line ' + (row + 1) + '"' : '';
        html += '<div class="gutter-row' + (cls ? ' ' + cls : '') + '" data-row="' + row + '">'
          + '<span class="gutter-marker"' + title + '></span>'
          + '<span class="gutter-ln">' + (row + 1) + '</span>'
          + '</div>';
      }

      gutterEl.innerHTML = html;
    }

    function updateGutterWidth(totalRows) {
      if (!gutterEl) { return; }
      var digits = String(Math.max(1, totalRows || 1)).length;
      var width = Math.min(72, Math.max(34, 7 + digits * 7));
      gutterEl.style.setProperty('--gutter-width', width + 'px');
    }

    function scheduleRenderGutter() {
      if (pendingGutterFrame !== undefined) { return; }
      pendingGutterFrame = requestAnimationFrame(function() {
        pendingGutterFrame = undefined;
        renderGutter();
      });
    }

    function syncGutterScroll() {
      scheduleRenderGutter();
    }

    function setupGutterScrollSync() {
      var viewport = term.element.querySelector('.xterm-viewport');
      if (!viewport) {
        setTimeout(setupGutterScrollSync, 200);
        return;
      }
      if (term.onScroll) {
        term.onScroll(function() {
          scheduleRenderGutter();
        });
      }
      if (term.onRender) {
        term.onRender(function() {
          scheduleRenderGutter();
        });
      }
      viewport.addEventListener('scroll', function() {
        scheduleRenderGutter();
      });
      syncGutterScroll();
    }

    function handleBufferGrowth() {
      var buffer = term.buffer.active;
      markers = markers.filter(function(m) {
        return m.start < buffer.length && (m.end === undefined || m.end < buffer.length);
      });
      normalizeMarkers();
      if (pendingMarker && pendingMarker.start >= buffer.length) {
        pendingMarker = null;
      }
      syncGutterScroll();
    }

    setTimeout(function() {
      setupGutterScrollSync();
      renderGutter();
    }, 100);
    setTimeout(function() {
      scheduleFitTerminal();
      renderGutter();
    }, 250);
    setTimeout(function() {
      scheduleFitTerminal();
      renderGutter();
    }, 750);

    var gutterResizeObserver = new ResizeObserver(function() {
      updateGutterRowHeight();
      syncGutterScroll();
    });
    gutterResizeObserver.observe(gutterEl);
    window.probexMainReady = true;
  </script>
</body>
</html>`;
}

function renderSidebarQuickRows(commands: QuickCommandEntry[]): string {
  if (commands.length === 0) {
    return '<div class="quick-empty">No AT commands. Edit the quick file.</div>';
  }
  return commands.map((c) => {
    const name = escapeHtml(c.name);
    const command = escapeHtml(c.command);
    const searchText = escapeHtml(`${c.name} ${c.command} ${c.group}`.toLowerCase());
    return `<button class="quick-item" data-command="${command}" data-name="${name}" data-search="${searchText}"><span class="qname">${name}</span><span class="qcmd">${command}</span><span class="qdel" title="Delete">&times;</span></button>`;
  }).join('');
}

function buildWebviewTerminalHtml(
  webview: vscode.Webview,
  port: string,
  baudrate: number,
  quickCommands: QuickCommandEntry[],
  themeKind: vscode.ColorThemeKind,
  terminalFont: TerminalFontSettings,
  quickPanelOpen: boolean,
  quickPanelPos: { left: number; top: number } | null,
  quickFileLabel: string,
  highlightRules: WebviewHighlightRule[],
  scrollback: number,
  imeSafeMode: boolean,
  trackWindowSize: number,
  atEchoMode: boolean,
  binaryViewMode: boolean,
  debugConsoleMode: boolean,
): string {
  const nonce = Buffer.from(String(Date.now()) + String(Math.random())).toString('base64');
  const extensionUri = extensionContextRef?.extensionUri ?? vscode.Uri.file(__dirname);
  const xtermJs = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'node_modules', '@xterm', 'xterm', 'lib', 'xterm.js'));
  const xtermCss = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'node_modules', '@xterm', 'xterm', 'css', 'xterm.css'));
  const fitAddonJs = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'node_modules', '@xterm', 'addon-fit', 'lib', 'addon-fit.js'));
  const searchAddonJs = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'node_modules', '@xterm', 'addon-search', 'lib', 'addon-search.js'));
  const commandRows = renderQuickCommandRows(quickCommands);

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';">
  <link rel="stylesheet" href="${xtermCss}">
  <style>
    :root {
      --bg-primary: var(--vscode-terminal-background, var(--vscode-editor-background, #0c0c0c));
      --bg-secondary: var(--vscode-sideBar-background, var(--vscode-editorWidget-background, #181818));
      --bg-tertiary: var(--vscode-button-secondaryBackground, var(--vscode-input-background, #252526));
      --fg-primary: var(--vscode-terminal-foreground, var(--vscode-editor-foreground, #cccccc));
      --fg-secondary: var(--vscode-descriptionForeground, #8a8a8a);
      --fg-hover: var(--vscode-button-secondaryForeground, var(--vscode-foreground, #cccccc));
      --border-primary: var(--vscode-panel-border, var(--vscode-editorWidget-border, #333333));
      --border-secondary: var(--vscode-button-border, var(--vscode-input-border, #555555));
      --button-hover: var(--vscode-button-secondaryHoverBackground, var(--vscode-toolbar-hoverBackground, #333333));
      --danger-bg: var(--vscode-inputValidation-errorBackground, #cc3333);
      --danger-fg: var(--vscode-inputValidation-errorForeground, #ffffff);
    }
    html, body { width: 100%; height: 100%; margin: 0; background: var(--bg-primary); color: var(--fg-primary); overflow: hidden; box-sizing: border-box; }
    *, *::before, *::after { box-sizing: inherit; }
    body { display: flex; flex-direction: column; min-width: 0; min-height: 0; font-family: var(--vscode-font-family); font-size: 12px; }
    .app-shell {
      height: 100%;
      min-width: 0;
      min-height: 0;
      display: grid;
      grid-template-rows: minmax(0, 1fr) auto;
      background: var(--bg-primary);
    }
    .toolbar {
      flex: 0 0 auto;
      display: grid;
      grid-template-columns: minmax(0, 1fr) auto;
      align-items: center;
      gap: 8px;
      width: 100%;
      min-width: 0;
      padding: 6px 8px;
      border-bottom: 1px solid var(--border-primary);
      background: var(--vscode-panel-background, var(--bg-secondary));
      overflow: hidden;
      position: relative;
    }
    .activity-line {
      position: absolute;
      left: 8px;
      right: 8px;
      bottom: 0;
      height: 1px;
      overflow: hidden;
      background: color-mix(in srgb, var(--border-primary) 70%, transparent);
      opacity: 0.8;
    }
    .activity-line::after {
      content: '';
      position: absolute;
      top: 0;
      left: -28%;
      width: 28%;
      height: 100%;
      background: var(--vscode-terminal-ansiCyan, var(--vscode-focusBorder, #29b8db));
      opacity: 0;
    }
    .activity-line.active::after {
      opacity: 0.9;
      animation: serial-activity-sweep 760ms ease-out;
    }
    @keyframes serial-activity-sweep {
      from { transform: translateX(0); }
      to { transform: translateX(460%); }
    }
    .connection-main, .toolbar-cluster, .terminal-actions {
      min-width: 0;
      display: flex;
      align-items: center;
      gap: 6px;
    }
    .connection-main {
      flex-wrap: nowrap;
      gap: 7px;
      max-width: 100%;
      width: max-content;
      height: 26px;
      padding: 3px 8px;
      border: 1px solid var(--vscode-testing-iconFailed, #c74e39);
      border-radius: 7px;
      background:
        linear-gradient(90deg, color-mix(in srgb, var(--vscode-testing-iconFailed, #c74e39) 16%, transparent), transparent 72%),
        color-mix(in srgb, var(--vscode-panel-background, var(--bg-secondary)) 94%, var(--vscode-testing-iconFailed, #c74e39));
      box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--vscode-testing-iconFailed, #c74e39) 24%, transparent);
      overflow: hidden;
      transition: border-color 180ms ease, background-color 180ms ease, box-shadow 180ms ease;
    }
    .connection-main.connected {
      border-color: color-mix(in srgb, var(--vscode-testing-iconPassed, #6a9955) 72%, var(--border-primary));
      background:
        linear-gradient(90deg, color-mix(in srgb, var(--vscode-testing-iconPassed, #6a9955) 18%, transparent), transparent 72%),
        color-mix(in srgb, var(--vscode-panel-background, var(--bg-secondary)) 94%, var(--vscode-testing-iconPassed, #6a9955));
      box-shadow:
        inset 0 0 0 1px color-mix(in srgb, var(--vscode-testing-iconPassed, #6a9955) 25%, transparent),
        0 0 12px color-mix(in srgb, var(--vscode-testing-iconPassed, #6a9955) 16%, transparent);
    }
    .toolbar-cluster { justify-content: flex-end; flex-wrap: wrap; }
    .toolbar-label {
      color: var(--fg-secondary);
      font-size: 11px;
      white-space: nowrap;
    }
    .serial-separator {
      width: 1px;
      height: 14px;
      background: color-mix(in srgb, var(--fg-secondary) 42%, transparent);
      flex: 0 0 auto;
    }
    .serial-value {
      min-width: 0;
      max-width: 220px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      color: var(--fg-primary);
      font-family: var(--vscode-editor-font-family, monospace);
      font-size: 12px;
      letter-spacing: 0.02em;
    }
    .serial-value.port-value {
      min-width: 0;
      color: var(--vscode-terminal-ansiCyan, var(--fg-primary));
    }
    .serial-value.baud-value {
      min-width: 0;
      color: var(--vscode-terminal-ansiCyan, var(--fg-primary));
    }
    .status-chip {
      display: inline-flex;
      align-items: center;
      min-width: 8px;
      color: var(--fg-primary);
      white-space: nowrap;
      justify-content: flex-start;
      font-size: 11px;
    }
    .status-dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      border: 1px solid var(--vscode-testing-iconFailed, #c74e39);
      background: var(--vscode-testing-iconFailed, #c74e39);
      position: relative;
    }
    .status-chip.connected .status-dot {
      border-color: var(--vscode-testing-iconPassed, #6a9955);
      background: var(--vscode-testing-iconPassed, #6a9955);
    }
    .status-chip.connected .status-dot::after {
      content: '';
      position: absolute;
      inset: -4px;
      border-radius: 50%;
      border: 1px solid var(--vscode-testing-iconPassed, #6a9955);
      opacity: 0;
      animation: status-pulse 1.8s ease-out infinite;
    }
    @keyframes status-pulse {
      0% { transform: scale(0.7); opacity: 0.55; }
      70%, 100% { transform: scale(1.55); opacity: 0; }
    }
    button {
      flex: 0 0 auto;
      border: 1px solid var(--border-secondary);
      background: var(--bg-tertiary);
      color: var(--fg-primary);
      height: 26px;
      padding: 3px 9px;
      border-radius: 2px;
      cursor: pointer;
      font: inherit;
      white-space: nowrap;
      transition: background-color 120ms ease, border-color 120ms ease, transform 120ms ease;
    }
    button:hover {
      background: var(--button-hover);
      border-color: color-mix(in srgb, var(--vscode-focusBorder, #0e639c) 45%, var(--border-secondary));
      transform: translateY(-1px);
    }
    button:active { transform: translateY(0); }
    button:disabled { opacity: 0.45; cursor: default; }
    button:disabled:hover { transform: none; }
    .primary-action {
      background: var(--vscode-button-background, #0e639c);
      color: var(--vscode-button-foreground, #ffffff);
      border-color: var(--vscode-button-background, #0e639c);
      font-weight: 600;
    }
    .terminal-shell {
      min-width: 0;
      min-height: 0;
      display: flex;
      flex-direction: column;
      background: var(--bg-primary);
    }
    .terminal-action-bar {
      flex: 0 0 auto;
      display: grid;
      grid-template-columns: minmax(0, 1fr) auto;
      gap: 8px;
      align-items: center;
      padding: 3px 8px;
      border-bottom: 1px solid var(--border-primary);
      background: var(--bg-secondary);
      position: relative;
    }
    .terminal-action-bar button, .terminal-action-bar .compact-select {
      height: 26px;
      border-radius: 999px;
    }
    .terminal-actions { flex-wrap: nowrap; overflow: hidden; }
    .terminal-actions.primary {
      gap: 6px;
    }
    .terminal-actions.secondary { justify-content: flex-end; }
    .compact-select {
      min-width: 104px;
      max-width: 160px;
      border: 1px solid var(--border-secondary);
      background: var(--vscode-dropdown-background, var(--bg-tertiary));
      color: var(--vscode-dropdown-foreground, var(--fg-primary));
      padding: 3px 6px;
      font: inherit;
      outline: none;
      transition: background-color 140ms ease, border-color 140ms ease;
    }
    .compact-select:focus { border-color: var(--vscode-focusBorder, var(--border-secondary)); }
    .term-stats {
      margin-left: auto;
      color: var(--fg-secondary);
      font-size: 11px;
      white-space: nowrap;
      font-family: var(--vscode-editor-font-family, monospace);
    }
    #disconnect { flex: 0 0 auto; white-space: nowrap; }
    #at-list-toggle[aria-expanded="true"], #track-toggle[aria-expanded="true"] { background: var(--button-hover); color: var(--fg-hover); }
    #at-echo-toggle.active, #binary-view-toggle.active, #decode-toggle.active { background: var(--accent, var(--vscode-button-background, #0e639c)); color: var(--vscode-button-foreground, #ffffff); border-color: var(--accent, var(--vscode-button-background, #0e639c)); }
    #terminal { flex: 1 1 auto; min-width: 0; min-height: 0; padding: 4px 4px 8px 1px; overflow: hidden; position: relative; box-sizing: border-box; }
    #terminal .xterm { width: 100%; height: 100%; }
    .status { color: #f0c674; }
    #terminal .xterm .xterm-viewport {
      overflow-y: scroll !important;
      scrollbar-width: thin;
    }
    #terminal .xterm .xterm-viewport::-webkit-scrollbar { width: 8px; }
    #terminal .xterm .xterm-viewport::-webkit-scrollbar-track { background: rgba(128, 128, 128, 0.1); }
    #terminal .xterm .xterm-viewport::-webkit-scrollbar-thumb {
      background: rgba(140, 140, 140, 0.9);
      border-radius: 999px;
      border: 1px solid var(--bg-primary);
    }
    #terminal .xterm .xterm-scrollable-element > .scrollbar {
      opacity: 1 !important;
      visibility: visible !important;
      width: 8px !important;
      z-index: 12 !important;
    }
    #terminal .xterm .xterm-scrollable-element > .scrollbar.vertical {
      right: 0 !important;
      width: 8px !important;
    }
    #terminal .xterm .xterm-scrollable-element > .scrollbar > .slider {
      opacity: 1 !important;
      background: rgba(140, 140, 140, 0.9) !important;
      border-radius: 999px !important;
    }
    #terminal .xterm .xterm-scrollable-element > .invisible {
      opacity: 1 !important;
      pointer-events: auto !important;
    }
    .terminal-container {
      flex: 1 1 auto;
      min-width: 0;
      min-height: 0;
      display: flex;
      overflow: hidden;
      position: relative;
    }
    .at-input-bar {
      flex: 0 0 auto;
      display: grid;
      grid-template-columns: minmax(0, 1fr) auto;
      gap: 6px;
      padding: 6px 8px;
      border-top: 1px solid var(--border-primary);
      background: var(--bg-secondary);
    }
    .at-input-bar.hidden { display: none; }
    .at-command-input {
      min-width: 0;
      border: 1px solid var(--vscode-input-border, var(--border-secondary));
      background: var(--vscode-input-background, var(--bg-primary));
      color: var(--vscode-input-foreground, var(--fg-primary));
      padding: 5px 7px;
      font-family: var(--vscode-editor-font-family, monospace);
      outline: none;
    }
    .at-send-button { white-space: nowrap; }
    @media (max-width: 680px) {
      .toolbar { grid-template-columns: minmax(0, 1fr); }
      .toolbar-cluster { justify-content: flex-start; }
      .terminal-action-bar { grid-template-columns: minmax(0, 1fr); }
      .terminal-actions.secondary { justify-content: flex-start; }
      button { padding-left: 6px; padding-right: 6px; }
      .connection-main { max-width: 100%; }
      .serial-value { max-width: 96px; }
    }
    #gutter {
      flex: 0 0 var(--gutter-width, 34px);
      width: var(--gutter-width, 34px);
      overflow: hidden;
      background: var(--vscode-editorGutter-background, var(--bg-secondary));
      border-right: 1px solid var(--border-primary);
      user-select: none;
      cursor: pointer;
      position: relative;
      z-index: 5;
      box-sizing: border-box;
      padding-top: 4px;
      --gutter-row-height: 16px;
    }
    .gutter-row { display: grid; grid-template-columns: 6px minmax(0, 1fr); align-items: center; box-sizing: border-box; height: var(--gutter-row-height); line-height: var(--gutter-row-height); color: var(--vscode-editorLineNumber-foreground, var(--fg-secondary)); font-size: 11px; font-family: var(--vscode-editor-font-family, monospace); font-variant-numeric: tabular-nums; white-space: nowrap; position: relative; }
    .gutter-row:hover { background: var(--vscode-list-hoverBackground, rgba(127, 127, 127, 0.12)); }
    .gutter-marker { grid-column: 1; justify-self: center; width: 5px; height: 5px; border-radius: 50%; box-sizing: border-box; opacity: 0; }
    .gutter-row.range-start .gutter-marker, .gutter-row.range-end .gutter-marker { opacity: 1; background: var(--range-color, #e51400); border: 1px solid rgba(255, 255, 255, 0.22); box-shadow: 0 0 0 1px rgba(0, 0, 0, 0.18); }
    .gutter-row.in-range .gutter-marker { opacity: 0.55; width: 4px; height: 100%; border-radius: 0; background: var(--range-color, #e51400); }
    .gutter-row.pending-start .gutter-marker { opacity: 1; background: transparent; border: 2px solid var(--vscode-debugIcon-breakpointForeground, #e51400); box-shadow: 0 0 0 2px rgba(229, 20, 0, 0.18); }
    .gutter-ln { grid-column: 2; text-align: right; padding-right: 2px; overflow: hidden; }
    .gutter-row.range-start .gutter-ln, .gutter-row.range-end .gutter-ln { color: var(--vscode-editorLineNumber-activeForeground, var(--fg-primary)); }
    .gutter-row.range-start, .gutter-row.range-end { background: var(--range-bg, rgba(229, 20, 0, 0.11)); }
    .gutter-row.in-range { background: var(--range-bg-soft, rgba(229, 20, 0, 0.055)); }
    .gutter-row.pending-start { background: rgba(229, 20, 0, 0.09); animation: gutter-pulse 1.5s ease-in-out infinite; }
    @keyframes gutter-pulse { 0%, 100% { background: rgba(229, 20, 0, 0.09); } 50% { background: rgba(229, 20, 0, 0.18); } }
    .gutter-row.r0 { --range-color: #e53935; --range-bg: rgba(229, 57, 53, 0.11); --range-bg-soft: rgba(229, 57, 53, 0.055); }
    .gutter-row.r1 { --range-color: #fb8c00; --range-bg: rgba(251, 140, 0, 0.11); --range-bg-soft: rgba(251, 140, 0, 0.055); }
    .gutter-row.r2 { --range-color: #fdd835; --range-bg: rgba(253, 216, 53, 0.11); --range-bg-soft: rgba(253, 216, 53, 0.055); }
    .gutter-row.r3 { --range-color: #43a047; --range-bg: rgba(67, 160, 71, 0.11); --range-bg-soft: rgba(67, 160, 71, 0.055); }
    .gutter-row.r4 { --range-color: #1e88e5; --range-bg: rgba(30, 136, 229, 0.11); --range-bg-soft: rgba(30, 136, 229, 0.055); }
    .gutter-row.r5 { --range-color: #3949ab; --range-bg: rgba(57, 73, 171, 0.11); --range-bg-soft: rgba(57, 73, 171, 0.055); }
    .gutter-row.r6 { --range-color: #8e24aa; --range-bg: rgba(142, 36, 170, 0.11); --range-bg-soft: rgba(142, 36, 170, 0.055); }
    .icon-btn {
      border: none;
      background: transparent;
      color: var(--fg-secondary);
      padding: 2px 6px;
      cursor: pointer;
      font-size: 14px;
      line-height: 1;
      flex: 0 0 auto;
    }
    .icon-btn:hover { color: var(--fg-hover); background: var(--button-hover); border-radius: 3px; }
    .spacer { min-width: 0; }
    .quick-panel {
      position: absolute;
      top: 38px;
      right: 8px;
      z-index: 50;
      width: min(460px, calc(100vw - 16px));
      max-height: min(360px, calc(100vh - 56px));
      display: flex;
      flex-direction: column;
      gap: 8px;
      padding: 10px;
      border: 1px solid var(--border-primary);
      background: var(--vscode-dropdown-background, var(--bg-secondary));
      color: var(--fg-primary);
      box-shadow: 0 2px 8px rgba(0, 0, 0, 0.25);
    }
    .quick-panel.hidden { display: none; }
    .quick-panel-header {
      display: grid;
      grid-template-columns: auto minmax(0, 1fr) auto auto auto auto;
      align-items: center;
      gap: 6px;
      cursor: move;
      user-select: none;
    }
    .quick-panel-header button { cursor: pointer; }
    .quick-panel-title {
      font-weight: 600;
      white-space: nowrap;
    }
    .quick-file-label {
      min-width: 0;
      color: var(--fg-secondary);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      font-size: 12px;
    }
    .quick-search {
      width: 100%;
      border: 1px solid var(--vscode-input-border, var(--border-secondary));
      background: var(--vscode-input-background, var(--bg-primary));
      color: var(--vscode-input-foreground, var(--fg-primary));
      padding: 6px 7px;
      outline: none;
    }
    .quick-search:focus, .at-command-input:focus, .find-input:focus {
      border-color: var(--vscode-focusBorder, var(--border-secondary));
    }
    .quick-list {
      display: flex;
      flex-direction: column;
      gap: 2px;
      min-height: 0;
      overflow: auto;
      scrollbar-width: thin;
    }
    .quick-row {
      display: grid;
      grid-template-columns: minmax(90px, 0.45fr) minmax(150px, 1fr) auto;
      align-items: center;
      gap: 8px;
      width: 100%;
      border: none;
      background: transparent;
      color: var(--fg-primary);
      padding: 6px 7px;
      text-align: left;
      border-radius: 2px;
    }
    .quick-row:hover { background: var(--vscode-list-hoverBackground, var(--button-hover)); }
    .quick-row.hidden { display: none; }
    .quick-name {
      min-width: 0;
      font-weight: 600;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .quick-command {
      min-width: 0;
      color: var(--fg-secondary);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      font-family: var(--vscode-editor-font-family, monospace);
    }
    .quick-empty {
      color: var(--fg-secondary);
      padding: 12px 7px;
    }
    .quick-empty.hidden { display: none; }
    .quick-delete {
      display: inline-block;
      justify-self: end;
      padding: 1px 5px;
      font-size: 12px;
      line-height: 1;
      color: var(--fg-secondary);
      border-radius: 2px;
      cursor: pointer;
      vertical-align: middle;
    }
    .quick-delete:hover {
      color: var(--danger-fg);
      background: var(--danger-bg);
    }
    .quick-hint {
      color: var(--fg-secondary);
      font-size: 11px;
    }
    .track-panel {
      position: absolute;
      top: 38px;
      left: 8px;
      z-index: 50;
      width: min(560px, calc(100vw - 16px));
      max-height: min(520px, calc(100vh - 56px));
      display: flex;
      flex-direction: column;
      gap: 8px;
      padding: 10px;
      border: 1px solid var(--border-primary);
      background: var(--vscode-dropdown-background, var(--bg-secondary));
      color: var(--fg-primary);
      box-shadow: 0 2px 8px rgba(0, 0, 0, 0.25);
      overflow: auto;
      scrollbar-width: thin;
    }
    .track-panel.hidden { display: none; }
    .track-panel-header {
      display: grid;
      grid-template-columns: minmax(0, 1fr) auto auto;
      align-items: center;
      gap: 6px;
    }
    .track-panel-title {
      min-width: 0;
      color: var(--fg-secondary);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      font-size: 12px;
    }
    .track-status-badge {
      display: inline-block;
      padding: 1px 8px;
      border-radius: 10px;
      font-size: 10px;
      font-weight: 600;
      background: var(--bg-tertiary);
      color: var(--fg-secondary);
    }
    .track-status-badge.active {
      background: var(--accent, var(--vscode-button-background, #0e639c));
      color: var(--vscode-button-foreground, #fff);
    }
    .track-status-badge.warn {
      background: #d4a72c;
      color: #000;
    }
    .track-config, .track-live {
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .track-config.hidden, .track-live.hidden { display: none; }
    .track-config-row {
      display: grid;
      grid-template-columns: 72px minmax(0, 1fr);
      align-items: start;
      gap: 8px;
    }
    .track-config-row label {
      color: var(--fg-secondary);
      font-size: 12px;
      white-space: nowrap;
      padding-top: 6px;
    }
    .track-input {
      min-width: 0;
      border: 1px solid var(--vscode-input-border, var(--border-secondary));
      background: var(--vscode-input-background, var(--bg-primary));
      color: var(--vscode-input-foreground, var(--fg-primary));
      padding: 5px 7px;
      outline: none;
      font: inherit;
      font-size: 12px;
    }
    .track-input-group {
      display: grid;
      grid-template-columns: minmax(0, 1fr) auto;
      align-items: center;
      gap: 8px;
    }
    .track-check {
      display: flex;
      align-items: center;
      gap: 5px;
      font-size: 12px;
      color: var(--fg-secondary);
      cursor: pointer;
      white-space: nowrap;
      padding-top: 5px;
    }
    .track-check input[type="checkbox"] { margin: 0; }
    .track-config-actions {
      display: flex;
      justify-content: flex-end;
      gap: 6px;
    }
    .track-start-btn, .track-stop-btn {
      padding: 4px 12px;
      font-size: 12px;
      font-weight: 600;
    }
    .track-start-btn {
      background: var(--accent, var(--vscode-button-background, #0e639c));
      color: var(--vscode-button-foreground, #fff);
      border-color: var(--accent, var(--vscode-button-background, #0e639c));
    }
    .track-stop-btn {
      background: #a1260d;
      color: #fff;
      border-color: #a1260d;
    }
    .track-live-stats {
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 8px;
    }
    .track-stat {
      display: flex;
      flex-direction: column;
      gap: 4px;
      min-width: 0;
      padding: 8px;
      background: var(--bg-primary);
      border: 1px solid var(--border-primary);
      border-radius: 4px;
    }
    .track-stat-label {
      color: var(--fg-secondary);
      font-size: 11px;
      text-transform: uppercase;
      letter-spacing: 0.04em;
    }
    .track-stat-value {
      min-width: 0;
      font-size: 12px;
      font-weight: 600;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .track-hits {
      display: flex;
      flex-direction: column;
      gap: 2px;
      max-height: 240px;
      overflow: auto;
      border: 1px solid var(--border-primary);
      border-radius: 4px;
      background: var(--bg-primary);
      padding: 4px;
      scrollbar-width: thin;
    }
    .track-hits:empty::before {
      content: 'No matches yet...';
      display: block;
      padding: 8px;
      color: var(--fg-secondary);
      font-size: 12px;
      text-align: center;
    }
    .track-hit {
      display: grid;
      grid-template-columns: auto max-content;
      gap: 8px;
      align-items: baseline;
      align-self: flex-start;
      width: max-content;
      min-width: 100%;
      padding: 4px 6px;
      border-radius: 3px;
      cursor: pointer;
      font-size: 12px;
      color: var(--fg-primary);
    }
    .track-hit:hover {
      background: var(--button-hover, #333333);
    }
    .track-hit-meta {
      color: var(--fg-secondary);
      font-size: 11px;
      white-space: nowrap;
      font-variant-numeric: tabular-nums;
    }
    .track-hit-text {
      white-space: nowrap;
    }
    .track-rail {
      position: absolute;
      top: 4px;
      right: 18px;
      bottom: 8px;
      left: 0;
      z-index: 24;
      pointer-events: none;
      overflow: visible;
    }
    .track-rail.hidden { display: none; }
    .track-bracket {
      position: absolute;
      right: 0;
      width: 100%;
      min-height: 18px;
      border: 0;
      background: transparent;
      padding: 0;
      pointer-events: none;
    }
    .track-bracket::before,
    .track-bracket::after {
      content: '';
      position: absolute;
      left: 0;
      right: 30px;
      border-top: 2px solid var(--vscode-terminal-ansiMagenta, #c586c0);
      opacity: 0.42;
    }
    .track-bracket::before { top: 0; }
    .track-bracket::after { bottom: 0; }
    .track-bracket-line {
      position: absolute;
      top: 0;
      right: 10px;
      bottom: 0;
      width: 22px;
      border: 2px solid var(--vscode-terminal-ansiMagenta, #c586c0);
      border-left: 0;
      border-radius: 0 16px 16px 0;
      filter: drop-shadow(0 0 5px rgba(197, 134, 192, 0.35));
      opacity: 0.9;
    }
    .track-hit-line {
      position: absolute;
      right: 30px;
      left: 0;
      border-top: 2px solid var(--vscode-terminal-ansiMagenta, #c586c0);
      transform: translateY(-50%);
      opacity: 0.68;
    }
    .track-bracket-dot {
      position: absolute;
      right: -2px;
      width: 14px;
      height: 14px;
      padding: 0;
      border: 0;
      outline: none;
      cursor: pointer;
      pointer-events: auto;
      background: transparent;
      transform: translateY(-50%);
    }
    .track-bracket-dot::before {
      content: '';
      display: block;
      width: 14px;
      height: 14px;
      border: 2px solid var(--vscode-terminal-ansiMagenta, #c586c0);
      border-radius: 999px;
      background: var(--bg-secondary);
      box-shadow: 0 0 8px rgba(197, 134, 192, 0.55);
    }
    .track-bracket-dot.active::before,
    .track-bracket-dot:hover::before,
    .track-bracket-dot:focus-visible::before {
      background: var(--vscode-terminal-ansiMagenta, #c586c0);
    }
    .track-bracket-dot:hover,
    .track-bracket-dot:focus-visible,
    .track-bracket-dot:active {
      background: transparent;
      border-color: transparent;
      transform: translateY(-50%);
    }
    .track-bracket.active::before,
    .track-bracket.active::after,
    .track-bracket.active .track-hit-line,
    .track-bracket.active .track-bracket-line {
      opacity: 1;
    }
    #track-toggle.track-active {
      background: var(--accent, var(--vscode-button-background, #0e639c));
      color: var(--vscode-button-foreground, #ffffff);
      border-color: var(--accent, var(--vscode-button-background, #0e639c));
    }
    #track-toggle.track-warn {
      background: #d4a72c;
      color: #000;
      border-color: #d4a72c;
    }
    .find-bar {
      position: absolute;
      top: 42px;
      right: 10px;
      z-index: 60;
      display: grid;
      grid-template-columns: minmax(180px, 280px) auto auto auto auto;
      align-items: center;
      gap: 6px;
      padding: 6px;
      border: 1px solid var(--border-primary);
      background: var(--vscode-editorWidget-background, var(--bg-secondary));
      box-shadow: 0 6px 18px rgba(0, 0, 0, 0.35);
    }
    .find-bar.hidden { display: none; }
    .find-input {
      width: 100%;
      border: 1px solid var(--vscode-input-border, var(--border-secondary));
      background: var(--vscode-input-background, var(--bg-primary));
      color: var(--vscode-input-foreground, var(--fg-primary));
      padding: 4px 6px;
      outline: none;
    }
    .find-status {
      min-width: 42px;
      color: var(--fg-secondary);
      font-size: 12px;
      text-align: center;
    }
    #decode-popup {
      position: absolute;
      z-index: 70;
      display: none;
      min-width: 200px;
      max-width: 380px;
      padding: 8px 10px;
      border: 1px solid var(--border-primary);
      background: var(--vscode-editorWidget-background, var(--bg-secondary));
      color: var(--fg-primary);
      box-shadow: 0 6px 20px rgba(0, 0, 0, 0.4);
      border-radius: 6px;
      font-size: 12px;
      font-family: var(--vscode-editor-font-family, monospace);
      line-height: 1.5;
      pointer-events: auto;
    }
    #decode-popup .decode-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      margin-bottom: 4px;
      padding-bottom: 4px;
      border-bottom: 1px solid var(--border-primary);
    }
    #decode-popup .decode-title {
      font-weight: 600;
      color: var(--fg-secondary);
      font-size: 10px;
      text-transform: uppercase;
      letter-spacing: 0.04em;
    }
    #decode-popup .decode-close {
      border: none;
      background: transparent;
      color: var(--fg-secondary);
      cursor: pointer;
      font-size: 14px;
      line-height: 1;
      padding: 0 2px;
    }
    #decode-popup .decode-close:hover {
      color: var(--fg-primary);
    }
    #decode-popup .decode-row {
      margin: 2px 0;
    }
    #decode-popup .decode-label {
      color: var(--fg-secondary);
      font-size: 10px;
      margin-right: 6px;
    }
    #decode-popup .decode-value {
      color: var(--fg-primary);
    }
  </style>
</head>
<body>
<div class="app-shell">
  <div id="find-bar" class="find-bar hidden">
    <input id="find-input" class="find-input" placeholder="Find" />
    <span id="find-status" class="find-status">0/0</span>
    <button id="find-prev" title="Previous match" class="icon-btn">\u25B2</button>
    <button id="find-next" title="Next match" class="icon-btn">\u25BC</button>
    <button id="find-close" title="Close find" class="icon-btn">\u00D7</button>
  </div>
  <div id="track-panel" class="track-panel hidden">
    <div class="track-panel-header">
      <span class="track-panel-title">Keyword Tracker</span>
      <span id="track-status-badge" class="track-status-badge">Idle</span>
      <button id="track-panel-close" title="Close tracker" class="icon-btn">\u00D7</button>
    </div>
    <div id="track-config" class="track-config">
      <div class="track-config-row">
        <label for="track-keyword">Keyword</label>
        <input id="track-keyword" class="track-input" placeholder="keyword: error, panic... / regex: error|panic" />
      </div>
      <div class="track-config-row">
        <label for="track-window">Options</label>
        <div class="track-input-group">
          <input id="track-window" class="track-input" type="number" value="${trackWindowSize}" min="1" max="500" />
          <label class="track-check">
            <input id="track-regex" type="checkbox" />
            <span>Regex</span>
          </label>
        </div>
      </div>
      <label class="track-check">
        <input id="track-report" type="checkbox" checked />
        <span>Generate Markdown report</span>
      </label>
      <div class="track-config-actions">
        <button id="track-start" class="track-start-btn">Start Tracking</button>
      </div>
    </div>
    <div id="track-live" class="track-live hidden">
      <div class="track-live-stats">
        <div class="track-stat"><span class="track-stat-label">Keyword</span><span id="track-live-keyword" class="track-stat-value">-</span></div>
        <div class="track-stat"><span class="track-stat-label">Hits</span><span id="track-live-hits" class="track-stat-value">0</span></div>
        <div class="track-stat"><span class="track-stat-label">Lines</span><span id="track-live-lines" class="track-stat-value">0</span></div>
      </div>
      <div id="track-hits" class="track-hits"></div>
      <div class="track-config-actions">
        <button id="track-stop" class="track-stop-btn">Stop &amp; Report</button>
      </div>
    </div>
  </div>
  <div id="quick-panel" class="quick-panel${quickPanelOpen ? '' : ' hidden'}"${quickPanelPos ? ` style="left: ${quickPanelPos.left}px; top: ${quickPanelPos.top}px; right: auto;"` : ''}>
    <div class="quick-panel-header">
      <span class="quick-panel-title">Quick Commands</span>
      <span id="quick-file-label" class="quick-file-label">${escapeHtml(quickFileLabel)}</span>
      <button id="add-quick" title="Add quick AT command" class="icon-btn">+</button>
      <button id="reload-quick" title="Reload AT command file" class="icon-btn">\u21BB</button>
      <button id="edit-quick" title="Edit AT command file" class="icon-btn">\u270E</button>
      <button id="close-quick-panel" title="Close AT command list" class="icon-btn">\u00D7</button>
    </div>
    <input id="quick-search" class="quick-search" placeholder="Search commands..." />
    <div class="quick-list" id="quick-list">${commandRows}</div>
    <div id="quick-empty" class="quick-empty${quickCommands.length > 0 ? ' hidden' : ''}">No AT commands. Edit the quick command file to add - name=command entries.</div>
    <div class="quick-hint">Click sends when connected; otherwise fills the AT input.</div>
  </div>
  <div class="terminal-shell">
    <div class="terminal-action-bar">
      <div class="terminal-actions primary">
        <div id="connection-pill" class="connection-main connected" aria-label="Serial connection">
          <span id="connection-status" class="status-chip connected" title="Connected"><span class="status-dot"></span></span>
          <span class="serial-value port-value" title="${escapeHtml(port)}">${escapeHtml(port)}</span>
          <span class="serial-separator" aria-hidden="true"></span>
          <span class="serial-value baud-value" title="${baudrate}">${baudrate}</span>
        </div>
        <button id="clear-terminal" title="Clear terminal buffer (Ctrl/Cmd+L)">Clear</button>
        <button id="at-echo-toggle" title="Show or hide AT command input">AT</button>
        <button id="binary-view-toggle" title="Toggle binary/HEX receive display and HEX send input">HEX</button>
        <button id="track-toggle" title="Track keyword in terminal output" aria-expanded="false">Track</button>
        <button id="decode-toggle" title="Toggle selection-based decoding">Decode</button>
        <button id="clear-markers" title="Clear all range markers" style="display:none">Clear Marks</button>
      </div>
      <div class="terminal-actions secondary">
        <button id="at-list-toggle" title="Quick AT commands" aria-expanded="${quickPanelOpen ? 'true' : 'false'}">Quick</button>
        <select id="workspace-menu" class="compact-select" title="Workspace tools">
          <option value="">Workspace</option>
          <option value="ai">AI Assistant</option>
          <option value="logs">Export Log</option>
          <option value="sms">SMS</option>
          <option value="remote">Remote</option>
          <option value="scan">Scan</option>
          <option value="observe">Observe</option>
        </select>
        <button id="run-script" title="Run a script file against the serial port">Script</button>
        <button id="disconnect" class="primary-action" title="Disconnect or reconnect this serial session">Disconnect</button>
      </div>
      <div id="activity-line" class="activity-line" aria-hidden="true"></div>
    </div>
    <div class="terminal-container">
      <div id="gutter"></div>
      <div id="terminal"></div>
      <div id="track-rail" class="track-rail hidden" aria-label="Keyword match navigation"></div>
      <div id="decode-popup">
        <div class="decode-header">
          <span class="decode-title">Decode</span>
          <button class="decode-close" id="decode-popup-close" title="Close">\u00D7</button>
        </div>
        <div id="decode-results"></div>
      </div>
    </div>
  </div>
  <div id="at-input-bar" class="at-input-bar hidden">
    <input id="at-command-input" class="at-command-input" placeholder="AT command..." />
    <button id="at-send-button" class="at-send-button" title="Send AT command">Send</button>
  </div>
</div>
  <script nonce="${nonce}" src="${xtermJs}"></script>
  <script nonce="${nonce}" src="${fitAddonJs}"></script>
  <script nonce="${nonce}" src="${searchAddonJs}"></script>
  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    const terminalElement = document.getElementById('terminal');

    function reportWebviewError(error, context) {
      const text = (context ? context + ': ' : '') + (error && error.message ? error.message : String(error || 'Unknown error'));
      console.error(text, error);
      const stats = document.getElementById('term-stats');
      if (stats) { stats.textContent = 'Webview error'; }
      const existing = document.getElementById('webview-error');
      const box = existing || document.createElement('div');
      box.id = 'webview-error';
      box.style.cssText = 'margin:12px;padding:8px;border:1px solid #f85149;color:#f85149;background:rgba(248,81,73,0.08);font-family:monospace;white-space:pre-wrap;';
      box.textContent = text;
      if (!existing && terminalElement) {
        terminalElement.appendChild(box);
      }
    }

    window.addEventListener('error', (event) => reportWebviewError(event.error || event.message, 'Webview script error'));
    window.addEventListener('unhandledrejection', (event) => reportWebviewError(event.reason, 'Webview async error'));

    let currentThemeKind = ${themeKind};
    const initialFontFamily = ${JSON.stringify(terminalFont.fontFamily)};
    const initialFontSize = ${terminalFont.fontSize};
    let currentFontFamily = initialFontFamily;
    let currentFontSize = initialFontSize;

    function getTerminalClass() {
      var globalObject = typeof globalThis !== 'undefined' ? globalThis : window;
      var exportsObject = typeof exports !== 'undefined' ? exports : undefined;
      var ctor = window.Terminal || (exportsObject && exportsObject.Terminal) || (window.Xterm && window.Xterm.Terminal) || (globalObject && globalObject.Terminal);
      if (typeof ctor !== 'function') {
        throw new Error('xterm.js did not expose Terminal');
      }
      return ctor;
    }

    let terminal;
    try {
      const TerminalClass = getTerminalClass();
      terminal = new TerminalClass({
        cursorBlink: true,
        convertEol: false,
        fontFamily: currentFontFamily,
        fontSize: currentFontSize,
        lineHeight: 1.15,
        scrollback: ${scrollback},
        theme: buildXtermTheme(currentThemeKind)
      });
    } catch (error) {
      reportWebviewError(error, 'Create terminal failed');
      throw error;
    }
    const xtermExports = typeof exports !== 'undefined' ? exports : undefined;
    const FitAddonClass = (window.FitAddon && window.FitAddon.FitAddon) || window.FitAddon || (xtermExports && xtermExports.FitAddon);
    let fitAddon = undefined;
    if (typeof FitAddonClass === 'function') {
      try {
        fitAddon = new FitAddonClass();
        terminal.loadAddon(fitAddon);
      } catch (error) {
        fitAddon = undefined;
        reportWebviewError(error, 'Fit addon disabled');
      }
    }
    const SearchAddonClass = (window.SearchAddon && window.SearchAddon.SearchAddon) || window.SearchAddon || (xtermExports && xtermExports.SearchAddon);
    let searchAddon = undefined;
    if (typeof SearchAddonClass === 'function') {
      try {
        searchAddon = new SearchAddonClass();
        terminal.loadAddon(searchAddon);
      } catch (error) {
        searchAddon = undefined;
        reportWebviewError(error, 'Search addon disabled');
      }
    }
    try {
      terminal.open(terminalElement);
    } catch (error) {
      reportWebviewError(error, 'Open terminal failed');
      throw error;
    }
    const fitTerminal = () => {
      requestAnimationFrame(() => {
        try {
          if (fitAddon) {
            fitAddon.fit();
          }
          resizeTerminalToVisibleArea();
          updateTerminalStats();
          terminal.focus();
        } catch (error) {
          reportWebviewError(error, 'Resize terminal failed');
        }
      });
    };
    applyTheme(currentThemeKind);
    fitTerminal();
    setTimeout(fitTerminal, 50);
    setTimeout(fitTerminal, 250);
    setTimeout(fitTerminal, 1000);
    try {
      if (typeof ResizeObserver === 'function') {
        new ResizeObserver(fitTerminal).observe(terminalElement);
      } else {
        window.addEventListener('resize', fitTerminal);
      }
    } catch (error) {
      reportWebviewError(error, 'Resize observer disabled');
      window.addEventListener('resize', fitTerminal);
    }
    const serialDecoder = new TextDecoder('utf-8', { fatal: false });
    let customHighlightRules = compileHighlightRules(${JSON.stringify(highlightRules)});
    let customHighlightCarryLength = computeHighlightCarryLength(${JSON.stringify(highlightRules)});
    let errorCodesMap = {};
    let findState = { term: '', matches: [], activeIndex: -1 };
    let findRefreshTimer = undefined;
    let pendingIncomingSerialText = '';
    let pendingIncomingSerialFrame = undefined;
    let receivedSerialLineCount = 0;
    let estimatedFirstLineNumber = 1;
    let pendingSerialText = '';
    let pendingSerialFlush = undefined;
    let pendingSerialForceFlush = undefined;
    let interactiveUntil = 0;
    let scriptRunning = false;
    let scriptTimer = undefined;
    let lastPastedText = '';
    let lastPastedAt = 0;
    let suppressPasteEventUntil = 0;
    let imeSafeModeEnabled = ${imeSafeMode ? 'true' : 'false'};
    let imeSafeBuffer = '';
    let suppressedImeEchoText = '';
    let suppressedImeEchoAt = 0;
    let suppressedLocalEchoText = '';
    let suppressedLocalEchoAt = 0;
    let localEchoColumns = 0;
    let shellLineEditRawMode = false;
    let shellLineEditRawPersistent = false;
    let shellLineEditHighlightPrompt = false;
    let shellLineEditPromptHighlightUntil = 0;
    let shellLineEditRawTimer = undefined;
    let shellLineEditDetectUntil = 0;
    let debugAwaitingRemoteAfterEnter = false;
    let lastPanelExportAt = 0;
    let atEchoModeEnabled = ${atEchoMode ? 'true' : 'false'};
    let binaryViewModeEnabled = ${binaryViewMode ? 'true' : 'false'};
    let debugConsoleModeEnabled = ${debugConsoleMode ? 'true' : 'false'};
    let atCommandHistory = [];
    let atCommandHistoryIndex = -1;
    const atEchoToggle = document.getElementById('at-echo-toggle');
    const binaryViewToggle = document.getElementById('binary-view-toggle');
    const atInputBar = document.getElementById('at-input-bar');
    const atCommandInput = document.getElementById('at-command-input');
    const atSendButton = document.getElementById('at-send-button');
    const connectionPill = document.getElementById('connection-pill');
    const connectionStatus = document.getElementById('connection-status');
    const activityLine = document.getElementById('activity-line');
    let serialActivityTimer = undefined;
    binaryViewToggle.classList.toggle('active', binaryViewModeEnabled);
    binaryViewToggle.setAttribute('aria-pressed', binaryViewModeEnabled ? 'true' : 'false');
    terminal.onData((data) => {
      sendInteractiveInput(data);
    });
    terminalElement.addEventListener('mousedown', function() {
      setTimeout(function() { try { terminal.focus(); } catch (_) {} }, 0);
    });
    terminalElement.addEventListener('click', function() {
      try { terminal.focus(); } catch (_) {}
    });
    if (typeof terminal.attachCustomKeyEventHandler === 'function') {
      terminal.attachCustomKeyEventHandler((event) => {
        return !handleTerminalShortcut(event);
      });
    }
    let panelConnected = true;
    let panelReconnectPending = false;
    const disconnectBtn = document.getElementById('disconnect');
    const runScriptBtn = document.getElementById('run-script');

    function syncRunScriptButton() {
      if (runScriptBtn) {
        runScriptBtn.disabled = !panelConnected || panelReconnectPending || scriptRunning;
      }
    }

    function setPanelConnectionState(connected, options) {
      options = options || {};
      panelConnected = !!connected;
      panelReconnectPending = false;
      localEchoColumns = 0;
      stopShellLineEditRawMode();
      debugAwaitingRemoteAfterEnter = false;
      disconnectBtn.disabled = false;
      disconnectBtn.textContent = panelConnected ? 'Disconnect' : 'Reconnect';
      disconnectBtn.classList.toggle('primary-action', panelConnected);
      if (connectionStatus) {
        connectionStatus.classList.toggle('connected', panelConnected);
        connectionStatus.title = panelConnected ? 'Connected' : 'Disconnected';
      }
      if (connectionPill) {
        connectionPill.classList.toggle('connected', panelConnected);
      }
      if (atCommandInput) {
        atCommandInput.disabled = !panelConnected || panelReconnectPending;
      }
      if (atSendButton) {
        atSendButton.disabled = !panelConnected || panelReconnectPending;
      }
      syncRunScriptButton();
      // Enable/disable track button based on connection state
      var trackBtn = document.getElementById('track-toggle');
      if (trackBtn) {
        trackBtn.disabled = !panelConnected;
        if (!panelConnected && activeTracker) { stopTracker(true); }
      }
    }

    function setPanelReconnectPending(label) {
      panelConnected = false;
      panelReconnectPending = true;
      disconnectBtn.disabled = true;
      disconnectBtn.textContent = label || 'Reconnecting...';
      if (connectionStatus) {
        connectionStatus.classList.remove('connected');
        connectionStatus.title = label || 'Working';
      }
      if (connectionPill) {
        connectionPill.classList.remove('connected');
      }
      if (atCommandInput) {
        atCommandInput.disabled = true;
      }
      if (atSendButton) {
        atSendButton.disabled = true;
      }
      syncRunScriptButton();
    }

    function cancelRunningScript(reason) {
      if (!scriptRunning) { return; }
      if (scriptTimer !== undefined) {
        clearTimeout(scriptTimer);
        scriptTimer = undefined;
      }
      scriptRunning = false;
      syncRunScriptButton();
      if (reason) {
        terminal.writeln('\\r\\n\\x1b[33m--- Script cancelled: ' + reason + ' ---\\x1b[0m');
      }
    }

    function sendInteractiveInput(data, source) {
      if (!data || !panelConnected || panelReconnectPending) {
        return;
      }
      pulseSerialActivity();
      const rawValue = String(data);
      if (source !== 'paste' && rawValue === lastPastedText && Date.now() - lastPastedAt < 350) {
        return;
      }
      const value = normalizeInteractiveInput(rawValue);
      if (!value) {
        return;
      }
      markInteractiveEcho(value, source);
      if (pendingSerialText) {
        flushPendingSerialText(true);
      }
      if (binaryViewModeEnabled) {
        writeBinaryTxPreview(value);
      }
      if (atEchoModeEnabled && !debugConsoleModeEnabled && !isAnsiControlSequence(value)) {
        writeAtLocalEcho(value);
      }
      if (debugConsoleModeEnabled && /[\\r\\n]/.test(value)) {
        debugAwaitingRemoteAfterEnter = true;
        localEchoColumns = 0;
      }
      vscode.postMessage({ type: 'input', data: value });
      try { terminal.focus(); } catch (error) { /* ignore */ }
    }

    function markInteractiveEcho(value, source) {
      const text = String(value || '');
      if (!text || source === 'paste' || text === '\\x03' || text === '\\x15') {
        interactiveUntil = 0;
        return;
      }
      if (isAnsiControlSequence(text) || /[\\x08\\x7f]/.test(text)) {
        shellLineEditDetectUntil = Date.now() + 1500;
        startShellLineEditRawMode(true, false);
        interactiveUntil = Date.now() + 700;
        return;
      }
      if (text === '\\t') {
        shellLineEditPromptHighlightUntil = Date.now() + 1500;
        shellLineEditDetectUntil = Date.now() + 1500;
        startShellLineEditRawMode(false, true);
        interactiveUntil = Date.now() + 700;
        return;
      }
      if (/[\\r\\n]/.test(text)) {
        shellLineEditDetectUntil = 0;
        interactiveUntil = Date.now() + 1200;
        return;
      }
      interactiveUntil = Date.now() + 120;
    }

    function setAtEchoMode(enabled, focusInput) {
      atEchoModeEnabled = !!enabled;
      atEchoToggle.classList.toggle('active', atEchoModeEnabled);
      atEchoToggle.setAttribute('aria-pressed', atEchoModeEnabled ? 'true' : 'false');
      atEchoToggle.textContent = atEchoModeEnabled ? 'AT On' : 'AT';
      atInputBar.classList.toggle('hidden', !atEchoModeEnabled);
      fitTerminal();
      if (atEchoModeEnabled && focusInput) {
        atCommandInput.focus();
      } else if (!atEchoModeEnabled || !focusInput) {
        terminal.focus();
      }
    }

    function setBinaryViewMode(enabled, announce) {
      const next = !!enabled;
      if (binaryViewModeEnabled === next && announce !== true) {
        return;
      }
      flushPendingSerialText(true);
      binaryViewModeEnabled = next;
      binaryViewToggle.classList.toggle('active', binaryViewModeEnabled);
      binaryViewToggle.setAttribute('aria-pressed', binaryViewModeEnabled ? 'true' : 'false');
      if (atCommandInput) {
        atCommandInput.placeholder = binaryViewModeEnabled ? 'HEX bytes, e.g. 41 54 0D 0A...' : 'AT command...';
      }
      if (announce === true) {
        terminal.writeln('\\r\\n\\x1b[36mHEX View ' + (binaryViewModeEnabled ? 'enabled' : 'disabled') + '.\\x1b[0m');
      }
    }

    function writeAtLocalEcho(value) {
      let rendered = '';
      for (const char of Array.from(String(value || ''))) {
        if (char === '\\r' || char === '\\n') {
          localEchoColumns = 0;
          continue;
        }
        if (char === '\\x7f' || char === '\\b') {
          if (localEchoColumns > 0) {
            rendered += '\\b \\b';
            localEchoColumns -= 1;
          }
          continue;
        }
        if (char === '\\x1b') {
          continue;
        }
        if (char >= ' ' || isNonAsciiText(char)) {
          rendered += char;
          localEchoColumns += getDisplayCellWidth(char);
        }
      }
      if (rendered) {
        terminal.write(rendered);
        rememberLocalEcho(extractEchoSuppressText(rendered));
      }
    }

    function rememberLocalEcho(text) {
      text = String(text || '');
      if (!text) { return; }
      suppressedLocalEchoText = (suppressedLocalEchoText + text).slice(-1024);
      suppressedLocalEchoAt = Date.now();
    }

    function clearLocalEchoSuppression() {
      suppressedLocalEchoText = '';
      suppressedLocalEchoAt = 0;
      interactiveUntil = 0;
    }

    function extractEchoSuppressText(text) {
      return String(text || '').replace(/[\\r\\n\\x00-\\x1f\\x7f]/g, '');
    }

    function sanitizeDecodedSerialText(text) {
      return String(text || '').replace(/[\\x00\\ufffd]/g, function(ch) {
        return ch === '\\ufffd' ? '.' : '';
      });
    }

    function isAnsiControlSequence(value) {
      return String(value || '').charAt(0) === '\\x1b';
    }

    function sendAtCommandFromInput() {
      if (!panelConnected || panelReconnectPending) {
        return;
      }
      const command = String(atCommandInput.value || '').trim();
      if (!command) {
        return;
      }
      if (pendingSerialText) {
        flushPendingSerialText();
      }
      clearLocalEchoSuppression();
      if (binaryViewModeEnabled) {
        const hex = command.replace(/\\s+/g, '');
        if (!/^([0-9a-fA-F]{2})+$/.test(hex)) {
          terminal.writeln('\\r\\n\\x1b[31mInvalid HEX input. Use pairs like 41 54 0D 0A.\\x1b[0m');
          return;
        }
        terminal.writeln('\\x1b[2m> HEX ' + command + '\\x1b[0m');
        vscode.postMessage({ type: 'hexInput', hex });
      } else {
        terminal.writeln('\\x1b[2m> ' + command + '\\x1b[0m');
        vscode.postMessage({ type: 'input', data: command + '\\r\\n' });
      }
      if (atCommandHistory.length === 0 || atCommandHistory[atCommandHistory.length - 1] !== command) {
        atCommandHistory.push(command);
      }
      atCommandHistoryIndex = atCommandHistory.length;
      atCommandInput.value = '';
      atCommandInput.focus();
      pulseSerialActivity();
    }

    function pulseSerialActivity() {
      if (!activityLine || !panelConnected) {
        return;
      }
      activityLine.classList.remove('active');
      void activityLine.offsetWidth;
      activityLine.classList.add('active');
      if (serialActivityTimer !== undefined) {
        clearTimeout(serialActivityTimer);
      }
      serialActivityTimer = setTimeout(function() {
        serialActivityTimer = undefined;
      }, 900);
    }

    function normalizeInteractiveInput(value) {
      let output = '';
      for (const char of Array.from(String(value || ''))) {
        if (char === '\\x7f' || char === '\\b') {
          if (imeSafeModeEnabled && imeSafeBuffer) {
            eraseImeSafeChar();
            continue;
          }
          output += char;
          continue;
        }
        if (char === '\\r' || char === '\\n' || char === '\\x03') {
          if (imeSafeModeEnabled && imeSafeBuffer && char !== '\\x03') {
            output += commitImeSafeBuffer();
          } else if (imeSafeModeEnabled && imeSafeBuffer) {
            eraseImeSafeBuffer();
          }
          output += char;
          continue;
        }
        if (char === '\\x15') {
          if (imeSafeModeEnabled && imeSafeBuffer) {
            eraseImeSafeBuffer();
          }
          output += char;
          continue;
        }
        if (char < ' ') {
          if (imeSafeModeEnabled && imeSafeBuffer) {
            output += commitImeSafeBuffer();
          }
          output += char;
          continue;
        }
        if (imeSafeModeEnabled && (imeSafeBuffer || isNonAsciiText(char))) {
          imeSafeBuffer += char;
          terminal.write(char);
          continue;
        }
        output += char;
      }
      return output;
    }

    function setImeSafeMode(enabled) {
      imeSafeModeEnabled = !!enabled;
      if (!imeSafeModeEnabled && imeSafeBuffer) {
        const committed = commitImeSafeBuffer();
        if (committed) {
          sendInteractiveInput(committed, 'ime');
        }
      }
    }

    function isNonAsciiText(text) {
      return /[^\\x00-\\x7f]/.test(String(text || ''));
    }

    function commitImeSafeBuffer() {
      if (!imeSafeBuffer) {
        return '';
      }
      const text = imeSafeBuffer;
      imeSafeBuffer = '';
      suppressedImeEchoText += text;
      suppressedImeEchoAt = Date.now();
      return text;
    }

    function eraseImeSafeBuffer() {
      while (imeSafeBuffer) {
        eraseImeSafeChar();
      }
    }

    function eraseImeSafeChar() {
      const chars = Array.from(imeSafeBuffer);
      const removed = chars.pop();
      imeSafeBuffer = chars.join('');
      if (removed) {
        terminal.write('\\b \\b'.repeat(getDisplayCellWidth(removed)));
      }
    }

    function getDisplayCellWidth(char) {
      const code = String(char || '').codePointAt(0) || 0;
      if (
        code >= 0x1100 && (
          code <= 0x115f
          || code === 0x2329
          || code === 0x232a
          || (code >= 0x2e80 && code <= 0xa4cf && code !== 0x303f)
          || (code >= 0xac00 && code <= 0xd7a3)
          || (code >= 0xf900 && code <= 0xfaff)
          || (code >= 0xfe10 && code <= 0xfe19)
          || (code >= 0xfe30 && code <= 0xfe6f)
          || (code >= 0xff00 && code <= 0xff60)
          || (code >= 0xffe0 && code <= 0xffe6)
        )
      ) {
        return 2;
      }
      return 1;
    }

    function consumeSuppressedImeEcho(text) {
      let remaining = String(text || '');
      if (suppressedImeEchoText && Date.now() - suppressedImeEchoAt > 1500) {
        suppressedImeEchoText = '';
      }
      while (remaining && suppressedImeEchoText) {
        if (suppressedImeEchoText.startsWith(remaining)) {
          suppressedImeEchoText = suppressedImeEchoText.slice(remaining.length);
          return '';
        }
        if (remaining.startsWith(suppressedImeEchoText)) {
          remaining = remaining.slice(suppressedImeEchoText.length);
          suppressedImeEchoText = '';
          continue;
        }
        break;
      }
      return remaining;
    }

    function consumeSuppressedLocalEcho(text) {
      let remaining = String(text || '');
      if (suppressedLocalEchoText && Date.now() - suppressedLocalEchoAt > 1500) {
        suppressedLocalEchoText = '';
      }
      while (remaining && suppressedLocalEchoText) {
        let linePrefix = '';
        const lineMatch = /^([\\r\\n]+)/.exec(remaining);
        if (lineMatch) {
          linePrefix = lineMatch[1];
          remaining = remaining.slice(linePrefix.length);
          if (!remaining) {
            return linePrefix;
          }
        }
        if (suppressedLocalEchoText.startsWith(remaining)) {
          suppressedLocalEchoText = suppressedLocalEchoText.slice(remaining.length);
          return linePrefix;
        }
        if (remaining.startsWith(suppressedLocalEchoText)) {
          remaining = linePrefix + remaining.slice(suppressedLocalEchoText.length);
          suppressedLocalEchoText = '';
          continue;
        }
        if (linePrefix) {
          return linePrefix + remaining;
        }
        break;
      }
      return remaining;
    }

    function sendPastedTextToSerial(text) {
      const value = String(text || '');
      if (!value) {
        return;
      }
      const now = Date.now();
      if (value === lastPastedText && now - lastPastedAt < 350) {
        return;
      }
      lastPastedText = value;
      lastPastedAt = now;
      sendInteractiveInput(value, 'paste');
    }

    function getElementFromEventTarget(target) {
      if (!target) { return undefined; }
      if (target.nodeType === 1) { return target; }
      if (target.parentElement) { return target.parentElement; }
      return undefined;
    }

    function isTerminalTarget(target) {
      const element = getElementFromEventTarget(target);
      return !!(element && (element.closest('#terminal') || element.classList.contains('xterm-helper-textarea')));
    }

    function isUiEditableElement(target) {
      const element = getElementFromEventTarget(target);
      if (!element || isTerminalTarget(element)) {
        return false;
      }
      const tagName = String(element.tagName || '').toUpperCase();
      return tagName === 'INPUT' || tagName === 'TEXTAREA' || tagName === 'SELECT' || element.isContentEditable;
    }

    function stopShortcutEvent(event) {
      if (event.preventDefault) { event.preventDefault(); }
      if (event.stopPropagation) { event.stopPropagation(); }
    }

    async function copyTerminalSelection() {
      const selected = terminal && typeof terminal.getSelection === 'function' ? terminal.getSelection() : '';
      if (!selected) {
        return false;
      }
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          await navigator.clipboard.writeText(selected);
        } else {
          copyTextFallback(selected);
        }
      } catch (error) {
        try {
          copyTextFallback(selected);
        } catch (fallbackError) {
          reportWebviewError(fallbackError || error, 'Copy selection failed');
        }
      }
      return true;
    }

    async function cutTerminalSelection() {
      const selected = terminal && typeof terminal.getSelection === 'function' ? terminal.getSelection() : '';
      if (!selected) {
        return false;
      }
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          await navigator.clipboard.writeText(selected);
        } else {
          copyTextFallback(selected);
        }
      } catch (error) {
        try {
          copyTextFallback(selected);
        } catch (fallbackError) {
          reportWebviewError(fallbackError || error, 'Cut selection failed');
        }
      }
      try {
        if (terminal && typeof terminal.clearSelection === 'function') {
          terminal.clearSelection();
        }
      } catch (clearError) { /* ignore */ }
      return true;
    }

    function copyTextFallback(text) {
      const textarea = document.createElement('textarea');
      textarea.value = String(text || '');
      textarea.setAttribute('readonly', 'readonly');
      textarea.style.position = 'fixed';
      textarea.style.left = '-9999px';
      textarea.style.top = '0';
      document.body.appendChild(textarea);
      textarea.select();
      document.execCommand('copy');
      textarea.remove();
      try { terminal.focus(); } catch (error) { /* ignore */ }
    }

    async function pasteClipboardToSerial() {
      if (!panelConnected || panelReconnectPending) {
        return;
      }
      suppressPasteEventUntil = Date.now() + 350;
      try {
        const text = await navigator.clipboard.readText();
        if (text) {
          sendPastedTextToSerial(text);
        }
      } catch (error) {
        suppressPasteEventUntil = 0;
        reportWebviewError(error, 'Paste clipboard failed');
      }
    }

    function handleTerminalShortcut(event) {
      if (!event || event.defaultPrevented) {
        return false;
      }
      const key = String(event.key || '').toLowerCase();
      const ctrlOrMeta = !!(event.ctrlKey || event.metaKey);
      if (isUiEditableElement(event.target)) {
        return false;
      }
      if (!panelConnected && !panelReconnectPending && key === 'r') {
        stopShortcutEvent(event);
        triggerPanelReconnect();
        return true;
      }
      const shiftInsert = event.shiftKey && !event.ctrlKey && !event.metaKey && key === 'insert';
      if (ctrlOrMeta && key === 'c') {
        stopShortcutEvent(event);
        if (terminal && typeof terminal.hasSelection === 'function' && terminal.hasSelection()) {
          copyTerminalSelection();
        } else {
          sendInteractiveInput('\\x03');
        }
        return true;
      }
      if (ctrlOrMeta && key === 'x') {
        stopShortcutEvent(event);
        if (terminal && typeof terminal.hasSelection === 'function' && terminal.hasSelection()) {
          cutTerminalSelection();
        }
        return true;
      }
      if ((ctrlOrMeta && key === 'v') || shiftInsert) {
        if (navigator.clipboard && navigator.clipboard.readText) {
          stopShortcutEvent(event);
          pasteClipboardToSerial();
          return true;
        }
        return false;
      }
      if (ctrlOrMeta && key === 'l') {
        stopShortcutEvent(event);
        clearTerminalBuffer();
        return true;
      }
      if (ctrlOrMeta && event.shiftKey && key === 'a') {
        stopShortcutEvent(event);
        if (terminal && typeof terminal.hasSelection === 'function' && terminal.hasSelection()) {
          var quickSel = terminal.getSelection();
          vscode.postMessage({ type: 'quickAsk', selection: quickSel });
        } else {
          vscode.postMessage({ type: 'exportLogToAi', content: collectTerminalBufferText() });
        }
        return true;
      }
      return false;
    }

    syncRunScriptButton();

    window.addEventListener('message', (event) => {
      const message = event.data;
      if (message.type === 'serialData') {
        pulseSerialActivity();
        const bytes = Uint8Array.from(atob(message.data), (char) => char.charCodeAt(0));
        if (binaryViewModeEnabled) {
          drainIncomingSerialText();
          flushPendingSerialText(true);
          writeHexDump(bytes);
        } else {
          const decoded = consumeSuppressedLocalEcho(consumeSuppressedImeEcho(sanitizeDecodedSerialText(serialDecoder.decode(bytes, { stream: true }))));
          if (decoded) {
            if (/[\\r\\n]/.test(decoded)) {
              localEchoColumns = 0;
            }
            if (debugAwaitingRemoteAfterEnter && decoded.replace(/[\\r\\n]/g, '').length > 0) {
              debugAwaitingRemoteAfterEnter = false;
            }
            enqueueIncomingSerialText(decoded);
          }
        }
      } else if (message.type === 'status') {
        drainIncomingSerialText();
        flushPendingSerialText();
        const color = message.level === 'error' ? '\\x1b[1;37;41m' : '\\x1b[33m';
        terminal.writeln('\\r\\n' + color + stripEscapeSequences(String(message.text || '')) + '\\x1b[0m');
      } else if (message.type === 'refreshCommands') {
        rebuildQuickList(message.commands || []);
        if (message.quickFile) {
          document.getElementById('quick-file-label').textContent = message.quickFile;
        }
      } else if (message.type === 'themeChange') {
        currentThemeKind = message.themeKind;
        requestAnimationFrame(() => applyTheme(currentThemeKind));
      } else if (message.type === 'fontChange') {
        applyFont(message.fontFamily, message.fontSize);
      } else if (message.type === 'imeSafeMode') {
        setImeSafeMode(message.enabled === true);
      } else if (message.type === 'serialModes') {
        debugConsoleModeEnabled = message.debugConsoleMode === true;
        setAtEchoMode(message.atEchoMode === true, false);
        setBinaryViewMode(message.binaryViewMode === true, false);
      } else if (message.type === 'focusTerminal') {
        setTimeout(function() {
          try { terminal.focus(); } catch (error) { /* ignore */ }
        }, 0);
      } else if (message.type === 'collectLog') {
        requestPanelLogExport();
      } else if (message.type === 'collectLogForAi') {
        vscode.postMessage({ type: 'exportLogToAi', content: collectTerminalBufferText() });
      } else if (message.type === 'highlightRules') {
        customHighlightRules = compileHighlightRules(message.rules || []);
        customHighlightCarryLength = computeHighlightCarryLength(message.rules || []);
      } else if (message.type === 'runScript') {
        runScript(message.lines, message.delay, message.filename);
      } else if (message.type === 'errorCodes') {
        errorCodesMap = message.codes || {};
      } else if (message.type === 'disconnected') {
        cancelRunningScript('Connection closed');
        setPanelConnectionState(false);
        const color = '\\x1b[33m';
        terminal.writeln('\\r\\n' + color + 'Disconnected. Press R or click Reconnect to retry.\\x1b[0m');
      } else if (message.type === 'connected') {
        setPanelConnectionState(true);
        terminal.writeln('\\r\\n\\x1b[32mReconnected to ' + (message.port || 'port') + ' @ ' + (message.baudrate || '') + '.\\x1b[0m');
        setTimeout(function() { try { terminal.focus(); } catch (error) { /* ignore */ } }, 0);
      }
    });
    disconnectBtn.addEventListener('click', () => {
      if (panelReconnectPending) { return; }
      if (panelConnected) {
        cancelRunningScript('Disconnected by user');
        setPanelReconnectPending('Disconnecting...');
        vscode.postMessage({ type: 'disconnect' });
      } else {
        triggerPanelReconnect();
      }
      setTimeout(function() { try { terminal.focus(); } catch (error) { /* ignore */ } }, 0);
    });
    function triggerPanelReconnect() {
      setPanelReconnectPending('Reconnecting...');
      terminal.writeln('\\r\\n\\x1b[36mReconnecting...\\x1b[0m');
      vscode.postMessage({ type: 'reconnect' });
    }

    function positionToolbarPanel(toggleEl, panelEl) {
      if (!toggleEl || !panelEl) { return; }
      var buttonRect = toggleEl.getBoundingClientRect();
      var toolbarEl = document.querySelector('.terminal-action-bar');
      var toolbarRect = toolbarEl ? toolbarEl.getBoundingClientRect() : { bottom: 34 };
      var panelWidth = panelEl.offsetWidth || Math.min(560, window.innerWidth - 16);
      var left = buttonRect.left;
      var maxLeft = Math.max(8, window.innerWidth - panelWidth - 8);
      panelEl.style.top = Math.round(toolbarRect.bottom + 2) + 'px';
      panelEl.style.left = Math.round(Math.min(Math.max(8, left), maxLeft)) + 'px';
    }

    document.addEventListener('keydown', (e) => {
      if (!panelConnected && !panelReconnectPending && String(e.key || '').toLowerCase() === 'r' && document.activeElement.tagName !== 'INPUT') {
        e.preventDefault();
        triggerPanelReconnect();
      }
    }, true);
    // --- Track button & panel ---
    (function() {
      var trackBtn = document.getElementById('track-toggle');
      var trackPanel = document.getElementById('track-panel');
      var trackKeyword = document.getElementById('track-keyword');
      var trackWindow = document.getElementById('track-window');
      var trackRegex = document.getElementById('track-regex');
      var trackReport = document.getElementById('track-report');
      var trackStart = document.getElementById('track-start');
      var trackStop = document.getElementById('track-stop');
      var trackPanelClose = document.getElementById('track-panel-close');
      var trackConfig = document.getElementById('track-config');
      var trackLive = document.getElementById('track-live');
      var trackStatusBadge = document.getElementById('track-status-badge');

      function setTrackPanelOpen(open) {
        trackPanel.classList.toggle('hidden', !open);
        trackBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
        if (open) {
          positionToolbarPanel(trackBtn, trackPanel);
        }
      }

      function openTrackPanel() {
        setTrackPanelOpen(true);
        if (activeTracker) {
          trackConfig.classList.add('hidden');
          trackLive.classList.remove('hidden');
          updateTrackLiveStats();
          trackStatusBadge.textContent = 'Active';
          trackStatusBadge.className = 'track-status-badge active';
        } else {
          trackConfig.classList.remove('hidden');
          trackLive.classList.add('hidden');
          trackStatusBadge.textContent = 'Idle';
          trackStatusBadge.className = 'track-status-badge';
          trackKeyword.focus();
        }
      }

      function closeTrackPanel() {
        setTrackPanelOpen(false);
      }

      function updateTrackLiveStats() {
        if (!activeTracker) { return; }
        var hitsEl = document.getElementById('track-live-hits');
        var linesEl = document.getElementById('track-live-lines');
        var kwEl = document.getElementById('track-live-keyword');
        if (hitsEl) { hitsEl.textContent = activeTracker.events.length; }
        if (linesEl) { linesEl.textContent = activeTracker.lineCount; }
        if (kwEl) { kwEl.textContent = activeTracker.keyword; }
        if (activeTracker._limitWarned) {
          trackStatusBadge.textContent = 'Limit';
          trackStatusBadge.className = 'track-status-badge warn';
        }
      }

      trackBtn.addEventListener('click', function() {
        if (!activeTracker && trackPanel.classList.contains('hidden')) {
          openTrackPanel();
        } else if (!activeTracker) {
          closeTrackPanel();
        } else if (trackPanel.classList.contains('hidden')) {
          openTrackPanel();
        } else {
          closeTrackPanel();
        }
      });

      trackPanelClose.addEventListener('click', closeTrackPanel);
      window.addEventListener('resize', function() {
        if (!trackPanel.classList.contains('hidden')) {
          positionToolbarPanel(trackBtn, trackPanel);
        }
      });
      document.addEventListener('keydown', function(event) {
        if (event.key === 'Escape' && !trackPanel.classList.contains('hidden')) {
          event.preventDefault();
          closeTrackPanel();
        }
      });

      trackStart.addEventListener('click', function() {
        var kw = trackKeyword.value.trim();
        if (!kw) { return; }
        var win = parseInt(trackWindow.value, 10);
        if (!(win > 0 && win <= 500)) { win = 50; }
        var re = trackRegex.checked;
        var genReport = trackReport ? trackReport.checked : true;
        startTracker(kw, win, re, genReport);
        // Switch to live view
        trackConfig.classList.add('hidden');
        trackLive.classList.remove('hidden');
        trackStatusBadge.textContent = 'Active';
        trackStatusBadge.className = 'track-status-badge active';
        updateTrackLiveStats();
        closeTrackPanel();
      });

      trackStop.addEventListener('click', function() {
        stopTracker();
        // Back to config view
        trackConfig.classList.remove('hidden');
        trackLive.classList.add('hidden');
        trackStatusBadge.textContent = 'Idle';
        trackStatusBadge.className = 'track-status-badge';
      });

      trackKeyword.addEventListener('keydown', function(e) {
        if (e.key === 'Enter') { trackStart.click(); }
      });
    })();
    document.getElementById('run-script').addEventListener('click', () => {
      if (!panelConnected || scriptRunning) { return; }
      vscode.postMessage({ type: 'requestRunScript' });
    });
    document.getElementById('clear-terminal').addEventListener('click', clearTerminalBuffer);
    document.getElementById('workspace-menu').addEventListener('change', function() {
      if (this.value) {
        runSelectedWorkspaceTool();
      }
    });

    function runSelectedWorkspaceTool() {
      var menu = document.getElementById('workspace-menu');
      var value = menu ? String(menu.value || '') : '';
      if (!value) { return; }
      if (menu) { menu.value = ''; }
      if (value === 'ai') {
        quickAskCurrentContext();
        return;
      }
      if (value === 'logs') {
        exportTerminalLog();
        return;
      }
      if (value === 'sms') {
        vscode.postMessage({ type: 'runCommand', command: 'probex.smsPduCodec' });
        return;
      }
      if (value === 'remote') {
        vscode.postMessage({ type: 'runCommand', command: 'probex.openRemoteTool' });
        return;
      }
      if (value === 'scan') {
        vscode.postMessage({ type: 'runCommand', command: 'probex.scanLog' });
        return;
      }
      if (value === 'observe') {
        vscode.postMessage({ type: 'requestRunObserve' });
      }
    }

    function quickAskCurrentContext() {
      var content = collectQuickAskContent();
      if (content.trim()) {
        vscode.postMessage({ type: 'quickAsk', selection: content });
      } else {
        vscode.postMessage({ type: 'exportLogToAi', content: collectTerminalBufferText() });
      }
    }
    document.addEventListener('paste', (event) => {
      if (isUiEditableElement(event.target)) {
        return;
      }
      if (Date.now() < suppressPasteEventUntil) {
        event.preventDefault();
        return;
      }
      const text = event.clipboardData ? event.clipboardData.getData('text/plain') : '';
      if (!text) {
        return;
      }
      event.preventDefault();
      sendPastedTextToSerial(text);
    });
    if (terminal.onResize) {
      terminal.onResize(function() {
        updateTerminalStats();
        scheduleTrackRailRender();
      });
    }
    if (terminal.onScroll) {
      terminal.onScroll(function() {
        updateTerminalStats();
        scheduleTrackRailRender();
      });
    }
    updateTerminalStats();
    bindFindEvents();
    bindQuickRowEvents();
    updateQuickEmptyState();

    function applyTheme(kind) {
      currentThemeKind = kind;
      terminal.options.theme = buildXtermTheme(kind);
      fitTerminal();
    }

    function buildXtermTheme(kind) {
      const lightTheme = kind === 2 || kind === 4;
      const fallback = lightTheme
        ? { background: '#ffffff', foreground: '#1f1f1f', cursor: '#1f1f1f', selection: '#add6ff' }
        : { background: '#0c0c0c', foreground: '#cccccc', cursor: '#cccccc', selection: '#264f78' };
      return {
        background: readThemeColor('--vscode-terminal-background', readThemeColor('--vscode-editor-background', fallback.background)),
        foreground: readThemeColor('--vscode-terminal-foreground', readThemeColor('--vscode-editor-foreground', fallback.foreground)),
        cursor: readThemeColor('--vscode-terminalCursor-foreground', fallback.cursor),
        cursorAccent: readThemeColor('--vscode-terminalCursor-background', fallback.background),
        selectionBackground: readThemeColor('--vscode-terminal-selectionBackground', fallback.selection),
        black: readThemeColor('--vscode-terminal-ansiBlack', lightTheme ? '#000000' : '#000000'),
        red: readThemeColor('--vscode-terminal-ansiRed', lightTheme ? '#cd3131' : '#f14c4c'),
        green: readThemeColor('--vscode-terminal-ansiGreen', lightTheme ? '#00bc00' : '#23d18b'),
        yellow: readThemeColor('--vscode-terminal-ansiYellow', lightTheme ? '#949800' : '#f5f543'),
        blue: readThemeColor('--vscode-terminal-ansiBlue', lightTheme ? '#0451a5' : '#3b8eea'),
        magenta: readThemeColor('--vscode-terminal-ansiMagenta', lightTheme ? '#bc05bc' : '#d670d6'),
        cyan: readThemeColor('--vscode-terminal-ansiCyan', lightTheme ? '#0598bc' : '#29b8db'),
        white: readThemeColor('--vscode-terminal-ansiWhite', lightTheme ? '#555555' : '#e5e5e5'),
        brightBlack: readThemeColor('--vscode-terminal-ansiBrightBlack', lightTheme ? '#666666' : '#666666'),
        brightRed: readThemeColor('--vscode-terminal-ansiBrightRed', lightTheme ? '#cd3131' : '#f14c4c'),
        brightGreen: readThemeColor('--vscode-terminal-ansiBrightGreen', lightTheme ? '#14ce14' : '#23d18b'),
        brightYellow: readThemeColor('--vscode-terminal-ansiBrightYellow', lightTheme ? '#b5ba00' : '#f5f543'),
        brightBlue: readThemeColor('--vscode-terminal-ansiBrightBlue', lightTheme ? '#0451a5' : '#3b8eea'),
        brightMagenta: readThemeColor('--vscode-terminal-ansiBrightMagenta', lightTheme ? '#bc05bc' : '#d670d6'),
        brightCyan: readThemeColor('--vscode-terminal-ansiBrightCyan', lightTheme ? '#0598bc' : '#29b8db'),
        brightWhite: readThemeColor('--vscode-terminal-ansiBrightWhite', lightTheme ? '#a5a5a5' : '#ffffff')
      };
    }

    function readThemeColor(name, fallback) {
      const bodyValue = window.getComputedStyle(document.body).getPropertyValue(name).trim();
      const rootValue = window.getComputedStyle(document.documentElement).getPropertyValue(name).trim();
      const value = bodyValue || rootValue;
      return value || fallback;
    }

    function applyFont(family, size) {
      const nextSize = Number(size);
      currentFontFamily = String(family || initialFontFamily);
      currentFontSize = Number.isFinite(nextSize) && nextSize > 0 ? nextSize : initialFontSize;
      terminal.options.fontFamily = currentFontFamily;
      terminal.options.fontSize = currentFontSize;
      fitTerminal();
    }

    function updateTerminalStats() {
      const stats = document.getElementById('term-stats');
      if (!stats) {
        return;
      }
      const bufferRows = terminal.buffer && terminal.buffer.active ? terminal.buffer.active.length : 0;
      stats.textContent = 'Top L' + getDisplayLineNumber(getFirstVisibleBufferRow()) + ' / Rows ' + terminal.rows + ' / Buffer ' + bufferRows + ' / Lines ' + receivedSerialLineCount + ' / SB ${scrollback} / Font ' + currentFontSize;
    }

    function countSerialLineBreaks(text) {
      var value = String(text || '');
      if (!value) { return 0; }
      var matches = value.match(/\\n/g);
      var count = matches ? matches.length : 0;
      if (count === 0 && value.endsWith('\\r')) {
        count = 1;
      }
      return count;
    }

    function refreshEstimatedLineBase() {
      var buffer = terminal && terminal.buffer ? terminal.buffer.active : undefined;
      var bufferRows = buffer ? buffer.length : 0;
      estimatedFirstLineNumber = Math.max(1, receivedSerialLineCount - bufferRows + 1);
    }

    function getDisplayLineNumber(bufferRow) {
      return Math.max(1, estimatedFirstLineNumber + Math.max(0, Number(bufferRow) || 0));
    }

    function enqueueIncomingSerialText(text) {
      if (!text) {
        return;
      }
      pendingIncomingSerialText += text;
      receivedSerialLineCount += countSerialLineBreaks(text);
      refreshEstimatedLineBase();
      if (pendingIncomingSerialFrame !== undefined) {
        return;
      }
      pendingIncomingSerialFrame = requestAnimationFrame(function() {
        pendingIncomingSerialFrame = undefined;
        drainIncomingSerialText();
      });
    }

    function drainIncomingSerialText() {
      if (!pendingIncomingSerialText) {
        return;
      }
      var text = pendingIncomingSerialText;
      pendingIncomingSerialText = '';
      enqueueSerialText(text);
      scheduleTerminalUiRefresh(false);
    }

    function enqueueSerialText(text) {
      if (!text) {
        return;
      }
      if (shellLineEditRawMode || (Date.now() < shellLineEditDetectUntil && hasLineEditingControls(text))) {
        if (pendingSerialText) {
          flushPendingSerialText(true);
        }
        writeShellLineEditText(text);
        return;
      }
      pendingSerialText += text;
      if (pendingSerialFlush !== undefined) {
        clearTimeout(pendingSerialFlush);
        pendingSerialFlush = undefined;
      }
      if (pendingSerialForceFlush !== undefined) {
        clearTimeout(pendingSerialForceFlush);
        pendingSerialForceFlush = undefined;
      }

      const newlineIndex = getPendingSerialFlushBoundary(false);
      if (newlineIndex >= 0) {
        writeHighlightedSerialText(pendingSerialText.slice(0, newlineIndex + 1));
        pendingSerialText = pendingSerialText.slice(newlineIndex + 1);
      }

      if (pendingSerialText.length > 32768) {
        flushPendingSerialText(true);
        return;
      }
      schedulePendingSerialFlush();
    }

    function getPendingSerialFlushBoundary(allowTrailingCarriageReturn) {
      var newlineIndex = pendingSerialText.lastIndexOf('\\n');
      if (newlineIndex >= 0) {
        return newlineIndex;
      }
      if (allowTrailingCarriageReturn && pendingSerialText.endsWith('\\r')) {
        return pendingSerialText.length - 1;
      }
      return -1;
    }

    function schedulePendingSerialFlush() {
      const shortDelay = Date.now() < interactiveUntil ? 0 : 25;
      const forceDelay = Date.now() < interactiveUntil ? 24 : 180;
      pendingSerialFlush = setTimeout(function() {
        flushPendingSerialText(false);
      }, shortDelay);
      pendingSerialForceFlush = setTimeout(function() {
        flushPendingSerialText(true);
      }, forceDelay);
    }

    function startShellLineEditRawMode(persistent, highlightPrompt) {
      shellLineEditRawMode = true;
      shellLineEditRawPersistent = shellLineEditRawPersistent || !!persistent;
      shellLineEditHighlightPrompt = !shellLineEditRawPersistent
        && (shellLineEditHighlightPrompt || !!highlightPrompt || Date.now() < shellLineEditPromptHighlightUntil);
      if (shellLineEditRawTimer !== undefined) {
        clearTimeout(shellLineEditRawTimer);
        shellLineEditRawTimer = undefined;
      }
      if (!shellLineEditRawPersistent) {
        shellLineEditRawTimer = setTimeout(function() {
          shellLineEditRawTimer = undefined;
          if (!shellLineEditRawPersistent) {
            shellLineEditRawMode = false;
            shellLineEditHighlightPrompt = false;
          }
        }, 450);
      }
    }

    function stopShellLineEditRawMode() {
      shellLineEditRawMode = false;
      shellLineEditRawPersistent = false;
      shellLineEditHighlightPrompt = false;
      shellLineEditPromptHighlightUntil = 0;
      shellLineEditDetectUntil = 0;
      if (shellLineEditRawTimer !== undefined) {
        clearTimeout(shellLineEditRawTimer);
        shellLineEditRawTimer = undefined;
      }
    }

    function writeShellLineEditText(text) {
      const value = String(text || '');
      if (!value) {
        return;
      }
      startShellLineEditRawMode(shellLineEditRawPersistent, shellLineEditHighlightPrompt);
      interactiveUntil = Math.max(interactiveUntil, Date.now() + 700);
      const newlineMatch = /\\r\\n|\\n/.exec(value);
      if (!newlineMatch) {
        terminal.write(formatShellLineEditText(value));
        return;
      }
      const boundary = newlineMatch.index + newlineMatch[0].length;
      terminal.write(formatShellLineEditText(value.slice(0, boundary)));
      stopShellLineEditRawMode();
      const rest = value.slice(boundary);
      if (rest) {
        enqueueSerialText(rest);
      }
    }

    function formatShellLineEditText(text) {
      if (!shellLineEditHighlightPrompt || shellLineEditRawPersistent) {
        return text;
      }
      return highlightShellPromptOnlyForLineEdit(text);
    }

    function highlightShellPromptOnlyForLineEdit(text) {
      return String(text || '').replace(/(^|[\\r\\n])((?:\\x1b(?:\\[[0-?]*[ -/]*[@-~]|[@-Z\\\\-_]))*)([^\\r\\n#]*@[^:\\r\\n]+:[^#\\r\\n]*#\\s*)/g, function(_, prefix, controls, prompt) {
        return prefix + controls + applyCustomHighlights(prompt, identity, '');
      });
    }

    function hasLineEditingControls(text) {
      const value = String(text || '');
      if (/[\\x08\\x09\\x7f]/.test(value)) {
        return true;
      }
      if (/\\r(?!\\n)/.test(value)) {
        return true;
      }
      ansiPattern.lastIndex = 0;
      let match = ansiPattern.exec(value);
      while (match) {
        if (!/^\\x1b\\[[0-9;:]*m$/.test(match[0])) {
          ansiPattern.lastIndex = 0;
          return true;
        }
        match = ansiPattern.exec(value);
      }
      ansiPattern.lastIndex = 0;
      return false;
    }

    function flushPendingSerialText(force) {
      if (pendingSerialFlush !== undefined) {
        clearTimeout(pendingSerialFlush);
        pendingSerialFlush = undefined;
      }
      if (pendingSerialForceFlush !== undefined) {
        clearTimeout(pendingSerialForceFlush);
        pendingSerialForceFlush = undefined;
      }
      if (!pendingSerialText) {
        return;
      }

      if (force !== true) {
        const newlineIndex = getPendingSerialFlushBoundary(Date.now() >= interactiveUntil);
        if (newlineIndex >= 0) {
          writeHighlightedSerialText(pendingSerialText.slice(0, newlineIndex + 1));
          pendingSerialText = pendingSerialText.slice(newlineIndex + 1);
        }
        if (!pendingSerialText) {
          return;
        }
        if (pendingSerialText.length <= customHighlightCarryLength) {
          pendingSerialForceFlush = setTimeout(function() {
            flushPendingSerialText(true);
          }, Date.now() < interactiveUntil ? 24 : 180);
          return;
        }
        const safeLength = pendingSerialText.length - customHighlightCarryLength;
        writeHighlightedSerialText(pendingSerialText.slice(0, safeLength));
        pendingSerialText = pendingSerialText.slice(safeLength);
        pendingSerialForceFlush = setTimeout(function() {
          flushPendingSerialText(true);
        }, Date.now() < interactiveUntil ? 24 : 180);
        return;
      }

      writeHighlightedSerialText(pendingSerialText);
      pendingSerialText = '';
    }

    function formatHexByte(value) {
      return Number(value || 0).toString(16).toUpperCase().padStart(2, '0');
    }

    function printableAscii(value) {
      return value >= 32 && value <= 126 ? String.fromCharCode(value) : '.';
    }

    function formatHexDump(bytes) {
      var lines = [];
      var bytesPerLine = getHexDumpBytesPerLine();
      var hexWidth = bytesPerLine * 3 - 1;
      for (var offset = 0; offset < bytes.length; offset += bytesPerLine) {
        var slice = bytes.slice(offset, offset + bytesPerLine);
        var hex = [];
        var ascii = [];
        for (var i = 0; i < slice.length; i += 1) {
          hex.push(formatHexByte(slice[i]));
          ascii.push(printableAscii(slice[i]));
        }
        lines.push(offset.toString(16).toUpperCase().padStart(6, '0') + '  ' + hex.join(' ').padEnd(hexWidth, ' ') + '  |' + ascii.join('') + '|');
      }
      return lines.join('\\r\\n');
    }

    function getHexDumpBytesPerLine() {
      var cols = terminal && terminal.cols ? terminal.cols : 80;
      var gutterCols = 9;
      var usable = Math.max(24, cols - gutterCols);
      var candidates = [16, 12, 8, 4];
      for (var i = 0; i < candidates.length; i += 1) {
        var n = candidates[i];
        var width = 6 + 2 + (n * 3 - 1) + 2 + 1 + n + 1;
        if (width <= usable) {
          return n;
        }
      }
      return 4;
    }

    function writeHexDump(bytes) {
      if (!bytes || bytes.length === 0) {
        return;
      }
      terminal.write('\\x1b[2m' + formatHexDump(bytes) + '\\x1b[0m\\r\\n');
      updateTerminalStats();
    }

    function encodeUtf8Bytes(value) {
      try {
        return new TextEncoder().encode(String(value || ''));
      } catch (error) {
        var text = String(value || '');
        var bytes = new Uint8Array(text.length);
        for (var i = 0; i < text.length; i += 1) {
          bytes[i] = text.charCodeAt(i) & 0xff;
        }
        return bytes;
      }
    }

    function formatInlineHex(bytes, maxBytes) {
      var limit = Math.min(bytes.length, maxBytes || 64);
      var parts = [];
      for (var i = 0; i < limit; i += 1) {
        parts.push(formatHexByte(bytes[i]));
      }
      if (bytes.length > limit) {
        parts.push('...');
      }
      return parts.join(' ');
    }

    function writeBinaryTxPreview(value) {
      var bytes = encodeUtf8Bytes(value);
      if (!bytes || bytes.length === 0) {
        return;
      }
      var maxBytes = Math.max(4, Math.floor(((terminal && terminal.cols ? terminal.cols : 80) - 8) / 3));
      terminal.write('\\r\\n\\x1b[36mTX ' + formatInlineHex(bytes, maxBytes) + '\\x1b[0m\\r\\n');
      updateTerminalStats();
    }

    // --- WebviewLogTracker: in-browser keyword tracking engine ---
    function parseTrackKeywords(input) {
      var out = [];
      var parts = String(input || '').split(',');
      for (var i = 0; i < parts.length; i++) {
        var kw = parts[i].trim();
        if (kw) { out.push(kw); }
      }
      return out;
    }

    function formatTrackHitTime(iso) {
      if (!iso) { return ''; }
      var d = new Date(iso);
      if (isNaN(d.getTime())) { return ''; }
      var p = function(n) { return (n < 10 ? '0' : '') + n; };
      return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
    }

    function WebviewLogTracker(keywordInput, windowSize, isRegex, generateReportEnabled) {
      this.keyword = String(keywordInput || '');
      this.keywords = parseTrackKeywords(keywordInput);
      this.windowSize = windowSize;
      this.isRegex = !!isRegex;
      this.generateReportEnabled = generateReportEnabled !== false;
      this.events = [];
      this.eventsDiscarded = 0;
      this.lineCount = 0;
      this._limitWarned = false;
      this._maxEvents = 5000;

      // Rolling buffer of the last windowSize lines (the "before" context
      // captured when the next line matches).
      var ringBuffer = [];
      // Matched events still collecting their "after" context lines.
      var pendingEvents = [];
      var regexPattern = null;
      if (this.isRegex) {
        try { regexPattern = new RegExp(this.keyword); } catch (e) { regexPattern = null; }
      }
      this._regex = regexPattern;

      // Feed one processed line into the tracker. Returns the new event when
      // this line matched the keyword(s), otherwise null. Called for every line
      // so the before-context buffer, line counter, and pending after-context
      // stay in sync.
      this.feedLine = function(text, matchedKeywords, marker) {
        this.lineCount++;
        var line = { n: this.lineCount, text: text };
        var matched = !!(matchedKeywords && matchedKeywords.length > 0);

        // Deliver this line as after-context to matches still pending.
        for (var i = 0; i < pendingEvents.length; i++) {
          pendingEvents[i].event.contextLines.push({ n: line.n, text: line.text });
          pendingEvents[i].remaining--;
        }
        // Drop pending matches that have collected their full after-context.
        if (pendingEvents.length > 0) {
          var stillPending = [];
          for (var j = 0; j < pendingEvents.length; j++) {
            if (pendingEvents[j].remaining > 0) {
              stillPending.push(pendingEvents[j]);
            }
          }
          pendingEvents = stillPending;
        }

        var event = null;
        if (matched) {
          // Before-context = the last windowSize lines, then the match line.
          var ctx = [];
          for (var k = 0; k < ringBuffer.length; k++) {
            ctx.push({ n: ringBuffer[k].n, text: ringBuffer[k].text });
          }
          ctx.push({ n: line.n, text: line.text });
          event = {
            matchLineNumber: this.lineCount,
            timestamp: new Date().toISOString(),
            matchLine: text,
            matchedKeywords: matchedKeywords || [],
            contextLines: ctx,
            marker: marker || null,
          };
          if (this.events.length >= this._maxEvents) {
            var removed = this.events.shift();
            if (removed && removed.marker) {
              try { removed.marker.dispose(); } catch (e) { /* ignore */ }
            }
            this.eventsDiscarded++;
            if (!this._limitWarned) { this._limitWarned = true; }
          }
          this.events.push(event);
          if (this.windowSize > 0) {
            pendingEvents.push({ event: event, remaining: this.windowSize });
          }
        }

        // This line becomes part of the before-context for future matches.
        ringBuffer.push(line);
        if (ringBuffer.length > this.windowSize) {
          ringBuffer.shift();
        }

        return event;
      };

      this.matchKeywords = function(text) {
        if (this._regex) {
          return this._regex.test(text) ? [this.keyword] : [];
        }
        if (this.isRegex) {
          // Invalid regex: fall back to case-sensitive substring on the raw input.
          return text.indexOf(this.keyword) !== -1 ? [this.keyword] : [];
        }
        var lower = text.toLowerCase();
        var matched = [];
        for (var i = 0; i < this.keywords.length; i++) {
          if (lower.indexOf(this.keywords[i].toLowerCase()) !== -1) {
            matched.push(this.keywords[i]);
          }
        }
        return matched;
      };

      this.disposeMarkers = function() {
        for (var i = 0; i < this.events.length; i++) {
          if (this.events[i].marker) {
            try { this.events[i].marker.dispose(); } catch (e) { /* ignore */ }
          }
        }
      };

      this.generateReport = function() {
        var bt = String.fromCharCode(96);
        var report = [];
        report.push('# Serial Log Tracking Report');
        report.push('');
        report.push('## Session Metadata');
        report.push('');
        report.push('- **Keyword**: ' + bt + this.keyword + bt + (this.isRegex ? ' (regex)' : ''));
        report.push('- **Window size**: +/-' + this.windowSize + ' lines');
        report.push('- **Port**: Editor Panel webview session');
        report.push('- **Total lines processed**: ' + this.lineCount);
        report.push('');
        if (this.eventsDiscarded > 0) {
          report.push('> **Warning**: Event limit exceeded. ' + this.events.length + ' events captured, ' + this.eventsDiscarded + ' events discarded.');
          report.push('');
        }
        report.push('## Statistics');
        report.push('');
        report.push('- **Total hits**: ' + this.events.length);
        if (this.events.length > 0) {
          var firstTs = this.events[0].timestamp || '';
          var lastTs = this.events[this.events.length - 1].timestamp || '';
          report.push('- **First hit**: line ' + this.events[0].matchLineNumber + ' @ ' + firstTs);
          report.push('- **Last hit**: line ' + this.events[this.events.length - 1].matchLineNumber + ' @ ' + lastTs);
        } else {
          report.push('- No keyword matches found during this session.');
        }
        report.push('');
        if (this.events.length > 0) {
          report.push('## Match Timeline');
          report.push('');
          report.push('| # | Line | Timestamp | Match Preview |');
          report.push('|---|------|-----------|---------------|');
          for (var i = 0; i < this.events.length; i++) {
            var ev = this.events[i];
            var preview = ev.matchLine.trim().substring(0, 80);
            if (ev.matchLine.trim().length > 80) { preview += '...'; }
            preview = preview.replace(/\\|/g, '\\\\|').replace(new RegExp(bt, 'g'), '\\\\' + bt);
            report.push('| ' + (i + 1) + ' | ' + ev.matchLineNumber + ' | ' + (ev.timestamp || '') + ' | ' + bt + preview + bt + ' |');
          }
          report.push('');
          report.push('## Context Windows');
          report.push('');
          for (var j = 0; j < this.events.length; j++) {
            var event = this.events[j];
            report.push('### Match #' + (j + 1) + ' \\u2014 Line ' + event.matchLineNumber + ' @ ' + (event.timestamp || ''));
            report.push('');
            report.push(bt + bt + bt + 'text');
            for (var k = 0; k < event.contextLines.length; k++) {
              var ctx = event.contextLines[k];
              if (ctx.n === event.matchLineNumber) {
                report.push('>>> L' + ctx.n + ': ' + ctx.text);
              } else {
                report.push('    L' + ctx.n + ': ' + ctx.text);
              }
            }
            report.push(bt + bt + bt);
            report.push('');
          }
        } else {
          report.push('## Result');
          report.push('');
          report.push('No keyword matches found during this session.');
          report.push('');
        }
        return report.join('\\n');
      };
    }

    var activeTracker = null;

    function startTracker(keywordInput, windowSize, isRegex, generateReportEnabled) {
      stopTracker(true);
      clearTrackHits();
      activeTrackRailEvent = null;
      activeTracker = new WebviewLogTracker(keywordInput, windowSize, isRegex, generateReportEnabled);
      var btn = document.getElementById('track-toggle');
      if (btn) { btn.textContent = 'Track'; btn.classList.add('track-active'); }
      updateTrackingStats();
      renderTrackRail();
    }

    function stopTracker(silent) {
      if (!activeTracker) { return; }
      var tracker = activeTracker;
      var reportMd = (silent || !tracker.generateReportEnabled) ? null : tracker.generateReport();
      tracker.disposeMarkers();
      activeTracker = null;
      activeTrackRailEvent = null;
      var btn = document.getElementById('track-toggle');
      if (btn) { btn.textContent = 'Track'; btn.classList.remove('track-active'); btn.classList.remove('track-warn'); }
      var trackConfig = document.getElementById('track-config');
      var trackLive = document.getElementById('track-live');
      var trackStatusBadge = document.getElementById('track-status-badge');
      if (trackConfig) { trackConfig.classList.remove('hidden'); }
      if (trackLive) { trackLive.classList.add('hidden'); }
      if (trackStatusBadge) {
        trackStatusBadge.textContent = 'Idle';
        trackStatusBadge.className = 'track-status-badge';
      }
      restoreTerminalStats();
      clearTrackHits();
      renderTrackRail();
      if (reportMd) {
        vscode.postMessage({ type: 'trackReport', content: reportMd });
      }
    }

    var savedTerminalStats = '';

    function updateTrackingStats() {
      if (!activeTracker) { return; }
      var stats = document.getElementById('term-stats');
      if (!stats) { return; }
      if (!savedTerminalStats) { savedTerminalStats = stats.textContent || ''; }
      var hits = activeTracker.events.length;
      var display = "Tracking '" + activeTracker.keyword + "' \u2014 " + (hits > 0 ? 'Hits: ' + hits : 'waiting...');
      if (activeTracker._limitWarned) { display += ' (limit)'; }
      stats.textContent = display;
      var btn = document.getElementById('track-toggle');
      if (btn && activeTracker._limitWarned) {
        btn.classList.add('track-warn');
      }
    }

    function restoreTerminalStats() {
      var stats = document.getElementById('term-stats');
      if (stats && savedTerminalStats) {
        stats.textContent = savedTerminalStats;
      } else if (stats) {
        updateTerminalStats();
      }
      savedTerminalStats = '';
    }

    function clearTrackHits() {
      var hitsEl = document.getElementById('track-hits');
      if (hitsEl) { hitsEl.textContent = ''; }
      var railEl = document.getElementById('track-rail');
      if (railEl) {
        railEl.textContent = '';
        railEl.classList.add('hidden');
      }
    }

    var activeTrackRailEvent = null;
    var trackRailRenderPending = false;

    function scheduleTrackRailRender() {
      if (trackRailRenderPending) { return; }
      trackRailRenderPending = true;
      requestAnimationFrame(function() {
        trackRailRenderPending = false;
        renderTrackRail();
      });
    }

    function getTrackRailMetrics(railEl) {
      var buffer = terminal.buffer.active;
      var viewportY = typeof buffer.viewportY === 'number' ? buffer.viewportY : 0;
      var rowHeight = railEl.clientHeight / Math.max(1, terminal.rows || 1);
      var railRect = railEl.getBoundingClientRect();
      var textLeft = 0;
      var cellWidth = 8;
      var rowsEl = terminal.element ? terminal.element.querySelector('.xterm-rows') : null;
      if (rowsEl) {
        var rowsRect = rowsEl.getBoundingClientRect();
        textLeft = Math.max(0, rowsRect.left - railRect.left);
        if (terminal.cols > 0 && rowsRect.width > 0) {
          cellWidth = rowsRect.width / terminal.cols;
        }
        if (rowsRect.height > 0 && terminal.rows > 0) {
          rowHeight = rowsRect.height / terminal.rows;
        }
      }
      try {
        var dims = terminal._core && terminal._core._renderService && terminal._core._renderService.dimensions;
        if (dims && dims.css && dims.css.cell && dims.css.cell.width > 0) {
          cellWidth = dims.css.cell.width;
        }
      } catch (e) { /* ignore */ }
      return {
        viewportY: viewportY,
        viewportEnd: viewportY + Math.max(1, terminal.rows || 1) - 1,
        rowHeight: Math.max(1, rowHeight),
        railHeight: Math.max(1, railEl.clientHeight),
        railWidth: Math.max(1, railEl.clientWidth),
        textLeft: textLeft,
        cellWidth: Math.max(1, cellWidth)
      };
    }

    function rowToTrackRailY(row, metrics) {
      return (row - metrics.viewportY + 0.5) * metrics.rowHeight;
    }

    function getTrackLineEndX(row, metrics) {
      var rightLimit = Math.max(0, metrics.railWidth - 32);
      try {
        var line = terminal.buffer.active.getLine(row);
        if (!line) { return 0; }
        var text = line.translateToString ? line.translateToString(true) : line.translateBufferLineToString(true);
        var cells = 0;
        var chars = Array.from(text || '');
        for (var i = 0; i < chars.length; i++) {
          cells += getDisplayCellWidth(chars[i]);
        }
        var x = metrics.textLeft + Math.min(Math.max(0, terminal.cols || 0), cells) * metrics.cellWidth + 4;
        return Math.max(0, Math.min(rightLimit - 10, x));
      } catch (e) {
        return 0;
      }
    }

    function renderTrackRail() {
      var railEl = document.getElementById('track-rail');
      if (!railEl) { return; }
      railEl.textContent = '';
      if (!activeTracker || activeTracker.events.length === 0) {
        railEl.classList.add('hidden');
        return;
      }
      railEl.classList.remove('hidden');
      var metrics = getTrackRailMetrics(railEl);
      var groups = [];
      var maxRendered = 200;
      var startIndex = Math.max(0, activeTracker.events.length - maxRendered);
      for (var i = startIndex; i < activeTracker.events.length; i++) {
        var event = activeTracker.events[i];
        if (!event || !event.marker || typeof event.marker.line !== 'number' || event.marker.line < 0) {
          continue;
        }
        var matchRow = event.marker.line;
        var windowStart = Math.max(0, matchRow - activeTracker.windowSize);
        var windowEnd = Math.min(terminal.buffer.active.length - 1, matchRow + activeTracker.windowSize);
        if (windowEnd < metrics.viewportY || windowStart > metrics.viewportEnd) {
          continue;
        }
        var last = groups.length > 0 ? groups[groups.length - 1] : null;
        if (last && windowStart <= last.end + 1) {
          last.end = Math.max(last.end, windowEnd);
          last.events.push(event);
          if (event === activeTrackRailEvent) { last.active = true; }
        } else {
          groups.push({
            start: windowStart,
            end: windowEnd,
            events: [event],
            active: event === activeTrackRailEvent
          });
        }
      }
      if (groups.length === 0) {
        railEl.classList.add('hidden');
        return;
      }
      for (var j = 0; j < groups.length; j++) {
        (function(group) {
          var bandStart = Math.max(group.start, metrics.viewportY);
          var bandEnd = Math.min(group.end, metrics.viewportEnd);
          var top = Math.max(0, rowToTrackRailY(bandStart, metrics) - metrics.rowHeight / 2);
          var bottom = Math.min(metrics.railHeight, rowToTrackRailY(bandEnd, metrics) + metrics.rowHeight / 2);
          var firstEvent = group.events[0];
          var lastEvent = group.events[group.events.length - 1];
          var targetEvent = group.active ? activeTrackRailEvent : firstEvent;
          if (!targetEvent || group.events.indexOf(targetEvent) < 0) {
            targetEvent = firstEvent;
          }
          var bracket = document.createElement('div');
          bracket.className = 'track-bracket' + (group.active ? ' active' : '');
          bracket.style.top = top + 'px';
          bracket.style.height = Math.max(18, bottom - top) + 'px';
          var keywords = {};
          for (var k = 0; k < group.events.length; k++) {
            var matched = group.events[k].matchedKeywords && group.events[k].matchedKeywords.length ? group.events[k].matchedKeywords : [activeTracker.keyword];
            for (var m = 0; m < matched.length; m++) { keywords[matched[m]] = true; }
          }
          var keywordText = Object.keys(keywords).join(', ') || activeTracker.keyword;
          bracket.title = 'Jump to ' + keywordText + ' lines ' + (group.start + 1) + '-' + (group.end + 1) + ' (' + group.events.length + ' hit' + (group.events.length === 1 ? '' : 's') + ', +/-' + activeTracker.windowSize + ' context)';
          bracket.setAttribute('aria-label', bracket.title);
          var line = document.createElement('span');
          line.className = 'track-bracket-line';
          bracket.appendChild(line);
          for (var n = 0; n < group.events.length; n++) {
            var hitLine = document.createElement('span');
            hitLine.className = 'track-hit-line';
            hitLine.style.top = Math.max(0, Math.min(bottom - top, rowToTrackRailY(group.events[n].marker.line, metrics) - top)) + 'px';
            hitLine.style.left = getTrackLineEndX(group.events[n].marker.line, metrics) + 'px';
            bracket.appendChild(hitLine);
          }
          var dot = document.createElement('button');
          dot.type = 'button';
          dot.className = 'track-bracket-dot' + (group.active ? ' active' : '');
          dot.style.top = Math.max(0, Math.min(bottom - top, rowToTrackRailY(targetEvent.marker.line, metrics) - top)) + 'px';
          dot.title = bracket.title;
          dot.setAttribute('aria-label', bracket.title);
          dot.addEventListener('click', function(e) {
            e.preventDefault();
            e.stopPropagation();
            activeTrackRailEvent = targetEvent;
            jumpToTrackEvent(targetEvent);
            scheduleTrackRailRender();
          });
          bracket.appendChild(dot);
          railEl.appendChild(bracket);
        })(groups[j]);
      }
    }

    function appendTrackHit(event) {
      var hitsEl = document.getElementById('track-hits');
      if (!hitsEl || !event) { return; }
      var maxRendered = 500;
      var row = document.createElement('div');
      row.className = 'track-hit';
      row.title = event.matchLine;
      var meta = document.createElement('span');
      meta.className = 'track-hit-meta';
      meta.textContent = 'L' + event.matchLineNumber + ' · ' + formatTrackHitTime(event.timestamp);
      var text = document.createElement('span');
      text.className = 'track-hit-text';
      var kwPrefix = (event.matchedKeywords && event.matchedKeywords.length > 0) ? event.matchedKeywords.join(',') + ': ' : '';
      text.textContent = kwPrefix + event.matchLine;
      row.appendChild(meta);
      row.appendChild(text);
      row.addEventListener('click', function() { jumpToTrackEvent(event); });
      while (hitsEl.children.length >= maxRendered) {
        hitsEl.removeChild(hitsEl.firstChild);
      }
      hitsEl.appendChild(row);
      hitsEl.scrollTop = hitsEl.scrollHeight;
    }

    function jumpToTrackEvent(event) {
      if (!event || !event.marker) { return; }
      activeTrackRailEvent = event;
      var line = event.marker.line;
      if (typeof line !== 'number' || line < 0) {
        terminal.writeln('\\r\\n\\x1b[2m[track] That line has scrolled out of the buffer.\\x1b[0m');
        return;
      }
      scrollToBufferRow(line);
      try {
        var buffer = terminal.buffer.active;
        var lineObj = buffer.getLine(line);
        if (lineObj) {
          var text = lineObj.translateToString ? lineObj.translateToString(true) : lineObj.translateBufferLineToString(true);
          terminal.select(0, line, Math.min(text.length, terminal.cols));
        }
      } catch (e) { /* ignore */ }
      terminal.focus();
      scheduleTrackRailRender();
    }

    function writeHighlightedSerialText(text) {
      if (!text) {
        return;
      }
      if (text.length > 24000 && !activeTracker) {
        terminal.write(text);
        return;
      }
      if (text.length > 12000 && !activeTracker) {
        writeHighlightedSerialTextInChunks(text);
        return;
      }
      if (!activeTracker) {
        terminal.write(highlightSerialText(text));
        return;
      }
      trackWriteQueue = trackWriteQueue.then(function() {
        return writeTrackedSerialText(text, activeTracker);
      }, function() {
        return writeTrackedSerialText(text, activeTracker);
      });
    }

    function writeHighlightedSerialTextInChunks(text) {
      const value = String(text || '');
      const chunkSize = 6000;
      let offset = 0;
      function next() {
        if (offset >= value.length) {
          return;
        }
        let end = Math.min(value.length, offset + chunkSize);
        const newline = value.lastIndexOf('\\n', end);
        if (newline > offset + 512) {
          end = newline + 1;
        }
        const chunk = value.slice(offset, end);
        offset = end;
        terminal.write(highlightSerialText(chunk), function() {
          if (offset < value.length) {
            setTimeout(next, 0);
          }
        });
      }
      next();
    }

    var trackWriteQueue = Promise.resolve();

    function terminalWriteAsync(data) {
      return new Promise(function(resolve) {
        terminal.write(data, resolve);
      });
    }

    function writeTrackedSerialText(text, tracker) {
      var parts = text.split(/(\\r\\n|\\n)/);
      var index = 0;
      function next() {
        if (index >= parts.length) {
          return Promise.resolve();
        }
        var i = index++;
        var seg = parts[i];
        if (!seg) { return next(); }
        if (/^\\r\\n$|^\\n$/.test(seg)) {
          return terminalWriteAsync(seg).then(next);
        }
        if (!tracker || tracker !== activeTracker) {
          return terminalWriteAsync(highlightSerialTextFragment(seg)).then(next);
        }
        var matchedKeywords = tracker.matchKeywords(seg);
        var marker = null;
        if (matchedKeywords.length > 0) {
          try { marker = terminal.registerMarker(0); } catch (e) { marker = null; }
        }
        return terminalWriteAsync(highlightSerialTextFragment(seg)).then(function() {
          if (!tracker || tracker !== activeTracker) { return; }
          var event = tracker.feedLine(seg, matchedKeywords, marker);
          if (event) {
            activeTrackRailEvent = event;
            appendTrackHit(event);
            updateTrackingStats();
            scheduleTrackRailRender();
          }
        }).then(next);
      }
      return next();
    }

    function bindFindEvents() {
      const findBar = document.getElementById('find-bar');
      const findInput = document.getElementById('find-input');
      const findPrev = document.getElementById('find-prev');
      const findNext = document.getElementById('find-next');
      const findClose = document.getElementById('find-close');
      document.addEventListener('keydown', (event) => {
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') {
          event.preventDefault();
          openFindBar();
          return;
        }
        if (event.key === 'Escape' && !findBar.classList.contains('hidden')) {
          event.preventDefault();
          closeFindBar();
        }
      }, true);
      findInput.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') {
          event.preventDefault();
          runFind(event.shiftKey ? 'previous' : 'next');
        } else if (event.key === 'Escape') {
          event.preventDefault();
          closeFindBar();
        }
      });
      findInput.addEventListener('input', () => runFind('next', true));
      findPrev.addEventListener('click', () => runFind('previous'));
      findNext.addEventListener('click', () => runFind('next'));
      findClose.addEventListener('click', closeFindBar);
    }

    function openFindBar() {
      const findBar = document.getElementById('find-bar');
      const findInput = document.getElementById('find-input');
      findBar.classList.remove('hidden');
      findInput.focus();
      findInput.select();
      runFind('next', true);
    }

    function closeFindBar() {
      document.getElementById('find-bar').classList.add('hidden');
      if (searchAddon && searchAddon.clearDecorations) {
        searchAddon.clearDecorations();
      }
      terminal.clearSelection();
      terminal.focus();
    }

    function runFind(direction, incremental) {
      const findInput = document.getElementById('find-input');
      const findStatus = document.getElementById('find-status');
      const term = findInput.value;
      if (!term) {
        findStatus.textContent = '0/0';
        if (searchAddon && searchAddon.clearDecorations) {
          searchAddon.clearDecorations();
        }
        return;
      }
      const options = {
        caseSensitive: false,
        decorations: {
          matchBackground: '#613214',
          matchBorder: '#f5922d',
          matchOverviewRuler: '#f5922d',
          activeMatchBackground: '#9a531c',
          activeMatchBorder: '#ffb75e',
          activeMatchColorOverviewRuler: '#ffb75e'
        },
        incremental: Boolean(incremental)
      };
      if (searchAddon) {
        try {
          direction === 'previous'
            ? searchAddon.findPrevious(term, options)
            : searchAddon.findNext(term, options);
        } catch {
          // The manual buffer search below is the reliable path for this Webview.
        }
      }
      const found = selectFindMatch(term, direction, incremental);
      if (!found) {
        findStatus.textContent = '0/0';
      }
    }

    function selectFindMatch(term, direction, incremental) {
      const findStatus = document.getElementById('find-status');
      const matches = collectFindMatches(term);
      if (matches.length === 0) {
        findState = { term, matches, activeIndex: -1 };
        terminal.clearSelection();
        return false;
      }
      if (findState.term !== term || incremental || findState.activeIndex < 0) {
        findState = { term, matches, activeIndex: direction === 'previous' ? matches.length - 1 : 0 };
      } else {
        findState.matches = matches;
        const delta = direction === 'previous' ? -1 : 1;
        findState.activeIndex = (findState.activeIndex + delta + matches.length) % matches.length;
      }
      const match = findState.matches[findState.activeIndex];
      terminal.select(match.col, match.row, match.length);
      scrollToBufferRow(match.row);
      findStatus.textContent = (findState.activeIndex + 1) + '/' + findState.matches.length;
      return true;
    }

    function collectFindMatches(term) {
      const lowerTerm = term.toLowerCase();
      const matches = [];
      const buffer = terminal.buffer.active;
      for (let row = 0; row < buffer.length; row += 1) {
        const line = buffer.getLine(row);
        if (!line) {
          continue;
        }
        const text = line.translateToString ? line.translateToString(true) : line.translateBufferLineToString(true);
        const haystack = text.toLowerCase();
        let col = haystack.indexOf(lowerTerm);
        while (col >= 0) {
          matches.push({ row, col, length: term.length });
          col = haystack.indexOf(lowerTerm, col + Math.max(1, term.length));
        }
      }
      return matches;
    }

    function scheduleFindRefresh() {
      const findBar = document.getElementById('find-bar');
      if (!findBar || findBar.classList.contains('hidden')) { return; }
      const findInput = document.getElementById('find-input');
      const term = String((findInput && findInput.value) || '');
      if (!term) { return; }
      if (findRefreshTimer !== undefined) { clearTimeout(findRefreshTimer); }
      findRefreshTimer = setTimeout(function() {
        findRefreshTimer = undefined;
        refreshFindCount();
      }, 300);
    }

    function refreshFindCount() {
      const findInput = document.getElementById('find-input');
      const findStatus = document.getElementById('find-status');
      const term = String((findInput && findInput.value) || '');
      if (!term) { return; }
      const matches = collectFindMatches(term);
      if (findState.term !== term) {
        findState = { term, matches, activeIndex: 0 };
      } else {
        findState.matches = matches;
        if (findState.activeIndex >= matches.length) {
          findState.activeIndex = matches.length > 0 ? 0 : -1;
        }
      }
      findStatus.textContent = matches.length > 0 ? (findState.activeIndex + 1) + '/' + matches.length : '0/0';
    }

    function scrollToBufferRow(row) {
      const buffer = terminal.buffer.active;
      const targetViewport = Math.max(0, row - Math.floor(terminal.rows / 2));
      const maxViewport = Math.max(0, buffer.length - terminal.rows);
      terminal.scrollToLine(Math.min(targetViewport, maxViewport));
    }

    function runScript(lines, delay, filename) {
      if (!panelConnected || !lines || lines.length === 0 || scriptRunning) { return; }
      scriptRunning = true;
      syncRunScriptButton();
      terminal.writeln('\\r\\n\\x1b[2m--- Running script: ' + filename + ' ---\\x1b[0m');
      var startTime = Date.now();
      var i = 0;
      function sendNext() {
        if (!panelConnected) {
          cancelRunningScript('Connection closed');
          return;
        }
        if (i >= lines.length) {
          var elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
          terminal.writeln('\\r\\n\\x1b[2m--- Script complete: ' + lines.length + ' lines, ' + elapsed + 's ---\\x1b[0m');
          scriptTimer = undefined;
          scriptRunning = false;
          syncRunScriptButton();
          return;
        }
        var line = lines[i];
        terminal.writeln('\\x1b[2m> ' + line + '\\x1b[0m');
        vscode.postMessage({ type: 'quick', command: line });
        i++;
        scriptTimer = setTimeout(sendNext, delay);
      }
      sendNext();
    }

    function exportTerminalLog() {
      drainIncomingSerialText();
      flushPendingSerialText(true);
      const content = collectTerminalBufferText();
      vscode.postMessage({ type: 'exportLog', content });
    }

    function clearTerminalBuffer() {
      drainIncomingSerialText();
      flushPendingSerialText(true);
      terminal.reset();
      receivedSerialLineCount = 0;
      estimatedFirstLineNumber = 1;
      lastObservedBufferLength = terminal.buffer.active.length;
      clearAllRangeMarkers();
      findState = { term: '', matches: [], activeIndex: -1 };
      updateTerminalStats();
      try { terminal.focus(); } catch (error) { /* ignore */ }
    }

    function collectTerminalBufferText() {
      drainIncomingSerialText();
      flushPendingSerialText(true);
      const buffer = terminal.buffer.active;
      const rows = [];
      for (let index = 0; index < buffer.length; index += 1) {
        const line = buffer.getLine(index);
        if (!line) {
          continue;
        }
        const text = line.translateToString ? line.translateToString(true) : line.translateBufferLineToString(true);
        if (line.isWrapped && rows.length > 0) {
          rows[rows.length - 1] += text;
        } else {
          rows.push(text);
        }
      }
      while (rows.length > 0 && rows[rows.length - 1].trim() === '') {
        rows.pop();
      }
      return rows.join('\\n') + '\\n';
    }

    function requestPanelLogExport() {
      const now = Date.now();
      if (now - lastPanelExportAt < 500) {
        return;
      }
      lastPanelExportAt = now;
      exportTerminalLog();
    }

    atEchoToggle.addEventListener('click', () => {
      setAtEchoMode(!atEchoModeEnabled, true);
    });
    binaryViewToggle.addEventListener('click', () => {
      setBinaryViewMode(!binaryViewModeEnabled, true);
      try { terminal.focus(); } catch (error) { /* ignore */ }
    });
    atSendButton.addEventListener('click', sendAtCommandFromInput);
    atCommandInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        sendAtCommandFromInput();
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        terminal.focus();
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        if (atCommandHistory.length === 0) { return; }
        if (atCommandHistoryIndex === atCommandHistory.length) { atCommandHistoryIndex = atCommandHistory.length - 1; }
        else if (atCommandHistoryIndex > 0) { atCommandHistoryIndex -= 1; }
        atCommandInput.value = atCommandHistory[atCommandHistoryIndex] || '';
        return;
      }
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        if (atCommandHistory.length === 0) { return; }
        if (atCommandHistoryIndex < atCommandHistory.length - 1) {
          atCommandHistoryIndex += 1;
          atCommandInput.value = atCommandHistory[atCommandHistoryIndex] || '';
        } else {
          atCommandHistoryIndex = atCommandHistory.length;
          atCommandInput.value = '';
        }
      }
    });
    setAtEchoMode(atEchoModeEnabled, false);

    document.addEventListener('keydown', function(event) {
      if (handleTerminalShortcut(event)) {
        return;
      }
    }, true);

    // --- Quick command management ---
    let quickPanelOpen = ${quickPanelOpen ? 'true' : 'false'};
    const quickPanel = document.getElementById('quick-panel');
    const atListToggle = document.getElementById('at-list-toggle');
    const quickSearch = document.getElementById('quick-search');

    atListToggle.addEventListener('click', () => {
      setQuickPanelOpen(!quickPanelOpen);
    });
    document.getElementById('close-quick-panel').addEventListener('click', () => setQuickPanelOpen(false));
    document.getElementById('add-quick').addEventListener('click', () => vscode.postMessage({ type: 'requestAddQuick' }));
    document.getElementById('reload-quick').addEventListener('click', () => vscode.postMessage({ type: 'requestReloadQuick' }));
    document.getElementById('edit-quick').addEventListener('click', () => vscode.postMessage({ type: 'requestOpenQuickFile' }));
    quickSearch.addEventListener('input', filterQuickRows);
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && quickPanelOpen) {
        setQuickPanelOpen(false);
      }
    });

    function setQuickPanelOpen(open) {
      quickPanelOpen = open;
      quickPanel.classList.toggle('hidden', !quickPanelOpen);
      atListToggle.setAttribute('aria-expanded', quickPanelOpen ? 'true' : 'false');
      vscode.postMessage({ type: 'quickPanelVisibility', visible: quickPanelOpen });
      if (quickPanelOpen) {
        quickSearch.focus();
        quickSearch.select();
      } else {
        terminal.focus();
      }
    }

    // --- Quick panel dragging (header acts as the drag handle) ---
    (function initQuickPanelDrag() {
      const header = document.querySelector('.quick-panel-header');
      if (!header) { return; }
      let dragging = false;
      let startX = 0;
      let startY = 0;
      let origLeft = 0;
      let origTop = 0;

      header.addEventListener('mousedown', (e) => {
        if (e.button !== 0) { return; }
        if (e.target.closest('button')) { return; }
        e.preventDefault();
        const rect = quickPanel.getBoundingClientRect();
        // Switch from right-anchored (CSS default) to explicit left/top so the
        // panel follows the pointer while dragging.
        quickPanel.style.right = 'auto';
        quickPanel.style.left = rect.left + 'px';
        quickPanel.style.top = rect.top + 'px';
        dragging = true;
        startX = e.clientX;
        startY = e.clientY;
        origLeft = rect.left;
        origTop = rect.top;
      });

      window.addEventListener('mousemove', (e) => {
        if (!dragging) { return; }
        const maxLeft = Math.max(0, window.innerWidth - quickPanel.offsetWidth);
        const maxTop = Math.max(0, window.innerHeight - quickPanel.offsetHeight);
        quickPanel.style.left = Math.min(Math.max(origLeft + (e.clientX - startX), 0), maxLeft) + 'px';
        quickPanel.style.top = Math.min(Math.max(origTop + (e.clientY - startY), 0), maxTop) + 'px';
      });

      window.addEventListener('mouseup', () => {
        if (!dragging) { return; }
        dragging = false;
        const left = parseFloat(quickPanel.style.left);
        const top = parseFloat(quickPanel.style.top);
        if (Number.isFinite(left) && Number.isFinite(top)) {
          vscode.postMessage({ type: 'quickPanelPos', left, top });
        }
      });
    })();

    function bindQuickRowEvents() {
      for (const row of document.querySelectorAll('.quick-row')) {
        row.addEventListener('click', () => {
          const command = row.dataset.command || '';
          if (!command) {
            return;
          }
          atCommandInput.value = command;
          if (panelConnected && !panelReconnectPending) {
            sendAtCommandFromInput();
            setQuickPanelOpen(false);
          } else {
            atCommandInput.focus();
          }
        });
      }
      for (const delBtn of document.querySelectorAll('.quick-delete')) {
        delBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          e.preventDefault();
          vscode.postMessage({
            type: 'requestDeleteQuick',
            name: delBtn.dataset.name || '',
            command: delBtn.dataset.command || ''
          });
        });
      }
    }

    function escapeHtmlJs(s) {
      return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    }

    function rebuildQuickList(commands) {
      const quickList = document.getElementById('quick-list');
      if (!quickList) { return; }
      quickList.innerHTML = commands.map(function(entry) {
        return '<button class="quick-row" data-command="' + escapeHtmlJs(entry.command) + '" data-search="' + escapeHtmlJs((entry.name + ' ' + entry.command + ' ' + entry.group).toLowerCase()) + '" title="' + escapeHtmlJs(entry.group) + '">'
          + '<span class="quick-name">' + escapeHtmlJs(entry.name) + '</span>'
          + '<span class="quick-command">' + escapeHtmlJs(entry.command) + '</span>'
          + '<span class="quick-delete" data-name="' + escapeHtmlJs(entry.name) + '" data-command="' + escapeHtmlJs(entry.command) + '" title="Delete">\\u00D7</span>'
          + '</button>';
      }).join('');
      bindQuickRowEvents();
      filterQuickRows();
      updateQuickEmptyState();
    }

    function filterQuickRows() {
      const query = quickSearch.value.trim().toLowerCase();
      let visibleCount = 0;
      for (const row of document.querySelectorAll('.quick-row')) {
        const visible = !query || (row.dataset.search || '').includes(query);
        row.classList.toggle('hidden', !visible);
        if (visible) {
          visibleCount += 1;
        }
      }
      updateQuickEmptyState(visibleCount);
    }

    function updateQuickEmptyState(visibleCount) {
      const empty = document.getElementById('quick-empty');
      const total = document.querySelectorAll('.quick-row').length;
      const count = visibleCount === undefined ? total : visibleCount;
      empty.classList.toggle('hidden', count > 0);
    }
    window.addEventListener('resize', fitTerminal);
    document.addEventListener('visibilitychange', fitTerminal);

    const attentionWords = new Set([
      'error', 'fail', 'failed', 'failure', 'panic', 'warning', 'warn',
      'critical', 'fatal', 'exception', 'timeout', 'abort', 'aborted',
      'denied', 'unable', 'invalid', 'oom', 'killed', 'dead', 'crash',
      'crashed', 'segfault', 'traceback'
    ]);
    const shellPromptPattern = /^([^\\r\\n#]*@[^:\\r\\n]+:([^#\\r\\n]*)#\\s*)(.*)$/;
    const ansiPattern = /\\x1b(?:\\[[0-?]*[ -/]*[@-~]|\\][^\\x07]*(?:\\x07|\\x1b\\\\)|[PX^_][^\\x1b]*(?:\\x1b\\\\)|[@-Z\\\\-_])/g;

    function resizeTerminalToVisibleArea() {
      const cell = getCellSize();
      if (!cell.width || !cell.height) {
        return;
      }
      const style = window.getComputedStyle(terminalElement);
      const horizontalPadding = parseFloat(style.paddingLeft) + parseFloat(style.paddingRight);
      const verticalPadding = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom);
      const scrollbarWidth = terminal.options.scrollback === 0 ? 0 : 14;
      const cols = Math.max(2, Math.floor((terminalElement.clientWidth - horizontalPadding - scrollbarWidth) / cell.width));
      const rows = Math.max(1, Math.floor((terminalElement.clientHeight - verticalPadding) / cell.height));
      if (Math.abs(terminal.cols - cols) > 1 || Math.abs(terminal.rows - rows) > 1) {
        terminal.resize(cols, rows);
      }
    }

    function getCellSize() {
      const xtermCell = terminal._core && terminal._core._renderService
        ? terminal._core._renderService.dimensions.css.cell
        : undefined;
      if (xtermCell && xtermCell.width > 0 && xtermCell.height > 0) {
        return xtermCell;
      }
      const measure = document.createElement('span');
      measure.textContent = 'W';
      measure.style.position = 'absolute';
      measure.style.visibility = 'hidden';
      measure.style.fontFamily = currentFontFamily;
      measure.style.fontSize = currentFontSize + 'px';
      terminalElement.appendChild(measure);
      const rect = measure.getBoundingClientRect();
      measure.remove();
      return { width: rect.width || 8, height: rect.height || 17 };
    }

    function highlightSerialText(text) {
      return String(text || '').split(/(\\r\\n|\\r|\\n)/).map(function(part) {
        return /^\\r\\n$|^\\r$|^\\n$/.test(part) ? part : highlightSerialTextFragment(part);
      }).join('');
    }

    function highlightSerialTextFragment(text) {
      if (hasTerminalControlChars(text)) {
        return highlightTerminalControlText(text);
      }
      ansiPattern.lastIndex = 0;
      const firstAnsi = ansiPattern.exec(text);
      if (!firstAnsi) {
        return highlightPlainLine(text, '');
      }
      const visibleText = stripAnsiForHighlight(text);
      if (!hasNonSgrAnsi(text) && looksLikeVisibleShellPrompt(visibleText)) {
        return highlightPlainLine(visibleText, '');
      }

      const parts = [];
      let cursor = 0;
      let activeSgr = '';
      let match = firstAnsi;
      while (match) {
        if (match.index > cursor) {
          parts.push(highlightPlainText(text.slice(cursor, match.index), activeSgr));
        }
        parts.push(match[0]);
        activeSgr = updateActiveSgrSequence(activeSgr, match[0]);
        cursor = match.index + match[0].length;
        match = ansiPattern.exec(text);
      }
      if (cursor < text.length) {
        parts.push(highlightPlainText(text.slice(cursor), activeSgr));
      }
      ansiPattern.lastIndex = 0;
      return parts.join('');
    }

    function stripAnsiForHighlight(text) {
      ansiPattern.lastIndex = 0;
      const stripped = String(text || '').replace(ansiPattern, '');
      ansiPattern.lastIndex = 0;
      return stripped;
    }
    function hasTerminalControlChars(text) {
      return /[\\x01-\\x06\\x08\\x0b\\x0c\\x0e-\\x1a\\x1c-\\x1f\\x7f]/.test(String(text || ''));
    }
    function highlightTerminalControlText(text) {
      return String(text || '').split(/([\\x01-\\x06\\x08\\x0b\\x0c\\x0e-\\x1a\\x1c-\\x1f\\x7f]+)/).map(function(part) {
        return hasTerminalControlChars(part) ? part : highlightSerialTextFragment(part);
      }).join('');
    }
    function hasNonSgrAnsi(text) {
      ansiPattern.lastIndex = 0;
      let match = ansiPattern.exec(String(text || ''));
      while (match) {
        if (!/^\\x1b\\[[0-9;:]*m$/.test(match[0])) {
          ansiPattern.lastIndex = 0;
          return true;
        }
        match = ansiPattern.exec(String(text || ''));
      }
      ansiPattern.lastIndex = 0;
      return false;
    }

    function looksLikeVisibleShellPrompt(text) {
      const value = String(text || '');
      return shellPromptPattern.test(value) || hasVisiblePromptHighlight(value);
    }

    function hasVisiblePromptHighlight(text) {
      const value = String(text || '');
      if (!/[^\\r\\n#\\s]+@[^:\\r\\n]+:/.test(value)) {
        return false;
      }
      for (const rule of customHighlightRules) {
        rule.pattern.lastIndex = 0;
        const matched = rule.pattern.test(value);
        rule.pattern.lastIndex = 0;
        if (matched) {
          return true;
        }
      }
      return false;
    }

    function updateActiveSgrSequence(activeSgr, sequence) {
      const match = /^\\x1b\\[([0-9;:]*)m$/.exec(String(sequence || ''));
      if (!match) {
        return activeSgr || '';
      }
      const params = match[1] || '0';
      if (params === '0') {
        return '';
      }
      const next = (activeSgr || '') + sequence;
      return next.length > 512 ? next.slice(-512) : next;
    }

    function highlightPlainText(text, activeSgr) {
      return text.split(/(\\r?\\n)/).map(function(part) {
        return /^\\r?\\n$/.test(part) ? part : highlightPlainLine(part, activeSgr);
      }).join('');
    }

    function highlightPlainLine(line, activeSgr) {
      const prompt = shellPromptPattern.exec(line);
      if (prompt) {
        return applyCustomHighlights(prompt[1], identity, activeSgr) + applyCustomHighlights(prompt[3] || '', highlightDefaultAttentionWords, activeSgr);
      }

      return highlightAttentionWords(line, activeSgr);
    }

    function highlightAttentionWords(line, activeSgr) {
      return applyCustomHighlights(line, highlightDefaultAttentionWords, activeSgr);
    }

    function applyCustomHighlights(line, fallback, activeSgr) {
      if (customHighlightRules.length === 0) {
        return fallback(line, activeSgr);
      }
      return buildCustomHighlightSegments(line, activeSgr).map(function(segment) {
        return segment.colored ? segment.text : fallback(segment.text, activeSgr);
      }).join('');
    }

    function highlightDefaultAttentionWords(line, activeSgr) {
      return line.replace(/\\b[A-Za-z][A-Za-z0-9_.+-]{1,31}\\b/g, function(word) {
        return attentionWords.has(word.toLowerCase()) ? colorizeToken(word, '1;37;41', activeSgr) : word;
      });
    }

    function colorizeToken(token, sgr, activeSgr) {
      return '\\x1b[' + sgr + 'm' + token + '\\x1b[0m' + (activeSgr || '');
    }

    function identity(value) {
      return value;
    }

    function buildCustomHighlightSegments(line, activeSgr) {
      let segments = [{ text: line, colored: false }];
      for (const rule of customHighlightRules) {
        const next = [];
        for (const segment of segments) {
          if (segment.colored || !segment.text) {
            next.push(segment);
            continue;
          }
          let lastIndex = 0;
          let matched = false;
          rule.pattern.lastIndex = 0;
          let match = rule.pattern.exec(segment.text);
          while (match) {
            matched = true;
            if (match.index > lastIndex) {
              next.push({ text: segment.text.slice(lastIndex, match.index), colored: false });
            }
            next.push({ text: colorizeToken(match[0], rule.sgr, activeSgr), colored: true });
            lastIndex = match.index + match[0].length;
            match = rule.pattern.exec(segment.text);
          }
          if (!matched) {
            next.push(segment);
          } else if (lastIndex < segment.text.length) {
            next.push({ text: segment.text.slice(lastIndex), colored: false });
          }
        }
        segments = next;
      }
      return segments;
    }

    function compileHighlightRules(rules) {
      if (!Array.isArray(rules)) {
        return [];
      }
      return rules.map(function(rule) {
        if (!rule || typeof rule.text !== 'string' || !rule.text.trim()) {
          return undefined;
        }
        const text = rule.text.trim();
        const source = rule.wholeWord ? '\\\\b' + escapeRegexText(text) + '\\\\b' : escapeRegexText(text);
        try {
          return {
            pattern: new RegExp(source, rule.caseSensitive ? 'g' : 'gi'),
            sgr: ruleToSgr(rule)
          };
        } catch {
          return undefined;
        }
      }).filter(Boolean).slice(0, 200);
    }

    function computeHighlightCarryLength(rules) {
      if (!Array.isArray(rules) || rules.length === 0) {
        return 128;
      }
      let longest = 0;
      for (const rule of rules) {
        if (!rule || typeof rule.text !== 'string') {
          continue;
        }
        const text = rule.text.trim();
        if (text.length > longest) {
          longest = text.length;
        }
      }
      return Math.min(512, Math.max(128, longest + 16));
    }

    function escapeRegexText(text) {
      const specials = new Set(['\\\\', '^', '$', '.', '*', '+', '?', '(', ')', '[', ']', '{', '}', '|']);
      let escaped = '';
      for (const ch of String(text)) {
        escaped += specials.has(ch) ? '\\\\' + ch : ch;
      }
      return escaped;
    }

    function ruleToSgr(rule) {
      const codes = [];
      if (rule.bold) {
        codes.push('1');
      }
      if (typeof rule.foreground === 'string') {
        const fg = hexToRgb(rule.foreground);
        if (fg) {
          codes.push('38;2;' + fg.r + ';' + fg.g + ';' + fg.b);
        }
      }
      if (typeof rule.background === 'string') {
        const bg = hexToRgb(rule.background);
        if (bg) {
          codes.push('48;2;' + bg.r + ';' + bg.g + ';' + bg.b);
        }
      }
      return codes.length > 0 ? codes.join(';') : '1;33';
    }

    function hexToRgb(value) {
      const match = /^#([0-9a-fA-F]{6})$/.exec(String(value || ''));
      if (!match) {
        return undefined;
      }
      const numberValue = parseInt(match[1], 16);
      return {
        r: (numberValue >> 16) & 255,
        g: (numberValue >> 8) & 255,
        b: numberValue & 255
      };
    }

    function stripEscapeSequences(text) {
      return text.replace(ansiPattern, '');
    }

    // --- Range marker gutter ---
    var markers = [];
    var pendingMarker = null;
    var gutterEl = document.getElementById('gutter');
    var RANGE_COLORS = 7;

    function getXtermCharHeight() {
      try {
        var dims = terminal._core._renderService.dimensions;
        if (dims && dims.css && dims.css.cell && dims.css.cell.height > 0) {
          return dims.css.cell.height;
        }
      } catch (_) {}
      return Math.round((terminal.options.fontSize || 14) * 1.2);
    }

    var GUTTER_ROW_H = getXtermCharHeight();

    function updateGutterRowHeight() {
      GUTTER_ROW_H = getXtermCharHeight();
      if (gutterEl) {
        gutterEl.style.setProperty('--gutter-row-height', GUTTER_ROW_H + 'px');
      }
    }

    function getGutterTopOffset() {
      return parseFloat(getComputedStyle(gutterEl).paddingTop) || 0;
    }

    function getFirstVisibleBufferRow() {
      var buffer = terminal.buffer.active;
      var maxFirst = Math.max(0, buffer.length - terminal.rows);
      if (typeof buffer.viewportY === 'number') {
        var origin = Math.max(0, (buffer.baseY || 0) - maxFirst);
        return Math.max(0, Math.min(maxFirst, buffer.viewportY - origin));
      }
      var viewportEl = terminal.element.querySelector('.xterm-viewport');
      if (viewportEl) {
        return Math.max(0, Math.min(maxFirst, Math.floor(viewportEl.scrollTop / GUTTER_ROW_H)));
      }
      return 0;
    }

    function clearAllRangeMarkers() {
      markers = [];
      pendingMarker = null;
      if (gutterEl) {
        syncGutterScroll();
        renderGutter();
      }
      updateClearMarkersButton();
    }

    function updateClearMarkersButton() {
      var btn = document.getElementById('clear-markers');
      if (btn) {
        btn.style.display = (markers.length > 0 || pendingMarker !== null) ? '' : 'none';
      }
    }

    function findMarkerAtRow(row) {
      for (var i = 0; i < markers.length; i++) {
        var m = markers[i];
        if (m.start === row || m.end === row) { return m; }
      }
      return null;
    }

    function findMarkerContaining(row) {
      for (var i = 0; i < markers.length; i++) {
        var m = markers[i];
        if (m.end !== undefined && row > m.start && row < m.end) { return m; }
      }
      return null;
    }

    function normalizeMarkers() {
      markers = markers
        .filter(function(m) { return m && m.end !== undefined; })
        .sort(function(a, b) { return a.start === b.start ? a.end - b.end : a.start - b.start; });
      for (var i = 0; i < markers.length; i++) {
        markers[i].id = i + 1;
      }
    }

    function rangesOverlap(start, end) {
      for (var i = 0; i < markers.length; i++) {
        var m = markers[i];
        if (m.end === undefined) { continue; }
        if (!(end < m.start || start > m.end)) { return true; }
      }
      return false;
    }

    function nextRangeId() {
      return markers.length + 1;
    }

    gutterEl.addEventListener('click', function(e) {
      var rect = gutterEl.getBoundingClientRect();
      var y = e.clientY - rect.top - getGutterTopOffset();
      var row = getFirstVisibleBufferRow() + Math.floor(y / GUTTER_ROW_H);
      var buffer = terminal.buffer.active;
      if (row < 0 || row >= buffer.length) { return; }

      // Cancel pending marker on second click of same row
      if (pendingMarker !== null && row === pendingMarker.start) {
        pendingMarker = null;
        renderGutter();
        updateClearMarkersButton();
        return;
      }

      var existingMarker = findMarkerAtRow(row);
      if (existingMarker) {
        markers = markers.filter(function(m) { return m !== existingMarker; });
        normalizeMarkers();
        pendingMarker = null;
        renderGutter();
        updateClearMarkersButton();
        return;
      }

      if (findMarkerContaining(row)) {
        return;
      }

      if (pendingMarker === null) {
        pendingMarker = { id: nextRangeId(), start: row };
        renderGutter();
        updateClearMarkersButton();
      } else {
        var start = pendingMarker.start;
        var end = row;
        if (end < start) { var tmp = start; start = end; end = tmp; }
        if (rangesOverlap(start, end)) {
          return;
        }
        markers.push({ id: pendingMarker.id, start: start, end: end });
        normalizeMarkers();
        pendingMarker = null;
        renderGutter();
        updateClearMarkersButton();
      }
    });

    function getRowState(row) {
      if (pendingMarker !== null && row === pendingMarker.start) {
        return { className: 'pending-start', label: 'Pending range start' };
      }
      for (var i = 0; i < markers.length; i++) {
        var m = markers[i];
        if (row === m.start) { return { className: 'range-start r' + ((m.id - 1) % RANGE_COLORS), label: 'Range ' + m.id + ' start' }; }
        if (row === m.end) { return { className: 'range-end r' + ((m.id - 1) % RANGE_COLORS), label: 'Range ' + m.id + ' end' }; }
      }
      for (var i = 0; i < markers.length; i++) {
        var m2 = markers[i];
        if (m2.end !== undefined && row > m2.start && row < m2.end) {
          return { className: 'in-range r' + ((m2.id - 1) % RANGE_COLORS), label: 'Range ' + m2.id };
        }
      }
      return { className: '', label: '' };
    }

    function renderGutter() {
      updateGutterRowHeight();
      var buffer = terminal.buffer.active;
      var totalRows = buffer.length;
      updateGutterWidth(Math.max(totalRows, getDisplayLineNumber(totalRows - 1)));

      if (totalRows === 0) {
        gutterEl.innerHTML = '';
        return;
      }

      var visibleHeight = gutterEl.clientHeight;
      var firstVisible = Math.max(0, getFirstVisibleBufferRow());
      var lastVisible = Math.min(totalRows - 1, firstVisible + Math.ceil(visibleHeight / GUTTER_ROW_H) + 2);

      var html = '';

      for (var row = firstVisible; row <= lastVisible; row++) {
        var state = getRowState(row);
        var cls = state.className;
        var lineNumber = getDisplayLineNumber(row);
        var title = state.label ? ' title="' + state.label + ': line ' + lineNumber + '"' : '';
        html += '<div class="gutter-row' + (cls ? ' ' + cls : '') + '" data-row="' + row + '">'
          + '<span class="gutter-marker"' + title + '></span>'
          + '<span class="gutter-ln">' + lineNumber + '</span>'
          + '</div>';
      }

      gutterEl.innerHTML = html;
    }

    function updateGutterWidth(totalRows) {
      var digits = String(Math.max(1, totalRows || 1)).length;
      var width = Math.min(72, Math.max(34, 7 + digits * 7));
      gutterEl.style.setProperty('--gutter-width', width + 'px');
    }

    function syncGutterScroll() {
      renderGutter();
    }

    function setupGutterScrollSync() {
      var viewportEl = terminal.element.querySelector('.xterm-viewport');
      if (!viewportEl) {
        setTimeout(setupGutterScrollSync, 200);
        return;
      }
      if (terminal.onScroll) {
        terminal.onScroll(function() {
          scheduleTerminalUiRefresh(true);
        });
      }
      if (terminal.onRender) {
        terminal.onRender(function() {
          scheduleTerminalUiRefresh(false);
        });
      }
      viewportEl.addEventListener('scroll', function() {
        scheduleTerminalUiRefresh(true);
      });
      syncGutterScroll();
    }

    var pendingTerminalUiFrame = undefined;
    var pendingTerminalUiNeedsGutter = false;
    function scheduleTerminalUiRefresh(includeGutter) {
      pendingTerminalUiNeedsGutter = pendingTerminalUiNeedsGutter || includeGutter === true;
      if (pendingTerminalUiFrame !== undefined) { return; }
      pendingTerminalUiFrame = requestAnimationFrame(function() {
        pendingTerminalUiFrame = undefined;
        if (pendingTerminalUiNeedsGutter) {
          pendingTerminalUiNeedsGutter = false;
          renderGutter();
          renderTrackRail();
        }
        updateTerminalStats();
      });
    }

    function handleBufferGrowth() {
      var buffer = terminal.buffer.active;
      refreshEstimatedLineBase();
      markers = markers.filter(function(m) {
        return m.start < buffer.length && (m.end === undefined || m.end < buffer.length);
      });
      normalizeMarkers();
      if (pendingMarker && pendingMarker.start >= buffer.length) {
        pendingMarker = null;
      }
      scheduleTerminalUiRefresh(true);
      updateClearMarkersButton();
      scheduleFindRefresh();
    }

    var lastObservedBufferLength = terminal.buffer.active.length;
    var pendingBufferGrowthFrame = undefined;
    function scheduleBufferGrowthCheck() {
      if (pendingBufferGrowthFrame !== undefined) { return; }
      pendingBufferGrowthFrame = requestAnimationFrame(function() {
        pendingBufferGrowthFrame = undefined;
        var nextLength = terminal.buffer.active.length;
        if (nextLength !== lastObservedBufferLength) {
          lastObservedBufferLength = nextLength;
          handleBufferGrowth();
          return;
        }
        scheduleTerminalUiRefresh(false);
      });
    }

    setTimeout(function() {
      setupGutterScrollSync();
      renderGutter();
    }, 100);

    var gutterResizeObserver = new ResizeObserver(function() {
      updateGutterRowHeight();
      renderGutter();
      syncGutterScroll();
    });
    gutterResizeObserver.observe(gutterEl);

    // Hook into terminal data writes for buffer growth
    var origTermWrite = terminal.write.bind(terminal);
    terminal.write = function(data, callback) {
      var result = origTermWrite(data, function() {
        scheduleBufferGrowthCheck();
        if (typeof callback === 'function') {
          callback();
        }
      });
      return result;
    };

    // Clear markers button
    document.getElementById('clear-markers').addEventListener('click', function() {
      clearAllRangeMarkers();
    });

    // Clear markers on disconnect
    document.getElementById('disconnect').addEventListener('click', function() {
      clearAllRangeMarkers();
    });

    // Modified export: range-aware
    exportTerminalLog = function() {
      normalizeMarkers();
      var completed = markers.filter(function(m) { return m.end !== undefined; });
      if (completed.length === 0) {
        // No markers: full export (backward compatible)
        var content = collectTerminalBufferText();
        vscode.postMessage({ type: 'exportLog', content: content });
        return;
      }
      // Range export
      var buffer = terminal.buffer.active;
      var parts = [];
      for (var i = 0; i < completed.length; i++) {
        var r = completed[i];
        var lines = collectBufferLinesRange(buffer, r.start, r.end);
        parts.push('# --- Range ' + (i + 1) + ' (lines ' + getDisplayLineNumber(r.start) + '-' + getDisplayLineNumber(r.end) + ') ---');
        parts.push(lines);
      }
      vscode.postMessage({
        type: 'exportLog',
        content: parts.join('\\n') + '\\n',
        ranges: completed.map(function(r) { return { start: r.start, end: r.end }; })
      });
    };

    function collectMarkedRangeText() {
      drainIncomingSerialText();
      flushPendingSerialText(true);
      normalizeMarkers();
      var completed = markers.filter(function(m) { return m.end !== undefined; });
      if (completed.length === 0) {
        return '';
      }
      var buffer = terminal.buffer.active;
      var parts = [];
      for (var i = 0; i < completed.length; i++) {
        var r = completed[i];
        parts.push('# --- Range ' + (i + 1) + ' (lines ' + getDisplayLineNumber(r.start) + '-' + getDisplayLineNumber(r.end) + ') ---');
        parts.push(collectBufferLinesRange(buffer, r.start, r.end));
      }
      return parts.join('\\n') + '\\n';
    }

    function collectQuickAskContent() {
      var marked = collectMarkedRangeText();
      if (marked.trim()) {
        return marked;
      }
      var selected = terminal && typeof terminal.getSelection === 'function' ? terminal.getSelection() : '';
      if (selected && selected.trim()) {
        return selected;
      }
      return '';
    }

    function collectBufferLinesRange(buffer, startRow, endRow) {
      var rows = [];
      for (var idx = startRow; idx <= endRow; idx += 1) {
        var line = buffer.getLine(idx);
        if (!line) { continue; }
        var text = line.translateToString ? line.translateToString(true) : line.translateBufferLineToString(true);
        if (line.isWrapped && rows.length > 0) {
          rows[rows.length - 1] += text;
        } else {
          rows.push(text);
        }
      }
      return rows.join('\\n');
    }

    // ===== Hover Decoder =====

    let decodeEnabled = false;
    var decodePopup = document.getElementById('decode-popup');
    var decodeResults = document.getElementById('decode-results');
    var decodeCloseBtn = document.getElementById('decode-popup-close');
    var decodeToggleBtn = document.getElementById('decode-toggle');
    var decodeHost = document.querySelector('.terminal-container');
    var lastSelectionText = '';
    var lastSelectionPos = null;
    var lastHoverToken = '';
    var decodePopupMode = '';

    // Utility: format value as zero-padded nibble-grouped binary
    function toBinString(value, bitWidth) {
      var big = BigInt(value);
      var bin = big.toString(2);
      if (bin.length > bitWidth) { bin = bin.slice(bin.length - bitWidth); }
      while (bin.length < bitWidth) { bin = '0' + bin; }
      var parts = [];
      for (var i = 0; i < bin.length; i += 4) {
        parts.push(bin.substring(i, i + 4));
      }
      return parts.join(' ');
    }

    // Auto-select bit width from value magnitude
    function inferBitWidth(value) {
      if (value <= 255) { return 8; }
      if (value <= 65535) { return 16; }
      var bits = BigInt(value).toString(2).length;
      return Math.max(32, Math.ceil(bits / 4) * 4);
    }

    function parseBigIntBase(text, base) {
      var digits = String(text || '').toUpperCase();
      var result = 0n;
      var radix = BigInt(base);
      for (var i = 0; i < digits.length; i++) {
        var code = digits.charCodeAt(i);
        var digit = code >= 48 && code <= 57 ? code - 48 : code - 55;
        if (digit < 0 || digit >= base) { return null; }
        result = result * radix + BigInt(digit);
      }
      return result;
    }

    function formatNumeralInterpretation(label, value) {
      var bw = inferBitWidth(value);
      var lines = [];
      if (label !== 'BIN') {
        lines.push('BIN: ' + toBinString(value, bw));
      }
      if (label !== 'HEX') {
        lines.push('HEX: 0x' + value.toString(16).toUpperCase());
      }
      if (label !== 'DEC') {
        lines.push('DEC: ' + value.toString(10));
      }
      return 'As ' + label + '\\n' + lines.join('\\n');
    }

    function previewValues(values, formatter) {
      var preview = values.slice(0, 64).map(formatter).join(', ');
      if (values.length > 64) { preview += ', ...'; }
      return preview;
    }

    function formatHexList(hexTokens, values) {
      var byteLike = hexTokens.every(function(t) { return t.length <= 2; });
      var hexPreview = hexTokens.slice(0, 64).map(function(t) { return t.padStart(byteLike ? 2 : t.length, '0'); }).join(' ');
      if (hexTokens.length > 64) { hexPreview += ' ...'; }
      var lines = [
        'Count: ' + hexTokens.length,
        'Hex: ' + hexPreview,
        'Dec: ' + previewValues(values, function(v) { return v.toString(10); }),
      ];
      if (byteLike) {
        var ascii = values.slice(0, 64).map(function(v) {
          var code = Number(v);
          return code >= 32 && code <= 126 ? String.fromCharCode(code) : '.';
        }).join('');
        if (values.length > 64) { ascii += '...'; }
        lines.push('ASCII: ' + ascii);
      }
      return { type: byteLike ? 'HEX bytes' : 'HEX list', text: lines.join('\\n') };
    }

    function formatNumeralListInterpretation(label, values) {
      var lines = ['As ' + label];
      if (label !== 'BIN') {
        lines.push('BIN: ' + previewValues(values, function(v) { return toBinString(v, inferBitWidth(v)); }));
      }
      if (label !== 'HEX') {
        lines.push('HEX: ' + previewValues(values, function(v) { return '0x' + v.toString(16).toUpperCase(); }));
      }
      if (label !== 'DEC') {
        lines.push('DEC: ' + previewValues(values, function(v) { return v.toString(10); }));
      }
      return lines.join('\\n');
    }

    // Decoder: Unified numeral converter (bin ↔ hex ↔ dec)
    function numeralDecode(text) {
      var trimmed = text.trim().replace(/\\r?\\n/g, ' ');

      // === Multi-token numeral sequences ===
      var tokens = trimmed.split(/[\\s,;]+/).filter(Boolean);
      if (tokens.length > 1) {
        var allHexPrefixed = tokens.every(function(t) { return /^0[xX][0-9A-Fa-f]+$/.test(t); });
        var allBinPrefixed = tokens.every(function(t) { return /^0[bB][01]+$/.test(t); });
        var allRawBinary = tokens.every(function(t) { return /^[01]{4,}$/.test(t); });
        var allDecimal = tokens.every(function(t) { return /^\\d+$/.test(t); });
        var allBareHexWithLetters = tokens.every(function(t) { return /^[0-9A-Fa-f]+$/.test(t); })
          && tokens.some(function(t) { return /[A-Fa-f]/.test(t); });
        var allByteLikeBareHex = tokens.every(function(t) { return /^[0-9A-Fa-f]{1,2}$/.test(t); });

        if (allBinPrefixed) {
          var binPrefixedValues = tokens.map(function(t) { return parseBigIntBase(t.substring(2), 2); });
          if (binPrefixedValues.some(function(v) { return v === null; })) { return null; }
          return { type: 'BIN list', text: formatNumeralListInterpretation('BIN', binPrefixedValues) };
        }

        if (allRawBinary) {
          var asBinValues = tokens.map(function(t) { return parseBigIntBase(t, 2); });
          var asDecValues = tokens.map(function(t) { return parseBigIntBase(t, 10); });
          if (asBinValues.some(function(v) { return v === null; }) || asDecValues.some(function(v) { return v === null; })) { return null; }
          return {
            type: 'Number list',
            text: [
              'Count: ' + tokens.length,
              formatNumeralListInterpretation('BIN', asBinValues),
              formatNumeralListInterpretation('DEC', asDecValues),
            ].join('\\n\\n'),
          };
        }

        if (allHexPrefixed || allBareHexWithLetters || allByteLikeBareHex) {
          var hexTokens = tokens.map(function(t) { return t.replace(/^0[xX]/, '').toUpperCase(); });
          var hexValues = hexTokens.map(function(t) { return parseBigIntBase(t, 16); });
          if (hexValues.some(function(v) { return v === null; })) { return null; }
          return formatHexList(hexTokens, hexValues);
        }

        if (allDecimal) {
          var decValues = tokens.map(function(t) { return parseBigIntBase(t, 10); });
          if (decValues.some(function(v) { return v === null; })) { return null; }
          return { type: 'DEC list', text: ['Count: ' + tokens.length, formatNumeralListInterpretation('DEC', decValues)].join('\\n') };
        }

        return null;
      }

      // === Single value detection ===
      var input = tokens[0];
      if (!input) { return null; }
      var interpretations = [];

      if (/^0[xX][0-9A-Fa-f]+$/.test(input)) {
        interpretations.push({ label: 'HEX', value: parseBigIntBase(input.substring(2), 16) });
      } else if (/^0[bB][01]+$/.test(input)) {
        interpretations.push({ label: 'BIN', value: parseBigIntBase(input.substring(2), 2) });
      } else if (/^[01]{4,}$/.test(input)) {
        interpretations.push({ label: 'BIN', value: parseBigIntBase(input, 2) });
        interpretations.push({ label: 'DEC', value: parseBigIntBase(input, 10) });
      } else if (/^[0-9A-Fa-f]+$/.test(input) && /[A-Fa-f]/.test(input)) {
        interpretations.push({ label: 'HEX', value: parseBigIntBase(input, 16) });
      } else if (/^\d+$/.test(input)) {
        interpretations.push({ label: 'DEC', value: parseBigIntBase(input, 10) });
      } else {
        return null;
      }

      interpretations = interpretations.filter(function(item) { return item.value !== null; });
      if (!interpretations.length) { return null; }

      var results = [];
      for (var j = 0; j < interpretations.length; j++) {
        results.push(formatNumeralInterpretation(interpretations[j].label, interpretations[j].value));
      }
      return { type: interpretations.length > 1 ? 'Number' : interpretations[0].label, text: results.join('\\n\\n') };
    }

    // Decoder: contiguous hex bytes -> ASCII text (e.g. 48656C6C6F -> Hello)
    function hexAsciiDecode(text) {
      var cleaned = String(text).trim()
        .replace(/^0[xX]/, '')
        .replace(/[-:]/g, '');
      if (!/^[0-9A-Fa-f]{4,}$/.test(cleaned) || cleaned.length % 2 !== 0) {
        return null;
      }
      var bytes = [];
      for (var i = 0; i < cleaned.length; i += 2) {
        bytes.push(parseInt(cleaned.substring(i, i + 2), 16));
      }
      var printable = 0;
      var ascii = '';
      for (var j = 0; j < bytes.length; j++) {
        var code = bytes[j];
        if (code >= 32 && code <= 126) {
          ascii += String.fromCharCode(code);
          printable += 1;
        } else {
          ascii += '.';
        }
      }
      // Only surface as text when a majority of bytes are printable ASCII.
      if (printable === 0 || printable < Math.ceil(bytes.length / 2)) {
        return null;
      }
      var hexPreview = cleaned.toUpperCase().replace(/(..)/g, '$1 ').trim();
      return { type: 'HEX ASCII', text: 'Hex: ' + hexPreview + '\\nASCII: ' + ascii };
    }

    // Decoder: Unix Timestamp
    function timestampDecode(text) {
      var trimmed = text.trim();
      var match = trimmed.match(/^(\\d{10})$/);
      if (!match) { return null; }
      var ts = parseInt(match[1], 10);
      // Range: year 2000 (946684800) to 2100 (4102444800)
      if (ts < 946684800 || ts > 4102444800) { return null; }
      var d = new Date(ts * 1000);
      var pad = function(n) { return n < 10 ? '0' + n : '' + n; };
      var utc = d.getUTCFullYear() + '-' + pad(d.getUTCMonth() + 1) + '-' + pad(d.getUTCDate())
        + ' ' + pad(d.getUTCHours()) + ':' + pad(d.getUTCMinutes()) + ':' + pad(d.getUTCSeconds()) + ' UTC';
      var local = d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate())
        + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds()) + ' Local';
      return { type: 'Timestamp', text: utc + '\\n' + local };
    }

    // Decoder: Error Code Lookup
    function errorCodeLookup(text) {
      var trimmed = text.trim();
      var match = trimmed.match(/(?:^|\\s)(?:\\+?(CM[ES])\\s*ERROR\\s*:\\s*)(\\d+)/i);
      if (!match) { return null; }
      var errType = match[1].toUpperCase();
      var code = match[2];
      var desc = errorCodesMap[code];
      if (!desc) {
        return { type: errType + ' ERROR', text: code + ': (not in knowledge/error-codes.md)' };
      }
      return { type: errType + ' ERROR', text: code + ': ' + desc };
    }

    // Decoder: Register Value Explanation
    var registerPatterns = [
      {
        name: '+CREG',
        regex: /\\+CREG\\s*:\\s*(\\d+)\\s*,\\s*(\\d+)/i,
        explain: function(m) {
          var stat = parseInt(m[1], 10);
          var statMap = { 0: 'not registered, not searching', 1: 'registered, home network', 2: 'not registered, searching', 3: 'registration denied', 4: 'unknown', 5: 'registered, roaming' };
          var lacTac = parseInt(m[2], 10);
          var lacStr = lacTac === 0 ? 'not provided (no LAC/TAC)' : 'LAC/TAC: ' + lacTac;
          return 'stat=' + m[1] + ' (' + (statMap[stat] || 'unknown') + '), ' + lacStr;
        }
      },
      {
        name: '+CGREG',
        regex: /\\+CGREG\\s*:\\s*(\\d+)\\s*,\\s*(\\d+)/i,
        explain: function(m) {
          var stat = parseInt(m[1], 10);
          var statMap = { 0: 'not registered, not searching', 1: 'registered, home network', 2: 'not registered, searching', 3: 'registration denied', 4: 'unknown', 5: 'registered, roaming' };
          var lacTac = parseInt(m[2], 10);
          var lacStr = lacTac === 0 ? 'not provided' : 'LAC/TAC: ' + lacTac;
          return 'stat=' + m[1] + ' (' + (statMap[stat] || 'unknown') + '), ' + lacStr;
        }
      },
      {
        name: '+CEREG',
        regex: /\\+CEREG\\s*:\\s*(\\d+)\\s*,\\s*(\\d+)/i,
        explain: function(m) {
          var stat = parseInt(m[1], 10);
          var statMap = { 0: 'not registered, not searching', 1: 'registered, home network', 2: 'not registered, searching', 3: 'registration denied', 4: 'unknown', 5: 'registered, roaming' };
          var lacTac = parseInt(m[2], 10);
          var lacStr = lacTac === 0 ? 'not provided' : 'LAC/TAC: ' + lacTac;
          return 'stat=' + m[1] + ' (' + (statMap[stat] || 'unknown') + '), ' + lacStr;
        }
      },
      {
        name: '+CSQ',
        regex: /\\+CSQ\\s*:\\s*(\\d+)\\s*,\\s*(\\d+)/i,
        explain: function(m) {
          var rssi = parseInt(m[1], 10);
          var ber = parseInt(m[2], 10);
          var dbm = rssi === 99 ? 'unknown' : rssi === 0 ? '-113 dBm or less' : (-113 + (rssi * 2)) + ' dBm';
          var berStr = ber === 99 ? 'unknown/not detectable' : ber + '';
          return 'rssi=' + m[1] + ' (' + dbm + '), ber=' + m[2] + ' (' + berStr + ')';
        }
      },
      {
        name: '+COPS',
        regex: /\\+COPS\\s*:\\s*(\\d+)/i,
        explain: function(m) {
          var mode = parseInt(m[1], 10);
          var modeMap = { 0: 'automatic', 1: 'manual', 2: 'deregister', 3: 'set format only', 4: 'manual/automatic' };
          return 'mode=' + m[1] + ' (' + (modeMap[mode] || 'unknown') + ')';
        }
      }
    ];

    function registerExplain(text) {
      var trimmed = text.trim();
      for (var i = 0; i < registerPatterns.length; i++) {
        var p = registerPatterns[i];
        var match = trimmed.match(p.regex);
        if (match) {
          return { type: p.name, text: p.explain(match) };
        }
      }
      return null;
    }

    // Main decode function
    function decodeSelected(text) {
      var input = text.length > 200 ? text.substring(0, 200) : text;
      var results = [];
      var decoders = [numeralDecode, hexAsciiDecode, timestampDecode, errorCodeLookup, registerExplain];
      for (var i = 0; i < decoders.length; i++) {
        var result = decoders[i](input);
        if (result) {
          results.push(result);
        }
      }
      return results;
    }

    // Popup management
    function showDecodePopup(results, x, y, mode) {
      var html = '';
      for (var i = 0; i < results.length; i++) {
        var r = results[i];
        html += '<div class="decode-row"><span class="decode-label">' + escapeHtmlSimple(r.type) + '</span><span class="decode-value">' + escapeHtmlSimple(r.text).replace(/\\n/g, '<br>') + '</span></div>';
      }
      decodeResults.innerHTML = html;
      decodePopupMode = mode || '';
      decodePopup.style.display = 'block';
      var hostRect = (decodeHost || terminalElement).getBoundingClientRect();
      var popupW = decodePopup.offsetWidth || 200;
      var popupH = decodePopup.offsetHeight || 60;
      var left = x - hostRect.left + 12;
      var top = y - hostRect.top - popupH - 8;
      if (top < 4) { top = y - hostRect.top + 12; }
      if (left + popupW > hostRect.width - 4) { left = hostRect.width - popupW - 4; }
      if (left < 4) { left = 4; }
      decodePopup.style.left = left + 'px';
      decodePopup.style.top = top + 'px';
    }

    function hideDecodePopup() {
      decodePopup.style.display = 'none';
      lastSelectionText = '';
      lastHoverToken = '';
      decodePopupMode = '';
    }

    function escapeHtmlSimple(str) {
      return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    }

    function tryDecodeSelection(event) {
      if (!decodeEnabled) { return; }
      var point = event && typeof event.clientX === 'number'
        ? { x: event.clientX, y: event.clientY }
        : lastSelectionPos;
      setTimeout(function() {
        var sel = terminal && typeof terminal.getSelection === 'function' ? terminal.getSelection() : '';
        if (!sel || sel.trim().length === 0) {
          return;
        }
        if (!point) {
          var rect = terminalElement.getBoundingClientRect();
          point = { x: rect.left + Math.min(rect.width - 24, 220), y: rect.top + 24 };
        }
        if (sel === lastSelectionText && decodePopup.style.display === 'block') { return; }
        lastSelectionText = sel;
        lastSelectionPos = point;
        var results = decodeSelected(sel);
        if (results.length > 0) {
          showDecodePopup(results, point.x, point.y, 'selection');
        } else {
          hideDecodePopup();
        }
      }, 40);
    }

    function tryDecodeHover(event) {
      if (!decodeEnabled || !event) { return; }
      if (terminal && typeof terminal.hasSelection === 'function' && terminal.hasSelection()) { return; }
      var token = getNumeralTokenAtMouse(event);
      if (!token) {
        if (decodePopupMode === 'hover') { hideDecodePopup(); }
        return;
      }
      if (token === lastHoverToken && decodePopup.style.display === 'block' && decodePopupMode === 'hover') {
        return;
      }
      var results = decodeSelected(token);
      if (results.length > 0) {
        lastHoverToken = token;
        showDecodePopup(results, event.clientX, event.clientY, 'hover');
      } else if (decodePopupMode === 'hover') {
        hideDecodePopup();
      }
    }

    function getNumeralTokenAtMouse(event) {
      var cell = getCellSize();
      if (!cell.width || !cell.height) { return ''; }
      var rect = terminalElement.getBoundingClientRect();
      var style = window.getComputedStyle(terminalElement);
      var x = event.clientX - rect.left - parseFloat(style.paddingLeft || '0');
      var y = event.clientY - rect.top - parseFloat(style.paddingTop || '0');
      if (x < 0 || y < 0) { return ''; }
      var col = Math.floor(x / cell.width);
      var row = getFirstVisibleBufferRow() + Math.floor(y / cell.height);
      var buffer = terminal && terminal.buffer ? terminal.buffer.active : undefined;
      if (!buffer || row < 0 || row >= buffer.length) { return ''; }
      var line = buffer.getLine(row);
      if (!line) { return ''; }
      var text = line.translateToString ? line.translateToString(true) : line.translateBufferLineToString(true);
      return findNumeralTokenAtColumn(text, col);
    }

    function findNumeralTokenAtColumn(text, col) {
      var value = String(text || '');
      var pattern = /(?:0[xX][0-9A-Fa-f]{1,8}|0[bB][01]+|\\b(?=[0-9A-Fa-f]*[A-Fa-f])[0-9A-Fa-f]{2,8}\\b|\\b[01]{4,}\\b|\\b\\d+\\b)/g;
      var match = pattern.exec(value);
      while (match) {
        var start = match.index;
        var end = start + match[0].length;
        if (col >= start && col <= end) {
          return match[0];
        }
        match = pattern.exec(value);
      }
      return '';
    }

    // Decode toggle button
    decodeToggleBtn.addEventListener('click', function() {
      decodeEnabled = !decodeEnabled;
      if (decodeEnabled) {
        decodeToggleBtn.classList.add('active');
        try { terminal.focus(); } catch (error) { /* ignore */ }
        tryDecodeSelection();
      } else {
        decodeToggleBtn.classList.remove('active');
        hideDecodePopup();
      }
    });

    // Selection detection via xterm selection/mouse events
    if (terminal && typeof terminal.onSelectionChange === 'function') {
      terminal.onSelectionChange(function() {
        tryDecodeSelection();
      });
    }
    terminalElement.addEventListener('mouseup', function(event) {
      tryDecodeSelection(event);
    });
    terminalElement.addEventListener('mousemove', function(event) {
      tryDecodeHover(event);
    });
    terminalElement.addEventListener('mouseleave', function() {
      if (decodePopupMode === 'hover') { hideDecodePopup(); }
    });
    document.addEventListener('mouseup', function(event) {
      if (event.target && decodePopup.contains(event.target)) { return; }
      tryDecodeSelection(event);
    });

    // Dismiss popup: Escape key
    document.addEventListener('keydown', function(event) {
      if (event.key === 'Escape' && decodePopup.style.display === 'block') {
        hideDecodePopup();
      }
    });

    // Dismiss popup: click close button
    decodeCloseBtn.addEventListener('click', function(event) {
      event.stopPropagation();
      hideDecodePopup();
    });

  </script>
</body>
</html>`;
}

function parseErrorCodesMarkdown(filePath: string): Record<string, string> {
  const codes: Record<string, string> = {};
  if (!fs.existsSync(filePath)) {
    return codes;
  }
  const content = fs.readFileSync(filePath, 'utf8');
  const lines = content.split(/\r?\n/);
  for (const line of lines) {
    // Match markdown table rows: | <code> | <description> |
    const match = line.trim().match(/^\|\s*(\d+)\s*\|\s*(.+?)\s*\|$/);
    if (match) {
      codes[match[1]] = match[2].trim();
    }
  }
  return codes;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderQuickCommandRows(commands: QuickCommandEntry[]): string {
  return commands.map((entry) => {
    const searchText = `${entry.name} ${entry.command} ${entry.group}`.toLowerCase();
    return [
      `<button class="quick-row" data-command="${escapeHtml(entry.command)}" data-search="${escapeHtml(searchText)}" title="${escapeHtml(entry.group)}">`,
      `<span class="quick-name">${escapeHtml(entry.name)}</span>`,
      `<span class="quick-command">${escapeHtml(entry.command)}</span>`,
      `<span class="quick-delete" data-name="${escapeHtml(entry.name)}" data-command="${escapeHtml(entry.command)}" title="Delete">\u00D7</span>`,
      '</button>',
    ].join('');
  }).join('');
}

function escapeJs(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

interface QuickCommandPickItem extends vscode.QuickPickItem {
  entry: QuickCommandEntry;
}

function isQuickCommandPickItem(
  item: vscode.QuickPickItem | QuickCommandPickItem | undefined
): item is QuickCommandPickItem {
  return Boolean(item && 'entry' in item);
}

const QUICK_COMMAND_HEADING_RE = /^#{1,6}\s/;
const QUICK_COMMAND_FENCE_RE = /^(?:```|~~~)/;
const QUICK_COMMAND_LIST_MARKER_RE = /^(?:[-*+]\s+|\d+[.)]\s+)/;
const QUICK_COMMAND_HTML_COMMENT_RE = /^<!--.*?-->\s*$/;

/** Markdown quick files list commands as `- name=command`; plain files keep one command per line. */
function loadQuickCommands(filePath: string): QuickCommandEntry[] {
  if (!fs.existsSync(filePath)) {
    return [];
  }

  const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
  if (path.extname(filePath).toLowerCase() === '.md') {
    const markdown = parseMarkdownQuickCommands(lines);
    if (markdown.entries.length === 0 && !markdown.sawStructure) {
      // A Markdown file without list items or code fences is a renamed plain file.
      return parsePlainQuickCommands(lines, filePath);
    }
    return markdown.entries;
  }
  return parsePlainQuickCommands(lines, filePath);
}

function parseMarkdownQuickCommands(
  lines: string[],
): { entries: QuickCommandEntry[]; sawStructure: boolean } {
  const entries: QuickCommandEntry[] = [];
  let sawStructure = false;
  let inFence = false;
  let heading = '';

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].trim();
    if (!line) {
      continue;
    }
    if (QUICK_COMMAND_FENCE_RE.test(line)) {
      inFence = !inFence;
      sawStructure = true;
      continue;
    }
    if (inFence) {
      const fenced = readInlineQuickCommand(line);
      if (fenced) {
        entries.push(buildQuickCommandEntry(fenced, heading));
      }
      continue;
    }
    if (QUICK_COMMAND_HEADING_RE.test(line)) {
      heading = line.replace(/^#{1,6}\s*/, '').trim();
      continue;
    }
    if (QUICK_COMMAND_HTML_COMMENT_RE.test(line)) {
      continue;
    }
    if (QUICK_COMMAND_LIST_MARKER_RE.test(line)) {
      sawStructure = true;
      const item = readInlineQuickCommand(line.replace(QUICK_COMMAND_LIST_MARKER_RE, '').trim());
      if (item) {
        entries.push(buildQuickCommandEntry(item, heading));
      }
    }
    // Any other line is prose; it documents the commands instead of defining one.
  }
  return { entries, sawStructure };
}

function parsePlainQuickCommands(lines: string[], filePath: string): QuickCommandEntry[] {
  const entries: QuickCommandEntry[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].trim();
    if (!line || line.startsWith('#')) {
      continue;
    }
    entries.push(buildQuickCommandEntry(parseQuickCommandLine(line, filePath, index + 1), ''));
  }
  return entries;
}

/**
 * Read a Markdown line that counts as a command, or undefined when it documents
 * instead. The name has to be a single token so prose such as
 * `probex monitor --baudrate=115200` is not mistaken for a command.
 */
function readInlineQuickCommand(line: string): { name: string; command: string } | undefined {
  const separatorIndex = line.indexOf('=');
  if (separatorIndex <= 0) {
    return undefined;
  }
  const name = line.slice(0, separatorIndex).trim();
  const command = line.slice(separatorIndex + 1).trim();
  if (!name || !command || /\s/.test(name)) {
    return undefined;
  }
  return { name, command };
}

function parseQuickCommandLine(
  line: string,
  filePath: string,
  lineNumber: number,
): { name: string; command: string } {
  const separatorIndex = line.indexOf('=');
  if (separatorIndex <= 0 || separatorIndex === line.length - 1) {
    throw new Error(`Invalid quick command format ${path.basename(filePath)}:${lineNumber}; expected name=command`);
  }

  const name = line.slice(0, separatorIndex).trim();
  const command = line.slice(separatorIndex + 1).trim();
  if (!name || !command) {
    throw new Error(`无效快捷命令格式 ${path.basename(filePath)}:${lineNumber}，名称或命令为空`);
  }
  return { name, command };
}

function buildQuickCommandEntry(
  parsed: { name: string; command: string },
  heading: string,
): QuickCommandEntry {
  return {
    name: parsed.name,
    command: parsed.command,
    group: heading || inferQuickCommandGroup(parsed.name, parsed.command),
  };
}

function inferQuickCommandGroup(name: string, command: string): string {
  const upperName = name.toUpperCase();
  const upperCommand = command.toUpperCase();

  if (/(QGPS|CGNS|GNSS|GPS|NMEA)/.test(upperName) || /(QGPS|CGNS|GNSS|GPS|NMEA)/.test(upperCommand)) {
    return 'GPS / GNSS';
  }
  if (/(CMG|CMGL|CMGS|CNMI|CSMS|SMS)/.test(upperName) || /(CMG|CMGL|CMGS|CNMI|CSMS|SMS)/.test(upperCommand)) {
    return '短信';
  }
  if (/(CSQ|CREG|CGREG|COPS|CGATT|CGDCONT|CGPADDR|NET|BAND|QNW|CEREG)/.test(upperName)
    || /(CSQ|CREG|CGREG|COPS|CGATT|CGDCONT|CGPADDR|NET|BAND|QNW|CEREG)/.test(upperCommand)) {
    return '网络';
  }
  return '基础';
}

function buildQuickCommandPickItems(
  entries: QuickCommandEntry[],
  recentNames: string[],
): Array<vscode.QuickPickItem | QuickCommandPickItem> {
  const items: Array<vscode.QuickPickItem | QuickCommandPickItem> = [];
  const byName = new Map(entries.map((entry) => [entry.name, entry] as const));
  const recentEntries = recentNames
    .map((name) => byName.get(name))
    .filter((entry): entry is QuickCommandEntry => Boolean(entry));
  const recentSet = new Set(recentEntries.map((entry) => entry.name));

  if (recentEntries.length > 0) {
    items.push({ label: 'Recently used', kind: vscode.QuickPickItemKind.Separator });
    for (const entry of recentEntries) {
      items.push(toQuickCommandPickItem(entry));
    }
  }

  const grouped = new Map<string, QuickCommandEntry[]>();
  for (const entry of entries) {
    if (recentSet.has(entry.name)) {
      continue;
    }
    const groupEntries = grouped.get(entry.group) ?? [];
    groupEntries.push(entry);
    grouped.set(entry.group, groupEntries);
  }

  for (const group of ['基础', '网络', 'GPS / GNSS', '短信']) {
    const groupEntries = grouped.get(group);
    if (!groupEntries || groupEntries.length === 0) {
      continue;
    }
    items.push({ label: group, kind: vscode.QuickPickItemKind.Separator });
    for (const entry of groupEntries.sort((left, right) => left.name.localeCompare(right.name))) {
      items.push(toQuickCommandPickItem(entry));
    }
    grouped.delete(group);
  }

  for (const [group, groupEntries] of grouped) {
    items.push({ label: group, kind: vscode.QuickPickItemKind.Separator });
    for (const entry of groupEntries.sort((left, right) => left.name.localeCompare(right.name))) {
      items.push(toQuickCommandPickItem(entry));
    }
  }

  return items;
}

function toQuickCommandPickItem(entry: QuickCommandEntry): QuickCommandPickItem {
  return {
    label: entry.name,
    description: entry.group,
    detail: entry.command,
    entry,
  };
}

function getRecentQuickCommandNames(): string[] {
  const stored = extensionContextRef?.workspaceState.get<string[]>(RECENT_QUICK_COMMANDS_KEY);
  return Array.isArray(stored) ? stored.filter((item) => typeof item === 'string' && item.length > 0) : [];
}

function clampRecentSerialLimit(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return DEFAULT_RECENT_SERIAL_LIMIT;
  }
  return Math.min(50, Math.max(1, Math.floor(value)));
}

function clampWebviewScrollback(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return DEFAULT_WEBVIEW_SCROLLBACK;
  }
  return Math.min(MAX_WEBVIEW_SCROLLBACK, Math.max(MIN_WEBVIEW_SCROLLBACK, Math.floor(value)));
}

function clampTrackWindowSize(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return DEFAULT_TRACK_WINDOW_SIZE;
  }
  return Math.min(MAX_TRACK_WINDOW_SIZE, Math.max(MIN_TRACK_WINDOW_SIZE, Math.floor(value)));
}

function getRecentSerialLimit(): number {
  return clampRecentSerialLimit(vscode.workspace.getConfiguration('probex').get<number>('recentSerialLimit', DEFAULT_RECENT_SERIAL_LIMIT));
}

function getRecentSerialPorts(): RecentSerialPortRecord[] {
  const stored = extensionContextRef?.workspaceState.get<RecentSerialPortRecord[]>(RECENT_SERIAL_PORTS_KEY);
  if (!Array.isArray(stored)) {
    return [];
  }
  return stored.filter((item) => (
    Boolean(item)
    && typeof item.port === 'string'
    && item.port.length > 0
    && typeof item.baudrate === 'number'
    && item.baudrate > 0
    && Boolean(item.serialOptions)
  )).map((item) => ({
    ...item,
    label: normalizeRecentSerialLabel(item.label),
  })).slice(0, getRecentSerialLimit());
}

async function rememberRecentSerialPort(record: RecentSerialPortRecord): Promise<void> {
  if (!extensionContextRef) {
    return;
  }
  const previous = getRecentSerialPorts();
  const existing = previous.find((item) => item.port === record.port);
  const recent = previous.filter((item) => item.port !== record.port);
  recent.unshift({
    port: record.port,
    baudrate: record.baudrate,
    serialOptions: record.serialOptions,
    label: normalizeRecentSerialLabel(record.label ?? existing?.label),
  });
  await extensionContextRef.workspaceState.update(RECENT_SERIAL_PORTS_KEY, recent.slice(0, getRecentSerialLimit()));
}

async function deleteRecentSerialPort(index: number): Promise<void> {
  if (!extensionContextRef) {
    return;
  }
  const recent = getRecentSerialPorts();
  if (!Number.isInteger(index) || index < 0 || index >= recent.length) {
    return;
  }
  recent.splice(index, 1);
  await extensionContextRef.workspaceState.update(RECENT_SERIAL_PORTS_KEY, recent);
}

async function renameRecentSerialPortWithInput(index: number): Promise<void> {
  const recent = getRecentSerialPorts();
  if (!Number.isInteger(index) || index < 0 || index >= recent.length) {
    return;
  }
  const item = recent[index];
  const defaultLabel = `${item.port} @ ${item.baudrate}`;
  const value = await vscode.window.showInputBox({
    title: 'Rename Recent Serial Port',
    prompt: 'Enter a display name for this Recent port. Leave empty to clear the custom name.',
    placeHolder: defaultLabel,
    value: item.label || '',
  });
  if (value === undefined) {
    return;
  }
  recent[index] = {
    ...item,
    label: normalizeRecentSerialLabel(value),
  };
  await extensionContextRef?.workspaceState.update(RECENT_SERIAL_PORTS_KEY, recent);
}

function normalizeRecentSerialLabel(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const label = value.trim().replace(/\s+/g, ' ');
  if (!label) {
    return undefined;
  }
  return label.slice(0, 80);
}

async function rememberRecentQuickCommand(name: string): Promise<void> {
  if (!extensionContextRef) {
    return;
  }
  const recent = getRecentQuickCommandNames().filter((item) => item !== name);
  recent.unshift(name);
  await extensionContextRef.workspaceState.update(RECENT_QUICK_COMMANDS_KEY, recent.slice(0, 12));
}

function getRecentRemoteSessions(kind?: RemoteToolKind): RecentRemoteSession[] {
  const stored = extensionContextRef?.workspaceState.get<RecentRemoteSession[]>(RECENT_REMOTE_SESSIONS_KEY);
  if (!Array.isArray(stored)) {
    return [];
  }
  return stored.filter((item) => (
    Boolean(item)
    && isRemoteToolKind(item.kind)
    && Boolean(item.fields)
    && typeof item.fields === 'object'
    && (!kind || item.kind === kind)
  )).slice(0, MAX_RECENT_REMOTE_SESSIONS);
}

function remoteSessionKey(kind: RemoteToolKind, fields: Record<string, unknown>): string {
  const host = getRemoteString(fields, 'host');
  const port = getRemoteNumber(fields, 'port', defaultRemotePort(kind));
  const user = getRemoteString(fields, 'user');
  return `${kind}|${host}|${port}|${user}`;
}

async function rememberRecentRemoteSession(kind: RemoteToolKind, fields: Record<string, unknown>): Promise<void> {
  if (!extensionContextRef) {
    return;
  }
  const host = getRemoteString(fields, 'host');
  if (!host) {
    return;
  }
  const key = remoteSessionKey(kind, fields);
  const all = getRecentRemoteSessions();
  const rest = all.filter((item) => remoteSessionKey(item.kind, item.fields) !== key);
  rest.unshift({ kind, fields: { ...fields } });
  await extensionContextRef.workspaceState.update(RECENT_REMOTE_SESSIONS_KEY, rest.slice(0, MAX_RECENT_REMOTE_SESSIONS));
}

async function deleteRecentRemoteSession(kind: RemoteToolKind, index: number): Promise<void> {
  if (!extensionContextRef) {
    return;
  }
  const all = getRecentRemoteSessions();
  const kindList = all.filter((item) => item.kind === kind);
  if (!Number.isInteger(index) || index < 0 || index >= kindList.length) {
    return;
  }
  const target = kindList[index];
  const rest = all.filter((item) => item !== target);
  await extensionContextRef.workspaceState.update(RECENT_REMOTE_SESSIONS_KEY, rest);
}

// ---------------------------------------------------------------------------
// SMS PDU Codec Webview Panel
// ---------------------------------------------------------------------------

async function openSmsPduCodec(): Promise<void> {
  const panel = vscode.window.createWebviewPanel(
    'probexSmsPduCodec',
    'SMS PDU Codec',
    vscode.ViewColumn.Active,
    {
      enableScripts: true,
      retainContextWhenHidden: true,
    },
  );

  panel.webview.html = buildSmsPduCodecHtml();

  panel.iconPath = vscode.Uri.joinPath(
    extensionContextRef?.extensionUri ?? vscode.Uri.file(__dirname),
    'media',
    'sms-pdu-codec.svg',
  );

  panel.webview.onDidReceiveMessage(async (message: { type: string; [key: string]: unknown }) => {
    if (message.type === 'sendsms_encode') {
      const { da, text, smsc, dcs } = message as unknown as { da: string; text: string; smsc?: string; dcs?: number | null };
      try {
        const args = ['sms', 'pdu', 'encode', da, text, '--json'];
        if (smsc) { args.push('--smsc', smsc); }
        if (dcs !== undefined && dcs !== null && dcs !== 0) { args.push('--dcs', String(dcs)); }
        const output = await runCli(args);
        panel.webview.postMessage({ type: 'sendsms_encode_result', data: JSON.parse(output) });
      } catch (error) {
        panel.webview.postMessage({ type: 'sendsms_encode_result', error: error instanceof Error ? error.message : String(error) });
      }
      return;
    }
    if (message.type === 'sendsms_decode') {
      const { pdu } = message as unknown as { pdu: string };
      try {
        const output = await runCli(['sms', 'pdu', 'decode', pdu, '--json']);
        panel.webview.postMessage({ type: 'sendsms_decode_result', data: JSON.parse(output) });
      } catch (error) {
        panel.webview.postMessage({ type: 'sendsms_decode_result', error: error instanceof Error ? error.message : String(error) });
      }
      return;
    }
  });
}

function buildSmsPduCodecHtml(): string {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>SMS PDU Codec</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { font-family: var(--vscode-font-family, monospace); font-size: var(--vscode-font-size, 13px); padding: 16px; color: var(--vscode-editor-foreground); background: var(--vscode-editor-background); }
  .tabs { display: flex; gap: 2px; margin-bottom: 16px; border-bottom: 2px solid var(--vscode-panel-border); }
  .tab { padding: 6px 16px; cursor: pointer; border: none; background: transparent; color: var(--vscode-foreground); font-size: 13px; }
  .tab.active { border-bottom: 2px solid var(--vscode-focusBorder); font-weight: bold; margin-bottom: -2px; }
  .tab-content { display: none; }
  .tab-content.active { display: block; }
  label { display: block; margin: 8px 0 4px; font-weight: 600; font-size: 12px; }
  input, textarea, select { width: 100%; padding: 6px; font-family: var(--vscode-editor-font-family, monospace); font-size: 13px; background: var(--vscode-input-background); color: var(--vscode-input-foreground); border: 1px solid var(--vscode-input-border); border-radius: 4px; }
  textarea { resize: vertical; min-height: 80px; }
  button { margin-top: 12px; padding: 6px 18px; background: var(--vscode-button-background); color: var(--vscode-button-foreground); border: none; border-radius: 4px; cursor: pointer; font-size: 13px; }
  button:hover { background: var(--vscode-button-hoverBackground); }
  button.copy { padding: 2px 8px; margin: 0 0 0 6px; font-size: 11px; }
  .result { margin-top: 12px; padding: 10px; background: var(--vscode-textCodeBlock-background); border-radius: 4px; white-space: pre-wrap; word-break: break-all; font-family: monospace; }
  .result.error { border-left: 3px solid var(--vscode-errorForeground); }
  .result.success { border-left: 3px solid var(--vscode-testing-iconPassed); }
  .field-row { display: flex; gap: 12px; }
  .field-row > div { flex: 1; }
  .decode-fields { margin-top: 8px; }
  .decode-fields td:first-child { font-weight: 600; padding-right: 12px; white-space: nowrap; color: var(--vscode-textLink-foreground); }
  .decode-fields td { padding: 3px 0; vertical-align: top; }
  .pdu-display { display: flex; align-items: center; gap: 8px; }
  .pdu-display code { flex: 1; }
</style>
</head>
<body>

<div class="tabs">
  <button class="tab active" data-tab="encode">Encode (Send)</button>
  <button class="tab" data-tab="decode">Decode (接收)</button>
</div>

<div id="encode" class="tab-content active">
  <label for="da">Destination Address (目标号码)</label>
  <input id="da" type="text" placeholder="8613800138000" value="">

  <label for="text">Message (短信内容)</label>
  <textarea id="text" placeholder="Hello or 你好"></textarea>

  <div class="field-row">
    <div>
      <label for="smsc">SMSC (optional; leave empty to use SIM default)</label>
      <input id="smsc" type="text" placeholder="" value="">
    </div>
    <div>
      <label for="dcs">DCS 编码方案</label>
      <select id="dcs">
        <option value="0">Auto (自动检测)</option>
        <option value="0x00">0x00 GSM 7-bit</option>
        <option value="0x08">0x08 UCS-2</option>
      </select>
    </div>
  </div>

  <button id="encodeBtn">Encode</button>
  <div id="encodeResult" class="result" style="display:none;"></div>
  <div id="encodeError" class="result error" style="display:none;"></div>
</div>

<div id="decode" class="tab-content">
  <label for="pduHex">PDU Hex String (也可粘贴 +CMGL: / +CMGR: AT响应行)</label>
  <textarea id="pduHex" placeholder="0791..."></textarea>

  <button id="decodeBtn">Decode</button>
  <div id="decodeResult" class="result success" style="display:none;"></div>
  <div id="decodeError" class="result error" style="display:none;"></div>
</div>

<script>
const vscode = acquireVsCodeApi();

// Tab switching
document.querySelectorAll('.tab').forEach(tab => {
  tab.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
    document.querySelectorAll('.tab-content').forEach(c => c.classList.remove('active'));
    tab.classList.add('active');
    document.getElementById(tab.dataset.tab).classList.add('active');
  });
});

// Encode
document.getElementById('encodeBtn').addEventListener('click', () => {
  const da = document.getElementById('da').value.trim();
  const text = document.getElementById('text').value;
  const smsc = document.getElementById('smsc').value.trim();
  const dcsStr = document.getElementById('dcs').value;
  const dcs = dcsStr === '0' ? null : parseInt(dcsStr);

  if (!da || !text) {
    showError('encode', 'Please fill in Destination Address and Message');
    return;
  }

  vscode.postMessage({ type: 'sendsms_encode', da, text, smsc: smsc || undefined, dcs });
});

// Decode
document.getElementById('decodeBtn').addEventListener('click', () => {
  const pdu = document.getElementById('pduHex').value.trim();
  if (!pdu) {
    showError('decode', 'Please enter a PDU hex string');
    return;
  }
  vscode.postMessage({ type: 'sendsms_decode', pdu });
});

function showError(type, msg) {
  document.getElementById(type + 'Result').style.display = 'none';
  const errEl = document.getElementById(type + 'Error');
  errEl.style.display = 'block';
  errEl.textContent = 'Error: ' + msg;
}

window.addEventListener('message', event => {
  const msg = event.data;
  if (msg.type === 'sendsms_encode_result') {
    const el = document.getElementById('encodeResult');
    const errEl = document.getElementById('encodeError');
    errEl.style.display = 'none';
    if (msg.error) {
      errEl.style.display = 'block';
      errEl.textContent = 'Error: ' + msg.error;
      return;
    }
    el.style.display = 'block';
    const d = msg.data;
    el.innerHTML = '<div class="pdu-display"><strong>PDU:</strong> <code>' + d.pdu + '</code><button class="copy" onclick="navigator.clipboard.writeText(\\'' + d.pdu + '\\')">Copy</button></div>' +
      '<div style="margin-top:8px; font-size:12px; color: var(--vscode-descriptionForeground);">' +
      'DCS: ' + d.tp_dcs_label + ' | UDL: ' + d.tp_udl + ' septets | AT+CMGS=' + (d.pdu.length / 2 - 1) + '</div>';
  } else if (msg.type === 'sendsms_decode_result') {
    const el = document.getElementById('decodeResult');
    const errEl = document.getElementById('decodeError');
    errEl.style.display = 'none';
    if (msg.error) {
      errEl.style.display = 'block';
      errEl.textContent = 'Error: ' + msg.error;
      return;
    }
    el.style.display = 'block';
    const d = msg.data;
    el.innerHTML = '<table class="decode-fields">' +
      '<tr><td>SMSC</td><td>' + (d.smsc || '(SIM default)') + '</td></tr>' +
      '<tr><td>Sender</td><td>' + d.sender + '</td></tr>' +
      '<tr><td>Timestamp</td><td>' + d.scts + '</td></tr>' +
      '<tr><td>DCS</td><td>0x' + d.tp_dcs.toString(16).toUpperCase().padStart(2,'0') + ' (' + d.tp_dcs_label + ')</td></tr>' +
      '<tr><td>Message</td><td>' + d.text + '</td></tr>' +
      '</table>';
  }
});
</script>
</body>
</html>`;
}
