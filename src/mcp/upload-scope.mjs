import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// The plugin's own install dir: plugin MCP servers usually run with this as cwd, which must
// never be mistaken for the user's project.
export const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;

/**
 * Resolves the directories local files may be read from for upload_image.
 * Priority: AGY_CHROME_UPLOAD_ROOTS env → MCP client roots (workspace) → process.cwd().
 * The cwd fallback is skipped when it is the home directory or filesystem root,
 * since that would expose everything (~/.ssh, keychains, ...).
 */
export async function resolveUploadRoots({
  getClientRoots,
  env = process.env,
  cwd = process.cwd(),
  pluginRoot = PLUGIN_ROOT,
} = {}) {
  const fromEnv = (env.AGY_CHROME_UPLOAD_ROOTS || '')
    .split(path.delimiter)
    .map((p) => p.trim())
    .filter(Boolean);
  if (fromEnv.length > 0) return fromEnv.map((p) => path.resolve(p));

  if (getClientRoots) {
    const roots = await getClientRoots().catch(() => null);
    const dirs = (roots || [])
      .map((r) => {
        try {
          return typeof r?.uri === 'string' && r.uri.startsWith('file:') ? fileURLToPath(r.uri) : null;
        } catch {
          return null;
        }
      })
      .filter(Boolean);
    if (dirs.length > 0) return dirs;
  }

  const resolvedCwd = realpathOrNull(path.resolve(cwd)) ?? path.resolve(cwd);
  const excluded = [path.parse(resolvedCwd).root, os.homedir(), pluginRoot].map(
    (p) => realpathOrNull(path.resolve(p)) ?? path.resolve(p),
  );
  if (excluded.includes(resolvedCwd)) return [];
  return [resolvedCwd];
}

function realpathOrNull(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
}

function isInside(root, target) {
  const rel = path.relative(root, target);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/** Returns the real path of filePath if it is a regular file inside one of the roots; throws otherwise. */
export function assertFileInsideRoots(filePath, roots) {
  if (typeof filePath !== 'string' || filePath.trim() === '') {
    throw new Error('filePath is required');
  }
  if (roots.length === 0) {
    throw new Error(
      'upload_image is disabled: no project directory is known. Open a workspace in the MCP client or set AGY_CHROME_UPLOAD_ROOTS.',
    );
  }
  // realpath on both sides so symlinks cannot escape the project directory
  const real = realpathOrNull(path.resolve(filePath));
  if (!real) throw new Error(`File not found: ${filePath}`);
  const realRoots = roots.map(realpathOrNull).filter(Boolean);
  if (!realRoots.some((root) => isInside(root, real))) {
    throw new Error(`upload_image only allows files inside the project directory (${roots.join(', ')})`);
  }
  if (!fs.statSync(real).isFile()) throw new Error(`Not a regular file: ${filePath}`);
  return real;
}

function rejectIfSymlink(realPath, { allowMissing = false, fsOps = fs } = {}) {
  try {
    const lst = fsOps.lstatSync(realPath, { bigint: true });
    if (lst.isSymbolicLink()) {
      const err = new Error(`Refusing to follow symbolic link: ${realPath}`);
      err.code = 'ELOOP';
      throw err;
    }
    return lst;
  } catch (err) {
    if (allowMissing && err?.code === 'ENOENT') return null;
    throw err;
  }
}

function assertSameInode(fd, expectedStat, realPath, fsOps = fs) {
  const st = fsOps.fstatSync(fd, { bigint: true });
  if (st.dev !== expectedStat.dev || st.ino !== expectedStat.ino) {
    const err = new Error(`Refusing to follow symbolic link swapped at: ${realPath}`);
    err.code = 'ELOOP';
    throw err;
  }
}

/** Reads a validated path without following a swapped-in symlink, with a size cap. */
export function readFileNoFollow(realPath, { maxBytes = MAX_UPLOAD_BYTES } = {}) {
  const preLstat = !O_NOFOLLOW ? rejectIfSymlink(realPath) : null;
  const fd = fs.openSync(realPath, fs.constants.O_RDONLY | O_NOFOLLOW);
  try {
    if (preLstat) assertSameInode(fd, preLstat, realPath);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw new Error(`Not a regular file: ${realPath}`);
    if (st.size > maxBytes) {
      throw new Error(`File too large for upload (${st.size} bytes > ${maxBytes})`);
    }
    return fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** Writes to a validated path, refusing to follow a symlink placed there after validation. */
export function writeFileNoFollow(realPath, data, { exclusive = false } = {}) {
  fs.mkdirSync(path.dirname(realPath), { recursive: true });
  if (!O_NOFOLLOW) {
    writeFileCheckedNoFollow(realPath, data, { exclusive });
    return;
  }
  const flags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    (exclusive ? fs.constants.O_EXCL : fs.constants.O_TRUNC) |
    O_NOFOLLOW;
  const fd = fs.openSync(realPath, flags, 0o644);
  try {
    fs.writeFileSync(fd, data);
  } finally {
    fs.closeSync(fd);
  }
}

// Removes the file `fd` refers to when it is the empty file this process just created at the
// far end of a link that was swapped in at `linkPath`. Anything else is left alone.
function removeFileCreatedThroughLink(fd, linkPath, fsOps) {
  try {
    const target = fsOps.realpathSync(linkPath);
    const st = fsOps.lstatSync(target, { bigint: true });
    const opened = fsOps.fstatSync(fd, { bigint: true });
    if (st.isFile() && st.size === 0n && st.dev === opened.dev && st.ino === opened.ino) fsOps.unlinkSync(target);
  } catch {
    // best effort
  }
}

/**
 * Write path for platforms without O_NOFOLLOW (Windows). Nothing is written or truncated until
 * the opened handle is shown to be the file that sits at `realPath` itself, not a link target:
 * - a missing file is created with O_EXCL, so the handle is known to be a file this call made
 * - after the open, the path is looked at again and must be that same file
 * - if a link was swapped in and the open created its target, that empty file is removed
 * `fsOps` exists so tests can interleave the swap.
 */
export function writeFileCheckedNoFollow(realPath, data, { exclusive = false, fsOps = fs } = {}) {
  for (let attempt = 0; ; attempt++) {
    const before = rejectIfSymlink(realPath, { allowMissing: true, fsOps });
    const creating = !before || exclusive;
    const flags = fs.constants.O_WRONLY | (creating ? fs.constants.O_CREAT | fs.constants.O_EXCL : 0);
    let fd;
    try {
      fd = fsOps.openSync(realPath, flags, 0o644);
    } catch (err) {
      // The file appeared or vanished between the look and the open: look again.
      const raced = creating ? err?.code === 'EEXIST' && !exclusive : err?.code === 'ENOENT';
      if (raced && attempt < 3) continue;
      throw err;
    }
    try {
      try {
        assertSameInode(fd, rejectIfSymlink(realPath, { fsOps }), realPath, fsOps);
      } catch (err) {
        if (creating) removeFileCreatedThroughLink(fd, realPath, fsOps);
        throw err;
      }
      if (!fsOps.fstatSync(fd).isFile()) throw new Error(`Not a regular file: ${realPath}`);
      if (!creating) fsOps.ftruncateSync(fd, 0);
      fsOps.writeFileSync(fd, data);
    } finally {
      fsOps.closeSync(fd);
    }
    return;
  }
}

/**
 * Validates a write destination: must end in one of `extensions` (and in none of `denyExtensions`),
 * sit under `<root>/<requiredSubdir>/` when one is given, resolve inside a root
 * (checked against the nearest existing ancestor's real path, before any mkdir), and must
 * not be an existing symlink or non-regular file. Returns the absolute path to write.
 */
export function assertWritablePathInsideRoots(
  outputPath,
  roots,
  {
    extensions = ['.gif'],
    denyExtensions = null,
    requiredSubdir = '',
    label = 'gif_creator export',
    allowOverwrite = true,
    disallowDotSegments = false,
  } = {},
) {
  if (typeof outputPath !== 'string' || outputPath.trim() === '') {
    throw new Error('outputPath is required');
  }
  if (roots.length === 0) {
    throw new Error(
      `${label} is disabled: no project directory is known. Open a workspace in the MCP client or set AGY_CHROME_UPLOAD_ROOTS.`,
    );
  }
  const target = path.resolve(outputPath);
  if (Array.isArray(extensions) && !extensions.includes(path.extname(target).toLowerCase())) {
    throw new Error(`outputPath must end with ${extensions.join(' / ')}`);
  }
  const targetExt = path.extname(target).toLowerCase();
  if (denyExtensions?.has?.(targetExt)) {
    throw new Error(`${label} refuses to write ${targetExt} files: code, scripts and executables are never created from web content`);
  }

  let ancestor = path.dirname(target);
  const missing = [];
  while (!fs.existsSync(ancestor)) {
    missing.unshift(path.basename(ancestor));
    const parent = path.dirname(ancestor);
    if (parent === ancestor) break;
    ancestor = parent;
  }
  const realAncestor = realpathOrNull(ancestor);
  if (!realAncestor) throw new Error(`Cannot resolve directory for ${outputPath}`);
  const realTarget = path.join(realAncestor, ...missing, path.basename(target));
  const realRoots = roots.map(realpathOrNull).filter(Boolean);
  const matchedRoot = realRoots.find((root) => isInside(root, realTarget));
  if (!matchedRoot) {
    throw new Error(`${label} only writes inside the project directory (${roots.join(', ')})`);
  }

  if (requiredSubdir) {
    // Confines web-supplied files to one folder, away from paths tooling loads automatically.
    const relSegments = path.relative(matchedRoot, realTarget).split(path.sep).filter(Boolean);
    if (relSegments.length < 2 || relSegments[0] !== requiredSubdir) {
      throw new Error(`${label} only writes inside ${path.join(matchedRoot, requiredSubdir)}${path.sep}`);
    }
  }

  if (disallowDotSegments) {
    const relSegments = path.relative(matchedRoot, realTarget).split(path.sep).filter(Boolean);
    if (relSegments.some((seg) => seg.startsWith('.'))) {
      throw new Error(`${label} refuses to write into hidden or dot-prefixed paths: ${outputPath}`);
    }
  }

  try {
    const st = fs.lstatSync(realTarget);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new Error(`Refusing to overwrite non-regular file or symlink: ${outputPath}`);
    }
    if (!allowOverwrite) {
      throw new Error(`${label} refuses to overwrite existing file: ${outputPath}`);
    }
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  return realTarget;
}
