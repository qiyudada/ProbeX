import * as vscode from 'vscode';

export interface AiPluginInfo {
  id: string;
  displayName: string;
  chatCommand: string;
  detected: boolean;
}

export interface AiPromptInput {
  logContent: string;
  logFilePath?: string;
  module?: string;
  sdkVersion?: string;
  firmware?: string;
  port?: string;
  baudrate?: number;
  workspacePaths?: string[];
  exportedAt?: Date;
}

interface FailureEventSummary {
  name: string;
  severity: string;
  lineNumber: number;
  hint: string;
  line: string;
}

const MAX_LOG_CHARS = 80000;

const KNOWN_AI_PLUGINS: Omit<AiPluginInfo, 'detected'>[] = [
  { id: 'copilot', displayName: 'GitHub Copilot Chat', chatCommand: 'workbench.action.chat.open' },
  { id: 'claude', displayName: 'Claude Code', chatCommand: 'anthropic.claude-code.open' },
  { id: 'continue', displayName: 'Continue', chatCommand: 'continue.focusContinueInput' },
  { id: 'cursor', displayName: 'Cursor AI', chatCommand: 'aichat.newchataction' },
  { id: 'codex', displayName: 'Codex', chatCommand: 'codex.startchat' },
];

let cachedPlugins: AiPluginInfo[] | undefined;
let cachedCommandSet: Set<string> | undefined;

export function invalidateAiPluginCache(): void {
  cachedPlugins = undefined;
  cachedCommandSet = undefined;
}

export async function detectAiPlugins(): Promise<AiPluginInfo[]> {
  if (cachedPlugins) {
    return cachedPlugins;
  }
  if (!cachedCommandSet) {
    cachedCommandSet = new Set(await vscode.commands.getCommands(true));
  }
  cachedPlugins = KNOWN_AI_PLUGINS.map((plugin) => ({
    ...plugin,
    detected: cachedCommandSet!.has(plugin.chatCommand),
  }));
  return cachedPlugins;
}

export function buildAiPrompt(input: AiPromptInput): string {
  const workspacePaths = input.workspacePaths && input.workspacePaths.length > 0
    ? input.workspacePaths
    : (vscode.workspace.workspaceFolders ?? []).map((folder) => folder.uri.fsPath);
  const events = scanFailureEvents(input.logContent);
  const { text: logText, truncated } = truncateLog(input.logContent);
  const exportedAt = input.exportedAt ?? new Date();

  const lines: string[] = [
    '## Module Log Analysis Request',
    '',
    'Please analyze the serial/module log below together with the workspace SDK source paths. Identify the likely root cause, relevant source areas to inspect, and concrete fix or next-debug steps.',
    '',
    '### Environment',
    `- Module: ${input.module || 'Not provided'}`,
    `- SDK version: ${input.sdkVersion || 'Not provided'}`,
    `- Firmware: ${input.firmware || 'Not provided'}`,
    `- Port: ${input.port || 'Not provided'}${input.baudrate ? ` @ ${input.baudrate}` : ''}`,
    `- Log file: ${input.logFilePath || 'Not saved to file'}`,
    `- Exported: ${exportedAt.toISOString()}`,
    '',
    '### Workspace SDK Source Paths',
  ];

  if (workspacePaths.length > 0) {
    for (const workspacePath of workspacePaths) {
      lines.push(`- ${workspacePath}`);
    }
  } else {
    lines.push('- No VS Code workspace folder detected.');
  }

  lines.push('', '### Detected Failure Signals');
  if (events.length > 0) {
    for (const event of events.slice(0, 50)) {
      lines.push(`- [${event.severity}] ${event.name} at line ${event.lineNumber}: ${event.hint}`);
      lines.push(`  - ${event.line}`);
    }
    if (events.length > 50) {
      lines.push(`- ${events.length - 50} additional matching events omitted from this summary.`);
    }
  } else {
    lines.push('- No built-in failure pattern matched. Please still inspect timing, repeated errors, and command responses.');
  }

  lines.push(
    '',
    '### Log Content',
    truncated
      ? `The log was truncated to the last ${MAX_LOG_CHARS} characters to fit AI chat context.`
      : 'Full exported log content is included below.',
    '',
    '```text',
    logText.trimEnd(),
    '```',
    '',
    '### Requested Output',
    '- Summarize the failure symptoms and timeline.',
    '- Point to likely SDK/source areas to inspect based on the workspace paths.',
    '- Explain the most likely root cause and confidence level.',
    '- Provide concrete next commands, AT checks, patches, or instrumentation steps.',
  );

  return lines.join('\n') + '\n';
}

export function buildQuickAskPrompt(selectedText: string, attachmentPath?: string): string {
  const lines: string[] = [
    '## Quick Ask - Serial Log Analysis',
    '',
    attachmentPath
      ? 'Please analyze the selected serial log saved as the attached/open text file:'
      : 'Please analyze this selected serial log output:',
    '',
  ];
  if (attachmentPath) {
    lines.push(`- Attachment: ${attachmentPath}`, '');
  }
  lines.push(
    '```text',
    selectedText.trimEnd(),
    '```',
    '',
    'What does this indicate?',
  );
  return lines.join('\n') + '\n';
}

export async function sendToAiPlugin(plugin: AiPluginInfo, prompt: string): Promise<void> {
  await vscode.env.clipboard.writeText(prompt);
  if (plugin.detected) {
    try {
      await vscode.commands.executeCommand(plugin.chatCommand);
    } catch {
      // The prompt is already on the clipboard; fall through to guidance.
    }
  }
  vscode.window.showInformationMessage(
    `probeX: Prompt copied to clipboard${plugin.detected ? ` and ${plugin.displayName} was opened` : ''}. Paste it into the AI chat input.`
  );
}

function truncateLog(content: string): { text: string; truncated: boolean } {
  if (content.length <= MAX_LOG_CHARS) {
    return { text: content, truncated: false };
  }
  return {
    text: content.slice(content.length - MAX_LOG_CHARS),
    truncated: true,
  };
}

function scanFailureEvents(content: string): FailureEventSummary[] {
  const patterns: Array<{ name: string; severity: string; regex: RegExp; hint: string }> = [
    { name: 'Kernel Panic', severity: 'Critical', regex: /kernel panic|panic\s*:|oops:/i, hint: 'Inspect kernel crash context before and after this line.' },
    { name: 'Reboot Loop / Watchdog', severity: 'High', regex: /rebooting|resetting system|watchdog/i, hint: 'Check power, watchdog, boot stage, and reset reason.' },
    { name: 'Out Of Memory', severity: 'High', regex: /out of memory|oom-killer|allocation failed/i, hint: 'Check memory pressure, process list, and triggering operation.' },
    { name: 'MODEM Crash', severity: 'Critical', regex: /modem crash|cp crash|subsys.*restart/i, hint: 'Preserve crash context and recent AT/API actions.' },
    { name: 'Network Registration Failure', severity: 'Medium', regex: /\+creg:\s*\d,\s*(0|2|3)|\+cgreg:\s*\d,\s*(0|2|3)/i, hint: 'Check SIM, antenna, signal, operator, and APN configuration.' },
    { name: 'AT Timeout', severity: 'Medium', regex: /at.*timeout|command timeout|no response/i, hint: 'Confirm line endings, selected port, module state, and command sequence.' },
  ];
  const events: FailureEventSummary[] = [];
  const lines = content.split(/\r?\n/);
  lines.forEach((line, index) => {
    for (const pattern of patterns) {
      if (pattern.regex.test(line)) {
        events.push({
          name: pattern.name,
          severity: pattern.severity,
          lineNumber: index + 1,
          hint: pattern.hint,
          line: line.trim(),
        });
      }
    }
  });
  return events;
}
