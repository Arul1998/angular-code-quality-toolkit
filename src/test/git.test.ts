import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { lookupChangedFiles } from '../engine/git';

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', args, { cwd, stdio: 'ignore' });
}

function repo(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'acq-git-')));
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'Test');
  git(dir, 'config', 'core.autocrlf', 'false');
  for (const name of ['committed.ts', 'staged.ts', 'unstaged.ts', '.gitignore']) {
    fs.writeFileSync(path.join(dir, name), name === '.gitignore' ? 'ignored.ts\n' : 'export const a = 1;\n');
  }
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'init');
  return dir;
}

const names = (files: string[], root: string): string[] =>
  files.map((f) => path.relative(root, f).split(path.sep).join('/')).sort();

test('changed files: staged, unstaged and untracked count; ignored and committed do not', async () => {
  const dir = repo();
  fs.writeFileSync(path.join(dir, 'staged.ts'), 'export const a = 2;\n');
  git(dir, 'add', 'staged.ts');
  fs.writeFileSync(path.join(dir, 'unstaged.ts'), 'export const a = 3;\n');
  fs.writeFileSync(path.join(dir, 'untracked.ts'), 'x');
  fs.writeFileSync(path.join(dir, 'ignored.ts'), 'x');

  const lookup = await lookupChangedFiles(dir, '');
  assert.ok(lookup.ok);
  assert.deepEqual(names(lookup.changes.files, dir), ['staged.ts', 'unstaged.ts', 'untracked.ts']);
  assert.equal(lookup.changes.badBase, false);
});

test('changed files: a base ref adds commits on the branch; a bad one is flagged, not fatal', async () => {
  const dir = repo();
  git(dir, 'checkout', '-q', '-b', 'feature');
  fs.writeFileSync(path.join(dir, 'feature.ts'), 'x');
  git(dir, 'add', 'feature.ts');
  git(dir, 'commit', '-q', '-m', 'feature');
  fs.writeFileSync(path.join(dir, 'untracked.ts'), 'x');

  const withBase = await lookupChangedFiles(dir, 'main');
  assert.ok(withBase.ok);
  assert.deepEqual(names(withBase.changes.files, dir), ['feature.ts', 'untracked.ts']);

  const bad = await lookupChangedFiles(dir, 'no-such-branch');
  assert.ok(bad.ok);
  assert.equal(bad.changes.badBase, true);
  assert.deepEqual(names(bad.changes.files, dir), ['untracked.ts'], 'the other changes still count');
});

test('changed files keep the caller\'s spelling of the folder (links, short names, subfolders)', async () => {
  const dir = repo();
  fs.mkdirSync(path.join(dir, 'src'));
  fs.writeFileSync(path.join(dir, 'src', 'new.ts'), 'x');
  fs.writeFileSync(path.join(dir, 'unstaged.ts'), 'export const a = 3;\n');
  // Another spelling of the same folder, as a Windows 8.3 short name or a symlinked
  // workspace gives; git reports its own spelling of the top level.
  const link = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'acq-link-')), 'repo');
  fs.symlinkSync(dir, link, process.platform === 'win32' ? 'junction' : 'dir');

  const fromLink = await lookupChangedFiles(link, '');
  assert.ok(fromLink.ok);
  assert.equal(fromLink.changes.root, link);
  assert.deepEqual(names(fromLink.changes.files, link), ['src/new.ts', 'unstaged.ts']);
  assert.ok(fromLink.changes.files.every((f) => f.startsWith(link + path.sep)));

  const fromSub = await lookupChangedFiles(path.join(link, 'src'), '');
  assert.ok(fromSub.ok);
  assert.equal(fromSub.changes.root, link);
  assert.deepEqual(names(fromSub.changes.files, link), ['src/new.ts', 'unstaged.ts']);
});

test('changed files: a folder outside git, and git not installed, are told apart', async () => {
  const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'acq-nogit-'));
  const notRepo = await lookupChangedFiles(plain, '');
  assert.equal(!notRepo.ok && notRepo.reason, 'not-a-repo');

  const missing = await lookupChangedFiles(plain, '', async () => ({ missing: true }));
  assert.equal(!missing.ok && missing.reason, 'git-missing');
});
