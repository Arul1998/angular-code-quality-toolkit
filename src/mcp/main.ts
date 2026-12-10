import { McpServer } from './protocol';
import { createTools } from './tools';

/**
 * Entry point of the bundled MCP server (dist/mcp.js), started by the AI tool:
 *
 *   node mcp.js [--workspace <folder>]
 *
 * Speaks MCP over stdin/stdout; anything diagnostic goes to stderr (stdout is
 * the protocol channel).
 */

declare const ACQ_VERSION: string | undefined;
export const SERVER_VERSION = typeof ACQ_VERSION === 'string' ? ACQ_VERSION : '0.0.0-dev';

const INSTRUCTIONS =
  'Angular Code Quality runs the project\'s own linters and checks (ESLint, stylelint, knip, built-in Angular checks and others) and reports findings grouped by file. ' +
  'Use check_changes after editing code to check just the changed files; run_checks for the whole project; list_tools to see what is installed. ' +
  'Always read "status": only "clean" means the checks ran and found nothing. "partial" means some checks failed; "no-changes", "not-a-git-repo", "git-missing", "invalid-base-ref", "checks-failed" and "no-tools" mean nothing was verified. ' +
  'These tools are read-only.';

export function parseArgs(argv: readonly string[]): { workspace?: string } {
  const i = argv.indexOf('--workspace');
  return i >= 0 && argv[i + 1] ? { workspace: argv[i + 1] } : {};
}

function main(): void {
  const major = Number(process.versions.node.split('.')[0]);
  if (major < 18) {
    process.stderr.write(`Angular Code Quality MCP server needs Node.js 18 or newer (found ${process.versions.node}).\n`);
    process.exit(1);
  }
  const args = parseArgs(process.argv.slice(2));
  const log = (message: string): void => {
    process.stderr.write(`[angular-code-quality] ${message}\n`);
  };
  const server = new McpServer(
    { name: 'angular-code-quality', title: 'Angular Code Quality', version: SERVER_VERSION, instructions: INSTRUCTIONS },
    createTools({ workspace: args.workspace, cwd: process.cwd() }),
    (line) => process.stdout.write(line),
    log
  );
  log(`v${SERVER_VERSION} started (workspace: ${args.workspace ?? process.cwd()})`);
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk: string) => server.receive(chunk));
  process.stdin.on('end', () => {
    server.close();
    process.exit(0);
  });
}

if (require.main === module) {
  main();
}
