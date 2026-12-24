# Changelog

What changed in each release of `@cbs-consulting/stack-sentinel`, newest
first. Add your change under "Unreleased" in the same pull request; a check
fails otherwise, unless the pull request has the label "no changelog". To
release, raise the version in `package.json` and rename "Unreleased" to that
version and the date. The tests fail while the version in `package.json` has
no entry here, and the Release workflow publishes the entry as the GitHub
release notes.

## Unreleased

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
