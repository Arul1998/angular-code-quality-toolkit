import { spawn } from 'child_process';

/**
 * Running a tool's CLI. Free of any `vscode` import: cancellation is an
 * `AbortSignal` and output goes to a plain callback, so the same code can run in
 * the extension host, a CLI, or an MCP server.
 */

export interface ToolResult {
  stdout: string;
  stderr: string;
  code: number | null;
  canceled: boolean;
  spawnError?: Error;
}

export interface SpawnOptions {
  /** Aborting kills the whole process tree and resolves with `canceled: true`. */
  signal?: AbortSignal;
  /** Called with every chunk of stdout and stderr, as it arrives. */
  onOutput?: (chunk: string) => void;
  /** Extra environment variables for the command (added to the current environment). */
  env?: Readonly<Record<string, string>>;
}

/** Run a shell command in `cwd`, streaming its output. Never rejects. */
export function spawnCommand(command: string, cwd: string, options: SpawnOptions = {}): Promise<ToolResult> {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let canceled = false;

    // On Unix, run in a new process group so we can signal the whole tree (the
    // shell plus its npx/node grandchildren) on cancel. `detached` has different
    // semantics on Windows, where we use taskkill instead.
    const isWindows = process.platform === 'win32';
    const env = options.env ? { ...process.env, ...options.env } : undefined;
    const child = spawn(command, { cwd, shell: true, detached: !isWindows, windowsHide: true, env });

    const kill = (): void => {
      canceled = true;
      if (!child.pid) {
        return;
      }
      // With shell:true the direct child is the shell (cmd.exe / sh); the real
      // CLI runs as a grandchild, so killing only the child leaks the CLI.
      if (isWindows) {
        spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
      } else {
        try {
          process.kill(-child.pid, 'SIGTERM');
        } catch {
          child.kill();
        }
      }
    };
    const { signal, onOutput } = options;
    if (signal?.aborted) {
      kill();
    }
    signal?.addEventListener('abort', kill);
    const done = (result: ToolResult): void => {
      signal?.removeEventListener('abort', kill);
      resolve(result);
    };

    child.stdout?.on('data', (data: Buffer) => {
      const s = data.toString();
      stdout += s;
      onOutput?.(s);
    });
    child.stderr?.on('data', (data: Buffer) => {
      const s = data.toString();
      stderr += s;
      onOutput?.(s);
    });
    child.on('error', (err: Error) => done({ stdout, stderr, code: null, canceled, spawnError: err }));
    child.on('close', (code: number | null) => done({ stdout, stderr, code, canceled }));
  });
}

/**
 * Fallback heuristic for "the CLI failed to launch" when the node_modules
 * preflight couldn't tell (Yarn PnP, a lint script wrapping another tool, …).
 */
export function isToolMissing(result: ToolResult): boolean {
  if (result.spawnError) {
    return true;
  }
  if (result.code === 127) {
    return true;
  }
  const combined = `${result.stderr}\n${result.stdout}`.toLowerCase();
  return (
    combined.includes('is not recognized as an internal') ||
    combined.includes('command not found') ||
    combined.includes('could not determine executable to run') ||
    combined.includes('npm error could not determine')
  );
}
