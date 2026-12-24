# Agent instructions

Instructions for AI coding agents (Claude Code, Codex, OpenCode, Copilot and others) working in
this repository. People are welcome to read them too. What the tool does is in the
[README](README.md); why it works the way it does is in [docs/DECISIONS.md](docs/DECISIONS.md).

## What this repository is

`stack-sentinel` (npm package `@cbs-consulting/stack-sentinel`, Node.js 22+, plain ES modules, no
dependencies, no build step) scans a project for UI5, CAP, Node.js and Cloud Foundry versions that
are outdated or out of support and for vulnerable npm packages. It reports to Teams or a JSON
endpoint and can open fix pull requests on GitHub and Azure DevOps.

| Path | What it is |
| --- | --- |
| `bin/stack-sentinel.js`, `src/cli.js` | The entry point; arguments, the run and its output. |
| `src/settings.js` | The table of every setting, with its default, flag and environment variable. |
| `src/checks/` | One module per check, listed in `index.js`. Described in [docs/CHECKS.md](docs/CHECKS.md). |
| `src/fix/` | Plans the fixes, edits the files and opens pull requests (`github.js`, `azure.js`). |
| `src/notifiers/webhook.js`, `src/report.js` | The Teams card, the JSON payload and the heartbeat; grouping of findings. |
| `src/dashboard.js`, `src/ignore.js`, `src/pipeline.js` | The dashboard issue, ignore rules, and detection of the pipeline the tool runs in. |
| `examples/` | The pipelines that users copy, and a shared config. |
| `skills/stack-sentinel/SKILL.md` | Agent skill for users, published as a plugin in the cbs Agentic Marketplace. |
| `plugin.json`, `.claude-plugin/plugin.json` | The plugin manifests. Their `version` follows `package.json`. |
| `test/`, `live/` | `node:test` suite with trimmed feeds in `test/fixtures/`; the test against the real feeds. |

## Commands

| What | Command |
| --- | --- |
| Whole suite (always run this) | `npm test` |
| One file | `node --test test/ui5.test.js` |
| Test against the real feeds (needs network) | `npm run test:live` |
| Try the tool | `node bin/stack-sentinel.js test/fixtures/app` |

There is nothing to install, and no linter or formatter. Match the style of the surrounding code
(two spaces, semicolons, single quotes).

## Rules

- **No dependencies.** The tool has none; don't add one without asking.
- **Every setting lives in `src/settings.js`.** Nothing else hardcodes a default.
- **A check that cannot run is an `error` finding,** never a green report.
- **Exit codes are a contract:** `0` clean, `1` a finding reached `failOn`, `2` the tool failed.
- **Credentials stay out of config files and output.** The webhook, heartbeat and token come from
  the environment only.
- **`examples/github-actions.yml` and `.github/workflows/stack-sentinel.yml` stay the same,**
  except that the workflow pins its actions to a commit. Change both; `test/cli.test.js` compares
  them.
- **The skill names only settings and flags the tool has;** `test/skill.test.js` checks this.
  Update the skill when settings or the setup steps change.
- **Every pull request adds a line under `## Unreleased` in `CHANGELOG.md`**, written for users,
  or gets the label `no changelog`. Add the heading if the last release removed it.
- **The version stands in three files:** `package.json`, `plugin.json` and
  `.claude-plugin/plugin.json`. Only a release changes it (see [Releases](README.md#releases)).
- **GitHub Actions are pinned by commit SHA,** with the version in a comment.
- **The required checks are called "Test" and "Changelog entry",** as in every cbs-consulting
  repository. Renaming one blocks every merge until the branch rule is changed too.

## Conventions

- **Docs move with behavior.** Update the README, `docs/CHECKS.md` for a check, and
  `docs/DECISIONS.md` when you decide how something should work or leave something out on purpose.
- **Writing style.** Docs, comments, messages and changelog use short, plain sentences and say what
  happens for the user.
- **Commits and PRs.** The subject is an imperative sentence in plain words; the body says why, and
  the PR fills in `.github/pull_request_template.md`.

## Don'ts

- Don't skip, disable or loosen a test to make CI pass.
- Don't run the Release workflow, publish to npm or push tags.
- Don't commit `node_modules/`, `*.tgz` or `.env*`.
