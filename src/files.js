import { readdir } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';

/** Throws unless `root` is a folder that can be read: a wrong path must never scan as OK. */
export async function checkFolder(root) {
  try {
    await readdir(root);
  } catch (err) {
    const why = err.code === 'ENOENT' ? 'it does not exist' : err.code === 'ENOTDIR' ? 'it is not a folder' : err.message;
    throw new Error(`Cannot scan ${root}, because ${why}. Check the path (the first argument, or SENTINEL_PATH in the pipeline examples).`);
  }
}

/** Recursively lists files under root as paths relative to root, always with "/" separators. */
export async function listFiles(root, { exclude, maxDepth }) {
  await checkFolder(root);
  const skip = new Set(exclude);
  const out = [];
  async function walk(dir, depth) {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = join(dir, e.name);
      if (e.isDirectory()) {
        if (!skip.has(e.name) && depth < maxDepth) await walk(full, depth + 1);
      } else if (e.isFile()) {
        out.push(relative(root, full).split(sep).join('/'));
      }
    }
  }
  await walk(root, 0);
  return out.sort();
}
