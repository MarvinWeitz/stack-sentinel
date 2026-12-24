# Changelog

What changed in each release of `@cbs-consulting/stack-sentinel`, newest
first. Add your change under "Unreleased" in the same pull request; a check
fails otherwise, unless the pull request has the label "no changelog". To
release, raise the version in `package.json` and rename "Unreleased" to that
version and the date. The tests fail while the version in `package.json` has
no entry here, and the Release workflow publishes the entry as the GitHub
release notes.

## Unreleased

- An ignore rule past its date only says that what it matches is reported
  again when a finding is in fact reported. When nothing it matches needs
  attention, it says the rule matches no finding and can be removed.

## 0.6.0 - 2026-12-24

- **Check when you upgrade.** A key in the project's config file that is not
  a setting now stops the run with exit code `2`; the message names the
  setting that was probably meant. Copy the new pipeline example to get its
  changes (Node.js 26, a separate install step, and on GitHub a read-only job
  unless fixes or the dashboard are on). With the new GitHub example, set the
  variable `SENTINEL_FIX_MODE` or `SENTINEL_DASHBOARD_ENABLED` even if the
  config file already turns them on.
- The GitHub pipeline example has two jobs. `report` can only read, and
  `fix`, which can write, runs instead when the variable `SENTINEL_FIX_MODE`
  is `pr` or `SENTINEL_DASHBOARD_ENABLED` is `true`. A project that only
  wants reports no longer gives the tool write access. If you turned fix mode
  or the dashboard on in a config file, set the variable as well. Copy the
  new example to get this.
- The version a vulnerability finding says to update to is one the registry
  has published and not deprecated. For lodash it named 4.17.24, which does
  not exist, instead of 4.18.1.
- A key in the project's config file that is not a setting, such as
  `"failon"` or `"skipCheck"`, stops the run with exit code `2` and names the
  setting that was probably meant. Before, the default kept running without a
  word. Unknown keys in a shared config and unknown `SENTINEL_` variables get
  a warning. A webhook or heartbeat address in a config file gets a warning
  too, because it is never read from there.
- Choices such as `SENTINEL_FAIL_ON` or `SENTINEL_FIX_MODE` are read without
  surrounding spaces and in any letter case, so `Warn` or `pr ` work.
- `--json` output sent to another program is complete. It was cut off at
  64 KB, which left invalid JSON.
- Requests to the feeds and registries are tried three times when the
  connection fails or the server answers "try again later", so a short
  outage no longer fails the run. A failed connection names the address.
  Behind a proxy, set `NODE_USE_ENV_PROXY=1` with `HTTPS_PROXY`; the error
  says so when it is missing.
- The shared config address is shown without its user name, password or
  query, which can hold an access signature, in the output, the report, the
  card and error messages.
- No heartbeat is sent when the fix pull requests or the dashboard failed, so
  the monitoring service notices. The run already failed.
- When every finding is ignored, the output says so instead of "nothing was
  checked".
- The pipeline examples install the tool in a step of its own, so a failed
  install no longer looks like a finding. The GitHub example trims variable
  values, warns about a variable it leaves out because of a line break, and
  says that the job log shows all repository variables.
- The GitHub release of a version is published only once the version is
  approved on npm. Only commits on `main` can be released.
- Release notes cut short inside a code block no longer turn the rest of
  the fix pull request into code.
- A file that is not UTF-8 text, such as an HTML page saved as Latin-1, is
  left as it is and the output says why. Before, fixing its UI5 version
  damaged its umlauts.
- Fixes never change a file outside the scanned folder. A crafted
  `package-lock.json` could name a `package.json` above it, which
  `--fix apply` would then have changed.
- Advisory titles quoted in fix pull requests and the GitHub dashboard no
  longer notify the GitHub accounts or link the issues they mention.
- When the `cap` and `npm-audit` fixes run npm, they pass on only the
  registry, sign-in and resolution settings of the project's `.npmrc`, and
  none of the pipeline's tokens unless `.npmrc` names one. Before, a setting
  such as `script-shell` in `.npmrc` could start a program that saw
  `GITHUB_TOKEN`.
- On Windows, the version lookup of the `npm-audit` fix quotes the version
  range, which `cmd.exe` otherwise took for a redirect.
- Azure DevOps: a personal access token in `SENTINEL_FIX_TOKEN` is sent the
  way Microsoft documents it (Basic), so it signs in. The pipeline's own
  token is sent as before.
- Azure DevOps: auto-complete (`fix.autoMerge`) is only set when the default
  branch has a required branch policy. Without one, the pull request would
  complete at once instead of after its checks; the output says so, as on
  GitHub.
- Fix pull requests and the dashboard stay within GitHub's limit of 65,536
  characters. Release notes that would go over it become links, and a text
  that is still too long is cut at a line and says so. Before, GitHub
  refused the text and the run failed.
- The docs and the error message say that a `SENTINEL_FIX_TOKEN` needs
  "Issues" write access when the dashboard is on, as the dashboard uses the
  same token.
- The `npm-audit` fix raises the range in every npm workspace that pins the
  vulnerable version. When two workspaces pinned the same version, only the
  first was raised, so npm could not move the package and nothing was fixed.
- Two scans of one repository, for example of two apps, no longer close or
  overwrite each other's fix pull requests and GitHub dashboard. Each pull
  request and dashboard says which folder's scan it belongs to. Give each
  scan its own `fix.branchPrefix`; until then, the second scan says that the
  branch is taken.
- In a repository with many pull requests, stack-sentinel finds its own
  again. It read only the 100 most recently updated ones, so an older open
  fix pull request could be missed and the run failed, or a declined one
  was opened again.
- A fix pull request that stack-sentinel closed itself, because its findings
  were gone, no longer counts as declined. If the findings come back, for
  example when an ignore rule ends, a new pull request opens. Pull requests
  closed this way before this release still count as declined.
- With `fix.autoMerge` set to `patch`, a pull request that a later run moves
  to a bigger update, such as a new UI5 release line, no longer merges by
  itself. Auto-merge is turned off before the new change is pushed.
- The `npm-audit` fix no longer moves a pinned package to a release its
  authors deprecated. It took lodash 4.18.0, marked "Bad release"; now it
  takes 4.18.1.
- The `npm-audit` fix moves only the packages its pull request lists, with
  `npm update <packages>` instead of `npm audit fix`. Before, it also moved
  vulnerable packages that an ignore rule covers, without saying so. If npm
  has to move one anyway, because a listed package needs it, the pull
  request says so.
- Fix pull requests on GitHub read a `package-lock.json` over 1 MB. GitHub
  sends such files without content, so the lockfile was left as it was
  while the raised range in `package.json` went into the pull request, and
  `npm ci` failed on it. A lockfile that cannot be read now also leaves
  that range out.
- A fix pull request on GitHub keeps the commits people add to it. Before,
  the next run rebuilt the branch and threw them away. Now the pull request
  is left as it is and says why; it is not closed or its branch deleted
  either. Merging the default branch into it does not count.
- Scanning a folder that does not exist, or a file instead of a folder, stops
  with exit code 2 and says why. Before, a wrong `SENTINEL_PATH` scanned
  nothing and reported OK.
- The pipeline examples set up Node.js 26. Node.js 22 reaches end of life in
  April 2027, so pipelines copied from the examples got a `node-version`
  warning every week. Change `node-version` (GitHub) or `versionSpec`
  (Azure DevOps) in your copy too.
- The checks find more of what they missed before:
  - `npm-audit` reports vulnerabilities in pre-release versions, such as
    express 5.0.0-beta.1, and reads advisory ranges written with commas. An
    advisory whose range it still cannot read is reported instead of
    dropped, with no fixed version named.
  - The version `npm-audit` names as the fix is checked against the other
    advisories of the package, so it is no longer a version that is itself
    vulnerable.
  - `license` reads common names of the GNU licenses, such as GPL, GPLv3,
    GPL-3 and AGPLv3, as their SPDX ids, so they no longer pass as fine.
    "Proprietary" and similar words count as no license. The default deny
    list also has the older OSL and EUPL versions.
  - A project with a pnpm, Yarn or Bun lockfile and no `package-lock.json`
    gets a warning that its packages are not checked for vulnerabilities, and
    an info that their licenses are not checked, instead of a clean report.
  - `cf-node-version` finds Node.js apps whose Node.js buildpack is not the
    first of several, and mta.yaml modules written as flow maps or with more
    space after the dash.
  - `ui5-version` reads bootstrap URLs that start with `//` or load
    `sap-ui-cachebuster/sap-ui-core.js`.
  - `node-version` reads `FROM node` without a tag, codename tags such as
    `node:iron-alpine`, tags pinned by digest, and `node-version` in a flow
    map (`with: { node-version: 20 }`).
- Fixes and advice are safer:
  - A Docker image moves to a tag that exists: `node:20-buster-slim` becomes
    `node:24-slim`, not `node:24-buster-slim`. An image pinned by digest, or
    with no version in its tag, is not changed automatically.
  - An override that allows less than the packages asking for it, such as an
    exact version, may hold a package back on purpose. It is still reported,
    but no longer removed by the `npm-overrides` fix.
  - In a project deployed to Cloud Foundry, `.nvmrc`, pipelines, images and
    `engines.node` move to the newest Node.js line the buildpack ships, not
    to a newer one, so local builds and the deployed app stay on one line.
  - `minReleaseAgeDays` also holds back a new Node.js line until it has been
    in long-term support that many days.
  - A UI5 version newer than every version in SAP's overview, such as a
    future 2.x, is no longer told to move back to 1.x.
  - The UI5 warnings "will be removed from the CDN" and "not a long-term
    maintenance version" now say what to move to.
  - A Node.js range in a pipeline or version file is no longer told to
    change `engines.node`.

## 0.5.0 - 2026-11-25

- The `cf-node-version` check handles a Node.js line that the Cloud Foundry
  buildpack ships before it announces the line's removal date, as it does
  now with Node.js 26. It recommends that line as the one to move to, and no
  longer warns about an older line's removal date when the range also allows
  the new one.
- A pull request that updates UI5 links the changes between the old and the
  new version in UI5 Lib Diff (ui5-lib-diff.marianzeis.de), for SAPUI5 or
  OpenUI5 as the app uses it.
- New agent skill for AI coding agents such as Claude Code, Codex and GitHub
  Copilot. It sets stack-sentinel up in a project: a first scan, the pipeline
  example, and a short list of the variables, secrets and permissions the
  user sets. It also explains why a run sent no card or opened no fix pull
  request. The repository is now an agent plugin (`plugin.json`), so the skill
  installs from the cbs Agentic Marketplace with
  `/plugin install stack-sentinel@cbs-consulting`.

## 0.4.0 - 2026-11-03

- `SENTINEL_DASHBOARD_ENABLED=true` keeps one GitHub issue or Azure DevOps
  work item per repository up to date with the latest findings, the open fix
  pull requests and the ignored findings.
- New check `license`: the licenses of the packages in `package-lock.json`
  are checked against a policy. Strong copyleft (AGPL, GPL, SSPL, EUPL, OSL)
  is an error by default; `license.allow` turns it into an allow list.
- The title of an `npm-audit` fix pull request names the versions npm moved
  to, not the lowest fixed versions the advisories name, which npm may
  never have published (lodash 4.17.24, where npm moves to 4.18.0).
- Fix pull requests carry release notes: the SAPUI5, Node.js and CAP change
  logs, and for vulnerable npm packages the advisories they fix and the
  GitHub release notes between the old and the new version.
- `minReleaseAgeDays` (`SENTINEL_MIN_RELEASE_AGE_DAYS`): UI5 patches and npm
  packages are only recommended and moved to once they have been published
  that many days. UI5 patches are dated from the SAP CDN, and npm gets
  `--before`. Off by default.
- Ignore rules: findings listed under `"ignore"` in the config file, by
  check, file, package, version, advisory or message, are left out of
  notifications, the exit code and fix pull requests until the rule's
  `until` date. An expired rule, and one that matches nothing, is reported.
- Two opt-in kinds of fix pull request that run npm to update
  `package-lock.json` (`--package-lock-only --ignore-scripts`, in a temporary
  folder): `cap` moves CAP packages on an old major to the current one, as a
  draft, and `npm-audit` moves vulnerable packages that `npm audit fix` can
  move, raising a range in `package.json` that pins them below the fix. Both
  work with npm workspaces. Turn them on with `SENTINEL_FIX_GROUPS`.

- `SENTINEL_FIX_AUTO_MERGE=patch` (or `all`) turns on auto-merge for fix
  pull requests that only move to newer patches, so they merge once their
  required checks pass.
- A Cloud Foundry app that declares no Node.js version gets
  `"engines.node"` for the line the buildpack keeps longest in the Node.js
  fix pull request.
- The fix for the UI5 version pins a local Fiori preview (fiori-tools-proxy)
  that loads the latest release to the version the app builds with.
- `node-version` also reads the Node.js version that CI pipelines set up
  (GitHub's `actions/setup-node`, Azure Pipelines' `NodeTool` and `UseNode`)
  and the `node` image Dockerfiles build on, and fix pull requests move them.
- Fix pull requests, much like Dependabot: with `SENTINEL_FIX_MODE=pr` the
  scheduled run on GitHub Actions or Azure DevOps opens one pull request per
  kind of fix, and keeps it up to date. It changes UI5 versions in
  `ui5.yaml`, bootstrap URLs and `manifest.json`, Node.js versions in
  `"engines.node"`, `.nvmrc` and `.node-version`, and removes npm overrides
  that are no longer needed. `SENTINEL_FIX_MODE=apply` changes the scanned
  files instead, and `SENTINEL_FIX_GROUPS` chooses which kinds of fix are
  made. Findings that can be fixed carry a `fix` in the JSON report.
- Add contributing guide, code of conduct, security policy, issue and pull
  request templates, and Dependabot updates for GitHub Actions and the dev
  container.
- Releases have a changelog. `CHANGELOG.md` ships in the npm package, and
  each version's entry is its GitHub release notes.

## 0.3.3 - 2026-10-19

- The npm-audit check reports overrides in `package.json` that are no longer
  needed, as info: overrides whose package every dependent already allows at
  the installed version, and overrides for packages that are not installed.
- When only the lockfile stands between a vulnerable package and its fix, the
  action says so: `npm audit fix` is enough and no override is needed.

## 0.3.2 - 2026-10-19

- The npm-audit check names the direct dependency each vulnerable package
  comes in through (`details.introducedBy` in the JSON report). Its action
  depends on the version ranges along the way: `npm audit fix`, raising the
  version in `package.json`, updating the direct dependency, adding an
  override, or waiting for a release of the package that bundles it.

## 0.3.1 - 2026-10-19

- Published to npm as `@cbs-consulting/stack-sentinel`. Pipelines install
  `@cbs-consulting/stack-sentinel@latest` instead of
  `github:cbs-consulting/stack-sentinel#stable`.
- Releases are staged on npm and go live only when a maintainer approves them.
- The license is Apache-2.0.
- No changes to the checks.

## 0.3.0 - 2026-10-19

- First release.
