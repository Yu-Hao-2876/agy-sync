import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteFile, atomicWriteJson, pruneEmptyDirs, readJsonSafe, unlinkSafe } from './atomic-fs.mjs';
import { resolveInside } from './paths.mjs';

export const DEFAULT_MAX_SNAPSHOTS = 3;
export const HARD_MAX_SNAPSHOTS = 10;

function makeSnapshotId(now = new Date()) {
  const iso = now.toISOString().replace(/[:.]/g, '-');
  const rand = Math.random().toString(16).slice(2, 6);
  return `${iso}-${rand}`;
}

/**
 * Create a lightweight differential rollback snapshot ONLY for the specific local files
 * that are about to be written or deleted during a sync/import operation.
 * Automatically trims older snapshots beyond `maxSnapshots` to prevent disk bloat.
 *
 * @param {string} backupsDir
 * @param {Array<{ absPath: string, logicalPath: string }>} targets
 * @param {{ reason?: string, profileId?: string, maxSnapshots?: number }} [opts]
 * @returns {{ id: string, createdAt: string, reason: string, fileCount: number, totalBytes: number }}
 */
export function createRollbackSnapshot(backupsDir, targets, opts = {}) {
  const id = makeSnapshotId();
  const createdAt = new Date().toISOString();
  const reason = String(opts.reason || 'sync-apply');
  const snapDir = resolveInside(backupsDir, id);
  const filesDir = path.join(snapDir, 'files');
  fs.mkdirSync(filesDir, { recursive: true });

  const entries = [];
  const seen = new Set();
  let totalBytes = 0;

  for (const target of targets) {
    const absPath = path.resolve(target.absPath);
    if (seen.has(absPath)) continue;
    seen.add(absPath);

    const existed = fs.existsSync(absPath);
    if (existed) {
      const stat = fs.statSync(absPath);
      if (!stat.isFile()) continue;
      const backupRel = `f_${entries.length}.bin`;
      const backupAbs = path.join(filesDir, backupRel);
      fs.copyFileSync(absPath, backupAbs);
      totalBytes += stat.size;
      entries.push({
        absPath,
        logicalPath: target.logicalPath || path.basename(absPath),
        existed: true,
        backupRel,
        size: stat.size,
      });
    } else {
      entries.push({
        absPath,
        logicalPath: target.logicalPath || path.basename(absPath),
        existed: false,
        backupRel: null,
        size: 0,
      });
    }
  }

  const manifest = {
    schemaVersion: 1,
    id,
    createdAt,
    reason,
    profileId: opts.profileId || null,
    fileCount: entries.length,
    totalBytes,
    entries,
  };
  atomicWriteJson(path.join(snapDir, 'manifest.json'), manifest);

  const maxSnapshots = Math.min(
    HARD_MAX_SNAPSHOTS,
    Math.max(1, Number(opts.maxSnapshots || DEFAULT_MAX_SNAPSHOTS)),
  );
  pruneOldSnapshots(backupsDir, maxSnapshots);

  return {
    id,
    createdAt,
    reason,
    fileCount: entries.length,
    totalBytes,
  };
}

/**
 * List available rollback snapshots (newest first).
 * @param {string} backupsDir
 */
export function listRollbackSnapshots(backupsDir) {
  if (!fs.existsSync(backupsDir)) return [];
  const dirs = fs
    .readdirSync(backupsDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name);

  const list = [];
  for (const dirName of dirs) {
    const manifestPath = path.join(backupsDir, dirName, 'manifest.json');
    const m = readJsonSafe(manifestPath, null);
    if (m && m.id) {
      list.push({
        id: m.id,
        createdAt: m.createdAt,
        reason: m.reason || 'sync-apply',
        profileId: m.profileId || null,
        fileCount: Number(m.fileCount || 0),
        totalBytes: Number(m.totalBytes || 0),
        logicalPaths: Array.isArray(m.entries) ? m.entries.map((e) => e.logicalPath) : [],
      });
    }
  }

  list.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
  return list;
}

/**
 * Trim oldest snapshots exceeding `maxSnapshots`.
 * @param {string} backupsDir
 * @param {number} maxSnapshots
 */
export function pruneOldSnapshots(backupsDir, maxSnapshots = DEFAULT_MAX_SNAPSHOTS) {
  const list = listRollbackSnapshots(backupsDir);
  if (list.length <= maxSnapshots) return 0;
  let removed = 0;
  for (const snap of list.slice(maxSnapshots)) {
    try {
      const snapDir = resolveInside(backupsDir, snap.id);
      fs.rmSync(snapDir, { recursive: true, force: true });
      removed += 1;
    } catch {
      // Ignore removal error
    }
  }
  return removed;
}

/**
 * Restore all files recorded in a specific rollback snapshot.
 * Files that did not exist before the sync are removed; pre-existing files are atomically restored.
 *
 * @param {string} backupsDir
 * @param {string} snapshotId
 * @returns {{ restoredCount: number, removedCount: number, snapshotId: string }}
 */
export function restoreRollbackSnapshot(backupsDir, snapshotId) {
  const snapDir = resolveInside(backupsDir, snapshotId);
  const manifestPath = path.join(snapDir, 'manifest.json');
  const manifest = readJsonSafe(manifestPath, null);
  if (!manifest || !Array.isArray(manifest.entries)) {
    throw new Error(`Rollback snapshot not found or invalid: ${snapshotId}`);
  }

  let restoredCount = 0;
  let removedCount = 0;

  for (const entry of manifest.entries) {
    if (!entry.absPath) continue;
    if (entry.existed && entry.backupRel) {
      const backupAbs = resolveInside(path.join(snapDir, 'files'), entry.backupRel);
      const data = fs.readFileSync(backupAbs);
      atomicWriteFile(entry.absPath, data);
      restoredCount += 1;
    } else if (!entry.existed) {
      if (fs.existsSync(entry.absPath)) {
        unlinkSafe(entry.absPath);
        removedCount += 1;
      }
    }
  }

  return { restoredCount, removedCount, snapshotId };
}

/**
 * Delete a single rollback snapshot to reclaim disk space.
 * @param {string} backupsDir
 * @param {string} snapshotId
 */
export function deleteRollbackSnapshot(backupsDir, snapshotId) {
  const snapDir = resolveInside(backupsDir, snapshotId);
  if (fs.existsSync(snapDir)) {
    fs.rmSync(snapDir, { recursive: true, force: true });
    return true;
  }
  return false;
}

/**
 * Clear all rollback snapshots to immediately free local disk space.
 * @param {string} backupsDir
 */
export function clearAllRollbackSnapshots(backupsDir) {
  if (!fs.existsSync(backupsDir)) return 0;
  const list = listRollbackSnapshots(backupsDir);
  fs.rmSync(backupsDir, { recursive: true, force: true });
  pruneEmptyDirs(path.dirname(backupsDir));
  return list.length;
}
