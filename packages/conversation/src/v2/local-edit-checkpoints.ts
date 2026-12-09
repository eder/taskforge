import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { resolveSafeWorkspacePath } from '@taskforge/shared';

const REL_DIR = '.taskforge/local-edits';
const MAX_FILE_BYTES = 512 * 1024;
const MAX_HISTORY = 25;
const hash = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

interface LocalEditRecord {
  version: 1;
  id: string;
  path: string;
  timestamp: string;
  existed: boolean;
  before?: string;
  beforeSha?: string;
  afterSha: string;
}

function workspaceRoot(root: string): string { return fs.realpathSync(path.resolve(root)); }
function journalDir(repoRoot: string): string {
  return resolveSafeWorkspacePath(workspaceRoot(repoRoot), REL_DIR);
}
function validateDir(repoRoot: string, create: boolean): string {
  const dir = journalDir(repoRoot);
  if (!fs.existsSync(dir)) {
    if (!create) return dir;
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  if (!fs.lstatSync(dir).isDirectory() || fs.lstatSync(dir).isSymbolicLink()) {
    throw new Error('Unsafe local edit checkpoint directory.');
  }
  return dir;
}

function recordFile(repoRoot: string, id: string): string {
  if (!/^[0-9]{13}-[a-f0-9-]{36}$/.test(id)) throw new Error('Invalid checkpoint identifier.');
  return resolveSafeWorkspacePath(workspaceRoot(repoRoot), path.posix.join(REL_DIR, id + '.json'));
}

function readRecord(repoRoot: string, id: string): LocalEditRecord {
  const full = recordFile(repoRoot, id);
  const stat = fs.lstatSync(full);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 2 * MAX_FILE_BYTES + 4096) {
    throw new Error('Unsafe local edit checkpoint file.');
  }
  const fd = fs.openSync(full, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const raw = fs.readFileSync(fd, 'utf8');
    const value = JSON.parse(raw) as LocalEditRecord;
    if (value.version !== 1 || value.id !== id ||
        typeof value.path !== 'string' || typeof value.afterSha !== 'string' ||
        typeof value.existed !== 'boolean' ||
        (value.existed && (typeof value.before !== 'string' || typeof value.beforeSha !== 'string'))) {
      throw new Error('Invalid local edit checkpoint record.');
    }
    return value;
  } finally { fs.closeSync(fd); }
}

export function latestLocalEditCheckpoint(repoRoot: string): LocalEditRecord | undefined {
  const dir = validateDir(repoRoot, false);
  if (!fs.existsSync(dir)) return undefined;
  const entries = fs.readdirSync(dir)
    .filter((name) => /^[0-9]{13}-[a-f0-9-]{36}\.json$/.test(name))
    .sort().reverse();
  return entries.length ? readRecord(repoRoot, entries[0].slice(0, -5)) : undefined;
}

/** Save the undo record before writing. Failed/interrupted writes cannot be undone unless the postimage matches. */
export function recordLocalEditCheckpoint(
  repoRoot: string, relativePath: string, before: string | undefined, after: string,
): string | undefined {
  if (before === after) return undefined;
  if (Buffer.byteLength(after, 'utf8') > MAX_FILE_BYTES ||
      (before !== undefined && Buffer.byteLength(before, 'utf8') > MAX_FILE_BYTES)) {
    throw new Error('V2 local write exceeds the 512 KiB safe-checkpoint limit.');
  }
  const root = workspaceRoot(repoRoot);
  const full = resolveSafeWorkspacePath(root, relativePath);
  const rel = path.relative(root, full).split(path.sep).join('/');
  if (rel === '.taskforge' || rel.startsWith(REL_DIR + '/') || rel === REL_DIR) {
    throw new Error('Writing local-edit checkpoints through write_file is forbidden.');
  }
  const dir = validateDir(repoRoot, true);
  const id = String(Date.now()).padStart(13, '0') + '-' + randomUUID();
  const record: LocalEditRecord = {
    version: 1, id, path: rel, timestamp: new Date().toISOString(),
    existed: before !== undefined, ...(before === undefined ? {} : { before, beforeSha: hash(before) }),
    afterSha: hash(after),
  };
  const file = recordFile(repoRoot, id);
  const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(record), 'utf8');
    fs.fsyncSync(fd);
  } catch (error) {
    try { fs.unlinkSync(file); } catch { /* ignore cleanup failure */ }
    throw error;
  } finally { fs.closeSync(fd); }
  // This is a bounded private journal, never part of a Git commit.
  const all = fs.readdirSync(dir).filter((name) => /^[0-9]{13}-[a-f0-9-]{36}\.json$/.test(name)).sort();
  for (const old of all.slice(0, Math.max(0, all.length - MAX_HISTORY))) {
    try { fs.unlinkSync(resolveSafeWorkspacePath(root, path.posix.join(REL_DIR, old))); } catch { /* safe retention cleanup */ }
  }
  return id;
}

/** Refuse to overwrite anything that diverged since TaskForge's last write. */
export function undoLatestLocalEdit(repoRoot: string): { path: string; removed: boolean } | undefined {
  const latest = latestLocalEditCheckpoint(repoRoot);
  if (!latest) return undefined;
  const root = workspaceRoot(repoRoot);
  const full = resolveSafeWorkspacePath(root, latest.path);
  const stat = fs.lstatSync(full);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_FILE_BYTES) {
    throw new Error('Cannot undo: file was removed, replaced or is too large.');
  }
  const current = fs.readFileSync(full, 'utf8');
  if (hash(current) !== latest.afterSha) {
    throw new Error('Cannot undo: file has changed since the TaskForge write. Preserve user edits and inspect the diff.');
  }
  if (!latest.existed) {
    fs.unlinkSync(full);
  } else {
    const temp = path.join(path.dirname(full), '.taskforge-undo-' + randomUUID() + '.tmp');
    let fd: number | undefined;
    try {
      fd = fs.openSync(temp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
      fs.writeFileSync(fd, latest.before!, 'utf8');
      fs.fchmodSync(fd, stat.mode & 0o777);
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = undefined;
      fs.renameSync(temp, full);
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
      try { fs.unlinkSync(temp); } catch { /* already renamed */ }
    }
  }
  fs.unlinkSync(recordFile(repoRoot, latest.id));
  return { path: latest.path, removed: !latest.existed };
}
