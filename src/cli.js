import { readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { checks, selectChecks } from './checks/index.js';
import { alignWithBuildpack } from './checks/node.js';
import { updateDashboard } from './dashboard.js';
import { DAY } from './feed.js';
import { checkFolder, listFiles } from './files.js';
import { advisoryFilter, applyIgnores, parseIgnoreRules } from './ignore.js';
import { applyFixes, detectProvider, folderInRepository, openPullRequests } from './fix/index.js';
import { notify, sendHeartbeat } from './notifiers/webhook.js';
import { detectPipeline } from './pipeline.js';
import { describeFiles, groupFindings, recommendations } from './report.js';
import { SETTINGS, describeSettings, envName, isSet, resolveSettings, unknownConfigKeys, unknownEnvNames } from './settings.js';
import { atLeast, rank, worst } from './severity.js';

const DEFAULT_CONFIG_FILE = 'sentinel.config.json';
export const VERSION = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')).version;

const flagHelp = SETTINGS.filter((d) => d.flag)
  .map((d) => `  --${`${d.flag} <${d.type === 'enum' ? d.values.join('|') : d.type}>`.padEnd(34)} ${d.desc}${d.default !== undefined ? ` (default: ${[].concat(d.default).join(',') || 'none'})` : ''}`)
  .join('\n');

const HELP = `stack-sentinel [path] [options]

Scans a project for outdated or unsupported stack versions.

Options:
  --config <file>                      Config file (env: SENTINEL_CONFIG; default: <path>/${DEFAULT_CONFIG_FILE} if present)
  --shared-config <url|file>           Settings shared by many projects (env: SENTINEL_SHARED_CONFIG)
${flagHelp}
  --json                               Print the JSON report instead of text
  --list-checks                        List the available checks and exit
  --show-config                        Print every setting, its value and where it came from, and exit
  -v, --version                        Print the version and exit
  -h, --help                           Show this help

Every setting can also be set by environment variable or config file, including
ones without a flag. Run --show-config to see them all.
`;

/**
 * An address as it may be shown in logs, reports and cards: without a user name, password,
 * query or fragment, which can carry an access signature or token. Paths are kept as they are.
 */
export function displayLocation(location) {
  if (typeof location !== 'string' || !/^https?:\/\//i.test(location)) return location;
  try {
    const url = new URL(location);
    const hidden = url.username || url.password || url.search || url.hash;
    return `${url.origin}${url.pathname}${hidden ? ' (rest of the address hidden)' : ''}`;
  } catch {
    return location.replace(/[?#].*$/, '…');
  }
}

// Answers worth trying again: rate limits and gateways that could not reach the server.
const RETRY_STATUS = new Set([429, 502, 503, 504]);
export const RETRY_DELAYS_MS = [2000, 5000];

/**
 * fetch() with a timeout, and two more attempts after a failed connection or an answer that
 * says "try again later". A timeout is not tried again, so a server that hangs does not
 * triple the run time. Errors name the address (without its query) and the reason.
 */
export async function fetchWithRetry(url, init, { timeoutSeconds, delays = RETRY_DELAYS_MS, fetchImpl = fetch } = {}) {
  for (let attempt = 0; ; attempt++) {
    let res;
    try {
      res = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(timeoutSeconds * 1000) });
    } catch (err) {
      if (err.name !== 'TimeoutError' && attempt < delays.length) {
        await new Promise((r) => setTimeout(r, delays[attempt]));
        continue;
      }
      const why = err.name === 'TimeoutError' ? `no answer within ${timeoutSeconds} seconds` : err.cause?.code ?? err.cause?.message ?? err.message;
      throw new Error(`Cannot reach ${displayLocation(url)}: ${why}${proxyHint()}`);
    }
    if (res.ok) return res;
    if (RETRY_STATUS.has(res.status) && attempt < delays.length) {
      await res.body?.cancel();
      await new Promise((r) => setTimeout(r, delays[attempt]));
      continue;
    }
    throw new Error(`HTTP ${res.status} from ${displayLocation(url)}`);
  }
}

/** Node.js ignores HTTPS_PROXY unless NODE_USE_ENV_PROXY is set; say so where it matters. */
export function proxyHint(env = process.env) {
  const proxy = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy'].find((n) => env[n]);
  return proxy && !env.NODE_USE_ENV_PROXY
    ? ` (${proxy} is set, but Node.js only uses it when NODE_USE_ENV_PROXY=1 is set too)`
    : '';
}

function makeFetch(timeoutSeconds, accept, read) {
  return async (url, options = {}) => read(await fetchWithRetry(url, { headers: { accept: options.accept ?? accept } }, { timeoutSeconds }));
}
export const makeFetchJson = (timeoutSeconds) => makeFetch(timeoutSeconds, 'application/json', (res) => res.json());
export const makeFetchText = (timeoutSeconds) => makeFetch(timeoutSeconds, 'text/plain, */*', (res) => res.text());
// Used for npm's bulk advisory lookup, which changes nothing, so it can be sent again.
export const makePostJson = (timeoutSeconds) => async (url, body) => {
  const init = { method: 'POST', headers: { accept: 'application/json', 'content-type': 'application/json' }, body: JSON.stringify(body) };
  return (await fetchWithRetry(url, init, { timeoutSeconds })).json();
};

/**
 * Reads JSON for the release notes in fix pull requests. Requests to GitHub's API carry the
 * pipeline's GitHub token, if there is one for github.com, so the rate limit is the token's
 * rather than that of a runner's shared address.
 */
export const makeNotesFetch = (timeoutSeconds, githubToken) => async (url) => {
  const auth = githubToken && url.startsWith('https://api.github.com/') ? { authorization: `Bearer ${githubToken}` } : {};
  return (await fetchWithRetry(url, { headers: { accept: 'application/json', ...auth } }, { timeoutSeconds })).json();
};

async function loadConfig(root, explicit) {
  const file = explicit ? resolve(explicit) : join(root, DEFAULT_CONFIG_FILE);
  try {
    return { file, config: JSON.parse(await readFile(file, 'utf8')) };
  } catch (err) {
    if (err.code === 'ENOENT' && !explicit) return { file: null, config: {} };
    throw new Error(`Cannot read config ${file}: ${err.message}`);
  }
}

/**
 * Loads the shared config: settings kept in one place for many projects. `location` is a
 * URL or a file path (relative to `baseDir`). A shared config that cannot be read stops
 * the run, because quietly scanning with a different policy would be worse.
 */
async function loadSharedConfig(location, baseDir, timeoutSeconds) {
  let shared;
  try {
    shared = /^https?:\/\//i.test(location)
      ? await makeFetchJson(timeoutSeconds)(location)
      : JSON.parse(await readFile(resolve(baseDir, location), 'utf8'));
  } catch (err) {
    throw new Error(`Cannot read the shared config ${displayLocation(location)}: ${err.message}`);
  }
  if (!shared || typeof shared !== 'object' || Array.isArray(shared)) {
    throw new Error(`The shared config ${displayLocation(location)} is not a JSON object.`);
  }
  return shared;
}

/**
 * Runs the selected checks. `settings` is the `values` object from resolveSettings();
 * when omitted it is resolved from `config` alone.
 */
export async function scan({ root, config = {}, settings = resolveSettings({ config }).values, now = new Date(), fetchJsonImpl, fetchTextImpl, postJsonImpl }) {
  const selection = selectChecks(settings);
  const rules = parseIgnoreRules(settings.ignore, now);
  const files = await listFiles(root, settings.scan);
  const ctx = {
    root, files, config: settings, now, ignoreAdvisory: advisoryFilter(rules.active),
    fetchJson: fetchJsonImpl ?? makeFetchJson(settings.timeoutSeconds),
    fetchText: fetchTextImpl ?? makeFetchText(settings.timeoutSeconds),
    postJson: postJsonImpl ?? makePostJson(settings.timeoutSeconds),
  };
  let findings = [];
  for (const check of selection.selected) {
    try {
      findings.push(...(await check.run(ctx)));
    } catch (err) {
      // A check that cannot run must be visible, never silently "green".
      findings.push({ check: check.id, severity: 'error', source: 'check', message: `Check failed to run: ${err.message}` });
    }
  }
  alignWithBuildpack(findings);
  const run = selection.selected.map((c) => c.id);
  const failed = new Set(findings.filter((f) => f.source === 'check').map((f) => f.check));
  const { findings: kept, ignored, notes } = applyIgnores(findings, rules, { ran: run, failed });
  findings = [...kept, ...notes];
  findings.sort((a, b) => rank(b.severity) - rank(a.severity));
  const summary = { error: 0, warn: 0, info: 0, ok: 0 };
  for (const f of findings) summary[f.severity]++;
  return {
    tool: 'stack-sentinel',
    toolVersion: VERSION,
    project: settings.project ?? basename(root),
    generatedAt: now.toISOString(),
    status: worst(findings.map((f) => f.severity)),
    checks: { run, skipped: selection.skipped },
    summary,
    findings,
    ...(ignored.length ? { ignored } : {}),
  };
}

function printText(report) {
  console.log(`stack-sentinel: ${report.project} — ${report.status.toUpperCase()}`);
  console.log(`  checks run: ${report.checks.run.join(', ')}${report.checks.skipped.length ? ` · skipped: ${report.checks.skipped.join(', ')}` : ''}`);
  if (report.sharedConfig) console.log(`  shared config: ${report.sharedConfig}`);
  if (report.links?.run) console.log(`  run: ${report.links.run}`);
  if (report.findings.length === 0 && report.ignored?.length) console.log('  Every finding is ignored by a rule in the config file.');
  else if (report.findings.length === 0) console.log('  No supported stack files found; nothing was checked.');
  for (const g of groupFindings(report.findings)) {
    console.log(`  [${g.severity.padEnd(5)}] ${g.message}${g.files.length ? `  (${describeFiles(g.files)})` : ''}`);
    if (g.action) console.log(`          → ${g.action}`);
  }
  for (const text of recommendations(report.findings)) console.log(`  ${text}.`);
  for (const g of groupFindings(report.ignored ?? [])) {
    const by = report.ignored.find((f) => f.message === g.message).ignoredBy;
    console.log(`  ignored: ${g.message}${g.files.length ? `  (${describeFiles(g.files)})` : ''}`);
    if (by.reason || by.until) console.log(`          ${[by.reason, by.until && `until ${by.until}`].filter(Boolean).join(', ')}`);
  }
  for (const f of report.fixes ?? []) {
    console.log(`  fixed: ${f.title}${f.files.length ? ` (${describeFiles(f.files)})` : ' (nothing changed)'}`);
    for (const reason of f.skipped) console.log(`          not changed: ${reason}`);
  }
  if (report.dashboard) console.log(`  dashboard ${report.dashboard.action}: ${report.dashboard.url}`);
  if (report.dashboardError) console.log(`  dashboard not updated: ${report.dashboardError}`);
  for (const pr of report.pullRequests ?? []) {
    const merge = pr.autoMerge === true ? ', auto-merge on' : pr.autoMerge === false ? ', auto-merge could not be turned on' : '';
    console.log(`  pull request ${pr.action}: ${pr.title}${pr.url ? `  ${pr.url}` : ''}${pr.reason ? ` (${pr.reason})` : ''}${merge}`);
  }
}

export async function main(argv, env = process.env) {
  const options = {
    config: { type: 'string' },
    'shared-config': { type: 'string' },
    json: { type: 'boolean', default: false },
    'list-checks': { type: 'boolean', default: false },
    'show-config': { type: 'boolean', default: false },
    version: { type: 'boolean', short: 'v', default: false },
    help: { type: 'boolean', short: 'h', default: false },
  };
  for (const d of SETTINGS) if (d.flag) options[d.flag] = { type: 'string' };
  const { values: cli, positionals } = parseArgs({ args: argv, allowPositionals: true, options });

  if (cli.help) {
    console.log(HELP);
    return 0;
  }
  if (cli.version) {
    console.log(VERSION);
    return 0;
  }
  if (cli['list-checks']) {
    for (const c of checks) console.log(`${c.id.padEnd(16)} ${c.description}`);
    return 0;
  }

  const root = resolve(positionals[0] ?? '.');
  await checkFolder(root);
  const { file: configFile, config } = await loadConfig(root, cli.config ?? (env.SENTINEL_CONFIG || undefined));

  // Where the shared config is: flag, then environment, then "sharedConfig" in the project's config.
  const fromOutside = [cli['shared-config'], env.SENTINEL_SHARED_CONFIG].find(isSet);
  const sharedLocation = fromOutside ?? (isSet(config.sharedConfig) ? config.sharedConfig : undefined);
  let shared = {};
  if (sharedLocation !== undefined) {
    if (typeof sharedLocation !== 'string') throw new Error('"sharedConfig" must be a URL or a file path.');
    // a path in the project's config file is relative to that file; elsewhere, to the working directory
    const baseDir = fromOutside === undefined && configFile ? dirname(configFile) : process.cwd();
    const { timeoutSeconds } = resolveSettings({ cli, env, config }).values;
    shared = await loadSharedConfig(sharedLocation, baseDir, timeoutSeconds);
  }

  // A misspelled key or variable would otherwise leave the default running without a word.
  // Variables can come from a whole organization, and a shared config serves projects on
  // older releases too, which may not know a newer setting: those only get a warning.
  for (const m of unknownEnvNames(env)) console.error(`stack-sentinel: ${m}`);
  for (const m of unknownConfigKeys(shared)) console.error(`stack-sentinel: shared config: ${m}`);
  const unknown = unknownConfigKeys(config);
  const credentials = unknown.filter((m) => m.includes('is not read from a config file'));
  for (const m of credentials) console.error(`stack-sentinel: ${configFile}: ${m}`);
  const typos = unknown.filter((m) => !credentials.includes(m));
  if (typos.length && cli['show-config']) for (const m of typos) console.error(`stack-sentinel: ${configFile}: ${m}`);
  else if (typos.length) throw new Error(`${configFile}: ${typos.join(' ')} Run --show-config to see every setting.`);

  const resolved = resolveSettings({ cli, env, config, shared });
  const settings = resolved.values;

  if (cli['show-config']) {
    console.log(`Shared config: ${sharedLocation === undefined ? '(none)' : displayLocation(sharedLocation)}`);
    console.log(describeSettings(resolved).join('\n'));
    console.log(`\nEnvironment variables: ${SETTINGS.map(envName).join(', ')}`);
    return 0;
  }

  const report = await scan({ root, settings });
  // Where this report came from: which shared config applied, and links back to the run.
  const pipeline = detectPipeline(env);
  if (sharedLocation !== undefined) report.sharedConfig = displayLocation(sharedLocation);
  const links = { run: settings.runUrl ?? pipeline.runUrl, repository: settings.repositoryUrl ?? pipeline.repositoryUrl };
  if (links.run || links.repository) report.links = Object.fromEntries(Object.entries(links).filter(([, v]) => v));

  // Fixes come before the report goes out, so the card can link the pull requests. A fix
  // that fails is a tool failure, but the report is still delivered first.
  let fixError;
  let provider;
  const platform = () => (provider ??= detectProvider(env, { token: settings.fix.token, timeoutSeconds: settings.timeoutSeconds, workItemType: settings.dashboard.workItemType }));
  const before = settings.minReleaseAgeDays > 0 ? new Date(Date.parse(report.generatedAt) - settings.minReleaseAgeDays * DAY) : undefined;
  try {
    if (settings.fix.mode === 'apply') report.fixes = await applyFixes(report, root, { fixOn: settings.fix.on, only: settings.fix.groups, before });
    if (settings.fix.mode === 'pr') {
      report.pullRequests = await openPullRequests(report, root, {
        provider: platform(), fixOn: settings.fix.on, only: settings.fix.groups, branchPrefix: settings.fix.branchPrefix, maxPullRequests: settings.fix.maxPullRequests,
        autoMerge: settings.fix.autoMerge, before, registry: settings.audit.registry,
        fetchJson: makeNotesFetch(settings.timeoutSeconds, provider?.platform === 'github' && /^https:\/\/github\.com\/?$/.test(env.GITHUB_SERVER_URL ?? 'https://github.com')
          ? settings.fix.token ?? env.GITHUB_TOKEN : undefined),
        log: (line) => console.error(`stack-sentinel: ${line}`),
      });
      const failed = report.pullRequests.filter((pr) => pr.action === 'failed');
      if (failed.length) throw new Error(failed.map((pr) => `${pr.title}: ${pr.reason}`).join(' '));
    }
  } catch (err) {
    fixError = err;
    report.fixError = err.message;
  }

  // The dashboard comes last, so it shows the fix pull requests of this run.
  let dashboardError;
  if (settings.dashboard.enabled) {
    try {
      report.dashboard = await updateDashboard(report, platform(), { ...settings.dashboard, folder: folderInRepository(root) });
    } catch (err) {
      dashboardError = err;
      report.dashboardError = err.message;
    }
  }

  if (cli.json) console.log(JSON.stringify(report, null, 2));
  else printText(report);
  if (settings.output) await writeFile(settings.output, JSON.stringify(report, null, 2));

  if (settings.webhook && atLeast(report.status, settings.notifyOn)) {
    await notify(report, {
      url: settings.webhook,
      format: settings.format,
      threshold: settings.notifyOn,
      maxFindings: settings.notify.maxFindings,
      timeoutSeconds: settings.timeoutSeconds,
    });
    console.error('stack-sentinel: notification sent.');
  } else if (!settings.webhook) {
    // Say why nothing was sent: an unset or misnamed secret is otherwise invisible.
    console.error('stack-sentinel: no notification sent, because no webhook address is set (SENTINEL_WEBHOOK_URL or --webhook).');
  } else {
    console.error(`stack-sentinel: no notification sent, because the status "${report.status}" is below notify-on "${settings.notifyOn}". Set SENTINEL_NOTIFY_ON=ok (or --notify-on ok) to send one on every run.`);
  }

  // Sent last, and only when everything before it worked: a missing heartbeat then means
  // the run did not happen, did not finish, could not deliver its report, or could not
  // open its fix pull requests or update the dashboard.
  if (settings.heartbeat && (fixError || dashboardError)) {
    console.error('stack-sentinel: no heartbeat sent, because the run failed (see below).');
  } else if (settings.heartbeat) {
    await sendHeartbeat(report, { url: settings.heartbeat, method: settings.heartbeatMethod, timeoutSeconds: settings.timeoutSeconds });
    console.error('stack-sentinel: heartbeat sent.');
  }

  if (fixError) throw new Error(`Could not fix the findings: ${fixError.message}`);
  if (dashboardError) throw new Error(`Could not update the dashboard: ${dashboardError.message}`);
  return settings.failOn !== 'never' && atLeast(report.status, settings.failOn) ? 1 : 0;
}
