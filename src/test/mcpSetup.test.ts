import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { MCP_SERVER_NAME, claudeCodeCommand, mergeServerConfig, serverEntry } from '../mcp/config';
import { compareVersions, installLauncher, readLauncherMeta } from '../mcp/launcher';

// --- Config files ------------------------------------------------------------------

test('Cursor config: a new file gets just our server, with no machine-specific paths', () => {
  const merged = mergeServerConfig(undefined, 'cursor');
  assert.ok(merged.ok);
  assert.equal(merged.status, 'added');
  const data = JSON.parse(merged.text);
  assert.deepEqual(Object.keys(data), ['mcpServers']);
  assert.deepEqual(data.mcpServers[MCP_SERVER_NAME], serverEntry('cursor'));
  assert.doesNotMatch(merged.text, /[A-Za-z]:\\|\/Users\/|\/home\//, 'no absolute paths');
  assert.match(merged.text, /\$\{userHome\}\/\.angular-code-quality\/mcp\/server\.js/);
});

test('config merge keeps other servers, comments and indentation', () => {
  const existing = `{
    // shared servers
    "servers": {
        "github": { "type": "http", "url": "https://example.com/mcp" }
    },
    "inputs": []
}
`;
  const merged = mergeServerConfig(existing, 'vscode');
  assert.ok(merged.ok);
  assert.equal(merged.status, 'added');
  assert.deepEqual(merged.otherServers, ['github']);
  assert.match(merged.text, /\/\/ shared servers/);
  assert.match(merged.text, /"github": \{ "type": "http"/);
  assert.match(merged.text, /\n {8}"angular-code-quality": \{/, 'uses the file\'s 4-space indent');
  assert.equal(JSON.parse(merged.text.replace(/\/\/.*$/m, '')).servers[MCP_SERVER_NAME].type, 'stdio');

  const again = mergeServerConfig(merged.text, 'vscode');
  assert.ok(again.ok);
  assert.equal(again.status, 'unchanged');
});

test('config merge replaces an outdated entry of ours and refuses broken files', () => {
  const outdated = JSON.stringify({ mcpServers: { [MCP_SERVER_NAME]: { command: 'node', args: ['C:/old/path.js'] } } });
  const replaced = mergeServerConfig(outdated, 'cursor');
  assert.ok(replaced.ok);
  assert.equal(replaced.status, 'replaced');
  assert.doesNotMatch(replaced.text, /old\/path/);

  assert.equal(mergeServerConfig('{ "mcpServers": ', 'cursor').ok, false);
  assert.equal(mergeServerConfig('[]', 'cursor').ok, false);
  assert.equal(mergeServerConfig('{ "mcpServers": [] }', 'cursor').ok, false);
});

test('Claude Code command uses local scope', () => {
  assert.equal(
    claudeCodeCommand('/home/me/.angular-code-quality/mcp/server.js'),
    `claude mcp add --scope local ${MCP_SERVER_NAME} -- node /home/me/.angular-code-quality/mcp/server.js`
  );
  assert.match(claudeCodeCommand('C:\\Users\\A B\\server.js'), /node "C:\\Users\\A B\\server.js"$/);
});

// --- Launcher ----------------------------------------------------------------------

test('compareVersions', () => {
  assert.equal(compareVersions('0.12.0', '0.11.9'), 1);
  assert.equal(compareVersions('0.12.0', '0.12.0'), 0);
  assert.equal(compareVersions('0.12.0-beta.1', '0.12.0'), -1);
  assert.equal(compareVersions('1.0.0', '0.99.0'), 1);
});

test('launcher: installs, skips identical copies, updates to newer, never downgrades', () => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'acq-launcher-')), 'mcp');
  const src = (content: string): string => {
    const file = path.join(path.dirname(dir), `bundle-${content}.js`);
    fs.writeFileSync(file, content);
    return file;
  };
  const target = path.join(dir, 'server.js');

  assert.equal(installLauncher(src('v1'), '0.12.0', 'test', dir).action, 'installed');
  assert.equal(readLauncherMeta(dir)?.version, '0.12.0');
  assert.equal(installLauncher(src('v1'), '0.12.0', 'test', dir).action, 'unchanged');
  assert.equal(installLauncher(src('v1b'), '0.12.0', 'test', dir).action, 'updated', 'same version, new build');
  assert.equal(installLauncher(src('v2'), '0.13.0', 'test', dir).action, 'updated');
  assert.equal(fs.readFileSync(target, 'utf8'), 'v2');

  const older = installLauncher(src('v1'), '0.12.0', 'other editor', dir);
  assert.equal(older.action, 'kept-newer');
  assert.equal(older.version, '0.13.0');
  assert.equal(fs.readFileSync(target, 'utf8'), 'v2');
});
