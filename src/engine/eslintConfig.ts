import * as fs from 'fs';
import * as path from 'path';

/**
 * Which ESLint config format a project uses, and the environment a direct
 * `eslint` command needs to read it the way `ng lint` does.
 * `@angular-eslint/builder` sets ESLINT_USE_FLAT_CONFIG=false when it finds a
 * legacy .eslintrc with ESLint 9; a plain `eslint` call doesn't, and fails with
 * "couldn't find an eslint.config.(js|mjs|cjs) file". No vscode import.
 */

export const FLAT_CONFIGS = ['eslint.config.js', 'eslint.config.mjs', 'eslint.config.cjs', 'eslint.config.ts', 'eslint.config.mts', 'eslint.config.cts'];
const LEGACY_CONFIGS = ['.eslintrc', '.eslintrc.js', '.eslintrc.cjs', '.eslintrc.json', '.eslintrc.yaml', '.eslintrc.yml'];

export function installedVersion(cwd: string, pkg: string): string | undefined {
  let dir = path.resolve(cwd);
  for (;;) {
    try {
      const text = fs.readFileSync(path.join(dir, 'node_modules', ...pkg.split('/'), 'package.json'), 'utf8');
      const version = (JSON.parse(text) as { version?: unknown }).version;
      return typeof version === 'string' ? version : undefined;
    } catch {
      // not here
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      return undefined;
    }
    dir = parent;
  }
}

function major(version: string | undefined): number | undefined {
  const m = version ? /^(\d+)\.(\d+)/.exec(version) : null;
  return m ? Number(m[1]) : undefined;
}

function minor(version: string | undefined): number {
  const m = version ? /^\d+\.(\d+)/.exec(version) : null;
  return m ? Number(m[1]) : 0;
}

/**
 * How `@angular-eslint/builder:lint` runs ESLint in `cwd`: flat config when an
 * eslint.config.* file exists, else the legacy .eslintrc. ESLint 9 needs
 * ESLINT_USE_FLAT_CONFIG=false for the legacy format (what the builder does),
 * and ESLint 8.57+ needs ESLINT_USE_FLAT_CONFIG=true for a flat config.
 */
export function eslintConfigMode(
  cwd: string,
  eslintVersion: string | undefined,
  hasPackageJsonConfig: boolean
): { ok: true; env?: Record<string, string>; flat: boolean } | { ok: false; reason: string } {
  const exists = (name: string) => fs.existsSync(path.join(cwd, name));
  const flat = FLAT_CONFIGS.some(exists);
  const legacy = LEGACY_CONFIGS.some(exists) || hasPackageJsonConfig;
  const v = major(eslintVersion);
  if (v === undefined) {
    return { ok: false, reason: "ESLint's version couldn't be read from node_modules" };
  }
  if (flat) {
    if (v >= 9) {
      return { ok: true, flat: true };
    }
    if (v === 8 && minor(eslintVersion) >= 57) {
      return { ok: true, flat: true, env: { ESLINT_USE_FLAT_CONFIG: 'true' } };
    }
    return { ok: false, reason: `ESLint ${eslintVersion} can't be pointed at eslint.config.* reliably` };
  }
  if (legacy) {
    if (v <= 8) {
      return { ok: true, flat: false };
    }
    if (v === 9) {
      return { ok: true, flat: false, env: { ESLINT_USE_FLAT_CONFIG: 'false' } };
    }
    return { ok: false, reason: `ESLint ${eslintVersion} no longer reads .eslintrc files` };
  }
  return { ok: false, reason: 'no ESLint config file in the project folder' };
}

function hasPackageJsonEslintConfig(cwd: string): boolean {
  try {
    const json = JSON.parse(fs.readFileSync(path.join(cwd, 'package.json'), 'utf8')) as { eslintConfig?: unknown };
    return json.eslintConfig !== undefined;
  } catch {
    return false;
  }
}

/**
 * Extra environment for running \`eslint\` directly in \`cwd\` (template lint,
 * single-file quick fix), or undefined when none is needed or the setup can't
 * be told (then the command runs as before).
 */
export function eslintEnvFor(cwd: string): Record<string, string> | undefined {
  const mode = eslintConfigMode(cwd, installedVersion(cwd, 'eslint'), hasPackageJsonEslintConfig(cwd));
  return mode.ok ? mode.env : undefined;
}
