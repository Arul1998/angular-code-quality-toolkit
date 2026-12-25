import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { buildBaseline } from '../baseline';
import { ParsedIssue, ToolKey } from '../diagnostics';
import { runChecks } from '../engine/checks';
import { filterIssues } from '../engine/filters';
import { readWorkspaceSettings } from '../engine/settings';
import { FindingsStore } from '../findingsStore';

const issue = (file: string, line: number, message: string): ParsedIssue => ({ file, line, column: 0, severity: 'error', message });
const messages = (issues: readonly ParsedIssue[]): string[] => issues.map((i) => i.message);

test('store: a template problem from both tools is shown once, under Templates', () => {
  const store = new FindingsStore(true);
  const events: (readonly ToolKey[])[] = [];
  store.onDidChange((c) => events.push(c.tools));
  store.commit(store.beginScan('/w', 'eslint'), [issue('/w/a.html', 1, 'banana'), issue('/w/a.html', 2, 'only eslint'), issue('/w/a.ts', 1, 'banana')]);
  assert.equal(store.count('eslint').count, 3, 'ESLint alone: everything is shown');

  store.commit(store.beginScan('/w', 'angular-template'), [issue('/W/a.html', 1, 'banana'), issue('/w/a.html', 9, 'banana')]);
  assert.deepEqual(messages(store.get('/w', 'eslint')), ['only eslint', 'banana']);
  assert.deepEqual(store.count('eslint', '/w'), { count: 2, errors: 2 });
  assert.equal(store.count('angular-template').count, 2);
  assert.equal(store.getReported('/w', 'eslint').length, 3);
  // The Problems panel must redraw ESLint too when Templates changes.
  assert.deepEqual(events[1], ['angular-template', 'eslint']);

  store.clear('/w', ['angular-template']);
  assert.equal(store.count('eslint').count, 3, 'without Templates results, ESLint shows its own again');
});

test('baseline: a template problem baselined under one tool is hidden for both', () => {
  const cwd = path.resolve('/w');
  const html = path.join(cwd, 'a.html');
  const ts = path.join(cwd, 'a.ts');
  const kept = (entries: { tool: string; file: string; message: string }[], tool: ToolKey, issues: ParsedIssue[]) =>
    filterIssues(cwd, tool, issues, { baseline: buildBaseline(entries, ''), caseInsensitive: false }).kept.length;
  const e = (tool: string, file = 'a.html') => ({ tool, file, message: 'banana' });

  assert.equal(kept([e('eslint')], 'angular-template', [issue(html, 1, 'banana')]), 0);
  assert.equal(kept([e('angular-template')], 'eslint', [issue(html, 1, 'banana')]), 0);
  // Recorded under both: still one problem, so a second one is new.
  assert.equal(kept([e('eslint'), e('angular-template')], 'angular-template', [issue(html, 1, 'banana'), issue(html, 2, 'banana')]), 1);
  // Only templates are shared, and only between these two tools.
  assert.equal(kept([e('angular-template', 'a.ts')], 'eslint', [issue(ts, 1, 'banana')]), 1);
  assert.equal(kept([e('eslint')], 'stylelint', [issue(html, 1, 'banana')]), 1);
});

test('headless check: the same template problem is reported and counted once', async () => {
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'acq-dup-')));
  const write = (rel: string, text: string): void => {
    fs.mkdirSync(path.dirname(path.join(cwd, rel)), { recursive: true });
    fs.writeFileSync(path.join(cwd, rel), text, { mode: 0o755 });
  };
  write('package.json', JSON.stringify({ name: 'app', scripts: { lint: 'ng lint' } }));
  write('angular.json', JSON.stringify({ projects: { app: { projectType: 'application', root: '', sourceRoot: 'src', architect: {
    lint: { builder: '@angular-eslint/builder:lint', options: { lintFilePatterns: ['src/**/*.ts', 'src/**/*.html'] } } } } } }));
  write('.eslintrc.json', '{}');
  write('.vscode/settings.json', JSON.stringify({ 'angularCodeQuality.checks': ['eslint', 'angular-template'] }));
  write('src/a.ts', '');
  write('src/a.html', '');
  for (const pkg of ['@angular-eslint/eslint-plugin-template', '@angular-eslint/template-parser']) {
    write(`node_modules/${pkg}/package.json`, '{"version":"19.0.0"}');
  }
  write('node_modules/eslint/package.json', JSON.stringify({ name: 'eslint', version: '9.22.0', bin: { eslint: 'eslint.js' } }));
  write('node_modules/eslint/eslint.js', `const files = process.argv.slice(2).filter((a) => !a.startsWith('--') && a !== 'json');
console.log(JSON.stringify(files.map((f) => ({ filePath: require('path').resolve(f), messages: [{ line: 1, column: 1, severity: 2, message: 'Bad' }] }))));
process.exit(1);`);
  write('node_modules/.bin/eslint.cmd', '@node "%~dp0\\..\\eslint\\eslint.js" %*\r\n');
  write('node_modules/.bin/eslint', '#!/bin/sh\nexec node "$(dirname "$0")/../eslint/eslint.js" "$@"\n');

  const run = await runChecks({
    cwd,
    settings: await readWorkspaceSettings(cwd),
    changedFiles: [path.join(cwd, 'src', 'a.ts'), path.join(cwd, 'src', 'a.html')],
    caseInsensitive: process.platform !== 'linux',
    requireInstalled: true,
  });
  assert.deepEqual(run.tools.map((t) => [t.tool, t.status, t.findings]), [['eslint', 'ok', 1], ['angular-template', 'ok', 1]]);
  assert.deepEqual(run.findings.map((f) => [f.tool, path.basename(f.issue.file)]), [['eslint', 'a.ts'], ['angular-template', 'a.html']]);
});
