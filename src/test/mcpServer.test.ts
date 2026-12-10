import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ChildProcess, spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { McpServer, ToolDefinition, fileUriToPath } from '../mcp/protocol';

type Msg = Record<string, any>;

/** A server wired to an in-memory "client". */
function harness(tools: ToolDefinition[] = []) {
  const sent: Msg[] = [];
  const server = new McpServer({ name: 'test', title: 'Test', version: '1.2.3' }, tools, (line) =>
    sent.push(JSON.parse(line))
  );
  const send = (msg: Msg): void => server.receive(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
  const next = async (pred: (m: Msg) => boolean): Promise<Msg> => {
    for (let i = 0; i < 200; i++) {
      const found = sent.find(pred);
      if (found) {
        return found;
      }
      await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error('no message');
  };
  return { server, sent, send, next };
}

const echo: ToolDefinition = {
  name: 'echo',
  title: 'Echo',
  description: 'echo',
  inputSchema: { type: 'object' },
  annotations: { readOnlyHint: true },
  handler: async (args, ctx) => {
    ctx.progress(1, 2, 'half');
    return { content: [{ type: 'text', text: String(args.say) }], structuredContent: { said: args.say } };
  },
};

test('initialize negotiates the protocol version and lists tools', async () => {
  const { send, next } = harness([echo]);
  send({ id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {} } });
  const init = await next((m) => m.id === 1);
  assert.equal(init.result.protocolVersion, '2025-03-26');
  assert.deepEqual(init.result.serverInfo, { name: 'test', title: 'Test', version: '1.2.3' });
  assert.ok(init.result.capabilities.tools);

  send({ id: 2, method: 'initialize', params: { protocolVersion: '2099-01-01' } });
  assert.equal((await next((m) => m.id === 2)).result.protocolVersion, '2025-06-18', 'unknown version → our latest');

  send({ id: 3, method: 'tools/list' });
  const list = await next((m) => m.id === 3);
  assert.deepEqual(list.result.tools.map((t: Msg) => t.name), ['echo']);
  assert.equal(list.result.tools[0].annotations.readOnlyHint, true);
});

test('tools/call returns content, structured content (2025-06-18) and progress', async () => {
  const { send, next, sent } = harness([echo]);
  send({ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
  send({ id: 2, method: 'tools/call', params: { name: 'echo', arguments: { say: 'hi' }, _meta: { progressToken: 'p' } } });
  const res = await next((m) => m.id === 2);
  assert.equal(res.result.content[0].text, 'hi');
  assert.deepEqual(res.result.structuredContent, { said: 'hi' });
  assert.equal(res.result.isError, false);
  assert.ok(sent.some((m) => m.method === 'notifications/progress' && m.params.progressToken === 'p'));
});

test('older protocol: no structured content; errors for unknown methods, tools and bad JSON', async () => {
  const { send, next, server } = harness([echo]);
  send({ id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } });
  send({ id: 2, method: 'tools/call', params: { name: 'echo', arguments: { say: 'x' } } });
  assert.equal((await next((m) => m.id === 2)).result.structuredContent, undefined);

  send({ id: 3, method: 'resources/list' });
  assert.equal((await next((m) => m.id === 3)).error.code, -32601);
  send({ id: 4, method: 'tools/call', params: { name: 'nope' } });
  assert.equal((await next((m) => m.id === 4)).error.code, -32602);
  server.receive('{not json\n');
  assert.equal((await next((m) => m.error?.code === -32700)).id, null);
  send({ id: 5, method: 'ping' });
  assert.deepEqual((await next((m) => m.id === 5)).result, {});
});

test('cancellation aborts the tool and suppresses its response', async () => {
  let aborted = false;
  const slow: ToolDefinition = {
    ...echo,
    name: 'slow',
    handler: (_args, ctx) =>
      new Promise((resolve) => {
        ctx.signal.addEventListener('abort', () => {
          aborted = true;
          resolve({ content: [{ type: 'text', text: 'late' }] });
        });
      }),
  };
  const { send, sent } = harness([slow]);
  send({ id: 7, method: 'tools/call', params: { name: 'slow' } });
  send({ method: 'notifications/cancelled', params: { requestId: 7 } });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(aborted, true);
  assert.equal(sent.some((m) => m.id === 7), false);
});

test('roots are asked from clients that support them', async () => {
  let roots: string[] = [];
  const tool: ToolDefinition = { ...echo, name: 'roots', handler: async (_a, ctx) => ((roots = await ctx.roots()), { content: [] }) };
  const { send, next } = harness([tool]);
  send({ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: { roots: {} } } });
  send({ id: 2, method: 'tools/call', params: { name: 'roots' } });
  const ask = await next((m) => m.method === 'roots/list');
  const uri = process.platform === 'win32' ? 'file:///c%3A/work/app' : 'file:///work/app';
  send({ id: ask.id, result: { roots: [{ uri }] } });
  await next((m) => m.id === 2);
  assert.deepEqual(roots, [process.platform === 'win32' ? 'c:\\work\\app' : '/work/app']);
  assert.equal(fileUriToPath('https://x'), undefined);
});

// --- The real server process ---------------------------------------------------------

function startServer(workspace: string): { child: ChildProcess; call(method: string, params?: Msg): Promise<Msg> } {
  const main = path.join(__dirname, '..', 'mcp', 'main.js');
  const child = spawn(process.execPath, [main, '--workspace', workspace], { stdio: ['pipe', 'pipe', 'pipe'] });
  let buffer = '';
  const waiting = new Map<number, (m: Msg) => void>();
  child.stdout!.on('data', (chunk) => {
    buffer += chunk;
    let i;
    while ((i = buffer.indexOf('\n')) >= 0) {
      const msg = JSON.parse(buffer.slice(0, i));
      buffer = buffer.slice(i + 1);
      waiting.get(msg.id)?.(msg);
    }
  });
  let id = 0;
  return {
    child,
    call: (method, params) =>
      new Promise((resolve) => {
        const n = ++id;
        waiting.set(n, resolve);
        child.stdin!.write(JSON.stringify({ jsonrpc: '2.0', id: n, method, params }) + '\n');
      }),
  };
}

test('server process: clear statuses when nothing can be verified', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acq-mcp-'));
  fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"x"}');
  const { child, call } = startServer(dir);
  try {
    const init = await call('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
    assert.equal(init.result.serverInfo.name, 'angular-code-quality');
    const names = (await call('tools/list')).result.tools.map((t: Msg) => t.name).sort();
    assert.deepEqual(names, ['check_changes', 'list_tools', 'run_checks']);

    const list = await call('tools/call', { name: 'list_tools', arguments: {} });
    assert.equal(list.result.structuredContent.status, 'ok');
    assert.equal(list.result.structuredContent.git.repository, false);

    const changes = await call('tools/call', { name: 'check_changes', arguments: {} });
    assert.equal(changes.result.isError, true);
    assert.equal(changes.result.structuredContent.status, 'not-a-git-repo');

    const all = await call('tools/call', { name: 'run_checks', arguments: {} });
    assert.equal(all.result.isError, true);
    assert.equal(all.result.structuredContent.status, 'no-tools');
    assert.match(all.result.content[0].text, /Nothing is known about the code/);

    const bad = await call('tools/call', { name: 'run_checks', arguments: { folder: 'relative/path' } });
    assert.equal(bad.result.structuredContent.status, 'invalid-folder');
  } finally {
    child.kill();
  }
});
