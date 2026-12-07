import * as fs from 'fs';
import * as path from 'path';
import { AngularWorkspace, parseAngularJson } from '../angularWorkspace';
import { PackageManager, detectPackageManager } from '../packageManager';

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

/** Resolve the package manager: honor an explicit choice, else detect from lockfiles. */
export async function resolvePackageManager(cwd: string, setting: 'auto' | PackageManager): Promise<PackageManager> {
  if (setting !== 'auto') {
    return setting;
  }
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
