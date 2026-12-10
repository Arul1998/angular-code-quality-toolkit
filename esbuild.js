const esbuild = require('esbuild');

const production = process.argv.includes('--production');
const watch = process.argv.includes('--watch');

/**
 * Reports esbuild problems in a format VS Code's task matcher understands and
 * fails the build (non-zero exit) when a bundle error occurs outside watch mode.
 * @type {import('esbuild').Plugin}
 */
const esbuildProblemMatcherPlugin = {
  name: 'esbuild-problem-matcher',
  setup(build) {
    build.onStart(() => {
      console.log('[watch] build started');
    });
    build.onEnd((result) => {
      result.errors.forEach(({ text, location }) => {
        console.error(`✘ [ERROR] ${text}`);
        if (location) {
          console.error(`    ${location.file}:${location.line}:${location.column}:`);
        }
      });
      console.log('[watch] build finished');
    });
  },
};

const { version } = require('./package.json');

/** Shared options for both bundles. */
const common = {
  bundle: true,
  format: 'cjs',
  minify: production,
  sourcemap: !production,
  sourcesContent: false,
  platform: 'node',
  target: 'node18',
  // jsonc-parser's default (UMD) build hides its requires from the bundler; use its ES build.
  mainFields: ['module', 'main'],
  logLevel: 'silent',
  plugins: [esbuildProblemMatcherPlugin],
};

async function main() {
  const contexts = await Promise.all([
    esbuild.context({
      ...common,
      entryPoints: ['src/extension.ts'],
      outfile: 'dist/extension.js',
      // The 'vscode' module is provided by the VS Code runtime, never bundled.
      external: ['vscode'],
    }),
    // The MCP server: a standalone Node script (no vscode), started by AI tools.
    esbuild.context({
      ...common,
      entryPoints: ['src/mcp/main.ts'],
      outfile: 'dist/mcp.js',
      define: { ACQ_VERSION: JSON.stringify(version) },
    }),
  ]);

  if (watch) {
    await Promise.all(contexts.map((ctx) => ctx.watch()));
  } else {
    await Promise.all(contexts.map((ctx) => ctx.rebuild()));
    await Promise.all(contexts.map((ctx) => ctx.dispose()));
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
