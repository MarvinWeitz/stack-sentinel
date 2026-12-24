import { posix } from 'node:path';

const OTHER = [
  { re: /(^|\/)pnpm-lock\.yaml$/, tool: 'pnpm', audit: '"pnpm audit"' },
  { re: /(^|\/)yarn\.lock$/, tool: 'Yarn', audit: '"yarn npm audit" (Yarn 1: "yarn audit")' },
  { re: /(^|\/)bun\.lockb?$/, tool: 'Bun', audit: '"bun audit"' },
];

/**
 * Lockfiles of other package managers in folders that have no lockfile the check reads
 * (`lockRe`), so the packages they install are not checked. Returns [{ file, tool, audit }].
 */
export function unreadLockfiles(files, lockRe) {
  const read = new Set(files.filter((f) => lockRe.test(f)).map((f) => posix.dirname(f)));
  return files.flatMap((file) => {
    const other = OTHER.find((o) => o.re.test(file));
    return other && !read.has(posix.dirname(file)) ? [{ file, tool: other.tool, audit: other.audit }] : [];
  });
}
