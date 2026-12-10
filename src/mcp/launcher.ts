import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/**
 * The MCP server's stable home: `~/.angular-code-quality/mcp/server.js`.
 *
 * Extensions live in versioned folders (…/arul1998.angular-code-quality-toolkit-0.12.0),
 * so pointing an AI tool's config there would break on the next update. Instead
 * the extension copies its bundled server here, and refreshes the copy whenever a
 * newer version activates. Config files then refer to `${userHome}/…`, which is
 * the same on every machine. No vscode import.
 */

export const LAUNCHER_DIR = path.join(os.homedir(), '.angular-code-quality', 'mcp');
export const LAUNCHER_FILE = 'server.js';
const META_FILE = 'server.json';

/** The launcher path as written in shared config files (no machine-specific part). */
export const LAUNCHER_PATH_VARIABLE = '${userHome}/.angular-code-quality/mcp/server.js';

export interface LauncherMeta {
  version: string;
  /** Which editor/extension copy installed it (for diagnostics). */
  installedBy: string;
  installedAt: string;
}

export type InstallAction = 'installed' | 'updated' | 'unchanged' | 'kept-newer';

export interface InstallResult {
  action: InstallAction;
  file: string;
  /** The version now at the launcher path. */
  version: string;
}

/** Compare versions like 0.12.0 / 0.12.1-beta.1 (a pre-release sorts before its release). */
export function compareVersions(a: string, b: string): number {
  const parse = (v: string): { nums: number[]; pre: string } => {
    const [main, ...pre] = v.trim().replace(/^v/, '').split('-');
    return { nums: main.split('.').map((n) => Number.parseInt(n, 10) || 0), pre: pre.join('-') };
  };
  const x = parse(a);
  const y = parse(b);
  for (let i = 0; i < Math.max(x.nums.length, y.nums.length); i++) {
    const d = (x.nums[i] ?? 0) - (y.nums[i] ?? 0);
    if (d !== 0) {
      return d < 0 ? -1 : 1;
    }
  }
  if (x.pre === y.pre) {
    return 0;
  }
  if (!x.pre) {
    return 1;
  }
  if (!y.pre) {
    return -1;
  }
  return x.pre < y.pre ? -1 : 1;
}

export function readLauncherMeta(dir = LAUNCHER_DIR): LauncherMeta | undefined {
  try {
    const meta = JSON.parse(fs.readFileSync(path.join(dir, META_FILE), 'utf8')) as Partial<LauncherMeta>;
    return typeof meta.version === 'string' && fs.existsSync(path.join(dir, LAUNCHER_FILE))
      ? { version: meta.version, installedBy: meta.installedBy ?? '', installedAt: meta.installedAt ?? '' }
      : undefined;
  } catch {
    return undefined;
  }
}

/** Has the launcher been set up on this machine (by any editor)? */
export function launcherInstalled(dir = LAUNCHER_DIR): boolean {
  return readLauncherMeta(dir) !== undefined;
}

function writeAtomic(file: string, data: string | Buffer): void {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, file);
}

/**
 * Copy the bundled server (`source`, version `version`) to the launcher path.
 * A newer copy installed by another editor is kept; the same version is
 * refreshed only when the file differs (development builds).
 */
export function installLauncher(source: string, version: string, installedBy: string, dir = LAUNCHER_DIR): InstallResult {
  const file = path.join(dir, LAUNCHER_FILE);
  const current = readLauncherMeta(dir);
  const bundle = fs.readFileSync(source);
  if (current) {
    const order = compareVersions(version, current.version);
    if (order < 0) {
      return { action: 'kept-newer', file, version: current.version };
    }
    if (order === 0 && fs.readFileSync(file).equals(bundle)) {
      return { action: 'unchanged', file, version };
    }
  }
  fs.mkdirSync(dir, { recursive: true });
  writeAtomic(file, bundle);
  const meta: LauncherMeta = { version, installedBy, installedAt: new Date().toISOString() };
  writeAtomic(path.join(dir, META_FILE), JSON.stringify(meta, null, 2) + '\n');
  return { action: current ? 'updated' : 'installed', file, version };
}
