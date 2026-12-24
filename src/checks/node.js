import { readFile } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { daysUntil, fmt, loadFeed } from '../feed.js';

const CHECK = 'node-version';

// ---------- schedule ----------

/**
 * Turns the Node.js release schedule ({ "v22": { start, lts, maintenance, end, codename } })
 * into a list of release lines, oldest first. Lines before 1.0 are ignored.
 */
export function indexSchedule(schedule) {
  const lines = [];
  for (const [key, v] of Object.entries(schedule ?? {})) {
    const m = /^v(\d+)$/.exec(key);
    if (!m || !v?.start || !v?.end) continue;
    const date = (text) => (text ? new Date(`${text}T23:59:59Z`) : null);
    lines.push({
      major: Number(m[1]),
      start: new Date(`${v.start}T00:00:00Z`),
      lts: v.lts ? new Date(`${v.lts}T00:00:00Z`) : null,
      maintenance: date(v.maintenance),
      end: date(v.end),
      codename: (v.codename || '').toLowerCase(),
    });
  }
  return lines.sort((a, b) => a.major - b.major);
}

/**
 * The newest long-term support line that has already entered LTS and is not past end of life.
 * With minAgeDays, a line counts only once it has been in LTS that many days.
 */
export function recommendLine(lines, now, minAgeDays = 0) {
  const since = new Date(now.getTime() - minAgeDays * 86400000);
  const active = lines.filter((l) => l.lts && l.lts <= since && l.end > now);
  return active.length ? active[active.length - 1] : null;
}

// ---------- version ranges ----------

const INF = [Infinity, 0, 0];
// The lowest pre-release of a version ("19.0.0-0"): an upper bound such as "^18" stops below it,
// so it leaves out the pre-releases of 19.0.0 too. It is never shown; formatVersion drops it.
const FLOOR = Object.freeze([0]);

/** Pre-release identifiers in semver order: none is newest, numbers before words, fewer before more. */
function comparePre(a, b) {
  if (!a || !b) return (a ? -1 : 0) + (b ? 1 : 0);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if (a[i] === undefined || b[i] === undefined) return a[i] === undefined ? -1 : 1;
    if (a[i] === b[i]) continue;
    const [na, nb] = [typeof a[i] === 'number', typeof b[i] === 'number'];
    if (na !== nb) return na ? -1 : 1;
    return na ? a[i] - b[i] : a[i] < b[i] ? -1 : 1;
  }
  return 0;
}

/** Orders versions [major, minor, patch] or [major, minor, patch, pre-release identifiers]. */
export const compareVersions = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2] || comparePre(a[3], b[3]);
const cmp = compareVersions;

const preIds = (text) => text.split('.').map((id) => (/^\d+$/.test(id) ? Number(id) : id));

/** "1.2.3" -> [1, 2, 3], "5.0.0-beta.1" -> [5, 0, 0, ['beta', 1]]; build metadata is ignored. Null for anything else. */
export function toVersion(text) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+\S*)?$/.exec(String(text ?? '').trim());
  if (!m) return null;
  const v = [Number(m[1]), Number(m[2]), Number(m[3])];
  return m[4] ? [...v, preIds(m[4])] : v;
}

/** [5, 0, 0, ['beta', 1]] -> "5.0.0-beta.1". */
export const formatVersion = (v) => `${v[0]}.${v[1]}.${v[2]}${v[3] && v[3] !== FLOOR ? `-${v[3].join('.')}` : ''}`;

/** "18", "18.1", "v18.1.2", "18.x", "1.2.3-beta.1" -> { parts: [18, 1, 2], given: how many were written } */
function parsePartial(text) {
  const m = /^v?(\d+|[xX*])(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?(?:-([0-9A-Za-z.-]+))?(?:\+.*)?$/.exec(text);
  if (!m) return null;
  const nums = [];
  for (const part of m.slice(1, 4)) {
    if (part === undefined || /[xX*]/.test(part)) break;
    nums.push(Number(part));
  }
  const parts = [nums[0] ?? 0, nums[1] ?? 0, nums[2] ?? 0];
  // a pre-release only means something on a full version: "1.2.3-beta.1"
  return { parts: nums.length === 3 && m[4] ? [...parts, preIds(m[4])] : parts, given: nums.length };
}

/** The version just above everything a partial version covers: 18 -> 19.0.0-0, 18.1 -> 18.2.0-0. */
function ceiling({ parts, given }) {
  if (given === 0) return INF;
  if (given === 1) return [parts[0] + 1, 0, 0, FLOOR];
  if (given === 2) return [parts[0], parts[1] + 1, 0, FLOOR];
  // nothing sorts between "1.2.3-beta" and "1.2.3-beta.0"
  return parts[3] ? [parts[0], parts[1], parts[2], [...parts[3], 0]] : [parts[0], parts[1], parts[2] + 1, FLOOR];
}

/** One comparator such as ">=18", "^20.1", "~18.2", "22.x" as a half-open interval [lo, hi). */
function comparatorInterval(token) {
  const m = /^(>=|<=|>|<|=|\^|~)?\s*(.+)$/.exec(token);
  const p = m && parsePartial(m[2]);
  if (!p) return null;
  switch (m[1]) {
    case '>=': return [p.parts, INF];
    case '>': return [ceiling(p), INF];
    case '<': return [[0, 0, 0], p.parts];
    case '<=': return [[0, 0, 0], ceiling(p)];
    case '^':
      if (p.given === 0) return [[0, 0, 0], INF];
      return [p.parts, p.parts[0] > 0 ? [p.parts[0] + 1, 0, 0, FLOOR] : ceiling({ parts: p.parts.slice(0, 3), given: Math.min(p.given, 2) })];
    case '~': return [p.parts, ceiling({ parts: p.parts.slice(0, 3), given: Math.min(p.given, 2) })];
    default: return [p.parts, ceiling(p)];
  }
}

/**
 * Parses an npm-style version range into intervals (one per "||" alternative).
 * Returns null when any part cannot be understood.
 */
export function parseRange(range) {
  const out = [];
  for (const alternative of String(range).split('||')) {
    let lo = [0, 0, 0];
    let hi = INF;
    // GitHub writes advisory ranges with commas: ">= 1.0.0, < 2.0.0"
    const text = alternative.replace(/,/g, ' ').trim().replace(/\s+-\s+/g, '\u0000').replace(/(>=|<=|>|<|=|\^|~)\s+/g, '$1');
    for (const token of text === '' ? ['*'] : text.split(/\s+/)) {
      let interval;
      if (token.includes('\u0000')) {
        const [from, to] = token.split('\u0000').map(parsePartial);
        interval = from && to ? [from.parts, ceiling(to)] : null;
      } else {
        interval = comparatorInterval(token);
      }
      if (!interval) return null;
      if (cmp(interval[0], lo) > 0) lo = interval[0];
      if (cmp(interval[1], hi) < 0) hi = interval[1];
    }
    if (cmp(lo, hi) < 0) out.push([lo, hi]);
  }
  return out;
}

/**
 * Does the range allow this exact version, given as [major, minor, patch] or with pre-release
 * identifiers? A pre-release counts like any other version, as "npm audit" counts it.
 */
export const satisfies = (intervals, version) => intervals.some(([lo, hi]) => cmp(lo, version) <= 0 && cmp(version, hi) < 0);

/** Does the range allow any version of this major release line? */
const allowsMajor = (intervals, major) =>
  intervals.some(([lo, hi]) => cmp(lo, [major + 1, 0, 0]) < 0 && cmp(hi, [major, 0, 0]) > 0);

// ---------- evaluation ----------

/**
 * Judges one declared Node.js requirement.
 * spec: { kind: 'range', intervals } | { kind: 'codename', name } | { kind: 'latest' } | { kind: 'lts-latest' }
 */
export function evaluate(usage, lines, opts) {
  const findings = judge(usage, lines, opts);
  const rec = recommendLine(lines, opts.now, opts.minAgeDays);
  for (const f of findings) {
    if (!f.details?.recommended) continue;
    Object.defineProperty(f, USAGE, { value: { usage, lines } }); // not part of the report
    f.recommendation = `Node.js ${rec.major} is supported until ${fmt(rec.end)}`;
    if (f.action) continue;
    const { action, fix } = moveTo(usage, rec.major);
    f.action = action;
    if (fix) f.fix = fix;
  }
  return findings;
}

// What a finding with a recommendation was judged from, for alignWithBuildpack.
const USAGE = Symbol('usage');

/**
 * A project deployed to Cloud Foundry can only move as far as the buildpack ships. The
 * other places that set Node.js for it (.nvmrc, pipelines, images, "engines.node") follow
 * that line too, so local builds, tests and the deployed app stay on one version. A place
 * belongs to the app when its folder holds, or lies inside, the app's package.json folder.
 * Changes the node-version findings in place and returns them all.
 */
export function alignWithBuildpack(findings) {
  const apps = findings.filter((f) => f.check === 'cf-node-version' && f.file && f.details?.buildpackLine);
  if (apps.length === 0) return findings;
  const inside = (a, b) => b === '.' || a === b || a.startsWith(`${b}/`);
  for (const f of findings) {
    if (f.check !== CHECK || !f[USAGE]) continue;
    const dir = posix.dirname(f.file);
    const related = apps.filter((a) => inside(dir, posix.dirname(a.file)) || inside(posix.dirname(a.file), dir));
    if (related.length === 0) continue;
    const major = Math.min(...related.map((a) => Number(a.details.buildpackLine)));
    if (major >= Number(f.details.recommended)) continue;
    const { usage, lines } = f[USAGE];
    const line = lines.find((l) => l.major === major);
    const intervals = usage.spec.kind === 'range' ? usage.spec.intervals : null;
    delete f.fix;
    if (intervals && allowsMajor(intervals, major)) {
      // the app is on the newest line it can be deployed with already
      const { recommended, ...rest } = f.details;
      f.details = rest;
      delete f.recommendation;
      f.action = `Keep Node.js ${major}, the newest line the Cloud Foundry buildpack ships, until it ships a newer one`;
      continue;
    }
    f.details = { ...f.details, recommended: String(major) };
    if (line) f.recommendation = `Node.js ${major} is supported until ${fmt(line.end)}`;
    const { action, fix } = moveTo(usage, major);
    f.action = `${action}, the newest line the Cloud Foundry buildpack ships`;
    if (fix) f.fix = fix;
  }
  return findings;
}

/** What to change, in the place the version was found, to move to Node.js `major`. */
function moveTo(usage, major) {
  // "20.x" stays a line range, "20" or "20.11.1" becomes the major alone
  const like = (text) => (/\.x$/i.test(text) ? `${major}.x` : String(major));
  switch (usage.source) {
    case 'version-file': return { action: `Change it to "${major}"`, fix: { kind: 'node-version-file', to: String(major) } };
    case 'ci': return { action: `Set the Node.js version in the pipeline to ${like(usage.text)}`, fix: { kind: 'node-ci', to: like(usage.text) } };
    case 'container': return moveImage(usage, major);
    default: return { action: `Set "engines.node" to "^${major}"`, fix: { kind: 'node-engines', to: `^${major}` } };
  }
}

// Images of a Node.js line are built on the Debian and Alpine releases current at the time,
// so "node:20-buster-slim" has no "node:26-buster-slim": the release is left to the image.
const DEBIAN = /-(jessie|stretch|buster|bullseye|bookworm|trixie|forky)(?=-|$)/;
const ALPINE = /^-alpine\d+(\.\d+)*/;

/** The image to move a FROM line to, and the fix, unless the image is pinned by digest or has no version in its tag. */
function moveImage(usage, major) {
  const suffix = usage.suffix ?? '';
  const toSuffix = suffix.replace(ALPINE, '-alpine').replace(DEBIAN, '');
  const image = `node:${major}${toSuffix}`;
  const dropped = toSuffix !== suffix ? ` (images of newer Node.js lines are not built on ${(DEBIAN.exec(suffix) ?? ALPINE.exec(suffix))[0].slice(1)}, so the tag leaves it out)` : '';
  if (usage.digest) return { action: `Use the ${image} image${dropped}, pinned by its new digest` };
  if (usage.implicit) return { action: `Use the ${image} image${dropped}` };
  return {
    action: `Use the ${image} image${dropped}`,
    fix: { kind: 'node-container', to: String(major), suffix, ...(toSuffix !== suffix ? { toSuffix } : {}) },
  };
}

/** What allows the versions, in the words of the place they are set. */
const PLACE = { engines: '"engines.node"', 'version-file': 'the version file', ci: 'the pipeline', container: 'the image tag' };

function judge(usage, lines, { now, requireLts, warnDays, minAgeDays }) {
  const base = { check: CHECK, source: usage.source, file: usage.file, version: usage.text };
  const findings = [];
  const add = (severity, message, details) => findings.push({ ...base, severity, message, ...(details ? { details } : {}) });
  const rec = recommendLine(lines, now, minAgeDays);
  const recDetails = (belowMajor) => (rec && rec.major > belowMajor ? { recommended: String(rec.major) } : undefined);
  const what = `"${usage.text}"`;

  if (usage.spec.kind === 'lts-latest') {
    add('ok', `${what} follows the latest Node.js long-term support release.`);
    return findings;
  }
  if (usage.spec.kind === 'latest') {
    add(requireLts ? 'warn' : 'info', `${what} follows the latest Node.js release, which is not always a long-term support release.`, recDetails(-1));
    return findings;
  }

  let intervals = usage.spec.intervals;
  if (usage.spec.kind === 'codename') {
    const line = lines.find((l) => l.codename === usage.spec.name);
    if (!line) {
      add('warn', `Could not understand the Node.js version ${what}.`);
      return findings;
    }
    intervals = [[[line.major, 0, 0], [line.major + 1, 0, 0]]];
  }
  const released = lines.filter((l) => l.start <= now);
  const allowed = released.filter((l) => allowsMajor(intervals, l.major));
  if (allowed.length === 0) {
    add('warn', `${what} matches no released Node.js version.`, recDetails(-1));
    return findings;
  }
  const supported = allowed.filter((l) => l.end > now);
  const lowest = allowed[0];
  const newest = allowed[allowed.length - 1];

  if (supported.length === 0) {
    add('error', `${what} only allows Node.js ${newest.major}, which reached end of life on ${fmt(newest.end)}.`, recDetails(newest.major));
    return findings;
  }

  // The best line the range allows decides how long the project is safe without a change.
  const best = supported.reduce((a, b) => (b.end > a.end ? b : a));
  const ltsAllowed = supported.filter((l) => l.lts);

  if (lowest.end <= now) {
    const first = supported[0];
    add('warn', `${what} still allows Node.js ${lowest.major}, which reached end of life on ${fmt(lowest.end)}.`);
    findings.at(-1).action = `Raise the lowest version ${PLACE[usage.source] ?? '"engines.node"'} allows to ${first.major}`;
    // only a plain lower bound can be raised without rewriting the range
    if (usage.source === 'engines' && /^>=\s*\d+(\.\d+){0,2}$/.test(usage.text)) findings.at(-1).fix = { kind: 'node-engines', to: `>=${first.major}` };
  }
  if (requireLts && ltsAllowed.length === 0) {
    add('warn', `${what} only allows Node.js ${best.major}, which is not a long-term support release.`, recDetails(best.major));
  }
  const days = daysUntil(best.end, now);
  if (days <= warnDays) {
    add('warn', `${what} only allows Node.js versions that reach end of life by ${fmt(best.end)} (${days} days).`, { daysLeft: days, ...recDetails(best.major) });
  } else if (best.maintenance && best.maintenance <= now && rec && rec.major > best.major) {
    add('info', `Node.js ${best.major} is in maintenance until ${fmt(best.end)}; Node.js ${rec.major} is the current long-term support release.`, { recommended: String(rec.major) });
  }

  if (findings.length === 0) add('ok', `${what} allows a supported Node.js version (${best.major}, until ${fmt(best.end)}).`);
  return findings;
}

// ---------- detection ----------

/** Reads a .nvmrc / .node-version file into a spec. Returns null for an empty file. */
export function parseVersionFile(text) {
  const value = text.split(/\r?\n/).map((l) => l.replace(/#.*$/, '').trim()).find(Boolean);
  if (!value) return null;
  const lower = value.toLowerCase();
  if (['node', 'latest', 'current', 'stable'].includes(lower)) return { text: value, spec: { kind: 'latest' } };
  if (['lts/*', 'lts', '--lts'].includes(lower)) return { text: value, spec: { kind: 'lts-latest' } };
  const named = /^lts\/(.+)$/.exec(lower);
  if (named) return { text: value, spec: { kind: 'codename', name: named[1] } };
  const intervals = parseRange(value);
  return { text: value, spec: intervals ? { kind: 'range', intervals } : null };
}

/**
 * Node.js versions set in CI pipeline files: GitHub's actions/setup-node (node-version),
 * Azure Pipelines' NodeTool (versionSpec) and UseNode (version). A value is only read in the
 * step of that action or task. Expressions and lists (a build matrix) are left out.
 * Returns [{ value, lines }] per distinct value, lines being the line indexes it is set on.
 */
export function versionsFromCi(text) {
  const keyFor = (step) => (/^actions\/setup-node@/.test(step) ? 'node-version'
    : /^NodeTool@\d+$/.test(step) ? 'versionSpec' : /^UseNode@\d+$/.test(step) ? 'version' : null);
  const found = new Map();
  let key = null;
  text.split('\n').forEach((raw, i) => {
    const line = raw.replace(/\r$/, '');
    const step = /^\s*-?\s*(?:uses|task):\s*["']?([^"'\s#]+)/.exec(line);
    if (step) key = keyFor(step[1]);
    else if (/^\s*-\s/.test(line)) key = null; // the next step, without an action named
    // "node-version: 20" on its own line, or in a flow map: "with: { node-version: 20 }"
    const m = /^\s*(node-version|versionSpec|version):\s*["']?([^"'\s#]+?)["']?\s*(#.*)?$/.exec(line)
      ?? (key && new RegExp(`[{,]\\s*(${key}):\\s*["']?([^"'\\s,}#]+)["']?\\s*[,}]`).exec(line));
    if (!m || m[1] !== key || /[${[]/.test(m[2])) return;
    if (!found.has(m[2])) found.set(m[2], []);
    found.get(m[2]).push(i);
  });
  return [...found].map(([value, lines]) => ({ value, lines }));
}

// Tags that name only a variant of the image, which then holds the latest Node.js release.
const VARIANT_ONLY = /^(alpine|slim|jessie|stretch|buster|bullseye|bookworm|trixie|forky)/;

/**
 * Node.js versions of the official node image in a Dockerfile's FROM lines:
 * [{ value: "20", suffix: "-alpine", lines }]. A codename tag ("iron-alpine") gives the
 * codename as value. A tag without a version ("FROM node", "node:alpine") is returned as
 * "latest" with implicit set, and a digest pin ("node:20@sha256:...") with digest set:
 * neither can be changed by replacing the version. A digest without a tag is left out.
 */
export function versionsFromDockerfile(text) {
  const found = new Map();
  text.split('\n').forEach((raw, i) => {
    const m = /^\s*FROM\s+(?:--\S+\s+)*(?:[\w.-]+(?::\d+)?\/)?(?:library\/)?node(?::([\w.-]+))?(@sha256:[0-9a-f]+)?(?:\s|$)/i.exec(raw.replace(/\r$/, ''));
    if (!m || (m[2] && !m[1])) return; // a digest alone says nothing about the version
    const tag = m[1] ?? '';
    const versioned = /^(\d+(?:\.\d+){0,2}|lts|current|latest)(.*)$/.exec(tag);
    const named = !versioned && !VARIANT_ONLY.test(tag) && /^([a-z]+)(-.*)?$/.exec(tag);
    const [value, suffix, implicit] = versioned ? [versioned[1], versioned[2], false]
      : named ? [named[1], named[2] ?? '', false] : ['latest', tag ? `-${tag}` : '', true];
    const key = `${value}\u0000${suffix}\u0000${implicit}\u0000${Boolean(m[2])}`;
    if (!found.has(key)) found.set(key, { value, suffix, lines: [], ...(implicit ? { implicit, image: `node${tag ? `:${tag}` : ''}` } : {}), ...(m[2] ? { digest: true } : {}) });
    found.get(key).lines.push(i);
  });
  return [...found.values()];
}

export async function detect(root, files, cfg) {
  const usages = [];
  const notes = [];
  const packageRe = new RegExp(cfg.packagePattern);
  const versionFileRe = new RegExp(cfg.versionFilePattern);
  const ciRe = new RegExp(cfg.ciPattern);
  const containerRe = new RegExp(cfg.containerPattern);
  const unparsed = (source, file, text) => notes.push({
    check: CHECK, severity: 'warn', source, file, version: text,
    message: `Could not understand the Node.js version "${text}".`,
  });

  let rootPackage = null; // { declares: boolean }
  let rootVersionFile = false;
  for (const file of files) {
    const atRoot = !file.includes('/');
    if (ciRe.test(file) || containerRe.test(file)) {
      const ci = ciRe.test(file);
      const text = await readFile(join(root, file), 'utf8');
      for (const { value, suffix, implicit, image, digest } of ci ? versionsFromCi(text) : versionsFromDockerfile(text)) {
        // a codename tag, "node:iron", names its long-term support line
        const parsed = !ci && /^[a-z]+$/.test(value) && !['lts', 'current', 'latest'].includes(value)
          ? { text: value, spec: { kind: 'codename', name: value } } : parseVersionFile(value);
        const extra = { ...(suffix ? { suffix } : {}), ...(implicit ? { implicit, text: image } : {}), ...(digest ? { digest } : {}) };
        if (parsed?.spec) usages.push({ source: ci ? 'ci' : 'container', file, ...parsed, ...extra });
        else unparsed(ci ? 'ci' : 'container', file, value);
      }
    } else if (versionFileRe.test(file)) {
      const parsed = parseVersionFile(await readFile(join(root, file), 'utf8'));
      if (!parsed) continue;
      if (atRoot) rootVersionFile = true;
      if (parsed.spec) usages.push({ source: 'version-file', file, ...parsed });
      else unparsed('version-file', file, parsed.text);
    } else if (packageRe.test(file)) {
      let json;
      try {
        json = JSON.parse(await readFile(join(root, file), 'utf8'));
      } catch {
        continue;
      }
      const range = json?.engines?.node;
      if (atRoot) rootPackage = { file, declares: typeof range === 'string' && range.trim() !== '' };
      if (typeof range !== 'string' || range.trim() === '') continue;
      const intervals = parseRange(range);
      if (intervals) usages.push({ source: 'engines', file, text: range.trim(), spec: { kind: 'range', intervals } });
      else unparsed('engines', file, range.trim());
    }
  }
  if (rootPackage && !rootPackage.declares && !rootVersionFile) {
    notes.push({
      check: CHECK, severity: 'info', source: 'project', file: rootPackage.file,
      message: 'No Node.js version is declared ("engines.node" in package.json), so the runtime is whatever the platform defaults to.',
      action: 'Add "engines": { "node": "..." } to package.json with the version the project is tested on',
    });
  }
  return { usages, notes };
}

// ---------- check entry point ----------

export const nodeCheck = {
  id: CHECK,
  description: 'The Node.js versions a project allows are supported',
  async run(ctx) {
    const cfg = ctx.config.node;
    const { usages, notes } = await detect(ctx.root, ctx.files, cfg);
    // The schedule is only needed when a version was declared.
    if (usages.length === 0) return notes;
    const lines = indexSchedule(await loadFeed(cfg.feed, ctx.fetchJson));
    if (lines.length === 0) throw new Error('the Node.js release schedule has no usable entries');
    const opts = { now: ctx.now, requireLts: cfg.requireLts, warnDays: cfg.warnDays, minAgeDays: ctx.config.minReleaseAgeDays ?? 0 };
    return [...notes, ...usages.flatMap((usage) => evaluate(usage, lines, opts))];
  },
};
