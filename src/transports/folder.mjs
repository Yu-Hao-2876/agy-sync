import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  atomicWriteFile,
  atomicWriteJson,
  pruneEmptyDirs,
  readJsonSafe,
  unlinkSafe,
} from '../core/atomic-fs.mjs';
import { normalizeRelPath, resolveInside } from '../core/paths.mjs';
import { validateManifest } from './base.mjs';

function isExistingDir(dirPath) {
  try {
    return Boolean(dirPath) && fs.existsSync(dirPath) && fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function inferCloudProvider(folderName) {
  const lower = folderName.toLowerCase();
  if (lower.includes('onedrive')) return { provider: 'onedrive', label: `OneDrive (${folderName})` };
  if (lower.includes('googledrive') || lower.includes('google drive')) {
    return { provider: 'google-drive', label: `Google Drive (${folderName})` };
  }
  if (lower.includes('dropbox')) return { provider: 'dropbox', label: `Dropbox (${folderName})` };
  if (lower.includes('icloud')) return { provider: 'icloud', label: `iCloud Drive (${folderName})` };
  if (lower.includes('nutstore') || folderName.includes('坚果云')) {
    return { provider: 'nutstore', label: `坚果云 (${folderName})` };
  }
  if (lower.includes('syncthing')) return { provider: 'syncthing', label: `Syncthing (${folderName})` };
  return { provider: 'cloud-storage', label: folderName };
}

/**
 * Detect existing cloud-drive sync root directories on the local machine.
 *
 * @param {{ homeDir?: string, env?: Record<string, string | undefined>, platform?: string }} [opts]
 * @returns {Array<{ provider: string, label: string, path: string }>}
 */
export function detectCloudFolders(opts = {}) {
  const platform = opts.platform || process.platform;
  const env = opts.env || process.env;
  const homeDir = path.resolve(opts.homeDir || env.HOME || env.USERPROFILE || os.homedir());

  /** @type {Array<{ provider: string, label: string, path: string }>} */
  const candidates = [];

  if (platform === 'win32') {
    if (env.OneDrive) candidates.push({ provider: 'onedrive', label: 'OneDrive', path: env.OneDrive });
    if (env.OneDriveCommercial) {
      candidates.push({ provider: 'onedrive', label: 'OneDrive Commercial', path: env.OneDriveCommercial });
    }
    if (env.OneDriveConsumer) {
      candidates.push({ provider: 'onedrive', label: 'OneDrive Personal', path: env.OneDriveConsumer });
    }

    const winHomeCandidates = [
      { rel: 'OneDrive', provider: 'onedrive', label: 'OneDrive' },
      { rel: 'Nutstore Files', provider: 'nutstore', label: '坚果云 (Nutstore Files)' },
      { rel: '坚果云', provider: 'nutstore', label: '坚果云' },
      { rel: '我的坚果云', provider: 'nutstore', label: '我的坚果云' },
      { rel: 'Dropbox', provider: 'dropbox', label: 'Dropbox' },
      { rel: 'iCloudDrive', provider: 'icloud', label: 'iCloud Drive' },
      { rel: 'Google Drive', provider: 'google-drive', label: 'Google Drive' },
      { rel: 'BaiduSyncdisk', provider: 'baidupan', label: '百度网盘同步空间 (BaiduSyncdisk)' },
      { rel: '百度网盘同步空间', provider: 'baidupan', label: '百度网盘同步空间' },
      { rel: 'Syncthing', provider: 'syncthing', label: 'Syncthing' },
    ];
    for (const item of winHomeCandidates) {
      candidates.push({
        provider: item.provider,
        label: item.label,
        path: path.join(homeDir, item.rel),
      });
    }
  } else {
    const cloudStorageDir = path.join(homeDir, 'Library', 'CloudStorage');
    if (isExistingDir(cloudStorageDir)) {
      try {
        const entries = fs.readdirSync(cloudStorageDir, { withFileTypes: true });
        entries.sort((a, b) => a.name.localeCompare(b.name));
        for (const entry of entries) {
          if (entry.isDirectory() && !entry.isSymbolicLink()) {
            const meta = inferCloudProvider(entry.name);
            candidates.push({
              provider: meta.provider,
              label: meta.label,
              path: path.join(cloudStorageDir, entry.name),
            });
          }
        }
      } catch {
        // Ignore unreadable CloudStorage directory
      }
    }

    const unixHomeCandidates = [
      { rel: 'OneDrive', provider: 'onedrive', label: 'OneDrive' },
      { rel: 'Dropbox', provider: 'dropbox', label: 'Dropbox' },
      { rel: 'Nutstore Files', provider: 'nutstore', label: '坚果云 (Nutstore Files)' },
      { rel: 'Syncthing', provider: 'syncthing', label: 'Syncthing' },
    ];
    for (const item of unixHomeCandidates) {
      candidates.push({
        provider: item.provider,
        label: item.label,
        path: path.join(homeDir, item.rel),
      });
    }
  }

  const seen = new Set();
  const detected = [];
  for (const item of candidates) {
    if (!item.path) continue;
    const resolved = path.resolve(item.path);
    const dedupKey = platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (seen.has(dedupKey)) continue;
    if (!isExistingDir(resolved)) continue;
    seen.add(dedupKey);
    detected.push({
      provider: item.provider,
      label: item.label,
      path: resolved,
    });
  }

  return detected;
}

/**
 * Create a local/cloud-synced folder transport adapter.
 *
 * @param {{ config?: { dirPath?: string, slotName?: string } }} profile
 * @returns {import('./base.mjs').TransportAdapter}
 */
export function createFolderTransport(profile) {
  const dirPath = String(profile?.config?.dirPath || '').trim();
  const slotName = String(profile?.config?.slotName || 'agy-sync-vault').trim() || 'agy-sync-vault';

  function getRoots() {
    if (!dirPath) {
      throw new Error('Folder transport requires a non-empty config.dirPath');
    }
    const baseDir = path.resolve(dirPath);
    const safeSlot = normalizeRelPath(slotName);
    const slotRoot = path.join(baseDir, ...safeSlot.split('/'));
    return {
      baseDir,
      slotRoot,
      manifestPath: path.join(slotRoot, 'manifest.json'),
      payloadRoot: path.join(slotRoot, 'payload'),
    };
  }

  return {
    type: 'folder',

    async testConnection() {
      const started = Date.now();
      try {
        if (!dirPath) {
          return {
            ok: false,
            message: 'Sync directory path is not configured',
            latencyMs: Date.now() - started,
          };
        }
        const { baseDir, manifestPath } = getRoots();
        if (!fs.existsSync(baseDir)) {
          return {
            ok: false,
            message: `Sync directory does not exist: ${baseDir}`,
            latencyMs: Date.now() - started,
          };
        }
        if (!fs.statSync(baseDir).isDirectory()) {
          return {
            ok: false,
            message: `Configured path is not a directory: ${baseDir}`,
            latencyMs: Date.now() - started,
          };
        }
        fs.accessSync(baseDir, fs.constants.R_OK | fs.constants.W_OK);

        const manifest = validateManifest(readJsonSafe(manifestPath, null));
        const hasManifest = Boolean(manifest);
        const remoteFileCount = manifest ? Object.keys(manifest.files).length : 0;

        return {
          ok: true,
          message: hasManifest
            ? `Folder accessible (${remoteFileCount} synced files in manifest)`
            : 'Folder accessible (empty sync slot, ready for initial sync)',
          latencyMs: Date.now() - started,
          hasManifest,
          remoteFileCount,
        };
      } catch (err) {
        return {
          ok: false,
          message: err instanceof Error ? err.message : String(err),
          latencyMs: Date.now() - started,
        };
      }
    },

    async readManifest() {
      const { manifestPath } = getRoots();
      return validateManifest(readJsonSafe(manifestPath, null));
    },

    async readPayloadFile(logicalPath) {
      const { payloadRoot } = getRoots();
      const absPath = resolveInside(payloadRoot, logicalPath);
      if (!fs.existsSync(absPath)) return null;
      return fs.readFileSync(absPath);
    },

    async writePayloadFile(logicalPath, content) {
      const { payloadRoot } = getRoots();
      const absPath = resolveInside(payloadRoot, logicalPath);
      const buf = Buffer.isBuffer(content) ? content : Buffer.from(String(content ?? ''), 'utf8');
      atomicWriteFile(absPath, buf);
    },

    async deletePayloadFile(logicalPath) {
      const { payloadRoot } = getRoots();
      const absPath = resolveInside(payloadRoot, logicalPath);
      unlinkSafe(absPath);
      pruneEmptyDirs(payloadRoot);
    },

    async writeManifest(manifest) {
      const { manifestPath } = getRoots();
      atomicWriteJson(manifestPath, manifest);
    },
  };
}
