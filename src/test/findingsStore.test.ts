import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ParsedIssue } from '../diagnostics';
import { FindingsChange, FindingsStore } from '../findingsStore';

const issue = (file: string, message: string, line = 0, severity: ParsedIssue['severity'] = 'warning'): ParsedIssue => ({
  file,
  line,
  column: 0,
  message,
  severity,
});

test('a committed scan replaces the tool findings and notifies listeners', () => {
  const store = new FindingsStore();
  const changes: FindingsChange[] = [];
  store.onDidChange((c) => changes.push(c));

  const ticket = store.beginScan('/app', 'eslint');
  assert.equal(store.commit(ticket, [issue('/app/a.ts', 'x'), issue('/app/b.ts', 'y', 0, 'error')]), 'committed');
  assert.equal(store.get('/app', 'eslint').length, 2);
  assert.deepEqual(store.count('eslint', '/app'), { count: 2, errors: 1 });
  assert.deepEqual(changes, [{ folder: '/app', tools: ['eslint'] }]);

  const next = store.beginScan('/app', 'eslint');
  store.commit(next, [issue('/app/a.ts', 'x')]);
  assert.equal(store.get('/app', 'eslint').length, 1, 'a later scan replaces, never appends');
});

test('a superseded scan never overwrites the newer scan, whichever finishes first', () => {
  const store = new FindingsStore();
  const older = store.beginScan('/app', 'eslint');
  const newer = store.beginScan('/app', 'eslint');

  // Newer finishes first, then the old, slow one comes back.
  assert.equal(store.commit(newer, [issue('/app/new.ts', 'fresh')]), 'committed');
  assert.equal(store.commit(older, [issue('/app/old.ts', 'stale')]), 'superseded');
  assert.deepEqual(
    store.get('/app', 'eslint').map((i) => i.message),
    ['fresh']
  );

  // Old one comes back before the newer one finishes: still refused.
  const a = store.beginScan('/app', 'knip');
  const b = store.beginScan('/app', 'knip');
  assert.equal(store.commit(a, [issue('/app/x.ts', 'stale')]), 'superseded');
  assert.equal(store.get('/app', 'knip').length, 0);
  assert.equal(store.commit(b, []), 'committed');
});

test('a canceled scan never commits, even if it is still the newest', () => {
  const store = new FindingsStore();
  const first = store.beginScan('/app', 'eslint');
  store.commit(first, [issue('/app/a.ts', 'kept')]);

  const canceled = store.beginScan('/app', 'eslint');
  store.cancel(canceled);
  assert.equal(store.status(canceled), 'canceled');
  assert.equal(store.commit(canceled, []), 'canceled');
  assert.deepEqual(
    store.get('/app', 'eslint').map((i) => i.message),
    ['kept'],
    'previous results stay when a run is canceled'
  );

  // A fresh scan after the cancel works normally.
  const again = store.beginScan('/app', 'eslint');
  assert.equal(store.commit(again, []), 'committed');
});

test('scans of different tools and folders do not affect each other', () => {
  const store = new FindingsStore();
  const eslint = store.beginScan('/app', 'eslint');
  const knip = store.beginScan('/app', 'knip');
  const other = store.beginScan('/lib', 'eslint');
  assert.equal(store.commit(eslint, [issue('/app/a.ts', 'e')]), 'committed');
  assert.equal(store.commit(knip, [issue('/app/a.ts', 'k')]), 'committed');
  assert.equal(store.commit(other, [issue('/lib/a.ts', 'l')]), 'committed');
  assert.equal(store.count('eslint').count, 2);
  assert.equal(store.count('eslint', '/lib').count, 1);
});

test('clear drops results and makes in-flight scans of those tools stale', () => {
  const store = new FindingsStore();
  store.commit(store.beginScan('/app', 'eslint'), [issue('/app/a.ts', 'old')]);
  store.commit(store.beginScan('/app', 'knip'), [issue('/app/a.ts', 'knip')]);
  const inFlight = store.beginScan('/app', 'eslint');

  store.clear('/app', ['eslint']);
  assert.equal(store.get('/app', 'eslint').length, 0);
  assert.equal(store.get('/app', 'knip').length, 1, 'other tools are untouched');
  assert.equal(store.commit(inFlight, [issue('/app/a.ts', 'from before the clear')]), 'superseded');
  assert.equal(store.get('/app', 'eslint').length, 0);
});

test('clearAll drops everything and invalidates every running scan', () => {
  const store = new FindingsStore();
  store.commit(store.beginScan('/app', 'eslint'), [issue('/app/a.ts', 'x')]);
  const running = store.beginScan('/lib', 'madge');
  const changes: FindingsChange[] = [];
  store.onDidChange((c) => changes.push(c));

  store.clearAll();
  assert.equal(store.count('eslint').count, 0);
  assert.equal(store.commit(running, [issue('/lib/a.ts', 'late')]), 'superseded');
  assert.equal(store.count('madge').count, 0);
  assert.deepEqual(changes, [{ folder: '/app', tools: ['eslint'] }]);
});

test('commitFile replaces one file, and yields to a full scan that started meanwhile', () => {
  const store = new FindingsStore(true);
  store.commit(store.beginScan('/app', 'eslint'), [
    issue('/app/a.ts', 'a1'),
    issue('/app/a.ts', 'a2'),
    issue('/app/b.ts', 'b1'),
  ]);

  const fix = store.peekScan('/app', 'eslint');
  assert.equal(store.commitFile(fix, '/APP/A.ts', [issue('/app/a.ts', 'a-left')]), 'committed');
  assert.deepEqual(
    store
      .get('/app', 'eslint')
      .map((i) => i.message)
      .sort(),
    ['a-left', 'b1'],
    'paths match case-insensitively when configured'
  );

  const slowFix = store.peekScan('/app', 'eslint');
  const full = store.beginScan('/app', 'eslint');
  assert.equal(store.commitFile(slowFix, '/app/b.ts', []), 'superseded');
  store.commit(full, [issue('/app/b.ts', 'fresh')]);
  assert.deepEqual(
    store.get('/app', 'eslint').map((i) => i.message),
    ['fresh']
  );
});

test('peekScan does not make a running scan stale', () => {
  const store = new FindingsStore();
  const full = store.beginScan('/app', 'eslint');
  store.peekScan('/app', 'eslint');
  assert.equal(store.commit(full, []), 'committed');
});

test('removeWhere and removeFile edit current findings without touching scans', () => {
  const store = new FindingsStore();
  store.commit(store.beginScan('/app', 'knip'), [
    issue('/app/package.json', 'Unused dependency: a'),
    issue('/app/package.json', 'Unused dependency: b'),
    issue('/app/x.ts', 'Unused file'),
  ]);
  store.commit(store.beginScan('/app', 'eslint'), [issue('/app/x.ts', 'lint')]);
  const running = store.beginScan('/app', 'knip');

  assert.equal(store.removeWhere(['knip'], (i) => i.message === 'Unused dependency: a'), 1);
  assert.equal(store.get('/app', 'knip').length, 2);
  assert.equal(store.removeFile('/app/x.ts', ['knip', 'eslint']), 2);
  assert.equal(store.get('/app', 'eslint').length, 0);
  assert.equal(store.isCurrent(running), true, 'edits do not supersede a running scan');
});

test('listeners can be disposed', () => {
  const store = new FindingsStore();
  let calls = 0;
  const sub = store.onDidChange(() => calls++);
  store.commit(store.beginScan('/app', 'eslint'), []);
  sub.dispose();
  store.commit(store.beginScan('/app', 'eslint'), []);
  assert.equal(calls, 1);
});
