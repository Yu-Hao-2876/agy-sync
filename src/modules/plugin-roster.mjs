import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteJson, readJsonSafe, sha256Buffer } from '../core/atomic-fs.mjs';
import { isBlockedDirName } from '../core/secret-guard.mjs';
import { isPlainObject } from './shared.mjs';

const MODULE_ID = 'plugin-roster';
const LOGICAL_PATH = `${MODULE_ID}/roster.json`;

function resolveLocalPath(logicalPath, ctx) {
  if (logicalPath === LOGICAL_PATH) {
    return path.join(ctx.paths.dataDir, 'last-remote-roster.json');
  }
  return null;
}

function extractReceiptMeta(receipt) {
  return {
    id: receipt.id ? String(receipt.id) : null,
    repositoryUrl: receipt.repositoryUrl ? String(receipt.repositoryUrl) : null,
    gitTag: receipt.gitTag ? String(receipt.gitTag) : null,
    commitSha: receipt.commitSha ? String(receipt.commitSha) : null,
    installedVersion: receipt.installedVersion ? String(receipt.installedVersion) : null,
    track: receipt.track ? String(receipt.track) : null,
  };
}

function normalizeRosterPlugins(roster) {
  if (!roster) return [];
  if (Array.isArray(roster)) return roster;
  if (Array.isArray(roster.plugins)) return roster.plugins;
  const collected = [];
  for (const sourceKey of ['agy-market', 'official', 'local']) {
    if (Array.isArray(roster[sourceKey])) {
      for (const item of roster[sourceKey]) {
        collected.push({ source: sourceKey, ...item });
      }
    }
  }
  return collected;
}

function getEffectiveVersion(item) {
  return (
    item?.version ||
    item?.receipt?.installedVersion ||
    item?.receipt?.gitTag ||
    item?.installedFrom?.version ||
    null
  );
}

/**
 * Compare local and remote plugin rosters without touching host configuration.
 *
 * @param {any} localRoster
 * @param {any} remoteRoster
 */
export function comparePluginRoster(localRoster, remoteRoster) {
  const localList = normalizeRosterPlugins(localRoster);
  const remoteList = normalizeRosterPlugins(remoteRoster);

  const localMap = new Map();
  for (const item of localList) {
    if (item?.name) localMap.set(String(item.name), item);
  }

  const remoteMap = new Map();
  for (const item of remoteList) {
    if (item?.name) remoteMap.set(String(item.name), item);
  }

  const missingLocally = [];
  const versionMismatch = [];
  const onlyLocal = [];
  const aligned = [];

  for (const remoteItem of remoteList) {
    const name = String(remoteItem?.name || '');
    if (!name) continue;
    const localItem = localMap.get(name);
    if (!localItem) {
      missingLocally.push(remoteItem);
      continue;
    }

    const localVersion = getEffectiveVersion(localItem);
    const remoteVersion = getEffectiveVersion(remoteItem);
    const localSha = localItem?.receipt?.commitSha || null;
    const remoteSha = remoteItem?.receipt?.commitSha || null;
    const shaDiff = Boolean(localSha && remoteSha && localSha !== remoteSha);
    const sourceDiff = Boolean(localItem.source && remoteItem.source && localItem.source !== remoteItem.source);

    if (localVersion !== remoteVersion || shaDiff || sourceDiff) {
      versionMismatch.push({
        name,
        source: remoteItem.source || localItem.source || 'unknown',
        localSource: localItem.source || null,
        remoteSource: remoteItem.source || null,
        localVersion,
        remoteVersion,
        localCommitSha: localSha,
        remoteCommitSha: remoteSha,
        local: localItem,
        remote: remoteItem,
      });
    } else {
      aligned.push({
        name,
        source: localItem.source || remoteItem.source || 'unknown',
        version: localVersion,
      });
    }
  }

  for (const localItem of localList) {
    const name = String(localItem?.name || '');
    if (!name || remoteMap.has(name)) continue;
    onlyLocal.push(localItem);
  }

  return { missingLocally, versionMismatch, onlyLocal, aligned };
}

export const pluginRosterModule = {
  id: MODULE_ID,
  name: 'Plugin Ecosystem Roster',
  description:
    'Read-only inventory of agy-market, official marketplace, and local plugins for cross-device diffing.',
  defaultEnabled: true,
  category: 'ecosystem',

  async collect(ctx) {
    const files = [];
    const skipped = [];
    const redactionAudit = [];

    const configPath = path.join(ctx.paths.configDir, 'config.json');
    const hostConfig = readJsonSafe(configPath, {});
    const configPlugins = isPlainObject(hostConfig?.plugins) ? hostConfig.plugins : {};

    const dirNames = new Set();
    if (fs.existsSync(ctx.paths.pluginsDir)) {
      let entries = [];
      try {
        entries = fs.readdirSync(ctx.paths.pluginsDir, { withFileTypes: true });
      } catch {
        entries = [];
      }
      for (const entry of entries) {
        if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
        if (isBlockedDirName(entry.name)) continue;
        dirNames.add(entry.name);
      }
    }

    for (const [name, meta] of Object.entries(configPlugins)) {
      if (isPlainObject(meta) && meta.installedFrom) {
        dirNames.add(name);
      }
    }

    const sortedNames = [...dirNames].sort((a, b) => a.localeCompare(b));
    const plugins = [];
    const counts = { 'agy-market': 0, official: 0, local: 0 };

    for (const name of sortedNames) {
      const pluginDir = path.join(ctx.paths.pluginsDir, name);
      const receiptPath = path.join(pluginDir, '.agy-market-receipt.json');
      const pluginJsonPath = path.join(pluginDir, 'plugin.json');
      const receipt = fs.existsSync(receiptPath) ? readJsonSafe(receiptPath, null) : null;
      const pluginJson = fs.existsSync(pluginJsonPath) ? readJsonSafe(pluginJsonPath, null) : null;
      const configEntry = isPlainObject(configPlugins[name]) ? configPlugins[name] : null;

      if (isPlainObject(receipt)) {
        const meta = extractReceiptMeta(receipt);
        plugins.push({
          name,
          source: 'agy-market',
          version: meta.installedVersion || meta.gitTag || pluginJson?.version || null,
          receipt: meta,
        });
        counts['agy-market'] += 1;
      } else if (configEntry && isPlainObject(configEntry.installedFrom)) {
        const installedFrom = {
          id: configEntry.installedFrom.id || null,
          marketplace: configEntry.installedFrom.marketplace || null,
          version: configEntry.installedFrom.version || null,
        };
        plugins.push({
          name,
          source: 'official',
          version: installedFrom.version || pluginJson?.version || null,
          installedFrom,
        });
        counts.official += 1;
      } else {
        plugins.push({
          name,
          source: 'local',
          version: pluginJson?.version || null,
        });
        counts.local += 1;
      }
    }

    const rosterDoc = {
      schemaVersion: 1,
      counts,
      plugins,
    };

    const content = Buffer.from(`${JSON.stringify(rosterDoc, null, 2)}\n`, 'utf8');
    files.push({
      logicalPath: LOGICAL_PATH,
      moduleId: MODULE_ID,
      content,
      hash: sha256Buffer(content),
      size: content.length,
      kind: 'json',
    });

    return { files, skipped, redactionAudit };
  },

  resolveLocalPath,

  async applyFile(logicalPath, content, ctx) {
    const absPath = resolveLocalPath(logicalPath, ctx);
    if (!absPath) {
      return { written: false, absPath: null, summary: `Invalid logical path: ${logicalPath}` };
    }
    let parsed;
    try {
      parsed = JSON.parse(content.toString('utf8'));
    } catch {
      return { written: false, absPath: null, summary: 'Invalid roster JSON' };
    }
    atomicWriteJson(absPath, parsed);
    return {
      written: true,
      absPath,
      summary: 'Saved remote plugin roster snapshot without modifying host config.json',
    };
  },

  async mergeFile({ logicalPath, local, remote }) {
    if (logicalPath !== LOGICAL_PATH) {
      return { status: 'conflict', reason: 'unsupported-path' };
    }
    try {
      const localDoc = JSON.parse(local.toString('utf8'));
      const remoteDoc = JSON.parse(remote.toString('utf8'));
      const byName = new Map();
      for (const item of normalizeRosterPlugins(remoteDoc)) {
        if (item?.name) byName.set(String(item.name), item);
      }
      for (const item of normalizeRosterPlugins(localDoc)) {
        if (!item?.name) continue;
        const key = String(item.name);
        const existing = byName.get(key);
        if (!existing) {
          byName.set(key, item);
        } else if (existing.source === 'local' && item.source !== 'local') {
          byName.set(key, item);
        } else if (!getEffectiveVersion(existing) && getEffectiveVersion(item)) {
          byName.set(key, item);
        }
      }
      const plugins = [...byName.values()].sort((a, b) => String(a.name).localeCompare(String(b.name)));
      const counts = { 'agy-market': 0, official: 0, local: 0 };
      for (const p of plugins) {
        if (p.source === 'agy-market') counts['agy-market'] += 1;
        else if (p.source === 'official') counts.official += 1;
        else counts.local += 1;
      }
      const mergedDoc = { schemaVersion: 1, counts, plugins };
      return {
        status: 'merged',
        content: Buffer.from(`${JSON.stringify(mergedDoc, null, 2)}\n`, 'utf8'),
        strategy: 'plugin-roster-union-merge',
      };
    } catch {
      return {
        status: 'merged',
        content: remote,
        strategy: 'remote-roster-snapshot',
      };
    }
  },
};

export default pluginRosterModule;
