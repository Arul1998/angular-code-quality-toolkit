import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { buildBaseline } from '../baseline';
import { pathKey } from '../changedFiles';
import { ParsedIssue } from '../diagnostics';
import { filterIssues, loadBaselineFile } from '../engine/filters';
import { DEFAULT_CHECK_SETTINGS, readWorkspaceSettings, settingsFromObject, toPlanSettings } from '../engine/settings';

function folder(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acq-settings-'));
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), content);
  }
  return dir;
}

test('workspace settings: JSON with comments and trailing commas; only valid values apply', async () => {
  const dir = folder({
    '.vscode/settings.json': `{
      // team settings
      "angularCodeQuality.checks": ["eslint", "knip"],
      "angularCodeQuality.changedFilesBase": "origin/main",
      "angularCodeQuality.packageManager": "nope",
      "angularCodeQuality.onlyChangedFiles": "yes",
      "angularCodeQuality.tsPrune.tsconfigPath": "apps/web/tsconfig.json",
      "editor.tabSize": 2,
    }`,
  });
  const resolved = await readWorkspaceSettings(dir);
  assert.deepEqual(resolved.settings.checks, ['eslint', 'knip']);
  assert.equal(resolved.settings.changedFilesBase, 'origin/main');
  assert.equal(resolved.settings.packageManager, 'auto', 'invalid enum value ignored');
  assert.equal(resolved.settings.onlyChangedFiles, false, 'wrong type ignored');
  assert.equal(resolved.invalid, undefined);
  const plan = toPlanSettings(resolved);
  assert.equal(plan.tsconfigPath, 'apps/web/tsconfig.json');
  assert.equal(plan.tsconfigPathExplicit, true);
  assert.equal(plan.stylelintGlobsExplicit, false);
});

test('workspace settings: defaults when the file is missing or broken', async () => {
  assert.deepEqual((await readWorkspaceSettings(folder({}))).settings, DEFAULT_CHECK_SETTINGS);
  const broken = await readWorkspaceSettings(folder({ '.vscode/settings.json': 'not json' }));
  assert.equal(broken.invalid, true);
  assert.deepEqual(broken.settings, DEFAULT_CHECK_SETTINGS);
  assert.deepEqual(settingsFromObject(null).settings, DEFAULT_CHECK_SETTINGS);
});

test('filters: baseline first, then the changed-files scope', async () => {
  const dir = folder({});
  const issue = (rel: string, message: string): ParsedIssue => ({
    file: path.join(dir, rel),
    line: 0,
    column: 0,
    message,
    severity: 'warning',
  });
  const issues = [issue('a.ts', 'old'), issue('a.ts', 'new'), issue('b.ts', 'new')];
  const baseline = buildBaseline([{ tool: 'eslint', file: 'a.ts', message: 'old' }], 'now');
  const changed = new Set([pathKey(path.join(dir, 'a.ts'), false)]);

  const result = filterIssues(dir, 'eslint', issues, { baseline, changed, caseInsensitive: false });
  assert.deepEqual(result.kept.map((i) => i.message), ['new']);
  assert.equal(result.baselineHidden, 1);
  assert.equal(result.outsideChanged, 1);

  const otherTool = filterIssues(dir, 'stylelint', issues, { baseline, caseInsensitive: false });
  assert.equal(otherTool.kept.length, 3, 'the baseline is per tool');
});

test('baseline file: none, invalid and ok', async () => {
  assert.equal((await loadBaselineFile(folder({}))).kind, 'none');
  assert.equal((await loadBaselineFile(folder({ '.angular-code-quality-baseline.json': '{"version":2}' }))).kind, 'invalid');
  const ok = await loadBaselineFile(
    folder({ '.angular-code-quality-baseline.json': JSON.stringify(buildBaseline([], 'now')) })
  );
  assert.equal(ok.kind, 'ok');
});
