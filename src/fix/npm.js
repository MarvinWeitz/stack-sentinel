import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { applyFix } from './edits.js';

/** How many releases are asked about before giving up on finding one that is not deprecated. */
const MAX_LOOKUPS = 10;
const INSTALL = ['install', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund'];

/**
 * How a group brings a lockfile up to date: "install" makes it agree with a changed
 * package.json; "audit" then also moves the vulnerable packages `names` to the newest
 * versions their ranges allow, with "npm update <names>". Unlike "npm audit fix", that
 * leaves every other package where it is, including vulnerabilities an ignore rule covers.
 * Neither installs packages or runs their scripts.
 */
const commands = (kind, names) => (kind === 'audit'
  ? [INSTALL, ['update', ...names, '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund']]
  : [INSTALL]);

/**
 * Arguments as cmd.exe passes them on: npm.cmd only starts through a shell on Windows, and
 * there ">" in "lodash@>=4.17.21" would send the output to a file named "=4.17.21". An
 * argument with such a character is put in double quotes, which npm receives without them.
 */
export const forCmd = (args) => args.map((a) => (/[\s"&|<>^()%!]/.test(a) ? `"${a.replace(/"/g, '""')}"` : a));

/** Runs npm in `cwd` with the environment `env`. The arguments are fixed, or versions and dates. */
export function npm(args, cwd, timeoutSeconds, { env = process.env, platform = process.platform, run = execFile } = {}) {
  const windows = platform === 'win32';
  return new Promise((resolve, reject) => {
    run(windows ? 'npm.cmd' : 'npm', windows ? forCmd(args) : args, { cwd, timeout: timeoutSeconds * 1000, shell: windows, maxBuffer: 16 << 20, env },
      (err, stdout, stderr) => (err ? reject(Object.assign(err, { stderr })) : resolve(stdout)));
  });
}

const older = (a, b) => {
  const [pa, pb] = [a, b].map((v) => String(v).split(/[.+-]/).slice(0, 3).map((n) => Number(n) || 0));
  return pa[0] - pb[0] || pa[1] - pb[1] || pa[2] - pb[2];
};

/** The versions of `name` a lockfile still holds that are older than `to`. */
function stillOlder(lockText, name, to) {
  const packages = JSON.parse(lockText).packages ?? {};
  return Object.entries(packages)
    .filter(([path, p]) => (path === `node_modules/${name}` || path.endsWith(`/node_modules/${name}`)) && p.version && older(p.version, to) < 0)
    .map(([, p]) => p.version);
}

/** Every version of `name` a lockfile holds, oldest first. */
function versionsIn(lockText, name) {
  const packages = JSON.parse(lockText).packages ?? {};
  return Object.entries(packages)
    .filter(([path, p]) => (path === `node_modules/${name}` || path.endsWith(`/node_modules/${name}`)) && p.version)
    .map(([, p]) => p.version).sort(older);
}

/**
 * The settings of a project's .npmrc that npm is given: where packages come from, how to sign
 * in there, and what changes how the lockfile is resolved. The project's .npmrc is anyone's
 * with write access to it, and settings such as script-shell, git or node-options could start
 * a program of theirs in the pipeline, so all others are left out.
 */
const NPMRC_KEYS = new RegExp('^(?:registry|@[^:\\s]+:registry|//\\S+:(?:_authToken|_auth|username|_password|email|always-auth|certfile|keyfile)'
  + '|always-auth|strict-ssl|ca|ca\\[\\]|proxy|https-proxy|noproxy|legacy-peer-deps|strict-peer-deps|engine-strict|install-strategy|install-links'
  + '|prefer-dedupe|omit|include|lockfile-version|fetch-retries|fetch-retry-factor|fetch-retry-mintimeout|fetch-retry-maxtimeout|fetch-timeout|maxsockets)$');
export const safeNpmrc = (text) => text.split(/\r?\n/).filter((line) => NPMRC_KEYS.test(line.split('=')[0].trim())).join('\n');

/**
 * The environment npm runs in: without the pipeline's tokens and stack-sentinel's own
 * settings (its webhook address among them), unless the .npmrc names one, as in
 * "//npm.pkg.github.com/:_authToken=${GITHUB_TOKEN}".
 */
const SECRETS = /^(?:GITHUB_TOKEN|GH_TOKEN|SYSTEM_ACCESSTOKEN|SENTINEL_\w*|ACTIONS_RUNTIME_\w*|ACTIONS_ID_TOKEN_REQUEST_\w*|ACTIONS_CACHE_URL|ACTIONS_RESULTS_URL)$/i;
export function npmEnv(npmrc = '', env = process.env) {
  const named = new Set([...npmrc.matchAll(/\$\{(\w+)\}/g)].map((m) => m[1]));
  return Object.fromEntries(Object.entries(env).filter(([key]) => !SECRETS.test(key) || named.has(key)));
}

/** What `npm view --json` printed, or null when it printed nothing. */
const viewed = (out) => JSON.parse(String(out ?? '').trim() || 'null');

/**
 * The first fixed version an advisory names need not be published (lodash's says 4.17.24,
 * the next release was 4.18.0), so a raised range is moved to the oldest release at or
 * above it that the registry has, keeping its style. A release its authors deprecated, such
 * as lodash 4.18.0 ("Bad release"), is passed over. Null when npm cannot tell.
 */
async function published(run, spec, name, age) {
  const base = spec.replace(/^[\^~]/, '');
  try {
    const out = viewed(await run(['view', `${name}@>=${base}`, 'version', '--json', ...age]));
    const versions = (Array.isArray(out) ? out : [out]).filter((v) => typeof v === 'string');
    for (const version of versions.slice(0, MAX_LOOKUPS)) {
      if (!viewed(await run(['view', `${name}@${version}`, 'deprecated', '--json']))) return spec.replace(base, version);
    }
    return null;
  } catch {
    return null;
  }
}

/** The first line npm wrote about what went wrong. */
const reasonOf = (err) => (String(err.stderr ?? '').split('\n').find((l) => /\berr(or)?\b/i.test(l)) ?? err.message).replace(/^npm (error|ERR!)\s*/i, '').trim();

/**
 * The folder whose package-lock.json covers `dir`: `dir` itself, or a folder above it whose
 * lockfile lists `dir` as one of its npm workspaces. Null when none does.
 */
async function lockfileFolder(dir, read, at) {
  for (let up = dir; ; up = posix.dirname(up)) {
    const lock = await read(at(up, 'package-lock.json'));
    if (lock != null) {
      if (up === dir) return up;
      const below = up === '.' ? dir : posix.relative(up, dir);
      try {
        return JSON.parse(lock).packages?.[below] ? up : null;
      } catch {
        return null;
      }
    }
    if (up === '.') return null;
  }
}

/** The workspace folders a lockfile lists, relative to it: its packages outside node_modules, and not above it. */
const workspacesOf = (lockText) => Object.keys(JSON.parse(lockText).packages ?? {})
  .filter((path) => path !== '' && !path.split('/').includes('node_modules') && !path.split(/[\\/]/).includes('..') && !posix.isAbsolute(path));

/**
 * Brings the package-lock.json that covers each changed package.json up to date, by running
 * npm in a temporary folder that holds only that lockfile, .npmrc and the package.json files
 * it covers: the project's, and each npm workspace's. `files` are the group's changed files
 * (path -> text), `read(path)` gives the others as they are (null when missing). Returns
 * { files } with the lockfiles added, { skipped } with the lockfiles that could not be
 * brought up to date and why, and for "audit" { unfixed }: the changes npm did not carry
 * out. A package.json is only changed with its lockfile then, as a raised range without the
 * lockfile to match would make "npm ci" fail. With `before` (a Date), npm picks only releases
 * published before it (npm's --before), for minReleaseAgeDays. `ignored` names packages an
 * ignore rule covers; { alsoMoved } lists those npm moved anyway, as another package needed it.
 */
export async function refreshLockfiles(group, files, readAny, { run = npm, timeoutSeconds = 300, before, ignored = [] } = {}) {
  const read = async (path) => {
    const text = await readAny(path);
    return typeof text === 'string' ? text : null;
  };
  const age = before ? [`--before=${before.toISOString()}`] : [];
  const out = new Map(files);
  const alsoMoved = [];
  const skipped = [];
  const unfixed = [];
  const at = (dir, name) => (dir === '.' ? name : `${dir}/${name}`);
  const byRoot = new Map();
  for (const change of group.changes) {
    const dir = posix.dirname(change.file);
    const root = await lockfileFolder(dir, read, at);
    if (root == null) {
      // without a lockfile there is nothing to update; a vulnerable package is only fixed in one
      if (group.lockfile === 'audit') {
        skipped.push({ file: at(dir, 'package-lock.json'), reason: 'there is no package-lock.json' });
        unfixed.push(change);
        out.delete(at(dir, 'package.json'));
      }
      continue;
    }
    if (!byRoot.has(root)) byRoot.set(root, []);
    byRoot.get(root).push(change);
  }
  for (const [root, here] of [...byRoot].sort(([a], [b]) => a.localeCompare(b))) {
    const lockPath = at(root, 'package-lock.json');
    const lock = await read(lockPath);
    let folders;
    try {
      folders = ['.', ...workspacesOf(lock)];
    } catch {
      // a raised range without the lockfile to match would make "npm ci" fail
      skipped.push({ file: lockPath, reason: 'it could not be read as JSON' });
      if (group.lockfile === 'audit') {
        for (const c of here) if (files.has(c.file)) out.delete(c.file);
        unfixed.push(...here);
      }
      continue;
    }
    // every package.json the lockfile covers, as the group changed it
    const manifests = new Map();
    for (const folder of folders) {
      const path = at(root === '.' ? folder : folder === '.' ? root : `${root}/${folder}`, 'package.json');
      const text = out.get(path) ?? await read(path);
      if (text != null) manifests.set(folder, { path, text, before: text });
    }
    const giveUp = (reason) => {
      skipped.push({ file: lockPath, reason });
      if (group.lockfile !== 'audit') return;
      for (const m of manifests.values()) if (files.has(m.path)) out.delete(m.path);
      unfixed.push(...here);
    };
    if (!manifests.has('.')) {
      giveUp('there is no package.json next to it');
      continue;
    }
    const found = await read(at(root, '.npmrc'));
    const npmrc = found == null ? null : safeNpmrc(found);
    const tmp = await mkdtemp(join(tmpdir(), 'stack-sentinel-'));
    const exec = (args) => run(args, tmp, timeoutSeconds, { env: npmEnv(npmrc ?? '') });
    try {
      if (npmrc != null) await writeFile(join(tmp, '.npmrc'), `${npmrc}\n`);
      for (const c of here.filter((h) => h.finding.fix.kind === 'npm-dependency')) {
        const m = [...manifests.values()].find((v) => v.path === c.file);
        const spec = m && await published(exec, c.finding.fix.to, c.finding.fix.name, age);
        const moved = spec && spec !== c.finding.fix.to ? applyFix(m.text, { fix: { ...c.finding.fix, from: c.finding.fix.to, to: spec } }) : {};
        if (!moved.text) continue;
        m.text = moved.text;
        c.finding = { ...c.finding, fix: { ...c.finding.fix, to: spec } };
      }
      for (const [folder, m] of manifests) {
        await mkdir(join(tmp, folder), { recursive: true });
        await writeFile(join(tmp, folder, 'package.json'), m.text);
      }
      await writeFile(join(tmp, 'package-lock.json'), lock);
      const names = [...new Set(here.filter((c) => c.finding.fix.kind === 'npm-audit').map((c) => c.finding.fix.name))].sort();
      for (const args of commands(group.lockfile, names)) await exec([...args, ...age]);
      const next = await readFile(join(tmp, 'package-lock.json'), 'utf8');
      // an ignored package npm still had to move, because a package it moved needs a newer one
      for (const name of ignored.filter((n) => !names.includes(n))) {
        const [was, now] = [versionsIn(lock, name), versionsIn(next, name)];
        if (was.join() !== now.join() && was.length) alsoMoved.push({ file: lockPath, name, from: was.join(', '), to: now.join(', ') || 'removed' });
      }
      const left = here.filter((c) => c.finding.fix.kind === 'npm-audit' && stillOlder(next, c.finding.fix.name, c.finding.fix.to).length > 0);
      unfixed.push(...left);
      // the pull request says which version npm moved it to, not the advisory's lower bound
      for (const c of here.filter((h) => h.finding.fix.kind === 'npm-audit' && !left.includes(h))) {
        const now = versionsIn(next, c.finding.fix.name)[0];
        if (now) c.finding = { ...c.finding, fix: { ...c.finding.fix, to: now } };
      }
      // a raised range is kept only when npm moved the package it was raised for
      if (group.lockfile === 'audit' && !here.some((c) => c.finding.fix.kind === 'npm-audit' && !left.includes(c))) {
        for (const m of manifests.values()) if (files.has(m.path)) out.delete(m.path);
        unfixed.push(...here.filter((c) => !left.includes(c)));
        continue;
      }
      if (next !== lock) out.set(lockPath, next);
      for (const [folder, m] of manifests) {
        const after = await readFile(join(tmp, folder, 'package.json'), 'utf8');
        if (after !== m.before) out.set(m.path, after);
      }
    } catch (err) {
      giveUp(`npm could not update it: ${reasonOf(err)}`);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }
  return { files: out, skipped, unfixed, alsoMoved };
}
