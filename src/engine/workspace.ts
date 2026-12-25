import * as fs from 'fs';
import * as path from 'path';
import { AngularWorkspace, parseAngularJson } from '../angularWorkspace';
import { ConfigurablePackageManager, PackageManager, detectPackageManager, isYarnClassicLockfile } from '../packageManager';

/** Reading a project folder from disk, without the vscode API. */

export async function readText(file: string): Promise<string | undefined> {
  try {
    return await fs.promises.readFile(file, 'utf8');
  } catch {
    return undefined;
  }
}

export async function fileExists(file: string): Promise<boolean> {
  try {
    await fs.promises.stat(file);
    return true;
  } catch {
    return false;
  }
}

/** True when the nearest yarn.lock (here or in a parent, for monorepos) is a Yarn 1 one. */
async function usesYarnClassic(cwd: string): Promise<boolean> {
  for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
    const lock = await readText(path.join(dir, 'yarn.lock'));
    if (lock !== undefined) {
      return isYarnClassicLockfile(lock);
    }
    if (path.dirname(dir) === dir) {
      return false;
    }
  }
}

/** Resolve the package manager: honor an explicit choice, else detect from lockfiles. Yarn 1 is told apart from Yarn 2+. */
export async function resolvePackageManager(
  cwd: string,
  setting: 'auto' | ConfigurablePackageManager
): Promise<PackageManager> {
  const pm = setting === 'auto' ? await detectFromLockfiles(cwd) : setting;
  return pm === 'yarn' && (await usesYarnClassic(cwd)) ? 'yarn-classic' : pm;
}

async function detectFromLockfiles(cwd: string): Promise<ConfigurablePackageManager> {
  const has = (name: string): Promise<boolean> => fileExists(path.join(cwd, name));
  return detectPackageManager({
    npm: (await has('package-lock.json')) || (await has('npm-shrinkwrap.json')),
    yarn: await has('yarn.lock'),
    pnpm: await has('pnpm-lock.yaml'),
    bun: (await has('bun.lockb')) || (await has('bun.lock')),
  });
}

export async function readAngularWorkspace(cwd: string): Promise<AngularWorkspace | null> {
  const content = await readText(path.join(cwd, 'angular.json'));
  return content ? parseAngularJson(content) : null;
}
