import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as path from 'path';
import { IssueSeverity } from '../diagnostics';
import { pathKey } from '../changedFiles';
import { Finding, countFindings, describeGroups, groupFindingsByFile, worstSeverity } from '../findingsGroups';

const ROOT = path.resolve('/work/app');
const f = (rel: string, line: number, severity: IssueSeverity = 'warning', column = 0): Finding => ({
  tool: 'eslint',
  issue: { file: path.join(ROOT, rel), line, column, message: `${rel}:${line}`, severity },
});

test('groups findings by file and sorts them by line, then column', () => {
  const groups = groupFindingsByFile(ROOT, [f('src/a.ts', 9), f('src/a.ts', 2, 'warning', 5), f('src/a.ts', 2)], {
    caseInsensitive: false,
  });
  assert.equal(groups.length, 1);
  assert.equal(groups[0].label, 'src/a.ts');
  assert.deepEqual(
    groups[0].findings.map((x) => [x.issue.line, x.issue.column]),
    [
      [2, 0],
      [2, 5],
      [9, 0],
    ]
  );
});

test('files with errors come first, then the most findings, then by path', () => {
  const groups = groupFindingsByFile(
    ROOT,
    [f('b.ts', 1), f('b.ts', 2), f('b.ts', 3), f('c.ts', 1, 'error'), f('a.ts', 1), f('d.ts', 1, 'info')],
    { caseInsensitive: false }
  );
  assert.deepEqual(
    groups.map((g) => g.label),
    ['c.ts', 'b.ts', 'a.ts', 'd.ts']
  );
  assert.equal(groups[0].severity, 'error');
  assert.equal(groups[0].errors, 1);
  assert.equal(groups[1].warnings, 3);
});

test('the changes scope keeps only changed files', () => {
  const changed = new Set([pathKey(path.join(ROOT, 'SRC/A.ts'), true)]);
  const groups = groupFindingsByFile(ROOT, [f('src/a.ts', 1), f('src/b.ts', 1)], { changed, caseInsensitive: true });
  assert.deepEqual(
    groups.map((g) => g.label),
    ['src/a.ts']
  );
  const none = groupFindingsByFile(ROOT, [f('src/b.ts', 1)], { changed: new Set(), caseInsensitive: false });
  assert.deepEqual(none, []);
});

test('files outside the folder keep their absolute path as the label', () => {
  const outside = path.resolve('/elsewhere/x.ts');
  const groups = groupFindingsByFile(
    ROOT,
    [{ tool: 'knip', issue: { file: outside, line: 0, column: 0, message: 'm', severity: 'warning' } }],
    { caseInsensitive: false }
  );
  assert.equal(groups[0].label, outside.split(path.sep).join('/'));
});

test('summaries and worst severity', () => {
  assert.equal(worstSeverity(['hint', 'warning', 'info']), 'warning');
  assert.equal(worstSeverity([]), 'hint');
  const groups = groupFindingsByFile(ROOT, [f('a.ts', 1), f('a.ts', 2), f('b.ts', 1)], { caseInsensitive: false });
  assert.equal(countFindings(groups), 3);
  assert.equal(describeGroups(groups), '3 problems in 2 files');
  assert.equal(describeGroups(groups.slice(1)), '1 problem in 1 file');
  assert.equal(describeGroups([]), 'No problems');
});
