# Angular Code Quality Toolkit

**Check your Angular code before you commit: in VS Code, in Cursor, or by asking your AI assistant.**

The extension runs the code-quality tools in your project (ESLint, stylelint, knip and more, plus its own Angular checks) and lists every problem **by file**. Click one to jump to the exact line.

- **Check changes:** one click checks the files you've changed in git, so you only see problems in your own work.
- **Fix fast:** auto-fix whole tools or single files, and one-click fixes for unused code.
- **Let your AI run the checks:** Copilot, Cursor and Claude Code can run the same checks through the built-in MCP server, and read the results.

![Demo: Check changes lists the problems in your changed files, grouped by file; clicking one opens the exact line, and the lightbulb offers quick fixes](https://raw.githubusercontent.com/Arul1998/angular-code-quality-toolkit/main/assets/demo.gif)

Works in **VS Code**, **Cursor**, **Windsurf**, **VSCodium** and **Gitpod**. Get it from the [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=arul1998.angular-code-quality-toolkit) or [Open VSX](https://open-vsx.org/extension/arul1998/angular-code-quality-toolkit), or search for **"Angular Code Quality Toolkit"** in the Extensions view. See [what's new](CHANGELOG.md).

---

## Get started in 1 minute

1. **Open your Angular project.** The extension starts by itself.
2. **Install the tools.** If some are missing, a message offers to install them. Just click **Install…**.
3. **Click the shield icon** 🛡️ in the left sidebar, then press **Check changes** to check what you've changed, or **Run all checks** (▶▶) for the whole project.
4. **Click a problem** in the Findings list to jump to the exact line.

For a guided tour, open the Command Palette (`Ctrl+Shift+P`) and run **Angular Code Quality: Get started**.

---

## What it finds

| Problem | Found by |
| --- | --- |
| Code mistakes and bad patterns in your TypeScript | **ESLint** |
| Mistakes in your CSS / SCSS | **stylelint** |
| Files, exports and npm packages you don't use anymore | **knip** |
| Components, directives and pipes that nothing uses | **Built-in Angular check**, nothing to install |
| Files that import each other in a circle | **madge** (optional) |
| Mistakes in your HTML templates | **Template lint** (optional) |

The extension doesn't include these tools. It uses the ones in your project, so you get the same results as your CI. If a tool is missing, the extension installs it for you with one click.

---

## The sidebar

Click the **shield icon** 🛡️ in the left sidebar. It has two lists.

### Findings

Every problem the checks found, **grouped by file**. Files with errors come first, and each file's problems are in line order. **Click a problem to open the file at that exact line.**

- **Check changes** (the first button at the top) runs the checks, then shows only the files you've changed in git: edited, staged and new files. Set `changedFilesBase` (for example `origin/main`) to include everything changed on your branch too. When the project's lint setup allows it, ESLint and stylelint lint only the changed files, which is faster on large projects. Project-wide checks such as knip and madge always look at the whole project.
- The button next to it switches between **changed files** and **all files**.
- The number on the shield icon is how many problems the list shows.

The list updates as checks run and when you save. It also picks up commits you made in a terminal when you come back to the editor.

### Tools

One row for each tool:

- ✅ **clean**: no problems found
- ⚠️ **5 problems**: listed under Findings
- 🔄 **running…**
- ⬇️ **not installed**: click the row to install it

Hover over a row to **run**, **fix** or **install** that tool. The buttons at the top run everything, refresh, clear results or open the health report. Everything else is in the `…` menu.

Problems also appear in VS Code's **Problems** panel and as squiggles in the editor, as usual.

---

## Let your AI assistant run the checks (MCP)

The extension includes an **MCP server**, so your AI assistant can run the checks itself, for example after it edits your code. It gets the same results you see in the sidebar. The tools never fix, install or download anything, and never edit your files themselves.

| Tool | What it does |
| --- | --- |
| `check_changes` | Checks the files you've changed in git and returns the problems grouped by file, with line numbers. |
| `run_checks` | Checks the whole project, like **Run all checks**. |
| `list_tools` | Shows which tools are installed and which checks would run. |

**Set it up:** run **Angular Code Quality: Connect AI tools (MCP)…** from the Command Palette (or the `…` menu in the sidebar) and pick your tool:

- **VS Code + GitHub Copilot** (VS Code 1.101 or newer): nothing to set up. Open Chat in Agent mode and the tools are in the tools list.
- **Cursor:** adds the server to `.cursor/mcp.json`. You see a preview before anything is saved, and your other servers stay as they are. Then turn it on in Cursor's MCP settings.
- **Claude Code:** gives you the `claude mcp add` command to run in your project folder.

Good to know:

- **Results are never a false "all clear".** Each result has a `status`, so the assistant can tell a clean result from "nothing changed", "not a git repository", "bad base branch", "a check failed" or "no checks could run because the tools aren't installed".
- **It runs your project's own lint commands.** Checking runs the same commands as the sidebar, including your `lint` / `lint:styles` scripts if you have them. Anything those scripts do still happens, such as writing a cache or report file, so keep `--fix` out of the scripts if you don't want the AI's checks to change code. Because of that, `check_changes` and `run_checks` aren't marked read-only, so editors that confirm tool calls will ask you first.
- **Only your open project.** The server only checks the open workspace and folders inside it, never other projects on your computer.
- **Safe to commit.** `.cursor/mcp.json` contains no paths from your computer.
- **Updates don't break it.** The server lives in `~/.angular-code-quality/mcp`, and the extension keeps that copy up to date.
- **Settings.** The server follows the baseline file and the project's `.vscode/settings.json`. It can't see your personal (user-level) editor settings, so put team settings in the project.

---

## Fixing problems

- **Fix everything automatically.** Hover over ESLint or stylelint in the sidebar and click the 🔧 button. It fixes everything that can be fixed safely, then shows what's left.
- **Fix one file.** Put your cursor on a problem, press `Ctrl+.` (or click the 💡 lightbulb) and choose **Fix all auto-fixable problems in this file**.
- **One-click fixes** from the 💡 lightbulb:
  - **Unused package** → remove it from `package.json`
  - **Unused export** → remove the `export` word (the code still works inside its file)
  - **Unused file** → delete it (it goes to the trash, so you can get it back)

Your unsaved work is always saved first, so nothing gets lost.

---

## Health report

Click the 📈 **pulse icon** at the top of the sidebar to see your project's health:

- a **score out of 100** and a grade from **A** (great) to **E** (needs work)
- how many problems each tool found, and whether that went up or down since last time
- a chart showing your progress over time
- the files with the most problems, so you know where to start

You can also save the report as a web page to share with your team (`…` menu → **Export health report (HTML)**).

---

## Working on an old project with lots of problems?

Seeing 500 old warnings makes it hard to spot the new ones. These help:

- **Check changes** shows only the problems in files you've changed (see [Findings](#findings)).
- **Baseline.** Choose **Create baseline** from the `…` menu. The extension remembers every problem you have today and hides them. From then on you only see **new** problems. Commit the baseline file so your whole team uses it.
- **Changed files only, everywhere.** **Check changes** only filters the Findings list. To also hide unchanged files from the Problems panel, the status bar and reports, choose **Only show problems in changed files** from the `…` menu.

---

## Keep results up to date automatically

Turn these on in **Settings** (search for "Angular Code Quality"):

- **Run on save**: re-checks a file each time you save it.
- **Run on activation**: checks everything when you open the project.

Both run quietly in the background with no popups.

---

## Good to know

- **Big projects and monorepos are supported.** If your workspace has several Angular apps, click the project name in the status bar to switch between them.
- **Nothing runs twice.** If you start a check that's already running, it simply restarts.
- **You can cancel any check** from its progress message.
- **The status bar** shows your total number of problems (for example `Quality: 6`). Click it to open the Problems panel.
- **Stuck?** Open `View → Output` and choose **Angular Code Quality** to see exactly what ran.

### Requirements

- VS Code 1.84 or newer, or an editor based on it (Cursor, Windsurf, VSCodium).
- A project folder on disk (it doesn't run in vscode.dev / github.dev).
- For the AI tools: VS Code 1.101+ for the automatic Copilot setup. Cursor and Claude Code need Node.js 18+ on your PATH (an Angular project already has it).

---

## Settings

Open **Settings → Extensions → Angular Code Quality Toolkit**. The defaults work for most projects, but here's what you can change:

| Setting | What it does | Default |
| --- | --- | --- |
| `checks` | Pick which tools **Run all checks** uses. Leave empty and it picks for you. | empty (automatic) |
| `runOnSave` | Re-check files when you save them. | off |
| `runOnActivation` | Check everything when the project opens. | off |
| `onlyChangedFiles` | Hide problems in unchanged files everywhere (Problems panel, status bar, reports). | off |
| `changedFilesBase` | Also count everything changed on your branch as "changed", e.g. `origin/main`. | empty |
| `angular.suggestOnPush` | Suggest the faster `OnPush` change detection for components. | off |
| `packageManager` | npm, yarn, pnpm or bun. `auto` works it out for you. | auto |
| `depcheck.ignores` | Packages that depcheck should never report as unused. | empty |
| `revealOutputOnRun` | Open the log window every time a check runs. | off |

<details>
<summary>Advanced settings</summary>

| Setting | What it does | Default |
| --- | --- | --- |
| `tsPrune.tsconfigPath` | Which tsconfig ts-prune uses. | `tsconfig.app.json` |
| `stylelint.globs` | Which style files stylelint checks (when you have no stylelint script). | `src/**/*.scss`, `src/**/*.css` |
| `template.globs` | Which HTML files the template lint checks. | `src/**/*.html` |
| `eslint.useJsonFormat` | Read ESLint results as JSON (more accurate). Turn off if your lint script complains. | on |
| `stylelint.useJsonFormat` | Read stylelint results as JSON. | on |
| `depcheck.ignoreAngularImplicit` | Don't report Angular packages that are used behind the scenes (`@angular/*`, `zone.js`, `rxjs`…). | on |

All settings start with `angularCodeQuality.` in `settings.json`.

</details>

---

## Installing the tools yourself

The easiest way is **Install / check tools…** in the `…` menu. It does this for you. If you'd rather do it by hand:

```bash
npx ng add @angular-eslint/schematics
```

```bash
npm install --save-dev stylelint stylelint-config-standard-scss knip
```

Optional extras:

```bash
npm install --save-dev madge @angular-eslint/eslint-plugin-template @angular-eslint/template-parser
```

<details>
<summary>Questions people ask</summary>

**Can the AI tools change my code?**
The MCP tools never fix, install or edit anything themselves. They run your project's lint commands and report what they find. If your own `lint` script includes `--fix` or writes files, that still happens, just as it would in a terminal. Your assistant may still edit code itself, as usual, and can then run `check_changes` to see if it introduced problems.

**Does it find unused CSS?**
No. Angular keeps each component's styles separate, which makes "unused CSS" very hard to detect reliably. stylelint checks your CSS for mistakes instead.

**How does it decide a component is unused?**
It only reports a component, directive or pipe when it can't find it used anywhere: not in any template, not in any route or code, and not lazy-loaded or exported by a library. If it isn't sure, it stays quiet. Results are marked "possibly unused", so check before you delete.

**How is the health score calculated?**
`100 ÷ (1 + (3 × errors + warnings) ÷ 50)`. Errors count three times as much as warnings. No problems scores 100, and 50 warnings score 50.

**I still use ts-prune and depcheck. Do they still work?**
Yes. If you install knip, it does the same job, so the extension uses knip and skips the other two.

**Does it work with pnpm, yarn or bun?**
Yes. It works out which one you use from your lock file.

</details>

---

## Contributing

```bash
npm install
```

```bash
npm test
```

Press `F5` in VS Code to try your changes in a new window. See [CONTRIBUTING.md](CONTRIBUTING.md) for more.

Found a bug or have an idea? [Open an issue](https://github.com/Arul1998/angular-code-quality-toolkit/issues/new/choose). We'd love to hear from you.
