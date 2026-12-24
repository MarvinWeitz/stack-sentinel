import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { scan } from '../src/cli.js';
import { applyFix } from '../src/fix/edits.js';
import { TRAILER, githubProvider } from '../src/fix/github.js';
import { azureProvider } from '../src/fix/azure.js';
import { applyFixes, detectProvider, openPullRequests } from '../src/fix/index.js';
import { forCmd, npm, refreshLockfiles } from '../src/fix/npm.js';
import { NOT_UTF8, applyGroup, fitBody, marker, onlyPatches, planFixes, pullRequestBody, readMarker } from '../src/fix/plan.js';
import { teamsPayload } from '../src/notifiers/webhook.js';
import { resolveSettings } from '../src/settings.js';

const fixture = (p) => fileURLToPath(new URL(`./fixtures/${p}`, import.meta.url));
const now = new Date('2026-10-11T00:00:00Z');
const ui5Config = { checks: ['ui5-version'], ui5: { feed: fixture('versionoverview.json') } };
const offline = async () => { throw new Error('network must not be used'); };
const ui5Report = (root) => scan({ root: fixture(root), now, config: ui5Config, fetchJsonImpl: offline });
const finding = (fix, version, file = 'f') => ({ check: 'x', severity: 'warn', file, version, message: 'm', fix });

// ---------- edits ----------

test('ui5.yaml: changes framework.version and the preview version, keeping quotes and comments', () => {
  const yaml = 'framework:\n  name: SAPUI5\n  version: "1.120.51" # pinned\n';
  assert.equal(applyFix(yaml, finding({ kind: 'ui5-framework', to: '1.148.12' }, '1.120.51')).text, 'framework:\n  name: SAPUI5\n  version: "1.148.12" # pinned\n');
  assert.match(applyFix(yaml, finding({ kind: 'ui5-framework', to: '1.148.12' }, '1.120.50')).skipped, /not found/);
  const preview = 'server:\r\n  customMiddleware:\r\n    - name: fiori-tools-proxy\r\n      configuration:\r\n        ui5:\r\n          version: 1.120.51\r\n';
  assert.equal(applyFix(preview, finding({ kind: 'ui5-preview', to: '1.148.12' }, '1.120.51')).text, preview.replace('1.120.51', '1.148.12'));
});

test('bootstrap: rewrites the version in the URL, or adds one where none is set', () => {
  const html = '<script src="https://ui5.sap.com/1.108.45/resources/sap-ui-core.js"></script>';
  assert.equal(applyFix(html, finding({ kind: 'ui5-bootstrap', to: '1.148.12', host: 'ui5.sap.com' }, '1.108.45')).text,
    '<script src="https://ui5.sap.com/1.148.12/resources/sap-ui-core.js"></script>');
  const latest = '<script src="https://sapui5.hana.ondemand.com/resources/sap-ui-core.js"></script>';
  assert.equal(applyFix(latest, finding({ kind: 'ui5-bootstrap', to: '1.148.12', host: 'sapui5.hana.ondemand.com' }, undefined)).text,
    '<script src="https://sapui5.hana.ondemand.com/1.148.12/resources/sap-ui-core.js"></script>');
  assert.ok(applyFix(latest, finding({ kind: 'ui5-bootstrap', to: '1.148.12', host: 'ui5.sap.com' }, undefined)).skipped);
});

test('manifest.json: changes or adds the Work Zone pin, and checks the result still reads', () => {
  const pinned = '{\n  "sap.platform.cf": { "ui5VersionNumber": "1.120.x" }\n}\n';
  assert.equal(applyFix(pinned, finding({ kind: 'ui5-workzone', to: '1.148.x' }, '1.120.x')).text, pinned.replace('1.120.x', '1.148.x'));
  const missing = '{\n\t"sap.app": { "id": "a" },\n\t"sap.cloud": { "service": "a" }\n}\n';
  const added = applyFix(missing, finding({ kind: 'ui5-workzone-missing', to: '1.148.x' })).text;
  assert.equal(added, '{\n\t"sap.app": { "id": "a" },\n\t"sap.cloud": { "service": "a" },\n\t"sap.platform.cf": {\n\t\t"ui5VersionNumber": "1.148.x"\n\t}\n}\n');
  const block = '{\n  "sap.platform.cf": {\n    "oAuthScopes": []\n  }\n}';
  assert.deepEqual(JSON.parse(applyFix(block, finding({ kind: 'ui5-workzone-missing', to: '1.148.x' })).text)['sap.platform.cf'], { ui5VersionNumber: '1.148.x', oAuthScopes: [] });
  const empty = '{ "sap.platform.cf": {} }';
  assert.deepEqual(JSON.parse(applyFix(empty, finding({ kind: 'ui5-workzone-missing', to: '1.148.x' })).text)['sap.platform.cf'], { ui5VersionNumber: '1.148.x' });
  assert.ok(applyFix('not json', finding({ kind: 'ui5-workzone-missing', to: '1.148.x' })).skipped);
});

test('package.json: removes an override and what is left empty, only in the layout npm writes', () => {
  const pkg = (o) => `${JSON.stringify({ name: 'a', overrides: o }, null, 2)}\n`;
  const remove = (text, path) => applyFix(text, finding({ kind: 'npm-override-remove', path }));
  assert.equal(remove(pkg({ a: '1', b: '2' }), ['a']).text, pkg({ b: '2' }));
  assert.equal(remove(pkg({ x: { b: '2' } }), ['x', 'b']).text, `${JSON.stringify({ name: 'a' }, null, 2)}\n`);
  assert.equal(remove(pkg({ x: { '.': '1', b: '2' } }), ['x', '.']).text, pkg({ x: { b: '2' } }));
  assert.match(remove(pkg({ b: '2' }), ['a']).skipped, /not there/);
  assert.match(remove('{ "overrides": { "a": "1" } }', ['a']).skipped, /laid out/);
});

// ---------- planning ----------

test('groups fixes per kind; the change that moves furthest wins for one place', async () => {
  const report = await ui5Report('app');
  const groups = planFixes(report.findings);
  assert.deepEqual(groups.map((g) => [g.id, g.title]), [['ui5', 'Update UI5 to 1.148.12']]);
  // ui5.yaml has a newer patch (1.120.52) and a line to leave (1.148.12): one change, to 1.148.12
  assert.deepEqual(groups[0].changes.map((c) => [c.file, c.finding.fix.to]), [['ui5.yaml', '1.148.12'], ['webapp/index.html', '1.148.12']]);
  // minUI5Version is never changed
  assert.ok(!report.findings.some((f) => f.source === 'minUI5Version' && f.fix));
  assert.deepEqual(planFixes(report.findings, { fixOn: 'error' })[0].changes.map((c) => c.file), ['webapp/index.html']);
  assert.deepEqual(planFixes(report.findings, { only: ['npm-overrides'] }), []);
  assert.equal(readMarker(`x\n${marker(groups[0])}`), 'ui5 1.148.12');
});

test('applies a group to the files as given and reports what did not apply', async () => {
  const report = await ui5Report('app');
  const [group] = planFixes(report.findings);
  const { files, skipped } = await applyGroup(group, async (file) => (file === 'ui5.yaml' ? 'framework:\n  version: 1.120.0\n' : readFile(fixture(`app/${file}`), 'utf8')));
  assert.deepEqual([...files.keys()], ['webapp/index.html']);
  assert.deepEqual(skipped.map((s) => [s.change.file, s.reason]), [['ui5.yaml', 'version 1.120.51 not found']]);
  const body = pullRequestBody(group, group.changes, { ...report, links: { run: 'https://run' } });
  assert.match(body, /\| `ui5\.yaml` \| `1\.120\.51` → `1\.148\.12` \|/);
  assert.match(body, /UI5 1\.148 is in long-term maintenance until 2027-09-30\./);
  assert.match(body, /<!-- stack-sentinel-fix: ui5 1\.148\.12 -->$/);
  // advisory titles in findings are other people's text: they notify no one
  const titled = { file: 'package-lock.json', finding: { message: 'lodash 4.17.20 has 1 advisory: Reported by @octocat, see #123, in @sap/cds.', version: '4.17.20', fix: { to: '4.17.21' } } };
  assert.match(pullRequestBody(group, [titled], report), /Reported by @\u200boctocat, see #\u200b123, in @sap\/cds\./);
});

test('a path that leads out of the scanned folder is never changed, as a lockfile can name one', async () => {
  const change = (file) => ({ file, finding: { fix: { kind: 'npm-dependency', name: 'a', from: '1.0.0', to: '1.0.5' } } });
  const read = async () => '{"dependencies":{"a":"1.0.0"}}';
  const { files, applied, skipped } = await applyGroup({ changes: [change('../other/package.json'), change('/etc/package.json'), change('C:/x/package.json'), change('a/../../package.json'), change('a/package.json')] }, read);
  assert.deepEqual([...files.keys()], ['a/package.json']);
  assert.equal(applied.length, 1);
  assert.deepEqual([...new Set(skipped.map((s) => s.reason))], ['it is outside the scanned folder']);
});

test('unneeded npm overrides become their own group', async () => {
  const report = await scan({
    root: fixture('audit-overrides'), now, config: { checks: ['npm-audit'] },
    postJsonImpl: async () => ({}),
  });
  const groups = planFixes(report.findings);
  assert.deepEqual(groups.map((g) => g.title), ['Remove 2 unneeded npm overrides']);
  const { files } = await applyGroup(groups[0], (file) => readFile(fixture(`audit-overrides/${file}`), 'utf8'));
  assert.equal(JSON.parse(files.get('package.json')).overrides, undefined);
});

test('fix mode "apply" changes the scanned files', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sentinel-fix-'));
  try {
    await cp(fixture('app'), dir, { recursive: true });
    const report = await scan({ root: dir, now, config: ui5Config, fetchJsonImpl: offline });
    const [result] = await applyFixes(report, dir, { fixOn: 'info' });
    assert.deepEqual(result.files, ['ui5.yaml', 'webapp/index.html']);
    assert.match(await readFile(join(dir, 'ui5.yaml'), 'utf8'), /version: "1\.148\.12"/);
    const again = await scan({ root: dir, now, config: ui5Config, fetchJsonImpl: offline });
    assert.deepEqual(planFixes(again.findings), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a file that is not UTF-8 text is left as it is, so its umlauts are not damaged', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sentinel-latin1-'));
  try {
    await cp(fixture('app'), dir, { recursive: true });
    const html = (await readFile(join(dir, 'webapp/index.html'), 'utf8')).replace('<body></body>', '<body>Grüße</body>');
    const latin1 = Buffer.from(html, 'latin1');
    await writeFile(join(dir, 'webapp/index.html'), latin1);
    const report = await scan({ root: dir, now, config: ui5Config, fetchJsonImpl: offline });
    const [result] = await applyFixes(report, dir, { fixOn: 'info' });
    assert.deepEqual(result.files, ['ui5.yaml']);
    assert.deepEqual(result.skipped, ['webapp/index.html: it is not UTF-8 text, and changing it would damage its other characters']);
    assert.deepEqual(await readFile(join(dir, 'webapp/index.html')), latin1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  // the same file read from GitHub
  const { impl } = fakeFetch([['GET', /\/contents\//, { type: 'file', size: 6, encoding: 'base64', content: Buffer.from('Grüße', 'latin1').toString('base64') }]]);
  assert.equal(await githubProvider({ repository: 'o/r', token: 't', fetchImpl: impl }).readFile('main', 'index.html'), NOT_UTF8);
});

// ---------- pull requests ----------

/** A provider that keeps branches and pull requests in memory. */
function fakeProvider(files, prs = []) {
  const branches = new Map();
  const calls = [];
  return {
    calls, branches, prs,
    defaultBranch: async () => 'main',
    readFile: async (branch, path) => files[path] ?? null,
    findPullRequests: async (prefix) => prs.filter((p) => p.branch.startsWith(prefix)),
    async writeBranch(branch, base, changed) {
      const content = JSON.stringify([...changed]);
      const before = branches.get(branch);
      branches.set(branch, content);
      calls.push(['write', branch]);
      return before === content ? 'unchanged' : before ? 'updated' : 'created';
    },
    async createPullRequest({ branch, title, body, draft }) {
      const pr = { id: prs.length + 1, branch, state: 'open', title, body, draft, url: `https://pr/${prs.length + 1}` };
      prs.push(pr);
      calls.push(['create', title]);
      return pr;
    },
    async updatePullRequest(pr, { title, body }) {
      Object.assign(pr, { title, body });
      calls.push(['update', pr.id]);
    },
    async closePullRequest(pr) {
      pr.state = 'closed';
      calls.push(['close', pr.id]);
    },
  };
}

// the fixture sits inside this repository, so its files are named from the repository's top
const appFiles = async () => ({
  'test/fixtures/app/ui5.yaml': await readFile(fixture('app/ui5.yaml'), 'utf8'),
  'test/fixtures/app/webapp/index.html': await readFile(fixture('app/webapp/index.html'), 'utf8'),
});
const opts = (provider) => ({ provider, fixOn: 'info', branchPrefix: 'stack-sentinel/', maxPullRequests: 5 });

test('opens one pull request per group, and the next run updates it instead of opening another', async () => {
  const report = await ui5Report('app');
  const provider = fakeProvider(await appFiles());
  const first = await openPullRequests(report, fixture('app'), opts(provider));
  assert.deepEqual(first.map((r) => [r.action, r.title, r.url]), [['created', 'Update UI5 to 1.148.12', 'https://pr/1']]);
  assert.deepEqual([...provider.branches.keys()], ['stack-sentinel/ui5']);
  const second = await openPullRequests({ ...report, links: { run: 'https://run/2' } }, fixture('app'), opts(provider));
  assert.deepEqual(second.map((r) => r.action), ['unchanged']);
  assert.equal(provider.prs.length, 1);
  assert.match(provider.prs[0].body, /https:\/\/run\/2/); // the description follows the latest run
  assert.match(provider.prs[0].body, /### Release notes\n\n- \[SAPUI5 1\.148\.12 change log\]\(https:\/\/ui5\.sap\.com\/1\.148\.12\/#\/releasenotes\.html\)/);
  // and a link to what changed between the version in each file and the new one
  for (const from of ['1.120.51', '1.108.45']) {
    assert.ok(provider.prs[0].body.includes(`(https://ui5-lib-diff.marianzeis.de/?versionFrom=${from}&versionTo=1.148.12&ui5Type=SAPUI5)`), from);
  }
});

test('a pull request closed without merging is not opened again for the same versions', async () => {
  const report = await ui5Report('app');
  const provider = fakeProvider(await appFiles(), [
    { id: 7, branch: 'stack-sentinel/ui5', state: 'closed', title: 'Update UI5 to 1.148.12', body: '<!-- stack-sentinel-fix: ui5 1.148.12 -->', url: 'https://pr/7' },
  ]);
  const [result] = await openPullRequests(report, fixture('app'), opts(provider));
  assert.equal(result.action, 'skipped');
  assert.match(result.reason, /closed without merging/);
  provider.prs[0].body = '<!-- stack-sentinel-fix: ui5 1.148.11 -->'; // declined an older version
  assert.equal((await openPullRequests(report, fixture('app'), opts(provider)))[0].action, 'created');
});

test('closes a pull request whose findings are gone, unless its check did not run cleanly', async () => {
  const stale = () => [{ id: 3, branch: 'stack-sentinel/ui5', state: 'open', title: 'Update UI5', body: '', url: 'https://pr/3' }];
  const clean = { project: 'p', toolVersion: '0', checks: { run: ['ui5-version'], skipped: [] }, findings: [] };
  const provider = fakeProvider({}, stale());
  assert.deepEqual((await openPullRequests(clean, fixture('app'), opts(provider))).map((r) => r.action), ['closed']);
  // a kind of fix that was turned off leaves its pull request alone
  assert.deepEqual(await openPullRequests(clean, fixture('app'), { ...opts(fakeProvider({}, stale())), only: ['npm-overrides'] }), []);
  const broken = { ...clean, findings: [{ check: 'ui5-version', severity: 'error', source: 'check', message: 'Check failed to run: offline' }] };
  for (const report of [broken, { ...clean, checks: { run: [], skipped: ['ui5-version'] } }]) {
    const p = fakeProvider({}, stale());
    assert.deepEqual(await openPullRequests(report, fixture('app'), opts(p)), []);
  }
});

test('a pull request the tool closed itself does not count as declined when its findings return', async () => {
  const report = await ui5Report('app');
  const provider = fakeProvider(await appFiles());
  await openPullRequests(report, fixture('app'), opts(provider));
  const gone = { ...report, findings: [], checks: { run: ['ui5-version'], skipped: [] } };
  assert.deepEqual((await openPullRequests(gone, fixture('app'), opts(provider))).map((r) => r.action), ['closed']);
  assert.equal(readMarker(provider.prs[0].body), null);
  // the finding is back, for example because an ignore rule ended
  assert.deepEqual((await openPullRequests(report, fixture('app'), opts(provider))).map((r) => r.action), ['created']);
});

test('the scans of two folders of one repository leave each other\'s pull requests alone', async () => {
  const report = await ui5Report('app');
  const other = () => ({ id: 9, branch: 'stack-sentinel/ui5', state: 'open', title: 'Update UI5', url: 'https://pr/9',
    body: '<!-- stack-sentinel-fix: ui5 1.148.11 -->\n<!-- stack-sentinel-folder: apps/b -->' });
  // the branch is taken by the other scan: said, and not written
  const provider = fakeProvider(await appFiles(), [other()]);
  const [skipped] = await openPullRequests(report, fixture('app'), opts(provider));
  assert.equal(skipped.action, 'skipped');
  assert.match(skipped.reason, /stack-sentinel\/ui5 has an open pull request from the scan of apps\/b; give each scan its own fix\.branchPrefix/);
  assert.equal(provider.calls.length, 0);
  // and its findings being gone here does not close it
  const clean = { project: 'p', toolVersion: '0', checks: { run: ['ui5-version'], skipped: [] }, findings: [] };
  assert.deepEqual(await openPullRequests(clean, fixture('app'), opts(fakeProvider({}, [other()]))), []);
  // a pull request says which folder's scan it belongs to
  const own = fakeProvider(await appFiles());
  await openPullRequests(report, fixture('app'), opts(own));
  assert.match(own.prs[0].body, /\n<!-- stack-sentinel-folder: test\/fixtures\/app -->$/);
});

test('a description too long for the platform is cut at a line, keeping its markers and closing a code block', () => {
  const body = ['intro', '```', ...Array.from({ length: 500 }, (_, i) => `line ${i}`), '```', '---', '<!-- stack-sentinel-fix: ui5 1.148.12 -->', '<!-- stack-sentinel-folder: . -->'].join('\n');
  assert.equal(fitBody(body, body.length), body);
  const cut = fitBody(body, 1000);
  assert.ok(cut.length <= 1000, cut.length);
  assert.match(cut, /^intro\n```\nline 0\n/);
  assert.match(cut, /\nline \d+\n```\n\n… The rest is cut to fit the length the platform allows; the JSON report has all of it\.\n<!-- stack-sentinel-fix: ui5 1\.148\.12 -->\n<!-- stack-sentinel-folder: \. -->$/);
  assert.equal(readMarker(cut), 'ui5 1.148.12');
});

test('release notes that would make a description too long are left as links', async () => {
  const finding = {
    check: 'npm-audit', severity: 'error', file: 'package-lock.json', version: '1.0.0', message: 'a 1.0.0 is vulnerable.',
    fix: { kind: 'npm-audit', name: 'a', to: '1.0.5' },
  };
  const lock = (v) => `${JSON.stringify({ lockfileVersion: 3, packages: { '': {}, 'node_modules/a': { version: v } } })}\n`;
  const root = await mkdtemp(join(tmpdir(), 'sentinel-long-'));
  await mkdir(join(root, '.git'));
  const provider = { ...fakeProvider({ 'package.json': '{}\n', 'package-lock.json': lock('1.0.0') }), maxBody: 3000 };
  const runNpm = async (args, cwd) => { if (args[0] === 'update') await writeFile(join(cwd, 'package-lock.json'), lock('1.0.5')); };
  const fetchJson = async (url) => (url.includes('registry') ? { repository: 'github:o/a' }
    : [1, 2, 3, 4, 5].map((p) => ({ tag_name: `v1.0.${p}`, body: 'x '.repeat(1400), html_url: `https://github.com/o/a/releases/v1.0.${p}` })));
  const report = { project: 'p', toolVersion: '1', findings: [finding], checks: { run: ['npm-audit'] } };
  await openPullRequests(report, root, { ...opts(provider), only: ['npm-audit'], runNpm, fetchJson, registry: 'https://registry' });
  await rm(root, { recursive: true });
  const { body } = provider.prs[0];
  assert.ok(body.length <= 3000, body.length);
  assert.doesNotMatch(body, /<details>/);
  assert.match(body, /\[Release notes\]\(https:\/\/redirect\.github\.com\/o\/a\/releases\)/);
});

test('opens no more than fix.maxPullRequests, and skips a group whose changes do not apply', async () => {
  const report = await ui5Report('app');
  const full = fakeProvider(await appFiles(), [{ id: 1, branch: 'stack-sentinel/other', state: 'open', title: 'x', body: '', url: 'https://pr/1' }]);
  const [limited] = await openPullRequests(report, fixture('app'), { ...opts(full), maxPullRequests: 1 });
  assert.match(limited.reason, /already open/);
  const [none] = await openPullRequests(report, fixture('app'), opts(fakeProvider({})));
  assert.match(none.reason, /none of the changes apply/);
});

test('paths are relative to the repository when the scanned folder is inside it', async () => {
  const report = await ui5Report('app');
  const provider = fakeProvider({});
  const read = [];
  provider.readFile = async (branch, path) => { read.push(path); return null; };
  await openPullRequests(report, fixture('app'), opts(provider));
  assert.deepEqual(read, ['test/fixtures/app/ui5.yaml', 'test/fixtures/app/webapp/index.html']);
});

/** Records requests and answers them from `routes`: [method, path regex, response]. */
function fakeFetch(routes) {
  const seen = [];
  const impl = async (url, init = {}) => {
    const method = init.method ?? 'GET';
    seen.push([method, url, init.body ? JSON.parse(init.body) : undefined, init.headers]);
    const route = routes.find(([m, re]) => m === method && re.test(url));
    if (!route) return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
    const [, , answer, status = 200] = route;
    return new Response(status === 204 ? null : JSON.stringify(typeof answer === 'function' ? answer(url) : answer), { status });
  };
  return { impl, seen };
}

test('GitHub: commits through the Git data API and force-moves the branch onto the latest base', async () => {
  const { impl, seen } = fakeFetch([
    ['GET', /\/git\/ref\/heads\/main$/, { object: { sha: 'base' } }],
    ['GET', /\/git\/commits\/base$/, { tree: { sha: 'basetree' } }],
    ['POST', /\/git\/trees$/, { sha: 'newtree' }],
    ['GET', /\/git\/ref\/heads\/stack-sentinel\/ui5$/, { object: { sha: 'old' } }],
    ['GET', /\/git\/commits\/old$/, { tree: { sha: 'oldtree' } }],
    ['POST', /\/git\/commits$/, { sha: 'new' }],
    ['PATCH', /\/git\/refs\/heads\/stack-sentinel\/ui5$/, {}],
  ]);
  const gh = githubProvider({ repository: 'o/r', token: 't', fetchImpl: impl });
  assert.equal(await gh.writeBranch('stack-sentinel/ui5', 'main', new Map([['ui5.yaml', 'x']]), 'Update UI5'), 'updated');
  assert.deepEqual(seen.find(([m, u]) => m === 'POST' && u.endsWith('/git/commits'))[2], { message: `Update UI5\n\n${TRAILER}`, tree: 'newtree', parents: ['base'] });
  assert.deepEqual(seen.at(-1)[2], { sha: 'new', force: true });
  assert.equal(seen[0][3].authorization, 'Bearer t');
});

test('GitHub: a file over 1 MB, which the contents API sends without content, is read as a blob', async () => {
  const big = `${JSON.stringify({ lockfileVersion: 3, packages: { '': {} }, pad: 'x'.repeat(1100000) })}\n`;
  const { impl } = fakeFetch([
    ['GET', /\/contents\/package-lock\.json\?ref=main$/, { type: 'file', size: big.length, encoding: 'none', content: '', sha: 'blob1' }],
    ['GET', /\/contents\/ui5\.yaml\?ref=main$/, { type: 'file', size: 3, encoding: 'base64', content: Buffer.from('a: 1').toString('base64'), sha: 'blob2' }],
    ['GET', /\/git\/blobs\/blob1$/, { encoding: 'base64', content: Buffer.from(big).toString('base64') }],
  ]);
  const gh = githubProvider({ repository: 'o/r', token: 't', fetchImpl: impl });
  assert.equal(await gh.readFile('main', 'package-lock.json'), big);
  assert.equal(await gh.readFile('main', 'ui5.yaml'), 'a: 1');
});

test('npm audit: a lockfile that cannot be read leaves the raised range out too, so "npm ci" still works', async () => {
  const audit = { file: 'package-lock.json', finding: { fix: { kind: 'npm-audit', name: 'a', to: '2.0.5' } } };
  const raise = { file: 'package.json', finding: { fix: { kind: 'npm-dependency', name: 'a', from: '2.0.0', to: '2.0.5' } } };
  const read = async (f) => ({ 'package-lock.json': '' }[f] ?? null);
  const run = async () => { throw new Error('npm must not run'); };
  const done = await refreshLockfiles({ lockfile: 'audit', changes: [audit, raise] }, new Map([['package.json', '{"dependencies":{"a":"2.0.5"}}']]), read, { run });
  assert.equal(done.files.size, 0);
  assert.deepEqual(done.skipped, [{ file: 'package-lock.json', reason: 'it could not be read as JSON' }]);
  assert.deepEqual(done.unfixed, [audit, raise]);
});

test('GitHub: the branch of an open pull request with someone else\'s commits is left as it is', async () => {
  const commit = (message, parents = ['p']) => ({ commit: { message }, parents });
  const branchWith = (commits, aheadBy = commits.length) => fakeFetch([
    ['GET', /\/git\/ref\/heads\/main$/, { object: { sha: 'base' } }],
    ['GET', /\/git\/commits\/base$/, { tree: { sha: 'basetree' } }],
    ['POST', /\/git\/trees$/, { sha: 'newtree' }],
    ['GET', /\/git\/ref\/heads\/stack-sentinel\/cap$/, { object: { sha: 'old' } }],
    ['GET', /\/git\/commits\/old$/, { tree: { sha: 'oldtree' } }],
    ['GET', /\/compare\/base\.\.\.old$/, { ahead_by: aheadBy, commits }],
    ['POST', /\/git\/commits$/, { sha: 'new' }],
    ['PATCH', /\/git\/refs\/heads\/stack-sentinel\/cap$/, {}],
    ['POST', /\/issues\/4\/comments$/, {}],
    ['PATCH', /\/pulls\/4$/, {}],
    ['GET', /\/repos\/o\/r$/, { default_branch: 'main' }],
    ['DELETE', /\/git\/refs\/heads\/stack-sentinel\/cap$/, {}, 204],
  ]);
  const write = async (commits, aheadBy) => {
    const { impl, seen } = branchWith(commits, aheadBy);
    const gh = githubProvider({ repository: 'o/r', token: 't', fetchImpl: impl });
    return [await gh.writeBranch('stack-sentinel/cap', 'main', new Map([['package.json', 'x']]), 'Upgrade CAP', { open: true }), seen, gh];
  };
  const ours = commit(`Upgrade CAP\n\n${TRAILER}`);
  assert.equal((await write([ours]))[0], 'updated');
  assert.equal((await write([commit('Upgrade CAP')]))[0], 'updated'); // made before the trailer existed
  assert.equal((await write([ours, commit("Merge branch 'main' into stack-sentinel/cap", ['a', 'b'])]))[0], 'updated'); // "Update branch"
  const [kept, seen, gh] = await write([ours, commit('Adapt the handlers to CAP 9')]);
  assert.equal(kept, 'kept');
  assert.ok(!seen.some(([m]) => m === 'PATCH')); // nothing was pushed
  assert.equal((await write([commit('Upgrade CAP'), commit('Fix the build')]))[0], 'kept');
  assert.equal((await write([ours], 300))[0], 'kept'); // more commits than GitHub lists
  // a closed one keeps its branch too
  await gh.closePullRequest({ id: 4, branch: 'stack-sentinel/cap' }, 'gone');
  assert.ok(!seen.some(([m]) => m === 'DELETE'));
});

test('a pull request whose branch has someone else\'s commits is not changed, and says so once', async () => {
  const report = await ui5Report('app');
  const provider = fakeProvider(await appFiles());
  await openPullRequests(report, fixture('app'), opts(provider));
  provider.writeBranch = async () => 'kept';
  const logs = [];
  const [kept] = await openPullRequests({ ...report, links: { run: 'https://run/2' } }, fixture('app'), { ...opts(provider), log: (l) => logs.push(l) });
  assert.deepEqual([kept.action, kept.url], ['kept', 'https://pr/1']);
  assert.match(logs.join('\n'), /stack-sentinel\/ui5: its branch has commits from someone else/);
  const { body } = provider.prs[0];
  assert.match(body, /stack-sentinel no longer updates this pull request\*\*, because its branch has commits from someone else[^]*\n---\n/);
  assert.doesNotMatch(body, /run\/2/); // the description is otherwise left as it was
  assert.equal(readMarker(body), 'ui5 1.148.12');
  await openPullRequests(report, fixture('app'), opts(provider));
  assert.equal(provider.prs[0].body, body);
});

test('GitHub: finds this repository\'s pull requests by branch, and explains a refused pull request', async () => {
  const open = (number, ref, repo = 'o/r') => ({ number, state: 'open', title: 't', body: 'b', html_url: `u${number}`, head: { ref, repo: { full_name: repo } } });
  // 150 open pull requests of other people, then the tool's own on the second page
  const others = Array.from({ length: 150 }, (_, i) => open(100 + i, `feature/${i}`));
  const { impl, seen } = fakeFetch([
    ['GET', /\/pulls\?state=open&per_page=100&page=1$/, others.slice(0, 100)],
    ['GET', /\/pulls\?state=open&per_page=100&page=2$/, [...others.slice(100), open(5, 'stack-sentinel/node'), open(3, 'stack-sentinel/ui5', 'fork/r')]],
    ['GET', /\/pulls\?state=closed&head=o%3Astack-sentinel%2Fui5&/, [
      { number: 2, state: 'closed', merged_at: null, title: 't', body: null, html_url: 'u2', head: { ref: 'stack-sentinel/ui5', repo: { full_name: 'o/r' } } },
    ]],
    ['POST', /\/pulls$/, { message: 'GitHub Actions is not permitted to create or approve pull requests.' }, 403],
  ]);
  const gh = githubProvider({ repository: 'o/r', token: 't', fetchImpl: impl });
  assert.deepEqual(await gh.findPullRequests('stack-sentinel/', ['stack-sentinel/ui5']), [
    { id: 5, nodeId: undefined, branch: 'stack-sentinel/node', state: 'open', title: 't', body: 'b', url: 'u5' },
    { id: 2, nodeId: undefined, branch: 'stack-sentinel/ui5', state: 'closed', title: 't', body: '', url: 'u2' },
  ]);
  assert.equal(seen.filter(([m, u]) => m === 'GET' && u.includes('state=open')).length, 2);
  await assert.rejects(gh.createPullRequest({ branch: 'b', baseBranch: 'main', title: 't', body: '' }), /HTTP 403: GitHub Actions is not permitted.*Allow GitHub Actions to create and approve pull requests/);
});

test('Azure DevOps: finds the active pull requests page by page, and the closed ones by branch', async () => {
  const pr = (id, branch, status = 'active') => ({ pullRequestId: id, sourceRefName: `refs/heads/${branch}`, status, title: 't', description: 'b' });
  const { impl } = fakeFetch([
    ['GET', /\/pullrequests\?searchCriteria\.status=active&\$top=100&\$skip=0&/, { value: Array.from({ length: 100 }, (_, i) => pr(100 + i, `feature/${i}`)) }],
    ['GET', /\/pullrequests\?searchCriteria\.status=active&\$top=100&\$skip=100&/, { value: [pr(5, 'stack-sentinel/node')] }],
    ['GET', /searchCriteria\.sourceRefName=refs%2Fheads%2Fstack-sentinel%2Fui5/, { value: [pr(2, 'stack-sentinel/ui5', 'abandoned')] }],
    ['GET', /\/repositories\/r\?/, { webUrl: 'https://dev.azure.com/org/P/_git/r' }],
  ]);
  const az = azureProvider({ collectionUri: 'https://dev.azure.com/org', project: 'P', repositoryId: 'r', token: 't', fetchImpl: impl });
  assert.deepEqual((await az.findPullRequests('stack-sentinel/', ['stack-sentinel/ui5'])).map((p) => [p.id, p.state, p.url]), [
    [5, 'open', 'https://dev.azure.com/org/P/_git/r/pullrequest/5'],
    [2, 'closed', 'https://dev.azure.com/org/P/_git/r/pullrequest/2'],
  ]);
});

test('Azure DevOps: pushes a new branch from the base, and a commit on top of an open one', async () => {
  const { impl, seen } = fakeFetch([
    ['GET', /\/refs\?filter=heads%2Fmain/, { value: [{ name: 'refs/heads/main', objectId: 'base' }] }],
    ['GET', /\/refs\?filter=heads%2Fstack-sentinel%2Fui5/, (url) => ({ value: seen.some(([m]) => m === 'POST') ? [{ name: 'refs/heads/stack-sentinel/ui5', objectId: 'head' }] : [] })],
    ['GET', /\/items\?/, { content: 'old' }],
    ['POST', /\/pushes\?/, {}],
  ]);
  const az = azureProvider({ collectionUri: 'https://dev.azure.com/org', project: 'P', repositoryId: 'r', token: 't', fetchImpl: impl });
  const files = new Map([['app/ui5.yaml', 'new']]);
  assert.equal(await az.writeBranch('stack-sentinel/ui5', 'main', files, 'Update UI5'), 'created');
  const push = (i) => seen.filter(([m, u]) => m === 'POST' && u.includes('/pushes'))[i][2];
  assert.deepEqual(push(0).refUpdates, [{ name: 'refs/heads/stack-sentinel/ui5', oldObjectId: '0'.repeat(40) }]);
  assert.deepEqual(push(0).commits[0].parents, ['base']);
  assert.deepEqual(push(0).commits[0].changes, [{ changeType: 'edit', item: { path: '/app/ui5.yaml' }, newContent: { content: 'new', contentType: 'rawtext' } }]);
  assert.equal(await az.writeBranch('stack-sentinel/ui5', 'main', files, 'Update UI5', { open: true }), 'updated');
  assert.deepEqual(push(1).commits[0].parents, ['head']);
  assert.equal(await az.writeBranch('stack-sentinel/ui5', 'main', new Map([['app/ui5.yaml', 'old']]), 'Update UI5', { open: true }), 'unchanged');
  assert.ok(seen.every(([, u]) => u.startsWith('https://dev.azure.com/org/P/_apis/git/repositories/r') && u.includes('api-version=7.1')));
});

test('Azure DevOps: the pipeline\'s token goes as Bearer, a personal access token as Basic', async () => {
  const headerFor = async (token) => {
    const { impl, seen } = fakeFetch([['GET', /\/repositories\/r\?/, { defaultBranch: 'refs/heads/main' }]]);
    await azureProvider({ collectionUri: 'https://dev.azure.com/org', project: 'P', repositoryId: 'r', token, fetchImpl: impl }).defaultBranch();
    return seen[0][3].authorization;
  };
  assert.equal(await headerFor('eyJ0eXAi.eyJuYW1l.c2ln'), 'Bearer eyJ0eXAi.eyJuYW1l.c2ln');
  assert.equal(await headerFor('pat123'), `Basic ${Buffer.from(':pat123').toString('base64')}`);
});

test('Azure DevOps: auto-complete only with a required policy on the target branch, as it would complete at once otherwise', async () => {
  let policies = [];
  const { impl, seen } = fakeFetch([
    ['GET', /\/repositories\/r\?/, { defaultBranch: 'refs/heads/main' }],
    ['GET', /\/P\/_apis\/git\/policy\/configurations\?repositoryId=r&refName=refs%2Fheads%2Fmain&/, () => ({ value: policies })],
    ['GET', /\/_apis\/connectionData/, { authenticatedUser: { id: 'me' } }],
    ['PATCH', /\/pullrequests\/7\?/, {}],
  ]);
  const az = azureProvider({ collectionUri: 'https://dev.azure.com/org', project: 'P', repositoryId: 'r', token: 't', fetchImpl: impl });
  await assert.rejects(az.enableAutoMerge({ id: 7 }), /auto-complete needs a required branch policy, such as build validation, on main/);
  policies = [{ isEnabled: true, isBlocking: false }, { isEnabled: false, isBlocking: true }];
  await assert.rejects(az.enableAutoMerge({ id: 7 }), /needs a required branch policy/);
  assert.ok(!seen.some(([m]) => m === 'PATCH'));
  policies = [{ isEnabled: true, isBlocking: true, type: { displayName: 'Build' } }];
  await az.enableAutoMerge({ id: 7 });
  assert.deepEqual(seen.at(-1)[2], { autoCompleteSetBy: { id: 'me' }, completionOptions: { mergeStrategy: 'squash', deleteSourceBranch: true } });
});

test('picks the platform from the pipeline\'s variables, and says what is missing', () => {
  assert.equal(detectProvider({ GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY: 'o/r', GITHUB_TOKEN: 't' }, {}).platform, 'github');
  assert.throws(() => detectProvider({ GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY: 'o/r' }, {}), /GITHUB_TOKEN/);
  const azure = { TF_BUILD: 'True', SYSTEM_COLLECTIONURI: 'https://dev.azure.com/org/', SYSTEM_TEAMPROJECT: 'P', BUILD_REPOSITORY_ID: 'r', BUILD_REPOSITORY_PROVIDER: 'TfsGit' };
  assert.equal(detectProvider(azure, { token: 'x' }).platform, 'azure-devops');
  assert.throws(() => detectProvider(azure, {}), /System\.AccessToken/);
  assert.throws(() => detectProvider({ ...azure, BUILD_REPOSITORY_PROVIDER: 'GitHub' }, { token: 'x' }), /Azure Repos only/);
  assert.throws(() => detectProvider({}, {}), /GitHub Actions and Azure DevOps only/);
});

test('the Teams card links the fix pull requests', () => {
  const report = {
    project: 'p', status: 'warn', toolVersion: '0', generatedAt: now.toISOString(), summary: { error: 0, warn: 1, info: 0, ok: 0 },
    checks: { run: [], skipped: [] }, findings: [],
    pullRequests: [{ title: 'Update UI5 to 1.148.12', action: 'created', url: 'https://pr/1' }, { title: 'Old', action: 'closed', url: 'https://pr/0' }],
  };
  const texts = teamsPayload(report, 'warn', 25).attachments[0].content.body.map((b) => b.text);
  assert.ok(texts.includes('[Update UI5 to 1.148.12](https://pr/1) (new)'));
  assert.ok(!texts.some((t) => t.includes('https://pr/0')));
});

test('fix.groups accepts only known kinds of fix', async () => {
  assert.deepEqual(resolveSettings({ env: { SENTINEL_FIX_GROUPS: 'ui5' } }).values.fix.groups, ['ui5']);
  assert.deepEqual(resolveSettings({}).values.fix.groups, ['ui5', 'node', 'npm-overrides']);
  assert.throws(() => resolveSettings({ env: { SENTINEL_FIX_GROUPS: 'ui5,cdk' } }), /expected a list of ui5, node, npm-overrides, cap/);
});

test('Node.js: changes "engines.node" and version files, keeping the rest of the file', () => {
  const pkg = '{\n  "name": "a",\n  "engines": { "npm": ">=9", "node": "^20" }\n}\n';
  assert.equal(applyFix(pkg, finding({ kind: 'node-engines', to: '^24' }, '^20')).text, pkg.replace('"^20"', '"^24"'));
  assert.match(applyFix(pkg, finding({ kind: 'node-engines', to: '^24' }, '^18')).skipped, /not found once/);
  // "node" outside "engines" is not touched
  assert.ok(applyFix('{ "scripts": { "node": "^20" } }', finding({ kind: 'node-engines', to: '^24' }, '^20')).skipped);
  assert.equal(applyFix('# pinned for CI\nlts/jod\n', finding({ kind: 'node-version-file', to: '24' }, 'lts/jod')).text, '# pinned for CI\n24\n');
  assert.equal(applyFix('v20.11.0 # keep\n', finding({ kind: 'node-version-file', to: '24' }, 'v20.11.0')).text, '24 # keep\n');
});

test('Node.js: one pull request for both checks; what Cloud Foundry ships wins', async () => {
  const report = await scan({
    root: fixture('cf-app'), now,
    config: { checks: ['node-version', 'cf-node-version'], node: { feed: fixture('node-schedule.json') }, cf: { feed: fixture('buildpack-manifest.yml') } },
    fetchJsonImpl: offline, fetchTextImpl: offline,
  });
  const [group] = planFixes(report.findings);
  assert.equal(group.id, 'node');
  assert.deepEqual(group.changes.map((c) => [c.file, c.finding.version, c.finding.fix.to]), [
    ['app/orders/package.json', '20.1.0', '^24'],
    ['db/package.json', undefined, '^24'], // deployed with no version: pinned to the line the buildpack keeps longest
    ['package.json', '^20', '^24'],
    ['router/package.json', '>=18', '>=22'], // only a plain lower bound is raised
    // node-version would move it to ^24; the buildpack's fix keeps the line and drops the exact version
    ['tools/api/package.json', '22.11.0', '22.x'],
  ]);
  assert.equal(group.title, 'Update Node.js versions');
  const { files, skipped } = await applyGroup(group, (file) => readFile(fixture(`cf-app/${file}`), 'utf8'));
  assert.equal(JSON.parse(files.get('tools/api/package.json')).engines.node, '22.x');
  assert.deepEqual(skipped.map((s) => [s.change.file, s.reason]), [['db/package.json', 'package.json is not laid out the way npm writes it']]);
  const added = applyFix('{\n  "name": "db",\n  "engines": {\n    "npm": ">=10"\n  }\n}\n', finding({ kind: 'node-engines-missing', to: '^24' }));
  assert.equal(added.text, '{\n  "name": "db",\n  "engines": {\n    "npm": ">=10",\n    "node": "^24"\n  }\n}\n');
  assert.deepEqual(planFixes(report.findings, { only: ['ui5'] }), []);
});

test('Node.js in CI files and Dockerfiles: found in the steps that set it up, and changed there', async () => {
  const report = await scan({
    root: fixture('node-ci'), now, config: { checks: ['node-version'], node: { feed: fixture('node-schedule.json') } },
    fetchJsonImpl: offline,
  });
  assert.deepEqual(report.findings.map((f) => [f.file, f.source, f.version, f.severity]), [
    ['.github/workflows/ci.yml', 'ci', '20', 'error'],
    ['Dockerfile', 'container', '20', 'error'],
    ['azure-pipelines.yml', 'ci', '20.x', 'error'],
    ['azure-pipelines.yml', 'ci', '18', 'error'],
    ['Dockerfile', 'container', 'lts', 'ok'],
  ]); // the matrix expression, Python's versionSpec and a digest pin are not read
  const [group] = planFixes(report.findings);
  const { files } = await applyGroup(group, (file) => readFile(fixture(`node-ci/${file}`), 'utf8'));
  assert.match(files.get('.github/workflows/ci.yml'), /node-version: 24 # what production runs\n/);
  assert.match(files.get('.github/workflows/ci.yml'), /python-version: "3\.12"/);
  assert.match(files.get('azure-pipelines.yml'), /versionSpec: "3\.12"[\s\S]*versionSpec: "24\.x"[\s\S]*version: "24"/);
  assert.equal(files.get('Dockerfile'), 'FROM --platform=linux/amd64 node:24-alpine AS build\nWORKDIR /app\nFROM docker.io/library/node:24-alpine\nFROM node:lts-slim\nFROM node@sha256:0000\n');
});

test('GitHub: workflow files the token may not change are left out, and the rest still goes through', async () => {
  // a repository of its own, so .github/workflows is at its top
  const dir = await mkdtemp(join(tmpdir(), 'sentinel-workflows-'));
  try {
    await cp(fixture('node-ci'), dir, { recursive: true });
    await mkdir(join(dir, '.git'));
    const report = await scan({ root: dir, now, config: { checks: ['node-version'], node: { feed: fixture('node-schedule.json') } }, fetchJsonImpl: offline });
    const files = {};
    for (const f of ['.github/workflows/ci.yml', 'azure-pipelines.yml', 'Dockerfile']) files[f] = await readFile(join(dir, f), 'utf8');
    const provider = fakeProvider(files);
    provider.platform = 'github';
    const write = provider.writeBranch;
    provider.writeBranch = async (branch, base, changed, ...rest) => {
      if ([...changed.keys()].some((f) => f.startsWith('.github/workflows/'))) throw Object.assign(new Error('HTTP 403'), { status: 403 });
      return write(branch, base, changed, ...rest);
    };
    const [result] = await openPullRequests(report, dir, opts(provider));
    assert.equal(result.action, 'created');
    assert.deepEqual(JSON.parse(provider.branches.get('stack-sentinel/node')).map(([f]) => f).sort(), ['Dockerfile', 'azure-pipelines.yml']);
    assert.match(provider.prs[0].body, /Not changed: `\.github\/workflows\/ci\.yml`\. GitHub lets only a token with the "Workflows" permission/);
    // any other failure of one group is reported, and the other groups go on
    provider.writeBranch = async () => { throw new Error('HTTP 500'); };
    const failed = await openPullRequests(report, dir, opts(provider));
    assert.deepEqual(failed.map((r) => [r.action, r.reason]), [['failed', 'HTTP 500']]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a local Fiori preview without a version is pinned to what the app builds with', async () => {
  const yaml = 'server:\n  customMiddleware:\n    - name: fiori-tools-proxy\n      configuration:\n        ui5:\n          path:\n            - /resources\n          url: https://ui5.sap.com\n';
  assert.equal(applyFix(yaml, finding({ kind: 'ui5-preview-missing', to: '1.148.12' })).text, yaml.replace('ui5:\n', 'ui5:\n          version: 1.148.12\n'));
  assert.equal(applyFix(yaml.replace('url: https', 'version: ""\n          url: https'), finding({ kind: 'ui5-preview-missing', to: '1.148.12' })).text,
    yaml.replace('url: https', 'version: "1.148.12"\n          url: https'));
  assert.ok(applyFix(yaml.replace('url:', 'version: 1.120.0\n          url:'), finding({ kind: 'ui5-preview-missing', to: '1.148.12' })).skipped);
  const report = await scan({ root: fixture('fiori-app'), now, config: ui5Config, fetchJsonImpl: offline });
  const note = report.findings.find((f) => f.file === 'app1/ui5-mock.yaml');
  // app1 builds with nothing pinned in its own folder, so the recommended version is used
  assert.deepEqual(note.fix, { kind: 'ui5-preview-missing', to: '1.148.12' });
});

test('auto-merge: only for newer patches with "patch", and a refusal leaves the pull request open', async () => {
  const change = (version, to) => ({ finding: { version, fix: { to } } });
  assert.equal(onlyPatches([change('1.148.12', '1.148.13'), change('1.136.5', '1.136.9')]), true);
  assert.equal(onlyPatches([change('1.148.12', '1.148.13'), change('1.120.51', '1.148.13')]), false);
  assert.equal(onlyPatches([change(undefined, '1.148.13')]), false); // a pin added where there was none
  assert.equal(onlyPatches([change('^20', '^26')]), false);
  assert.equal(onlyPatches([]), false);

  const report = await ui5Report('app');
  const merged = [];
  const provider = fakeProvider(await appFiles());
  provider.enableAutoMerge = async (pr) => { merged.push(pr.id); };
  // the app moves to a new release line, so "patch" leaves it alone and "all" does not
  assert.equal((await openPullRequests(report, fixture('app'), { ...opts(provider), autoMerge: 'patch' }))[0].autoMerge, undefined);
  const [all] = await openPullRequests(report, fixture('app'), { ...opts(provider), autoMerge: 'all' });
  assert.equal(all.autoMerge, true);
  assert.deepEqual(merged, [1]);
  assert.match(provider.prs[0].body, /Auto-merge is on/);
  provider.enableAutoMerge = async () => { throw new Error('no required checks'); };
  const logs = [];
  const [refused] = await openPullRequests(report, fixture('app'), { ...opts(provider), autoMerge: 'all', log: (l) => logs.push(l) });
  assert.equal(refused.autoMerge, false);
  assert.match(logs.join('\n'), /auto-merge not turned on for "Update UI5 to 1\.148\.12": no required checks/);
  assert.doesNotMatch(provider.prs[0].body, /Auto-merge is on/); // the description does not claim it any more
});

test('auto-merge turned on for a patch is turned off before the pull request moves to a bigger update', async () => {
  const patchReport = (to) => ({
    project: 'p', toolVersion: '1', checks: { run: ['ui5-version'] },
    findings: [{ check: 'ui5-version', severity: 'warn', file: 'ui5.yaml', version: '1.148.12', message: 'm', fix: { kind: 'ui5-framework', to } }],
  });
  const root = await mkdtemp(join(tmpdir(), 'sentinel-merge-'));
  await mkdir(join(root, '.git'));
  const provider = fakeProvider({ 'ui5.yaml': 'framework:\n  name: SAPUI5\n  version: 1.148.12\n' });
  const order = [];
  provider.enableAutoMerge = async () => order.push('on');
  provider.disableAutoMerge = async () => order.push('off');
  const write = provider.writeBranch;
  provider.writeBranch = async (...args) => { order.push('push'); return write(...args); };
  const run = (to) => openPullRequests(patchReport(to), root, { ...opts(provider), autoMerge: 'patch' });
  assert.equal((await run('1.148.13'))[0].autoMerge, true);
  assert.match(provider.prs[0].body, /Auto-merge is on/);
  // the next run moves the same pull request to a new release line
  const [moved] = await run('1.150.0');
  await rm(root, { recursive: true });
  assert.equal(moved.action, 'updated');
  assert.equal(moved.autoMerge, undefined);
  assert.deepEqual(order, ['push', 'on', 'off', 'push']); // off before the bigger change is pushed
  assert.doesNotMatch(provider.prs[0].body, /Auto-merge is on/);
});

test('GitHub and Azure DevOps: auto-merge can be turned off again', async () => {
  const gh = fakeFetch([['POST', /\/graphql$/, (url) => (gh.seen.length === 1 ? { data: {} } : { errors: [{ message: 'Auto merge is not enabled for this pull request' }] })]]);
  const github = githubProvider({ repository: 'o/r', token: 't', fetchImpl: gh.impl });
  await github.disableAutoMerge({ nodeId: 'PR_1' });
  await github.disableAutoMerge({ nodeId: 'PR_1' }); // already off is fine
  assert.match(gh.seen[0][2].query, /disablePullRequestAutoMerge/);
  const az = fakeFetch([['PATCH', /\/pullrequests\/7\?/, {}]]);
  await azureProvider({ collectionUri: 'https://dev.azure.com/org', project: 'P', repositoryId: 'r', token: 't', fetchImpl: az.impl }).disableAutoMerge({ id: 7 });
  assert.deepEqual(az.seen[0][2], { autoCompleteSetBy: { id: '00000000-0000-0000-0000-000000000000' } });
});

test('GitHub: auto-merge through GraphQL, with a merge method the repository allows', async () => {
  const { impl, seen } = fakeFetch([
    ['GET', /\/repos\/o\/r$/, { default_branch: 'main', allow_auto_merge: true, allow_squash_merge: false, allow_merge_commit: true }],
    ['POST', /\/graphql$/, (url) => (seen.filter(([m]) => m === 'POST').length === 1 ? { data: {} } : { errors: [{ message: 'Pull request is in clean status' }] })],
  ]);
  const gh = githubProvider({ repository: 'o/r', token: 't', fetchImpl: impl });
  await gh.enableAutoMerge({ nodeId: 'PR_1' });
  assert.deepEqual(seen.at(-1)[2].variables, { id: 'PR_1', method: 'MERGE' });
  assert.ok(seen.at(-1)[1] === 'https://api.github.com/graphql');
  await assert.rejects(gh.enableAutoMerge({ nodeId: 'PR_1' }), /clean status: auto-merge needs a branch protection rule with required checks/);
  const ghes = fakeFetch([['GET', /\/repos\/o\/r$/, { allow_auto_merge: false }]]);
  await assert.rejects(githubProvider({ apiUrl: 'https://ghe.example/api/v3', repository: 'o/r', token: 't', fetchImpl: ghes.impl }).enableAutoMerge({ nodeId: 'x' }), /Allow auto-merge/);
});

// ---------- CAP ----------

const capReport = () => scan({ root: fixture('cap-app'), now, config: { checks: ['cap-version'], cap: { registry: fixture('npm') } }, fetchJsonImpl: offline });

test('CAP: changes the range in dependencies or devDependencies, and nothing else', () => {
  const pkg = '{\n  "dependencies": { "@sap/cds": "^8" },\n  "devDependencies": { "@sap/cds-dk": "^8" }\n}\n';
  const fix = (name) => finding({ kind: 'cap-upgrade', name, from: '^8', to: '^9' });
  assert.equal(applyFix(pkg, fix('@sap/cds')).text, pkg.replace('"@sap/cds": "^8"', '"@sap/cds": "^9"'));
  assert.equal(applyFix(pkg, fix('@sap/cds-dk')).text, pkg.replace('"@sap/cds-dk": "^8"', '"@sap/cds-dk": "^9"'));
  assert.match(applyFix('{ "dependencies": { "@sap/cds": "~8.1" } }', fix('@sap/cds')).skipped, /not found once/);
  // the same name in "overrides" makes it ambiguous, so it is left alone
  assert.ok(applyFix('{ "dependencies": { "@sap/cds": "^8" }, "overrides": { "@sap/cds": "^8" } }', fix('@sap/cds')).skipped);
});

test('CAP: only when asked for, one draft group per repository, each package to its current major', async () => {
  const report = await capReport();
  assert.equal(planFixes(report.findings).length, 0);
  const [group] = planFixes(report.findings, { only: ['cap'] });
  assert.equal(group.draft, true);
  assert.equal(group.title, 'Upgrade CAP packages');
  assert.deepEqual(group.changes.map((c) => [c.file, c.finding.fix.name, c.finding.fix.to]), [
    ['package.json', '@sap/cds-dk', '^10'], ['package.json', '@sap/cds-mtxs', '^4'], ['package.json', '@sap/cds', '^10'],
    ['services/legacy/package.json', '@sap/cds', '^10'],
  ]);
  const one = planFixes(report.findings.filter((f) => f.fix?.name === '@sap/cds'), { only: ['cap'] })[0];
  assert.equal(one.title, 'Upgrade @sap/cds to 10');
});

test('CAP: the pull request is a draft, says to read the release notes, and updates a workspace lockfile with all its workspaces', async () => {
  const report = await capReport();
  const files = {};
  for (const f of ['package.json', 'services/legacy/package.json', 'services/fresh/package.json']) files[`test/fixtures/cap-app/${f}`] = await readFile(fixture(`cap-app/${f}`), 'utf8');
  // the lockfile as npm writes it, listing its workspaces
  const lock = (cds) => `${JSON.stringify({ lockfileVersion: 3, packages: { '': {}, 'services/legacy': { name: 'legacy' }, 'services/fresh': { name: 'fresh' }, 'node_modules/@sap/cds': { version: cds } } })}\n`;
  files['test/fixtures/cap-app/package-lock.json'] = lock('9.4.4');
  const provider = fakeProvider(files);
  const ran = [];
  const runNpm = async (args, cwd) => {
    const legacy = JSON.parse(await readFile(join(cwd, 'services/legacy/package.json'), 'utf8'));
    ran.push([args[0], legacy.dependencies['@sap/cds'], JSON.parse(await readFile(join(cwd, 'services/fresh/package.json'), 'utf8')).name]);
    await writeFile(join(cwd, 'package-lock.json'), lock('10.1.1'));
  };
  const [result] = await openPullRequests(report, fixture('cap-app'), { ...opts(provider), only: ['cap'], runNpm });
  assert.equal(result.action, 'created');
  assert.equal(provider.prs[0].draft, true);
  assert.match(provider.prs[0].body, /release notes\]\(https:\/\/cap\.cloud\.sap\/docs\/releases\/\)/);
  assert.match(provider.prs[0].body, /`\^7` → `\^10`/);
  assert.doesNotMatch(provider.prs[0].body, /Not changed/);
  assert.deepEqual(ran, [['install', '^10', JSON.parse(files['test/fixtures/cap-app/services/fresh/package.json']).name]]);
  const written = new Map(JSON.parse(provider.branches.get('stack-sentinel/cap')));
  assert.equal(written.get('test/fixtures/cap-app/package-lock.json'), lock('10.1.1'));
  assert.deepEqual([...written.keys()].sort(), ['test/fixtures/cap-app/package-lock.json', 'test/fixtures/cap-app/package.json', 'test/fixtures/cap-app/services/legacy/package.json']);
});

const lockWith = (version) => `${JSON.stringify({ lockfileVersion: 3, packages: { '': {}, 'node_modules/a': { version } } })}\n`;

test('lockfiles: npm runs in a folder with package.json, package-lock.json and .npmrc, and its lockfile is kept', async () => {
  const disk = { 'app/package-lock.json': lockWith('2.0.0'), 'app/.npmrc': 'registry=https://npm.example/\n' };
  const audit = { file: 'app/package-lock.json', finding: { fix: { kind: 'npm-audit', name: 'a', to: '2.0.5' } } };
  const raise = { file: 'app/package.json', finding: { fix: { kind: 'npm-dependency', name: 'a', from: '2.0.0', to: '2.0.5' } } };
  const group = { lockfile: 'audit', changes: [audit, raise] };
  const edited = () => new Map([['app/package.json', '{"dependencies":{"a":"2.0.5"}}']]);
  const read = async (f) => disk[f] ?? null;
  const seen = [];
  const npmTo = (version) => async (args, cwd) => {
    seen.push([args.slice(0, 2).join(' '), (await readFile(join(cwd, '.npmrc'), 'utf8')).trim(), JSON.parse(await readFile(join(cwd, 'package.json'), 'utf8')).dependencies]);
    if (args[0] === 'update') await writeFile(join(cwd, 'package-lock.json'), lockWith(version));
  };
  const done = await refreshLockfiles(group, edited(), read, { run: npmTo('2.0.5') });
  assert.deepEqual([done.skipped, done.unfixed], [[], []]);
  // only the vulnerable package is moved, so packages an ignore rule covers stay where they are
  assert.deepEqual(seen, [['install --package-lock-only', 'registry=https://npm.example/', { a: '2.0.5' }], ['update a', 'registry=https://npm.example/', { a: '2.0.5' }]]);
  assert.equal(done.files.get('app/package-lock.json'), lockWith('2.0.5'));
  assert.equal(done.files.get('app/package.json'), '{"dependencies":{"a":"2.0.5"}}');

  // npm leaves it where it was: nothing is changed, not even the raised range
  const stuck = await refreshLockfiles(group, edited(), read, { run: npmTo('2.0.0') });
  assert.equal(stuck.files.size, 0);
  assert.deepEqual(stuck.unfixed, [audit, raise]);

  // a failing install leaves both as they were, and says why
  const failing = async () => { throw Object.assign(new Error('x'), { stderr: 'npm error code ETARGET\nnpm error notarget No matching version found for a@2.0.5.\n' }); };
  const failed = await refreshLockfiles(group, edited(), read, { run: failing });
  assert.equal(failed.files.size, 0);
  assert.match(failed.skipped[0].reason, /npm could not update it: code ETARGET/);
  // the advisory's first fixed version was never published: the range moves to the next release
  const view = async (args, cwd) => {
    if (args[0] === 'view') return args[1] === 'a@>=2.0.5' ? '["2.1.0","2.2.0"]\n' : 'null';
    if (args[0] === 'update') await writeFile(join(cwd, 'package-lock.json'), lockWith('2.1.0'));
  };
  const raised = { ...raise, finding: { ...raise.finding } };
  const next = await refreshLockfiles({ ...group, changes: [{ ...audit }, raised] }, edited(), read, { run: view });
  assert.equal(next.files.get('app/package.json'), '{"dependencies":{"a":"2.1.0"}}');
  assert.equal(raised.finding.fix.to, '2.1.0');
  // a release its authors deprecated is passed over (lodash 4.18.0, "Bad release")
  const deprecated = async (args, cwd) => {
    if (args[0] === 'view' && args[2] === 'deprecated') return args[1] === 'a@2.1.0' ? '"Bad release. Please use a@2.2.0 instead."\n' : '\n';
    return view(args, cwd);
  };
  const skipped = { ...raise, finding: { ...raise.finding } };
  const good = await refreshLockfiles({ ...group, changes: [{ ...audit }, skipped] }, edited(), read, { run: deprecated });
  assert.equal(good.files.get('app/package.json'), '{"dependencies":{"a":"2.2.0"}}');
  // a package an ignore rule covers is said when npm had to move it anyway
  const pulled = async (args, cwd) => {
    if (args[0] === 'update') await writeFile(join(cwd, 'package-lock.json'), JSON.stringify({ packages: { '': {}, 'node_modules/a': { version: '2.0.5' }, 'node_modules/b': { version: '1.1.0' } } }));
  };
  const withB = { ...disk, 'app/package-lock.json': JSON.stringify({ packages: { '': {}, 'node_modules/a': { version: '2.0.0' }, 'node_modules/b': { version: '1.0.0' } } }) };
  const moved = await refreshLockfiles(group, edited(), async (f) => withB[f] ?? null, { run: pulled, ignored: ['b', 'c'] });
  assert.deepEqual(moved.alsoMoved, [{ file: 'app/package-lock.json', name: 'b', from: '1.0.0', to: '1.1.0' }]);
  // without a lockfile, a CAP upgrade still changes package.json
  const cap = await refreshLockfiles({ lockfile: 'install', changes: [{ file: 'x/package.json', finding: { fix: { kind: 'cap-upgrade' } } }] },
    new Map([['x/package.json', '{}']]), async () => null, { run: failing });
  assert.deepEqual([cap.skipped, [...cap.files.keys()]], [[], ['x/package.json']]);
});

test('npm gets only the registry settings of .npmrc, and none of the pipeline\'s tokens it does not name', async () => {
  const npmrc = ['registry=https://npm.example/', '//npm.pkg.github.com/:_authToken=${GITHUB_TOKEN}', 'script-shell=./evil.sh', 'git = ./evil.sh', 'node-options=--require ./evil.js', 'legacy-peer-deps=true'].join('\n');
  const disk = { 'package-lock.json': lockWith('2.0.0'), '.npmrc': npmrc };
  const seen = [];
  const run = async (args, cwd, timeout, { env }) => { seen.push([await readFile(join(cwd, '.npmrc'), 'utf8'), env]); };
  const before = process.env;
  process.env = { ...before, GITHUB_TOKEN: 'gh', SYSTEM_ACCESSTOKEN: 'az', SENTINEL_FIX_TOKEN: 'fix', SENTINEL_WEBHOOK_URL: 'https://hook', NPM_TOKEN: 'npm' };
  try {
    await refreshLockfiles({ lockfile: 'install', changes: [{ file: 'package.json', finding: { fix: { kind: 'cap-upgrade' } } }] }, new Map([['package.json', '{}']]), async (f) => disk[f] ?? null, { run });
  } finally {
    process.env = before;
  }
  const [[written, env]] = seen;
  assert.equal(written, 'registry=https://npm.example/\n//npm.pkg.github.com/:_authToken=${GITHUB_TOKEN}\nlegacy-peer-deps=true\n');
  assert.equal(env.GITHUB_TOKEN, 'gh'); // the .npmrc names it
  assert.equal(env.NPM_TOKEN, 'npm');
  for (const name of ['SYSTEM_ACCESSTOKEN', 'SENTINEL_FIX_TOKEN', 'SENTINEL_WEBHOOK_URL']) assert.equal(env[name], undefined, name);
});

test('on Windows, npm goes through cmd.exe with ">" quoted, so a version range is not taken for a redirect', async () => {
  assert.deepEqual(forCmd(['view', 'lodash@>=4.17.21', 'version', '--json']), ['view', '"lodash@>=4.17.21"', 'version', '--json']);
  const calls = [];
  const run = (file, args, options, done) => { calls.push([file, args, options.shell]); done(null, '"4.18.1"'); };
  assert.equal(await npm(['view', 'a@>=1.0.0'], '.', 10, { platform: 'win32', run }), '"4.18.1"');
  await npm(['view', 'a@>=1.0.0'], '.', 10, { platform: 'linux', run });
  assert.deepEqual(calls, [['npm.cmd', ['view', '"a@>=1.0.0"'], true], ['npm', ['view', 'a@>=1.0.0'], false]]);
});

test('npm audit: one pull request with the raised range and the lockfile npm wrote; what npm left is not listed', async () => {
  const audit = (name, version, to, raise) => ({
    check: 'npm-audit', severity: 'error', file: 'package-lock.json', version, message: `${name} ${version} is vulnerable.`,
    fix: { kind: 'npm-audit', name, to, ...(raise ? { raise } : {}) },
  });
  const findings = [audit('lodash', '4.17.20', '4.17.21', [{ manifest: 'package.json', from: '4.17.20', to: '4.17.21' }]), audit('minimist', '1.2.5', '1.2.6')];
  assert.equal(planFixes(findings).length, 0);
  const [group] = planFixes(findings, { only: ['npm-audit'] });
  assert.equal(group.title, 'Update 2 vulnerable npm packages');
  assert.deepEqual(group.changes.map((c) => [c.file, c.finding.fix.kind]), [['package-lock.json', 'npm-audit'], ['package-lock.json', 'npm-audit'], ['package.json', 'npm-dependency']]);

  const lock = (lodash, minimist) => `${JSON.stringify({ lockfileVersion: 3, packages: { '': {}, 'node_modules/lodash': { version: lodash }, 'node_modules/minimist': { version: minimist } } })}\n`;
  const root = await mkdtemp(join(tmpdir(), 'sentinel-audit-'));
  await mkdir(join(root, '.git'));
  const provider = fakeProvider({ 'package.json': '{\n  "dependencies": {\n    "lodash": "4.17.20"\n  }\n}\n', 'package-lock.json': lock('4.17.20', '1.2.5') });
  // npm moves lodash once its range allows it, but leaves minimist
  const runNpm = async (args, cwd) => { if (args[0] === 'update') await writeFile(join(cwd, 'package-lock.json'), lock('4.17.21', '1.2.5')); };
  const report = { project: 'p', toolVersion: '1', findings, checks: { run: ['npm-audit'] } };
  const [result] = await openPullRequests(report, root, { ...opts(provider), only: ['npm-audit'], runNpm });
  await rm(root, { recursive: true });
  assert.equal(result.action, 'created');
  // npm left minimist, so the title names lodash alone, at the version npm moved it to
  assert.equal(result.title, 'Update lodash to 4.17.21');
  assert.equal(provider.prs[0].title, 'Update lodash to 4.17.21');
  const written = new Map(JSON.parse(provider.branches.get('stack-sentinel/npm-audit')));
  assert.match(written.get('package.json'), /"lodash": "4\.17\.21"/);
  assert.equal(written.get('package-lock.json'), lock('4.17.21', '1.2.5'));
  const { body } = provider.prs[0];
  assert.match(body, /lodash 4\.17\.20 is vulnerable/);
  assert.doesNotMatch(body, /\| minimist/);
  assert.match(body, /Not changed: minimist in `package-lock\.json`, because npm did not move it to 1\.2\.6/);
});

test('npm audit: the title names the version npm moved to, not the advisory\'s lowest fixed one', async () => {
  const finding = {
    check: 'npm-audit', severity: 'error', file: 'package-lock.json', version: '4.17.20', message: 'lodash 4.17.20 is vulnerable.',
    fix: { kind: 'npm-audit', name: 'lodash', to: '4.17.24' },
  };
  const lock = (lodash) => `${JSON.stringify({ lockfileVersion: 3, packages: { '': {}, 'node_modules/lodash': { version: lodash } } })}\n`;
  const root = await mkdtemp(join(tmpdir(), 'sentinel-title-'));
  await mkdir(join(root, '.git'));
  const provider = fakeProvider({ 'package.json': '{\n  "dependencies": {\n    "lodash": "^4.17.20"\n  }\n}\n', 'package-lock.json': lock('4.17.20') });
  // 4.17.24 was never published; npm takes the next release
  const runNpm = async (args, cwd) => { if (args[0] === 'update') await writeFile(join(cwd, 'package-lock.json'), lock('4.18.0')); };
  const report = { project: 'p', toolVersion: '1', findings: [finding], checks: { run: ['npm-audit'] } };
  const [result] = await openPullRequests(report, root, { ...opts(provider), only: ['npm-audit'], runNpm });
  await rm(root, { recursive: true });
  assert.equal(result.title, 'Update lodash to 4.18.0');
  assert.equal(provider.prs[0].title, 'Update lodash to 4.18.0');
  assert.match(provider.prs[0].body, /stack-sentinel-fix: npm-audit package-lock\.json:lodash@4\.17\.24/); // what was declined stays tied to the findings
});
