import { posix } from 'node:path';
import { atLeast } from '../severity.js';
import { applyFix } from './edits.js';
import { unmention } from './notes.js';

/**
 * Fixes are grouped by what they change, one pull request per group. A group's id is part of
 * its branch name, which never changes, so every run finds the pull request an earlier run
 * opened for it. `checks` are the checks whose findings fill the group; `lockfile` says how the
 * package-lock.json next to a changed package.json is brought up to date (see npm.js).
 */
export const GROUPS = [
  { id: 'ui5', checks: ['ui5-version'], kinds: /^ui5-/ },
  { id: 'node', checks: ['node-version', 'cf-node-version'], kinds: /^node-/ },
  { id: 'npm-overrides', checks: ['npm-audit'], kinds: /^npm-override-/ },
  // a new major version can need code changes, so these open as drafts, and only when asked for
  { id: 'cap', checks: ['cap-version'], kinds: /^cap-/, draft: true, lockfile: 'install', optIn: true },
  // runs npm, so only when asked for
  { id: 'npm-audit', checks: ['npm-audit'], kinds: /^npm-audit$/, lockfile: 'audit', optIn: true },
];

/** "1.136.11" -> [1, 136, 11]; "1.136.x" -> [1, 136, Infinity]. */
const parts = (v) => String(v).split('.').map((p) => (p === 'x' ? Infinity : Number(p) || 0));
const newer = (a, b) => {
  const [pa, pb] = [parts(a), parts(b)];
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) > (pb[i] ?? 0);
  return false;
};

/**
 * The fixes a report's findings carry, grouped. One place in a file can be named by several
 * findings (a line out of maintenance, and a patch removed from the CDN); the one that moves
 * furthest wins, unless another is binding (what the Cloud Foundry buildpack ships wins over
 * the newest Node.js release). Findings below `fixOn`, and groups not in `only` (ids), are left out.
 * Returns [{ id, check, title, signature, changes: [{ file, finding }] }].
 */
export function planFixes(findings, { fixOn = 'info', only = GROUPS.filter((g) => !g.optIn).map((g) => g.id) } = {}) {
  const groups = [];
  for (const def of GROUPS.filter((g) => only.includes(g.id))) {
    const byPlace = new Map();
    for (const f of findings) {
      if (!f.fix || !f.file || !def.kinds.test(f.fix.kind) || !atLeast(f.severity, fixOn)) continue;
      const place = JSON.stringify([f.file, f.fix.kind, f.version ?? null, f.fix.path ?? null, f.fix.host ?? f.fix.suffix ?? f.fix.name ?? null]);
      const seen = byPlace.get(place);
      const wins = !seen || (Boolean(f.fix.binding) !== Boolean(seen.fix.binding) ? Boolean(f.fix.binding)
        : f.fix.to && seen.fix.to && newer(f.fix.to.replace(/^\D+/, ''), seen.fix.to.replace(/^\D+/, '')));
      if (wins) byPlace.set(place, f);
    }
    if (byPlace.size === 0) continue;
    // a range in package.json that stands in the way is raised first, then npm moves the lockfile
    const changes = [...byPlace.values()].flatMap((finding) => [{ file: finding.file, finding },
      ...(finding.fix.raise ?? []).map((r) => ({
        file: r.manifest,
        finding: { ...finding, file: r.manifest, version: r.from, fix: { kind: 'npm-dependency', name: finding.fix.name, from: r.from, to: r.to } },
      }))])
      .sort((a, b) => a.file.localeCompare(b.file));
    groups.push({ id: def.id, checks: def.checks, draft: def.draft, lockfile: def.lockfile, ...describe(def.id, changes), changes });
  }
  return groups;
}

/**
 * Title, and a signature of what the group moves to: a closed pull request with the same signature was declined.
 * The signature comes from the findings; the title is made again once npm has said which versions it moved to.
 */
export function describe(id, changes) {
  if (id === 'ui5') {
    const targets = [...new Set(changes.map((c) => c.finding.fix.to))].sort();
    const lines = [...new Set(targets.map((t) => t.split('.').slice(0, 2).join('.')))];
    const exact = targets.filter((t) => !t.endsWith('.x'));
    const title = lines.length > 1 ? 'Update UI5 versions'
      : exact.length === 1 ? `Update UI5 to ${exact[0]}` : `Update UI5 to ${lines[0]}`;
    return { title, signature: `ui5 ${targets.join(' ')}` };
  }
  if (id === 'node') {
    const targets = [...new Set(changes.map((c) => c.finding.fix.to))].sort();
    const majors = [...new Set(targets.map((t) => /\d+/.exec(t)[0]))];
    return { title: majors.length === 1 ? `Move Node.js to ${majors[0]}` : 'Update Node.js versions', signature: `node ${targets.join(' ')}` };
  }
  if (id === 'cap') {
    const moves = [...new Set(changes.map((c) => `${c.finding.fix.name}@${c.finding.fix.to}`))].sort();
    const names = [...new Set(changes.map((c) => c.finding.fix.name))];
    const majors = [...new Set(changes.map((c) => /\d+/.exec(c.finding.fix.to)[0]))];
    const title = majors.length > 1 ? 'Upgrade CAP packages' : `Upgrade ${names.length === 1 ? names[0] : 'CAP'} to ${majors[0]}`;
    return { title, signature: `cap ${moves.join(' ')}` };
  }
  if (id === 'npm-audit') {
    const fixes = changes.filter((c) => c.finding.fix.kind === 'npm-audit');
    const moves = [...new Set(fixes.map((c) => `${c.file}:${c.finding.fix.name}@${c.finding.fix.to}`))].sort();
    const names = [...new Set(fixes.map((c) => c.finding.fix.name))];
    return { title: names.length === 1 ? `Update ${names[0]} to ${fixes[0].finding.fix.to}` : `Update ${names.length} vulnerable npm packages`, signature: `npm-audit ${moves.join(' ')}` };
  }
  const keys = changes.map((c) => `${c.file}:${c.finding.fix.path.join('>')}`).sort();
  const n = changes.length;
  return { title: `Remove ${n} unneeded npm override${n === 1 ? '' : 's'}`, signature: `npm-overrides ${keys.join(' ')}` };
}

/**
 * Applies a group's changes to the files as `read(file)` returns them (null for a missing
 * file, NOT_UTF8 for one that is not UTF-8 text). Returns { files: Map(file -> new text), applied: [change], skipped: [{ change, reason }] }.
 * Files that end up as they were are left out of `files`.
 */
/** What a reader gives for a file that is not UTF-8: editing it as text would damage it (umlauts in Latin-1 HTML). */
export const NOT_UTF8 = Symbol('not UTF-8');
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
/** A file's bytes as text, or NOT_UTF8. */
export const decodeText = (bytes) => {
  try {
    return utf8.decode(bytes);
  } catch {
    return NOT_UTF8;
  }
};

const outside = (file) => {
  const path = posix.normalize(String(file).replace(/\\/g, '/'));
  return posix.isAbsolute(path) || /^[a-z]:/i.test(path) || path === '..' || path.startsWith('../');
};

export async function applyGroup(group, read) {
  const texts = new Map();
  const before = new Map();
  const applied = [];
  const skipped = [];
  for (const change of group.changes) {
    // a path from a lockfile is the project's text, and "../" in it must not reach other folders
    if (outside(change.file)) {
      skipped.push({ change, reason: 'it is outside the scanned folder' });
      continue;
    }
    if (!texts.has(change.file)) {
      const text = await read(change.file);
      texts.set(change.file, text);
      before.set(change.file, text);
    }
    const text = texts.get(change.file);
    const result = text == null ? { skipped: 'file not found' }
      : text === NOT_UTF8 ? { skipped: 'it is not UTF-8 text, and changing it would damage its other characters' }
        : applyFix(text, change.finding);
    if (result.skipped) {
      skipped.push({ change, reason: result.skipped });
      continue;
    }
    texts.set(change.file, result.text);
    applied.push(change);
  }
  const files = new Map([...texts].filter(([file, text]) => typeof text === 'string' && text !== before.get(file)));
  return { files, applied, skipped };
}

const MARKER = 'stack-sentinel-fix';

/**
 * `body` cut to at most `max` characters, at a line, keeping the hidden marker lines at its
 * end: GitHub refuses descriptions over 65,536 characters, Azure DevOps over 4000.
 */
export function fitBody(body, max) {
  if (body.length <= max) return body;
  const lines = body.split('\n');
  let keep = lines.length;
  while (keep > 0 && lines[keep - 1].startsWith('<!-- stack-sentinel-')) keep--;
  const tail = lines.slice(keep).join('\n');
  const note = '\n\n… The rest is cut to fit the length the platform allows; the JSON report has all of it.';
  let text = lines.slice(0, keep).join('\n').slice(0, Math.max(0, max - tail.length - note.length - 8));
  text = text.slice(0, Math.max(0, text.lastIndexOf('\n')));
  // a cut inside a code block would turn the rest into code
  if ((text.match(/^```/gm) ?? []).length % 2) text += '\n```';
  return `${text}${note}\n${tail}`;
}

/** The hidden line in a pull request description that says what it moves to. */
export const marker = (group) => `<!-- ${MARKER}: ${group.signature} -->`;
export const readMarker = (body) => new RegExp(`<!-- ${MARKER}: (.*?) -->`).exec(body ?? '')?.[1] ?? null;
/**
 * The description of a pull request the tool closes itself, because its findings are gone:
 * the marker is renamed, so the closed pull request does not count as declined if they return.
 */
export const closedByTool = (body) => (body ?? '').replace(`<!-- ${MARKER}: `, `<!-- ${MARKER}-closed: `);

/**
 * The hidden line that says which folder's scan a pull request or dashboard belongs to ("." for
 * the repository's top), so two scans of one repository leave each other's alone.
 */
export const folderMarker = (folder) => `<!-- stack-sentinel-folder: ${folder || '.'} -->`;
export const readFolder = (body) => /<!-- stack-sentinel-folder: (.*?) -->/.exec(body ?? '')?.[1] ?? null;
/** Is a pull request or dashboard with `body` this scan's? One from before the folder line counts as anyone's. */
export const belongsTo = (body, folder) => [null, folder || '.'].includes(readFolder(body));

/**
 * Pull request description: what changes where, and why; `releaseNotes` are lines from notes.js.
 * `folder` is the scanned folder in the repository.
 */
export function pullRequestBody(group, applied, report, notes = [], releaseNotes = [], { folder } = {}) {
  const rows = applied.map(({ file, finding }) => {
    const version = finding.fix.from ?? finding.version;
    const from = version ? `\`${version}\`` : 'not set';
    const what = finding.fix.to ? `${from} → \`${finding.fix.to}\`` : 'removed';
    // findings can quote advisory titles, which other people wrote
    return `| \`${file}\` | ${what} | ${unmention(finding.message).replace(/\|/g, '\\|')} |`;
  });
  const why = [...new Set(applied.map((c) => c.finding.recommendation).filter(Boolean))].map(unmention);
  const after = {
    'npm-overrides': ['', 'Run `npm install` afterwards to check that the lockfile still agrees.'],
    cap: ['', 'A new major version can need changes to the code: read the [release notes](https://cap.cloud.sap/docs/releases/) '
      + 'and run the tests before merging. This is why it opens as a draft.'],
    'npm-audit': ['', 'The lockfile was written by `npm update <packages> --package-lock-only --ignore-scripts`, which moves only these packages '
      + 'and what they need within the ranges that ask for them. Run the tests before merging.'],
  }[group.id] ?? [];
  return [
    `stack-sentinel found ${applied.length === 1 ? 'a version' : 'versions'} to change in ${report.project}.`,
    '',
    '| File | Change | Finding |',
    '| --- | --- | --- |',
    ...rows,
    ...(why.length ? ['', ...why.map((w) => `${w}.`)] : []),
    ...after,
    ...notes.flatMap((n) => ['', n]),
    ...releaseNotes,
    '',
    '---',
    `Opened by [stack-sentinel](https://github.com/cbs-consulting/stack-sentinel) ${report.toolVersion}${report.links?.run ? ` in [this run](${report.links.run})` : ''}. `
      + 'Each run updates this pull request while the findings remain, and closes it when they are gone. '
      + 'Close it without merging to skip these versions; a newer version opens a new one.',
    marker(group),
    ...(folder === undefined ? [] : [folderMarker(folder)]),
  ].join('\n');
}

/**
 * Does a set of changes only move to newer patches of the versions in use (UI5 1.148.12 to
 * 1.148.13)? Changes that add, remove or move to another release line do not.
 */
export function onlyPatches(applied) {
  const exact = (v) => /^\d+\.\d+\.\d+$/.exec(v ?? '')?.[0].split('.').map(Number);
  return applied.length > 0 && applied.every(({ finding }) => {
    const [from, to] = [exact(finding.version), exact(finding.fix.to)];
    return from && to && from[0] === to[0] && from[1] === to[1] && to[2] > from[2];
  });
}
