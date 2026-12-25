import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { parseAngularJson } from '../angularWorkspace';
import { PlanContext, PlanSettings, buildToolPlan, fileFixPlan, shellArg } from '../engine/plans';
import { withoutDownloads } from '../engine/checks';
import { isToolMissing, spawnCommand } from '../engine/process';
import { classifyResult, collectSourceFiles, executePlan, parseToolOutput } from '../engine/runner';
import { parseStylelintOutput } from '../diagnostics';
import { resolvePackageManager } from '../engine/workspace';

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

function tempProject(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acq-engine-'));
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  return dir;
}

function ctx(cwd: string, extra: Partial<PlanContext> = {}): PlanContext {
  return { cwd, pm: 'npm', workspace: null, settings: SETTINGS, ...extra };
}

const TWO_PROJECTS = JSON.stringify({
  projects: {
    web: { root: 'apps/web', sourceRoot: 'apps/web/src', projectType: 'application', architect: { lint: {} } },
    admin: { root: 'apps/admin', sourceRoot: 'apps/admin/src', projectType: 'application', architect: { lint: {} } },
  },
});

// --- Plans -------------------------------------------------------------------

test('ESLint uses the lint script when there is one, with --fix and JSON', async () => {
  const cwd = tempProject({ 'package.json': JSON.stringify({ scripts: { lint: 'ng lint' } }) });
  const result = await buildToolPlan('eslint', ctx(cwd, { fix: true }));
  assert.ok(result.ok);
  assert.equal(result.plan.command, 'npm run lint -- --fix --format json');
  assert.equal(result.plan.label, 'ESLint (--fix)');
  assert.equal(result.plan.detectTslint, true);
});

test('ESLint lints the selected project in a multi-project workspace', async () => {
  const cwd = tempProject({ 'package.json': '{}' });
  const workspace = parseAngularJson(TWO_PROJECTS)!;
  const project = workspace.projects.find((p) => p.name === 'admin');
  const result = await buildToolPlan('eslint', ctx(cwd, { workspace, project }));
  assert.ok(result.ok);
  assert.equal(result.plan.command, 'npx --yes ng lint admin --format json');
  assert.match(result.plan.notes[0], /Linting Angular project "admin"/);
});

test('ESLint falls back to ng lint, and reports when it is not set up at all', async () => {
  const single = JSON.stringify({ projects: { app: { root: '', architect: { lint: {} } } } });
  const withTarget = tempProject({ 'package.json': JSON.stringify({ scripts: {} }) });
  const fallback = await buildToolPlan('eslint', ctx(withTarget, { workspace: parseAngularJson(single) }));
  assert.ok(fallback.ok);
  assert.equal(fallback.plan.command, 'npx --yes ng lint --format json');

  const none = await buildToolPlan('eslint', ctx(tempProject({ 'package.json': '{}' })));
  assert.equal(none.ok, false);
  assert.equal(!none.ok && none.problem, 'eslint-not-set-up');

  const missing = await buildToolPlan('eslint', ctx(tempProject({})));
  assert.equal(!missing.ok && missing.problem, 'no-package-json');
  const broken = await buildToolPlan('eslint', ctx(tempProject({ 'package.json': '{ nope' })));
  assert.equal(!broken.ok && broken.problem, 'bad-package-json');
});

test('ts-prune uses the project tsconfig, and warns (but still runs) when it is missing', async () => {
  const cwd = tempProject({ 'apps/web/tsconfig.app.json': '{}' });
  const project = { name: 'web', root: 'apps/web', tsConfig: 'apps/web/tsconfig.app.json', hasLintTarget: false };
  const found = await buildToolPlan('ts-prune', ctx(cwd, { project }));
  assert.ok(found.ok);
  assert.equal(found.plan.command, 'npx --yes ts-prune -p "apps/web/tsconfig.app.json"');
  assert.deepEqual(found.plan.warnings, []);

  const absent = await buildToolPlan('ts-prune', ctx(cwd));
  assert.ok(absent.ok);
  assert.equal(absent.plan.command, 'npx --yes ts-prune');
  assert.match(absent.plan.warnings[0], /tsconfig\.app\.json" was not found/);
});

test('stylelint prefers a styles script, otherwise scopes globs to the project', async () => {
  const scripted = tempProject({ 'package.json': JSON.stringify({ scripts: { 'lint:styles': 'stylelint x' } }) });
  const viaScript = await buildToolPlan('stylelint', ctx(scripted, { pm: 'pnpm' }));
  assert.ok(viaScript.ok);
  assert.equal(viaScript.plan.command, 'pnpm run lint:styles -- --formatter json');

  const plain = tempProject({ 'package.json': '{}' });
  const project = { name: 'web', root: 'apps/web', sourceRoot: 'apps/web/src', hasLintTarget: false };
  const direct = await buildToolPlan('stylelint', ctx(plain, { project, fix: true }));
  assert.ok(direct.ok);
  assert.equal(
    direct.plan.command,
    'npx --yes stylelint "apps/web/src/**/*.scss" "apps/web/src/**/*.css" --fix --allow-empty-input --formatter json'
  );
});

test('knip, madge, template lint and depcheck build the expected commands', async () => {
  const cwd = tempProject({ 'package.json': '{}' });
  const plans = await Promise.all(
    (['knip', 'madge', 'angular-template', 'depcheck'] as const).map((k) => buildToolPlan(k, ctx(cwd, { pm: 'yarn' })))
  );
  const commands = plans.map((p) => (p.ok ? p.plan.command : p.message));
  assert.deepEqual(commands, [
    'yarn exec knip --reporter json --no-exit-code',
    'yarn exec madge --circular --extensions ts --json "src"',
    'yarn exec eslint "src/**/*.html" --no-error-on-unmatched-pattern --format json',
    'yarn exec depcheck --json',
  ]);
});

test('file fix plans target one file', () => {
  assert.equal(fileFixPlan('eslint', '/p', 'npm', 'src/a b.ts').command, 'npx --yes eslint "src/a b.ts" --fix --format json');
  assert.equal(fileFixPlan('stylelint', '/p', 'npm', 'x.scss').command, 'npx --yes stylelint "x.scss" --fix --formatter json');
  assert.equal(shellArg('say "hi"'), '"say \\"hi\\""');
});

test('package manager: explicit setting wins, else lockfiles decide', async () => {
  const cwd = tempProject({ 'pnpm-lock.yaml': '' });
  assert.equal(await resolvePackageManager(cwd, 'auto'), 'pnpm');
  assert.equal(await resolvePackageManager(cwd, 'bun'), 'bun');
});

// --- Running -------------------------------------------------------------------

test('classifyResult: canceled, missing, failed and ok', () => {
  const parseNone = () => [];
  const parseOne = () => [{ file: '/a.ts', line: 0, column: 0, message: 'm', severity: 'warning' as const }];
  const base = { stdout: '', stderr: '', code: 0, canceled: false };
  assert.equal(classifyResult({ ...base, canceled: true }, parseOne).kind, 'canceled');
  assert.equal(classifyResult({ ...base, code: 127 }, parseNone).kind, 'missing');
  assert.equal(classifyResult({ ...base, code: 2, stderr: 'boom' }, parseNone).kind, 'failed');
  const findings = classifyResult({ ...base, code: 1, stdout: '[...]' }, parseOne);
  assert.equal(findings.kind, 'ok');
  assert.equal(findings.kind === 'ok' && findings.issues.length, 1);
  assert.equal(classifyResult(base, parseNone).kind, 'ok', 'exit 0 with no findings is clean');
});

test('isToolMissing recognizes shell "not found" messages', () => {
  const base = { stdout: '', code: 1, canceled: false };
  assert.ok(isToolMissing({ ...base, stderr: "'knip' is not recognized as an internal or external command" }));
  assert.ok(isToolMissing({ ...base, stderr: 'sh: madge: command not found' }));
  assert.ok(!isToolMissing({ ...base, stderr: 'some lint error' }));
});

test('spawnCommand streams output and reports the exit code', async () => {
  const chunks: string[] = [];
  const result = await spawnCommand(`node -e "console.log('hello'); process.exit(3)"`, os.tmpdir(), {
    onOutput: (c) => chunks.push(c),
  });
  assert.equal(result.code, 3);
  assert.equal(result.canceled, false);
  assert.match(result.stdout, /hello/);
  assert.match(chunks.join(''), /hello/);
});

test('spawnCommand can be aborted', async () => {
  const controller = new AbortController();
  const started = Date.now();
  const pending = spawnCommand(`node -e "setTimeout(() => {}, 20000)"`, os.tmpdir(), { signal: controller.signal });
  setTimeout(() => controller.abort(), 300);
  const result = await pending;
  assert.equal(result.canceled, true);
  assert.ok(Date.now() - started < 15000, 'the process was killed, not waited for');
});

test('executePlan reports a missing tool from node_modules without spawning', async () => {
  const cwd = tempProject({ 'node_modules/.package-lock.json': '{}', 'package.json': '{}' });
  let started = false;
  const outcome = await executePlan(
    {
      toolKey: 'knip',
      label: 'knip',
      command: 'node -e "process.exit(0)"',
      noun: 'issue',
      packageManager: 'npm',
      parse: () => [],
      notes: [],
      warnings: [],
    },
    cwd,
    { onStart: () => (started = true) }
  );
  assert.deepEqual(outcome, { kind: 'missing', preflight: true });
  assert.equal(started, false);
});

test('executePlan runs the command and parses its output', async () => {
  const cwd = tempProject({ 'node_modules/knip/package.json': '{}', 'package.json': '{}' });
  const outcome = await executePlan(
    {
      toolKey: 'knip',
      label: 'knip',
      command: `node -e "console.log('one finding')"`,
      noun: 'issue',
      packageManager: 'npm',
      parse: (raw) => (raw ? [{ file: path.join(cwd, 'a.ts'), line: 0, column: 0, message: raw, severity: 'warning' }] : []),
      notes: [],
      warnings: [],
    },
    cwd
  );
  assert.equal(outcome.kind, 'ok');
  assert.equal(outcome.kind === 'ok' && outcome.issues[0].message, 'one finding');
});

test('collectSourceFiles reads .ts/.html and skips build output and dependencies', async () => {
  const cwd = tempProject({
    'src/app/a.component.ts': 'a',
    'src/app/a.component.html': 'b',
    'src/styles.scss': 'c',
    'node_modules/x/index.ts': 'no',
    'dist/main.ts': 'no',
    'src/.angular/cache.ts': 'no',
  });
  const files = await collectSourceFiles(cwd);
  assert.deepEqual(
    files!.map((f) => path.relative(cwd, f.path).split(path.sep).join('/')).sort(),
    ['src/app/a.component.html', 'src/app/a.component.ts']
  );
  const controller = new AbortController();
  controller.abort();
  assert.equal(await collectSourceFiles(cwd, controller.signal), undefined);
  assert.equal((await collectSourceFiles(cwd, undefined, 1))!.length, 1, 'stops at the limit');
});

test('stylelint 16+ through a package script: the report on stderr is parsed', () => {
  const cwd = path.resolve(os.tmpdir(), 'acq-proj');
  const file = path.join(cwd, 'src', 'a.scss');
  const report = JSON.stringify([
    { source: file, warnings: [{ line: 2, column: 10, severity: 'error', text: 'Expected "#FFFFFF" to be "#FFF" (color-hex-length)', rule: 'color-hex-length' }] },
  ]);
  const parse = (raw: string) => parseStylelintOutput(raw, cwd);
  const npmHeader = '> app@1.0.0 lint:styles\n> stylelint "src/**/*.scss" --formatter json';
  const base = { stdout: npmHeader, stderr: report, canceled: false };

  const outcome = classifyResult({ ...base, code: 2 }, parse);
  assert.equal(outcome.kind, 'ok');
  assert.deepEqual(outcome.kind === 'ok' && outcome.issues.map((i) => [i.file, i.line, i.message]), [
    [file, 1, 'Expected "#FFFFFF" to be "#FFF" (color-hex-length)'],
  ]);
  // Plain `npx stylelint` (empty stdout) still works, and so do tools reporting on stdout.
  assert.equal(parseToolOutput({ stdout: '', stderr: report, code: 2 }, parse).issues.length, 1);
  assert.equal(parseToolOutput({ stdout: report, stderr: 'DeprecationWarning', code: 2 }, parse).issues.length, 1);
  // A clean run never reads stderr; a failure with nothing parseable anywhere is still a failure.
  assert.equal(parseToolOutput({ stdout: npmHeader, stderr: report, code: 0 }, parse).issues.length, 0);
  const failed = classifyResult({ ...base, stderr: 'Error: No configuration provided', code: 2 }, parse);
  assert.equal(failed.kind, 'failed');
  assert.match(failed.kind === 'failed' ? failed.raw : '', /lint:styles[\s\S]*No configuration provided/);
});

const YARN_1_LOCK = '# THIS IS AN AUTOGENERATED FILE. DO NOT EDIT THIS FILE DIRECTLY.\n# yarn lockfile v1\n\n\neslint@^9.0.0:\n  version "9.0.0"\n';
const YARN_BERRY_LOCK = '# This file is generated by running "yarn install" inside your project.\n# Manual changes might be lost - proceed with caution!\n\n__metadata:\n  version: 8\n';

test('Yarn 1 is told apart from Yarn 2+ by its lockfile', async () => {
  const classic = tempProject({ 'yarn.lock': YARN_1_LOCK, 'packages/app/package.json': '{}' });
  const windows = tempProject({ 'yarn.lock': YARN_1_LOCK.replace(/\n/g, '\r\n') });
  const berry = tempProject({ 'yarn.lock': YARN_BERRY_LOCK });
  assert.equal(await resolvePackageManager(classic, 'auto'), 'yarn-classic');
  assert.equal(await resolvePackageManager(windows, 'auto'), 'yarn-classic');
  assert.equal(await resolvePackageManager(berry, 'auto'), 'yarn');
  // Choosing "yarn" in the settings works for both, also inside a monorepo package.
  assert.equal(await resolvePackageManager(path.join(classic, 'packages', 'app'), 'yarn'), 'yarn-classic');
  assert.equal(await resolvePackageManager(berry, 'yarn'), 'yarn');
  assert.equal(await resolvePackageManager(classic, 'npm'), 'npm');
});

test('Yarn 1: tools run through npx, scripts through yarn, and nothing downloads for MCP', async () => {
  const cwd = tempProject({ 'package.json': JSON.stringify({ scripts: { lint: 'ng lint', eslint: 'eslint . --fix' } }) });
  const c = ctx(cwd, { pm: 'yarn-classic' });
  const command = async (key: 'eslint' | 'knip' | 'angular-template') => {
    const r = await buildToolPlan(key, c);
    return r.ok ? r.plan.command : '';
  };
  assert.equal(await command('eslint'), 'yarn run lint -- --format json');
  assert.match(await command('knip'), /^npx --yes knip /);
  assert.match(await command('angular-template'), /^npx --yes eslint /);
  // Not `yarn run eslint`: that would run the project's own "eslint" script on everything.
  assert.match(fileFixPlan('eslint', cwd, 'yarn-classic', 'src/a.ts').command, /^npx --yes eslint "src\/a\.ts" --fix/);
  assert.match(withoutDownloads(await command('knip')), /^npx --no knip /);
});
