import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';

const EXTENSION_ID = 'arul1998.angular-code-quality-toolkit';

// The commands the extension contributes (must match package.json).
const CONTRIBUTED_COMMANDS = [
  'angularCodeQualityToolkit.runDepcheck',
  'angularCodeQualityToolkit.checkChanges',
  'angularCodeQualityToolkit.connectAiTools',
  'angularCodeQualityToolkit.openFinding',
  'angularCodeQualityToolkit.findingsShowChanges',
  'angularCodeQualityToolkit.findingsShowAll',
  'angularCodeQualityToolkit.findingsRefresh',
  'angularCodeQualityToolkit.runTsPrune',
  'angularCodeQualityToolkit.runEslint',
  'angularCodeQualityToolkit.runStylelint',
  'angularCodeQualityToolkit.runKnip',
  'angularCodeQualityToolkit.runTemplateLint',
  'angularCodeQualityToolkit.runMadge',
  'angularCodeQualityToolkit.exportReport',
  'angularCodeQualityToolkit.fixEslint',
  'angularCodeQualityToolkit.fixStylelint',
  'angularCodeQualityToolkit.addEslintToAngular',
  'angularCodeQualityToolkit.runAllChecks',
  'angularCodeQualityToolkit.clearDiagnostics',
  'angularCodeQualityToolkit.selectProject',
  'angularCodeQualityToolkit.removeUnusedDependency',
  'angularCodeQualityToolkit.removeUnusedExport',
  'angularCodeQualityToolkit.setupTools',
  'angularCodeQualityToolkit.openSettings',
  'angularCodeQualityToolkit.openWalkthrough',
  'angularCodeQualityToolkit.refreshTools',
  'angularCodeQualityToolkit.runTool',
  'angularCodeQualityToolkit.fixTool',
  'angularCodeQualityToolkit.installTool',
  'angularCodeQualityToolkit.runAngularChecks',
  'angularCodeQualityToolkit.showHealthReport',
  'angularCodeQualityToolkit.exportHtmlReport',
  'angularCodeQualityToolkit.createBaseline',
  'angularCodeQualityToolkit.clearBaseline',
  'angularCodeQualityToolkit.toggleChangedFilesOnly',
  'angularCodeQualityToolkit.fixFile',
  'angularCodeQualityToolkit.deleteUnusedFile',
  'angularCodeQualityToolkit.ignoreDependency',
];

suite('Angular Code Quality Toolkit — integration', () => {
  test('extension is present and activates', async () => {
    const extension = vscode.extensions.getExtension(EXTENSION_ID);
    assert.ok(extension, `Extension ${EXTENSION_ID} should be installed in the test host`);
    await extension!.activate();
    assert.strictEqual(extension!.isActive, true, 'Extension should be active after activate()');
  });

  test('every contributed command is registered', async () => {
    // Activation is what registers the commands, so ensure it has run.
    await vscode.extensions.getExtension(EXTENSION_ID)!.activate();
    const registered = new Set(await vscode.commands.getCommands(true));
    for (const command of CONTRIBUTED_COMMANDS) {
      assert.ok(registered.has(command), `Command not registered: ${command}`);
    }
  });

  test('package.json command declarations match the registered commands', async () => {
    const extension = vscode.extensions.getExtension(EXTENSION_ID)!;
    const declared = (extension.packageJSON.contributes?.commands ?? []).map(
      (c: { command: string }) => c.command
    );
    assert.deepStrictEqual(
      [...declared].sort(),
      [...CONTRIBUTED_COMMANDS].sort(),
      'package.json commands should exactly match the expected set'
    );
  });

  test('activates on its own in Angular / Nx workspaces', () => {
    const extension = vscode.extensions.getExtension(EXTENSION_ID)!;
    const events: string[] = extension.packageJSON.activationEvents ?? [];
    assert.ok(events.includes('workspaceContains:angular.json'));
    assert.ok(events.includes('workspaceContains:nx.json'));
  });

  test('contributes the Code Quality sidebar view and walkthrough', () => {
    const contributes = vscode.extensions.getExtension(EXTENSION_ID)!.packageJSON.contributes;
    const views = contributes.views?.angularCodeQuality ?? [];
    assert.ok(views.some((v: { id: string }) => v.id === 'angularCodeQuality.tools'));
    assert.ok(views.some((v: { id: string }) => v.id === 'angularCodeQuality.findings'));
    assert.ok(
      (contributes.walkthroughs ?? []).some((w: { id: string }) => w.id === 'gettingStarted')
    );
  });

  test('sidebar row commands ignore invalid arguments', async () => {
    await vscode.extensions.getExtension(EXTENSION_ID)!.activate();
    for (const command of [
      'angularCodeQualityToolkit.runTool',
      'angularCodeQualityToolkit.fixTool',
      'angularCodeQualityToolkit.installTool',
      'angularCodeQualityToolkit.fixFile',
      'angularCodeQualityToolkit.deleteUnusedFile',
      'angularCodeQualityToolkit.ignoreDependency',
    ]) {
      await assert.doesNotReject(
        Promise.resolve(vscode.commands.executeCommand(command, 'not-a-tool'))
      );
    }
  });

  test('openFinding opens the file with the finding selected', async () => {
    await vscode.extensions.getExtension(EXTENSION_ID)!.activate();
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'acq-itest-')), 'a.component.ts');
    fs.writeFileSync(file, ['line 1', 'line 2', '  const value = 1;', 'line 4'].join('\n'));
    await vscode.commands.executeCommand('angularCodeQualityToolkit.openFinding', vscode.Uri.file(file), 2, 2, 2, 7);
    const editor = vscode.window.activeTextEditor;
    assert.ok(editor, 'an editor should be open');
    assert.strictEqual(editor!.document.uri.fsPath.toLowerCase(), file.toLowerCase());
    assert.deepStrictEqual(
      [editor!.selection.start.line, editor!.selection.start.character, editor!.selection.end.character],
      [2, 2, 7]
    );
    // Out-of-range positions are clamped rather than rejected; junk arguments are ignored.
    await assert.doesNotReject(
      Promise.resolve(vscode.commands.executeCommand('angularCodeQualityToolkit.openFinding', vscode.Uri.file(file), 99, 99))
    );
    await assert.doesNotReject(
      Promise.resolve(vscode.commands.executeCommand('angularCodeQualityToolkit.openFinding', 'nope', 'x'))
    );
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  });

  test('findings scope toggles and refresh run without throwing', async () => {
    await vscode.extensions.getExtension(EXTENSION_ID)!.activate();
    for (const command of ['findingsShowChanges', 'findingsRefresh', 'findingsShowAll']) {
      await assert.doesNotReject(Promise.resolve(vscode.commands.executeCommand(`angularCodeQualityToolkit.${command}`)));
    }
  });

  test('MCP: the bundled server exists and the provider is registered where the API exists', async () => {
    const extension = vscode.extensions.getExtension(EXTENSION_ID)!;
    await extension.activate();
    const providers = extension.packageJSON.contributes?.mcpServerDefinitionProviders ?? [];
    assert.ok(providers.some((p: { id: string }) => p.id === 'angularCodeQuality.mcp'));
    const info = (await vscode.commands.executeCommand('angularCodeQualityToolkit.mcpInfo')) as {
      providerRegistered: boolean;
      serverFile: string;
      version: string;
    };
    assert.ok(fs.existsSync(info.serverFile), `missing ${info.serverFile}`);
    assert.strictEqual(info.version, extension.packageJSON.version);
    const hasApi = typeof (vscode as unknown as { lm?: { registerMcpServerDefinitionProvider?: unknown } }).lm
      ?.registerMcpServerDefinitionProvider === 'function';
    assert.strictEqual(info.providerRegistered, hasApi && !/cursor/i.test(vscode.env.appName));
  });

  test('clearDiagnostics runs without throwing', async () => {
    await vscode.extensions.getExtension(EXTENSION_ID)!.activate();
    // Should be safe to invoke with no workspace/tools present.
    await assert.doesNotReject(
      Promise.resolve(
        vscode.commands.executeCommand('angularCodeQualityToolkit.clearDiagnostics')
      )
    );
  });
});
