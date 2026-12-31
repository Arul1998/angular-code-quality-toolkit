import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { parseAngularJson } from '../angularWorkspace';
import { MAX_CHANGED_FILES, buildChangedFilesPlan, planToolRun } from '../engine/changedPlans';
import { eslintConfigMode } from '../engine/eslintConfig';
import { runChecks } from '../engine/checks';
import { parseEslintScript } from '../engine/lintScript';
import { PlanContext, PlanSettings, buildToolPlan, fileFixPlan } from '../engine/plans';
import { spawnCommand } from '../engine/process';
import { readWorkspaceSettings } from '../engine/settings';
import { FindingsStore } from '../findingsStore';
import { compileGlobs } from '../globMatch';

const SETTINGS: PlanSettings = {
  tsconfigPath: 'tsconfig.app.json',
  tsconfigPathExplicit: false,
  stylelintGlobs: ['src/**/*.scss', 'src/**/*.css'],
  stylelintGlobsExplicit: false,
  templateGlobs: ['src/**/*.html'],
  templateGlobsExplicit: false,
  eslintUseJson: true,
  stylelintUseJson: true,
  depcheckIgnoreAngularImplicit: true,
  depcheckIgnores: [],
};

const LINT_TARGET = {
  builder: '@angular-eslint/builder:lint',
  options: { lintFilePatterns: ['src/**/*.ts', 'src/**/*.html'] },
};

function angularJson(lint: unknown = LINT_TARGET): string {
  return JSON.stringify({
    projects: { app: { projectType: 'application', root: '', sourceRoot: 'src', architect: { lint } } },
  });
}

function tempProject(files: Record<string, string>): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'acq-changed-')));
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  return dir;
}

/** A project like a fresh `ng new` + `ng add @angular-eslint/schematics` (legacy config, ESLint 9). */
function angularEslintProject(overrides: Record<string, string> = {}): string {
  return tempProject({
    'package.json': JSON.stringify({ name: 'app', scripts: { lint: 'ng lint' } }),
    'angular.json': angularJson(),
    '.eslintrc.json': '{}',
    'node_modules/eslint/package.json': JSON.stringify({ name: 'eslint', version: '9.22.0' }),
    'src/app/a.ts': 'export const a = 1;\n',
    'src/app/b.ts': 'export const b = 1;\n',
    'src/app/a.html': '<p></p>\n',
    'src/styles.scss': 'a {}\n',
    'README.md': '# app\n',
    ...overrides,
  });
}

function ctx(cwd: string, extra: Partial<PlanContext> = {}): PlanContext {
  const workspace = parseAngularJson(fs.readFileSync(path.join(cwd, 'angular.json'), 'utf8'));
  return { cwd, pm: 'npm', workspace, project: workspace?.projects[0], settings: SETTINGS, ...extra };
}

const abs = (cwd: string, ...rels: string[]): string[] => rels.map((r) => path.join(cwd, ...r.split('/')));

// --- globs ----------------------------------------------------------------------

test('globs: ** spans folders (or none), * stays in one, braces expand', () => {
  const g = compileGlobs(['src/**/*.ts', 'projects/*/src/**/*.{scss,css}'])!;
  assert.ok(g.matches('src/main.ts'));
  assert.ok(g.matches('src/app/deep/x.ts'));
  assert.ok(!g.matches('src/app/x.tsx'));
  assert.ok(!g.matches('other/src/x.ts'));
  assert.ok(g.matches('projects/lib/src/a/b.css'));
  assert.ok(!g.matches('projects/a/b/src/x.css'));
  assert.ok(!g.matches('SRC/main.ts'));
  assert.ok(g.matches('SRC/main.ts', true));
  assert.ok(compileGlobs(['./src/**/*.ts'])!.matches('src/x.ts'));
  assert.ok(compileGlobs(['**/*.html'])!.matches('a.html'));
});

test("globs this matcher can't follow exactly are refused", () => {
  for (const p of ['!src/**/*.spec.ts', 'src/[ab].ts', 'src/@(a|b).ts', 'src/{a,{b,c}}.ts', '../lib/*.ts', '/abs/*.ts', '']) {
    assert.equal(compileGlobs([p]), undefined, p);
  }
});

// --- ESLint ---------------------------------------------------------------------

test('ESLint: an @angular-eslint lint target lints just the changed files it covers', async () => {
  const cwd = angularEslintProject();
  fs.mkdirSync(path.join(cwd, 'src/app/x y'), { recursive: true });
  fs.writeFileSync(path.join(cwd, 'src/app/x y/c.ts'), '');
  const changed = abs(cwd, 'src/app/a.ts', 'src/app/a.html', 'src/styles.scss', 'README.md', 'src/app/x y/c.ts', 'src/app/gone.ts');
  const r = await planToolRun('eslint', ctx(cwd), changed);
  assert.ok(r.ok && r.scope === 'changed-files');
  assert.deepEqual(r.files, abs(cwd, 'src/app/a.ts', 'src/app/a.html', 'src/app/x y/c.ts'));
  assert.equal(r.plan.command, 'npx --yes eslint "src/app/a.ts" "src/app/a.html" "src/app/x y/c.ts" --format json');
  // ESLint 9 + .eslintrc: what @angular-eslint's builder does.
  assert.deepEqual(r.plan.env, { ESLINT_USE_FLAT_CONFIG: 'false' });
  // The deleted file is still a target, so its old findings are dropped.
  assert.deepEqual(r.plan.targetFiles, abs(cwd, 'src/app/a.ts', 'src/app/a.html', 'src/app/x y/c.ts', 'src/app/gone.ts'));
  // ESLint's warning for an explicitly passed ignored file isn't a finding (a full run never shows it).
  const raw = JSON.stringify([
    { filePath: path.join(cwd, 'src/app/a.ts'), messages: [{ line: 1, column: 1, severity: 1, message: 'File ignored because of a matching ignore pattern. Use "--no-ignore" to override.' }] },
    { filePath: path.join(cwd, 'src/app/a.html'), messages: [{ line: 1, column: 1, severity: 2, message: 'Bad', ruleId: 'r' }] },
  ]);
  assert.deepEqual(r.plan.parse(raw).map((i) => i.message), ['Bad (r)']);
});

test('ESLint: nothing to lint when no changed file is covered', async () => {
  const cwd = angularEslintProject();
  const r = await planToolRun('eslint', ctx(cwd), abs(cwd, 'README.md'));
  assert.ok(r.ok && r.scope === 'changed-files');
  assert.deepEqual(r.files, []);
  assert.deepEqual(r.plan.targetFiles, []);
});

test('ESLint: flat config, and the config/version pairs that work', () => {
  const flat = tempProject({ 'eslint.config.js': '' });
  const legacy = tempProject({ '.eslintrc.json': '' });
  const none = tempProject({});
  assert.deepEqual(eslintConfigMode(flat, '9.1.0', false), { ok: true, flat: true });
  assert.deepEqual(eslintConfigMode(flat, '8.57.0', false), { ok: true, flat: true, env: { ESLINT_USE_FLAT_CONFIG: 'true' } });
  assert.equal(eslintConfigMode(flat, '8.50.0', false).ok, false);
  assert.deepEqual(eslintConfigMode(legacy, '8.57.0', false), { ok: true, flat: false });
  assert.deepEqual(eslintConfigMode(legacy, '9.0.0', false), { ok: true, flat: false, env: { ESLINT_USE_FLAT_CONFIG: 'false' } });
  assert.equal(eslintConfigMode(legacy, '10.0.0', false).ok, false);
  assert.deepEqual(eslintConfigMode(none, '8.0.0', true), { ok: true, flat: false });
  assert.equal(eslintConfigMode(none, '9.0.0', false).ok, false);
  assert.equal(eslintConfigMode(legacy, undefined, false).ok, false);
});

test('ESLint: falls back to the whole project when a file list would not be reliable', async () => {
  const cases: [string, Record<string, string>, RegExp][] = [
    ['custom lint script', { 'package.json': JSON.stringify({ scripts: { lint: 'ng lint && eslint scripts' } }) }, /custom command/],
    ['extra builder options', { 'angular.json': angularJson({ ...LINT_TARGET, options: { ...LINT_TARGET.options, rulesdir: ['rules'] } }) }, /sets rulesdir/],
    ['fix by default', { 'angular.json': angularJson({ ...LINT_TARGET, options: { ...LINT_TARGET.options, fix: true } }) }, /sets fix/],
    ['folder with .eslintrc', { 'angular.json': angularJson({ ...LINT_TARGET, options: { lintFilePatterns: ['src'] } }) }, /depends on the \.eslintrc/],
    ['prelint script', { 'package.json': JSON.stringify({ scripts: { prelint: 'npm run build:rules', lint: 'ng lint' } }) }, /prelint/],
    ['suppressions file', { 'eslint-suppressions.json': '{}' }, /eslint-suppressions/],
    ['other builder', { 'angular.json': angularJson({ builder: '@nx/eslint:lint', options: { lintFilePatterns: ['src/**/*.ts'] } }) }, /lints with @nx\/eslint:lint/],
    ['default configuration', { 'angular.json': angularJson({ ...LINT_TARGET, defaultConfiguration: 'ci' }) }, /default configuration/],
    ['negated pattern', { 'angular.json': angularJson({ ...LINT_TARGET, options: { lintFilePatterns: ['src/**/*.ts', '!src/**/*.spec.ts'] } }) }, /syntax/],
    ['no lintFilePatterns', { 'angular.json': angularJson({ builder: LINT_TARGET.builder, options: {} }) }, /no lintFilePatterns/],
    ['ESLint 10 + .eslintrc', { 'node_modules/eslint/package.json': JSON.stringify({ version: '10.0.0' }) }, /no longer reads/],
  ];
  for (const [name, overrides, reason] of cases) {
    const cwd = angularEslintProject(overrides);
    const r = await planToolRun('eslint', ctx(cwd), abs(cwd, 'src/app/a.ts'));
    assert.ok(r.ok && r.scope === 'project', name);
    assert.match(r.fullScanReason ?? '', reason, name);
    assert.doesNotMatch(r.plan.command, /a\.ts/, name);
  }
});

test('ESLint: "ng lint <project>" scripts and multi-project workspaces use that project\'s patterns', async () => {
  const workspace = JSON.stringify({
    projects: {
      web: { projectType: 'application', root: 'apps/web', sourceRoot: 'apps/web/src', architect: { lint: { builder: LINT_TARGET.builder, options: { lintFilePatterns: ['apps/web/**/*.ts'] } } } },
      lib: { projectType: 'library', root: 'libs/lib', architect: { lint: { builder: LINT_TARGET.builder, options: { lintFilePatterns: ['libs/lib/**/*.ts'] } } } },
    },
  });
  const files = { 'angular.json': workspace, 'apps/web/src/a.ts': '', 'libs/lib/b.ts': '' };
  const changed = (cwd: string) => abs(cwd, 'apps/web/src/a.ts', 'libs/lib/b.ts');

  // Selected project in a multi-project workspace: only that one.
  let cwd = angularEslintProject(files);
  const c = ctx(cwd);
  let r = await planToolRun('eslint', { ...c, project: c.workspace!.projects.find((p) => p.name === 'lib') }, changed(cwd));
  assert.ok(r.ok && r.scope === 'changed-files');
  assert.deepEqual(r.files, abs(cwd, 'libs/lib/b.ts'));

  // "ng lint web" script, no project selected.
  cwd = angularEslintProject({ ...files, 'package.json': JSON.stringify({ scripts: { lint: 'ng lint web' } }) });
  r = await planToolRun('eslint', { ...ctx(cwd), project: undefined }, changed(cwd));
  assert.ok(r.ok && r.scope === 'changed-files');
  assert.deepEqual(r.files, abs(cwd, 'apps/web/src/a.ts'));

  // Plain "ng lint" lints every project with a lint target.
  cwd = angularEslintProject(files);
  r = await planToolRun('eslint', { ...ctx(cwd), project: undefined }, changed(cwd));
  assert.ok(r.ok && r.scope === 'changed-files');
  assert.deepEqual(r.files, changed(cwd));
});

const FLAT = { '.eslintrc.json': '', 'eslint.config.js': '' };

function lintTarget(options: Record<string, unknown>): Record<string, string> {
  return { 'angular.json': angularJson({ builder: LINT_TARGET.builder, options: { ...LINT_TARGET.options, ...options } }) };
}

test('ESLint: lint targets with their own config file, caching or output options', async () => {
  const cwd = angularEslintProject({
    ...FLAT,
    ...lintTarget({ eslintConfig: 'projects/my app/eslint.config.js', cache: true, cacheLocation: '.cache', quiet: true, maxWarnings: 0, format: 'stylish', fix: false }),
  });
  const r = await planToolRun('eslint', ctx(cwd), abs(cwd, 'src/app/a.ts', 'README.md'));
  assert.ok(r.ok && r.scope === 'changed-files');
  assert.equal(r.plan.command, 'npx --yes eslint "src/app/a.ts" --config "projects/my app/eslint.config.js" --quiet --format json');
});

test('ESLint: projects with different configs are not linted together', async () => {
  const target = (dir: string) => ({ builder: LINT_TARGET.builder, options: { lintFilePatterns: [`${dir}/**/*.ts`], eslintConfig: `${dir}/eslint.config.js` } });
  const cwd = angularEslintProject({
    ...FLAT,
    'angular.json': JSON.stringify({ projects: { a: { root: 'a', architect: { lint: target('a') } }, b: { root: 'b', architect: { lint: target('b') } } } }),
    'a/x.ts': '',
  });
  const c = ctx(cwd);
  const all = await planToolRun('eslint', { ...c, project: undefined }, abs(cwd, 'a/x.ts'));
  assert.ok(all.ok && all.scope === 'project');
  assert.match(all.fullScanReason ?? '', /different lint options/);
  const one = await planToolRun('eslint', c, abs(cwd, 'a/x.ts'));
  assert.ok(one.ok && one.scope === 'changed-files');
  assert.match(one.plan.command, /--config "a\/eslint\.config\.js"/);
});

test('ESLint: a folder in the lint patterns covers the files inside it', async () => {
  const cwd = angularEslintProject({ ...FLAT, ...lintTarget({ lintFilePatterns: ['./src/'] }) });
  const r = await planToolRun('eslint', ctx(cwd), abs(cwd, 'src/app/a.ts', 'README.md'));
  assert.ok(r.ok && r.scope === 'changed-files');
  assert.deepEqual(r.files, abs(cwd, 'src/app/a.ts'));
});

test('ESLint: "lint" scripts that call eslint directly', async () => {
  const run = async (lint: string, extra: Record<string, string> = FLAT) => {
    const cwd = angularEslintProject({ ...extra, 'package.json': JSON.stringify({ scripts: { lint } }) });
    const r = await planToolRun('eslint', ctx(cwd), abs(cwd, 'src/app/a.ts', 'src/app/a.html', 'README.md'));
    assert.ok(r.ok);
    return r.scope === 'changed-files' ? r.plan.command.replace('npx --yes eslint ', '') : `full: ${r.fullScanReason}`;
  };
  const eslint8 = { 'node_modules/eslint/package.json': JSON.stringify({ version: '8.57.1' }) };
  assert.equal(await run('eslint "src/**/*.{ts,html}" "demo/**/*.ts"'), '"src/app/a.ts" "src/app/a.html" --format json');
  assert.equal(await run('eslint src'), '"src/app/a.ts" "src/app/a.html" --format json');
  // ESLint skips files without a config itself, just like in a full run.
  assert.equal(await run('eslint'), '"src/app/a.ts" "src/app/a.html" "README.md" --format json');
  assert.equal(await run('eslint . --cache --max-warnings 0 -c cfg.js --quiet'), '"src/app/a.ts" "src/app/a.html" "README.md" --config "cfg.js" --quiet --format json');
  // .eslintrc: --ext says which files a folder means.
  assert.equal(await run('eslint --ext .ts src', eslint8), '"src/app/a.ts" --ext ".ts" --format json');
  assert.match(await run('eslint src', eslint8), /^full: .*depends on the \.eslintrc/);
  assert.match(await run('eslint', eslint8), /^full: .*lists no files/);
  assert.match(await run('eslint src', { ...eslint8, ...FLAT }), /^full: .*ESLint 8 with eslint\.config/);
  assert.match(await run('eslint nope'), /^full: .*doesn't exist/);
  assert.match(await run('eslint src --ignore-path .gitignore'), /^full: .*\.eslintrc format/);
});

test('lint scripts that need a shell, another program or unknown options are left alone', () => {
  for (const script of [
    'eslint src && stylelint src', 'eslint src | tee out', 'eslint $FILES', 'eslint %FILES%', 'cross-env CI=1 eslint src', 'nx lint', 'tslint src',
    'eslint src/**/*.ts', 'eslint src --fix', 'eslint src -o report.json', 'eslint src --format compact', 'eslint src --rulesdir rules', 'eslint src --config', 'eslint "src', '',
  ]) {
    assert.equal(parseEslintScript(script, 'linux').ok, false, script);
  }
  // cmd.exe doesn't treat single quotes as quotes.
  assert.equal(parseEslintScript("eslint 'src/**/*.ts'", 'win32').ok, false);
  assert.deepEqual(parseEslintScript("npx eslint 'src/**/*.ts' --ext=.ts,.html", 'linux'), {
    ok: true,
    script: { patterns: ['src/**/*.ts'], flags: ['--ext', '".ts,.html"'], ext: ['ts', 'html'], legacyOnly: false },
  });
});

test('ESLint: too many changed files, --fix, and project-wide tools use the full plan', async () => {
  const cwd = angularEslintProject();
  const many = Array.from({ length: MAX_CHANGED_FILES + 1 }, (_, i) => {
    const file = path.join(cwd, 'src', `f${i}.ts`);
    fs.writeFileSync(file, '');
    return file;
  });
  const r = await planToolRun('eslint', ctx(cwd), many);
  assert.ok(r.ok && r.scope === 'project');
  assert.match(r.fullScanReason ?? '', /more than/);

  const fix = await buildChangedFilesPlan('eslint', ctx(cwd, { fix: true }), abs(cwd, 'src/app/a.ts'));
  assert.equal(fix.ok, false);

  const madge = await planToolRun('madge', ctx(cwd), abs(cwd, 'src/app/a.ts'));
  assert.ok(madge.ok && madge.scope === 'project' && madge.fullScanReason === undefined);
  // Without a changed-files list nothing changes.
  const plain = await planToolRun('eslint', ctx(cwd));
  assert.ok(plain.ok && plain.scope === 'project' && plain.fullScanReason === undefined);
  assert.equal(plain.plan.command, 'npm run lint -- --format json');
});

// --- templates and stylelint -------------------------------------------------------

test('Templates and stylelint lint the changed files under their globs', async () => {
  const cwd = angularEslintProject();
  const changed = abs(cwd, 'src/app/a.ts', 'src/app/a.html', 'src/styles.scss');
  const tpl = await planToolRun('angular-template', ctx(cwd), changed);
  assert.ok(tpl.ok && tpl.scope === 'changed-files');
  assert.equal(tpl.plan.command, 'npx --yes eslint "src/app/a.html" --no-error-on-unmatched-pattern --format json');
  const style = await planToolRun('stylelint', ctx(cwd), changed);
  assert.ok(style.ok && style.scope === 'changed-files');
  assert.equal(style.plan.command, 'npx --yes stylelint "src/styles.scss" --allow-empty-input --formatter json');
});

test("stylelint: a project script decides the files, so it's the full run", async () => {
  const cwd = angularEslintProject({ 'package.json': JSON.stringify({ scripts: { 'lint:styles': 'stylelint "src/**/*.scss"' } }) });
  const r = await planToolRun('stylelint', ctx(cwd), abs(cwd, 'src/styles.scss'));
  assert.ok(r.ok && r.scope === 'project');
  assert.match(r.fullScanReason ?? '', /lint:styles/);
});

// --- store -----------------------------------------------------------------------

test('commitFiles replaces only the listed files', () => {
  const store = new FindingsStore(true);
  const issue = (file: string, message: string) => ({ file, line: 0, column: 0, severity: 'warning' as const, message });
  store.commit(store.beginScan('/w', 'eslint'), [issue('/w/a.ts', 'old a'), issue('/w/b.ts', 'b'), issue('/w/gone.ts', 'gone')]);
  const ticket = store.beginScan('/w', 'eslint');
  assert.equal(store.commitFiles(ticket, ['/W/A.ts', '/w/gone.ts'], [issue('/w/a.ts', 'new a')]), 'committed');
  assert.deepEqual(store.get('/w', 'eslint').map((i) => i.message).sort(), ['b', 'new a']);
  store.beginScan('/w', 'eslint');
  assert.equal(store.commitFiles(ticket, ['/w/b.ts'], []), 'superseded');
});

// --- end to end ------------------------------------------------------------------

/** Install a fake `eslint` that records how it was called and reports one problem per file. */
function installFakeEslint(cwd: string): string {
  const log = path.join(cwd, 'eslint-calls.json');
  const script = `
const fs = require('fs'), path = require('path');
const files = process.argv.slice(2).filter((a) => !a.startsWith('--') && a !== 'json');
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ files, flat: process.env.ESLINT_USE_FLAT_CONFIG }) + '\\n');
console.log(JSON.stringify(files.map((f) => ({ filePath: path.resolve(f), messages: [{ line: 1, column: 1, severity: 2, message: 'Fake problem', ruleId: 'fake' }] }))));
process.exit(1);
`;
  const bin = path.join(cwd, 'node_modules', '.bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(path.join(cwd, 'node_modules', 'eslint', 'bin'), { recursive: true });
  fs.writeFileSync(path.join(cwd, 'node_modules', 'eslint', 'bin', 'eslint.js'), script);
  fs.writeFileSync(path.join(bin, 'eslint.cmd'), '@node "%~dp0\\..\\eslint\\bin\\eslint.js" %*\r\n');
  fs.writeFileSync(path.join(bin, 'eslint'), '#!/bin/sh\nexec node "$(dirname "$0")/../eslint/bin/eslint.js" "$@"\n', { mode: 0o755 });
  return log;
}

test('headless check: ESLint lints only the changed files and reports its scope', async () => {
  const cwd = angularEslintProject({
    'node_modules/eslint/package.json': JSON.stringify({ name: 'eslint', version: '9.22.0', bin: { eslint: 'bin/eslint.js' } }),
    '.vscode/settings.json': JSON.stringify({ 'angularCodeQuality.checks': ['eslint'] }),
  });
  const log = installFakeEslint(cwd);
  const settings = await readWorkspaceSettings(cwd);
  const changedFiles = abs(cwd, 'src/app/a.ts', 'README.md');
  const run = await runChecks({
    cwd,
    settings,
    changed: new Set(changedFiles.map((f) => (process.platform === 'linux' ? f : f.toLowerCase()))),
    changedFiles,
    caseInsensitive: process.platform !== 'linux',
    requireInstalled: true,
  });
  const report = run.tools.find((t) => t.tool === 'eslint')!;
  assert.equal(report.status, 'ok', report.message);
  assert.equal(report.scope, 'changed-files');
  assert.equal(report.filesChecked, 1);
  assert.equal(report.command, 'npx --no eslint "src/app/a.ts" --format json');
  assert.equal(report.findings, 1);
  assert.equal(run.findings[0].issue.message, 'Fake problem (fake)');
  const calls = fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(calls, [{ files: ['src/app/a.ts'], flat: 'false' }]);
});

// --- ESLint 9 with a legacy .eslintrc: template lint and the single-file quick fix ---------

test('template lint and the quick fix read the ESLint config the way ng lint does', async () => {
  const cases: [string, Record<string, string>, Record<string, string> | undefined][] = [
    ['ESLint 9 + .eslintrc', {}, { ESLINT_USE_FLAT_CONFIG: 'false' }],
    ['ESLint 9 + eslint.config.js', { '.eslintrc.json': '', 'eslint.config.js': '' }, undefined],
    ['ESLint 8.57 + eslint.config.js', { 'eslint.config.js': '', 'node_modules/eslint/package.json': JSON.stringify({ version: '8.57.1' }) }, { ESLINT_USE_FLAT_CONFIG: 'true' }],
    ['ESLint 8 + .eslintrc', { 'node_modules/eslint/package.json': JSON.stringify({ version: '8.56.0' }) }, undefined],
    ['ESLint not installed', { 'node_modules/eslint/package.json': '' }, undefined],
  ];
  for (const [name, overrides, env] of cases) {
    const cwd = angularEslintProject(overrides);
    if (overrides['.eslintrc.json'] === '') {
      fs.rmSync(path.join(cwd, '.eslintrc.json'));
    }
    if (overrides['node_modules/eslint/package.json'] === '') {
      fs.rmSync(path.join(cwd, 'node_modules'), { recursive: true });
    }
    const full = await buildToolPlan('angular-template', ctx(cwd));
    assert.ok(full.ok, name);
    assert.deepEqual(full.plan.env, env, `${name}: template lint`);
    assert.deepEqual(fileFixPlan('eslint', cwd, 'npm', 'src/app/a.ts').env, env, `${name}: ESLint quick fix`);
    assert.deepEqual(fileFixPlan('angular-template', cwd, 'npm', 'src/app/a.html').env, env, `${name}: template quick fix`);
    assert.equal(fileFixPlan('stylelint', cwd, 'npm', 'src/styles.scss').env, undefined, `${name}: stylelint`);
    const changed = await planToolRun('angular-template', ctx(cwd), abs(cwd, 'src/app/a.html'));
    assert.ok(changed.ok && changed.scope === 'changed-files', name);
    assert.deepEqual(changed.plan.env, env, `${name}: changed-files template lint`);
  }
});

test('commands get the extra environment on top of the current one', async () => {
  const result = await spawnCommand(`node -e "console.log(process.env.ACQ_TEST_ENV + ':' + Boolean(process.env.PATH))"`, os.tmpdir(), {
    env: { ACQ_TEST_ENV: 'yes' },
  });
  assert.equal(result.stdout.trim(), 'yes:true');
});
