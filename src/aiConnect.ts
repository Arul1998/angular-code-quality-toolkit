import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { CONFIG_FILES, ConfigTarget, MCP_SERVER_NAME, claudeCodeCommand, mergeServerConfig } from './mcp/config';
import { InstallResult, LAUNCHER_DIR, installLauncher, launcherInstalled, readLauncherMeta } from './mcp/launcher';

/**
 * "Connect AI tools": make the bundled MCP server (dist/mcp.js) available to
 * VS Code + Copilot, Cursor and Claude Code.
 *
 *  - VS Code 1.101+: registered through the MCP server definition provider API,
 *    pointing at this extension's own copy, so updates are picked up by
 *    themselves (the definition's `version` changes).
 *  - Cursor / older VS Code: a project config file that refers to the stable
 *    launcher copy in ~/.angular-code-quality/mcp through `${userHome}`.
 *  - Claude Code: the `claude mcp add` command (stored in the user's own config).
 *
 * The extension keeps the launcher copy current on every activation, so an
 * update never leaves an AI tool pointing at a deleted folder.
 */

export const MCP_PROVIDER_ID = 'angularCodeQuality.mcp';
const PREVIEW_SCHEME = 'angular-code-quality-preview';

// The MCP provider API isn't in @types/vscode 1.84 (our minimum), so describe
// the part we use and feature-detect it at runtime.
interface McpStdioDefinitionLike {
  cwd?: vscode.Uri;
}
type McpStdioCtor = new (
  label: string,
  command: string,
  args?: string[],
  env?: Record<string, string | number | null>,
  version?: string
) => McpStdioDefinitionLike;
interface McpLmApi {
  registerMcpServerDefinitionProvider?: (
    id: string,
    provider: {
      onDidChangeMcpServerDefinitions?: vscode.Event<void>;
      provideMcpServerDefinitions(token: vscode.CancellationToken): McpStdioDefinitionLike[];
    }
  ) => vscode.Disposable;
}

function mcpApi(): { register: NonNullable<McpLmApi['registerMcpServerDefinitionProvider']>; Ctor: McpStdioCtor } | undefined {
  const api = vscode as unknown as { lm?: McpLmApi; McpStdioServerDefinition?: McpStdioCtor };
  const register = api.lm?.registerMcpServerDefinitionProvider;
  return typeof register === 'function' && typeof api.McpStdioServerDefinition === 'function'
    ? { register: register.bind(api.lm), Ctor: api.McpStdioServerDefinition }
    : undefined;
}

function isCursor(): boolean {
  return /cursor/i.test(vscode.env.appName);
}

/** VS Code reads `.vscode/mcp.json` from 1.99 on. */
function vscodeSupportsMcpJson(): boolean {
  const [major, minor] = vscode.version.split('.').map((n) => Number.parseInt(n, 10));
  return major > 1 || (major === 1 && minor >= 99);
}

export interface AiConnectState {
  /** The provider was registered (VS Code 1.101+, not Cursor). */
  providerRegistered: boolean;
  serverFile: string;
  version: string;
  lastLauncherInstall?: InstallResult;
}

export class AiConnect implements vscode.Disposable {
  private readonly disposables: vscode.Disposable[] = [];
  private readonly changed = new vscode.EventEmitter<void>();
  private readonly previews = new Map<string, string>();
  readonly state: AiConnectState;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly log: (message: string) => void
  ) {
    const version = (context.extension?.packageJSON as { version?: string } | undefined)?.version ?? '0.0.0';
    this.state = { providerRegistered: false, serverFile: context.asAbsolutePath(path.join('dist', 'mcp.js')), version };

    this.disposables.push(
      this.changed,
      vscode.workspace.registerTextDocumentContentProvider(PREVIEW_SCHEME, {
        provideTextDocumentContent: (uri) => this.previews.get(uri.toString()) ?? '',
      })
    );
    this.registerProvider();
    this.refreshLauncher();
  }

  dispose(): void {
    for (const d of this.disposables) {
      d.dispose();
    }
  }

  /** VS Code 1.101+: offer the server to Copilot and other MCP clients in the editor. */
  private registerProvider(): void {
    const api = mcpApi();
    if (!api || isCursor()) {
      return;
    }
    try {
      this.disposables.push(
        api.register(MCP_PROVIDER_ID, {
          onDidChangeMcpServerDefinitions: this.changed.event,
          provideMcpServerDefinitions: () => {
            // Run the bundled script with the editor's own Node.js runtime.
            const definition = new api.Ctor(
              'Angular Code Quality',
              process.execPath,
              [this.state.serverFile],
              { ELECTRON_RUN_AS_NODE: '1' },
              this.state.version
            );
            const folder = vscode.workspace.workspaceFolders?.[0];
            if (folder) {
              definition.cwd = folder.uri;
            }
            return [definition];
          },
        }),
        vscode.workspace.onDidChangeWorkspaceFolders(() => this.changed.fire())
      );
      this.state.providerRegistered = true;
    } catch (err) {
      this.log(`MCP: couldn't register the server provider (${String(err)}).`);
    }
  }

  /**
   * Once the user has connected a file-based AI tool, keep the stable launcher
   * copy in step with this extension (never downgrading a newer copy that another
   * editor installed).
   */
  private refreshLauncher(): void {
    if (!launcherInstalled()) {
      return;
    }
    try {
      const result = installLauncher(this.state.serverFile, this.state.version, `${vscode.env.appName} ${vscode.version}`);
      this.state.lastLauncherInstall = result;
      if (result.action === 'updated') {
        this.log(`MCP: updated the server in ${LAUNCHER_DIR} to v${result.version}.`);
      }
    } catch (err) {
      this.log(`MCP: couldn't update the server in ${LAUNCHER_DIR} (${String(err)}).`);
    }
  }

  private ensureLauncher(): InstallResult {
    const result = installLauncher(this.state.serverFile, this.state.version, `${vscode.env.appName} ${vscode.version}`);
    this.state.lastLauncherInstall = result;
    return result;
  }

  /** The "Connect AI tools" command. */
  async connect(folder: vscode.WorkspaceFolder | undefined): Promise<void> {
    type Pick = vscode.QuickPickItem & { target: 'vscode' | 'cursor' | 'claude' };
    const vscodeDetail = this.state.providerRegistered
      ? 'Built in: VS Code finds the server through this extension. Nothing is written to your project.'
      : vscodeSupportsMcpJson()
        ? `Adds the server to ${CONFIG_FILES.vscode} in this project (keeps your other servers).`
        : 'Needs VS Code 1.99 or newer.';
    const items: Pick[] = [
      { target: 'vscode', label: '$(comment-discussion) VS Code + GitHub Copilot', detail: vscodeDetail },
      { target: 'cursor', label: '$(hubot) Cursor', detail: `Adds the server to ${CONFIG_FILES.cursor} in this project (keeps your other servers).` },
      { target: 'claude', label: '$(terminal) Claude Code', detail: 'Shows the `claude mcp add` command to run in this project. Saved in your own Claude Code settings.' },
    ];
    if (isCursor()) {
      items.unshift(...items.splice(1, 1));
    }
    const picked = await vscode.window.showQuickPick(items, {
      title: 'Connect AI tools to Angular Code Quality',
      placeHolder: 'Which AI tool should be able to run the checks?',
    });
    if (!picked) {
      return;
    }
    if (picked.target === 'claude') {
      await this.connectClaudeCode(folder);
      return;
    }
    if (picked.target === 'vscode' && this.state.providerRegistered) {
      const choice = await vscode.window.showInformationMessage(
        'Angular Code Quality is already available to Copilot in VS Code: open Chat in Agent mode, and turn on "Angular Code Quality" in the tools picker if it is off.',
        'Open Chat'
      );
      if (choice) {
        void vscode.commands.executeCommand('workbench.action.chat.open');
      }
      return;
    }
    if (picked.target === 'vscode' && !vscodeSupportsMcpJson()) {
      void vscode.window.showWarningMessage(
        `VS Code ${vscode.version} doesn't support MCP servers. Update VS Code to 1.99 or newer to use the checks from Copilot.`
      );
      return;
    }
    if (!folder) {
      return;
    }
    await this.writeConfigFile(folder, picked.target);
  }

  private async writeConfigFile(folder: vscode.WorkspaceFolder, target: ConfigTarget): Promise<void> {
    const rel = CONFIG_FILES[target];
    const file = path.join(folder.uri.fsPath, ...rel.split('/'));
    const read = (): string | undefined => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : undefined);
    const before = read();
    const merged = mergeServerConfig(before, target);
    if (!merged.ok) {
      const choice = await vscode.window.showErrorMessage(merged.error, 'Open file');
      if (choice) {
        void vscode.window.showTextDocument(vscode.Uri.file(file));
      }
      return;
    }
    if (merged.status === 'unchanged') {
      this.ensureLauncher();
      void vscode.window.showInformationMessage(`Angular Code Quality is already set up in ${rel}.`);
      return;
    }

    // Preview: the file as it is (or empty) next to the file as it would be.
    const stamp = Date.now();
    const left = vscode.Uri.parse(`${PREVIEW_SCHEME}:/current/${rel}?${stamp}`);
    const right = vscode.Uri.parse(`${PREVIEW_SCHEME}:/proposed/${rel}?${stamp}`);
    this.previews.set(left.toString(), before ?? '');
    this.previews.set(right.toString(), merged.text);
    await vscode.commands.executeCommand('vscode.diff', left, right, `${rel} (preview: ${before === undefined ? 'new file' : 'current ↔ proposed'})`, {
      preview: true,
    });

    const kept = merged.otherServers.length
      ? ` Your other servers (${merged.otherServers.join(', ')}) stay as they are.`
      : '';
    const choice = await vscode.window.showInformationMessage(
      `${merged.status === 'replaced' ? 'Update' : 'Add'} the "${MCP_SERVER_NAME}" server in ${rel}?`,
      {
        modal: true,
        detail:
          `The entry uses \${userHome} and \${workspaceFolder} instead of paths from this computer, so the file is safe to commit. ` +
          `The server itself is copied to ~/.angular-code-quality/mcp and kept up to date by the extension.${kept}`,
      },
      'Save'
    );
    this.previews.delete(left.toString());
    this.previews.delete(right.toString());
    await this.closePreview(right);
    if (choice !== 'Save') {
      return;
    }
    if (read() !== before) {
      void vscode.window.showWarningMessage(`${rel} changed while the preview was open. Nothing was saved; run Connect AI tools again.`);
      return;
    }
    try {
      this.ensureLauncher();
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, merged.text, 'utf8');
    } catch (err) {
      void vscode.window.showErrorMessage(`Couldn't save ${rel}: ${String(err)}`);
      return;
    }
    const next =
      target === 'cursor'
        ? 'In Cursor, open Settings → MCP (Tools & Integrations) and make sure "angular-code-quality" is enabled.'
        : 'In VS Code, open Chat in Agent mode; start the server from the tools picker or from .vscode/mcp.json.';
    const open = await vscode.window.showInformationMessage(`Saved ${rel}. ${next}`, 'Open file');
    if (open) {
      void vscode.window.showTextDocument(vscode.Uri.file(file));
    }
  }

  private async closePreview(uri: vscode.Uri): Promise<void> {
    const tabGroups = (vscode.window as unknown as { tabGroups?: { all: { tabs: { input: unknown }[] }[]; close(tab: unknown): Thenable<boolean> } }).tabGroups;
    if (!tabGroups) {
      return;
    }
    for (const group of tabGroups.all) {
      for (const tab of group.tabs) {
        const input = tab.input as { modified?: vscode.Uri } | undefined;
        if (input?.modified?.toString() === uri.toString()) {
          await tabGroups.close(tab);
        }
      }
    }
  }

  private async connectClaudeCode(folder: vscode.WorkspaceFolder | undefined): Promise<void> {
    const launcherFile = path.join(LAUNCHER_DIR, 'server.js');
    const command = claudeCodeCommand(launcherFile);
    const choice = await vscode.window.showInformationMessage(
      'Connect Claude Code',
      {
        modal: true,
        detail:
          `Run this in a terminal in your project folder:\n\n${command}\n\n` +
          '"--scope local" saves it in your own Claude Code settings for this project, not in the repository. ' +
          'The server is copied to ~/.angular-code-quality/mcp and kept up to date by the extension.',
      },
      'Copy command',
      'Paste into a terminal'
    );
    if (!choice) {
      return;
    }
    try {
      this.ensureLauncher();
    } catch (err) {
      void vscode.window.showErrorMessage(`Couldn't install the MCP server in ${LAUNCHER_DIR}: ${String(err)}`);
      return;
    }
    if (choice === 'Copy command') {
      await vscode.env.clipboard.writeText(command);
      void vscode.window.showInformationMessage('Copied. Run it in your project folder, then check with "claude mcp list".');
      return;
    }
    const terminal = vscode.window.createTerminal({ name: 'Claude Code setup', cwd: folder?.uri });
    terminal.show();
    // Not executed: the user reviews it and presses Enter.
    terminal.sendText(command, false);
  }

  /** For diagnostics and tests. */
  info(): Record<string, unknown> {
    return { ...this.state, launcher: readLauncherMeta() ?? null, launcherDir: LAUNCHER_DIR };
  }
}
