import fs from 'node:fs';
import path from 'node:path';
import { readJsonSafe, walkFilesRelative } from '../core/atomic-fs.mjs';
import { resolveInside } from '../core/paths.mjs';
import { checkPathBlocked, isBlockedDirName } from '../core/secret-guard.mjs';
import {
  applyBufferToLocalPath,
  collectDiskFile,
  isPlainObject,
  mergeJsonKeyLevel,
  standardDeleteFile,
  stripModulePrefix,
} from './shared.mjs';

const MODULE_ID = 'local-plugins';

function resolveLocalPath(logicalPath, ctx) {
  const rel = stripModulePrefix(logicalPath, MODULE_ID);
  if (!rel) return null;
  const slashIdx = rel.indexOf('/');
  if (slashIdx <= 0) return null;

  const pluginName = rel.slice(0, slashIdx);
  const innerRel = rel.slice(slashIdx + 1);
  if (!pluginName || !innerRel) return null;
  if (pluginName === 'agy-sync' || isBlockedDirName(pluginName)) return null;
  if (checkPathBlocked(innerRel).blocked) return null;

  try {
    return resolveInside(path.join(ctx.paths.pluginsDir, pluginName), innerRel);
  } catch {
    return null;
  }
}

export const localPluginsModule = {
  id: MODULE_ID,
  name: 'Local Custom Plugins',
  description:
    'Synchronizes clean source code of locally authored plugins (excludes agy-market, official plugins, agy-sync, dependencies, caches, and secrets).',
  defaultEnabled: false,
  category: 'ecosystem',

  async collect(ctx) {
    const files = [];
    const skipped = [];
    const redactionAudit = [];

    if (!fs.existsSync(ctx.paths.pluginsDir)) {
      return { files, skipped, redactionAudit };
    }

    const hostConfig = readJsonSafe(path.join(ctx.paths.configDir, 'config.json'), {});
    const configPlugins = isPlainObject(hostConfig?.plugins) ? hostConfig.plugins : {};

    let entries = [];
    try {
      entries = fs.readdirSync(ctx.paths.pluginsDir, { withFileTypes: true });
    } catch {
      return { files, skipped, redactionAudit };
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
      const pluginName = entry.name;
      if (pluginName === 'agy-sync' || isBlockedDirName(pluginName)) continue;

      const pluginDir = path.join(ctx.paths.pluginsDir, pluginName);
      if (fs.existsSync(path.join(pluginDir, '.agy-market-receipt.json'))) continue;

      const cfgEntry = configPlugins[pluginName];
      if (isPlainObject(cfgEntry) && cfgEntry.installedFrom) continue;

      const relFiles = walkFilesRelative(pluginDir, {
        shouldSkipDir: (_relDir, name) => isBlockedDirName(name),
      });

      for (const relFile of relFiles) {
        const logicalPath = `${MODULE_ID}/${pluginName}/${relFile}`;
        const blockCheck = checkPathBlocked(relFile);
        if (blockCheck.blocked) {
          skipped.push({ logicalPath, reason: blockCheck.reason || 'blocked' });
          continue;
        }
        const absPath = path.join(pluginDir, ...relFile.split('/'));
        collectDiskFile({
          absPath,
          logicalPath,
          moduleId: MODULE_ID,
          ctx,
          files,
          skipped,
          redactionAudit,
        });
      }
    }

    return { files, skipped, redactionAudit };
  },

  resolveLocalPath,

  async applyFile(logicalPath, content, ctx) {
    const absPath = resolveLocalPath(logicalPath, ctx);
    return applyBufferToLocalPath({ absPath, logicalPath, content, ctx });
  },

  async deleteFile(logicalPath, ctx) {
    return standardDeleteFile(this, logicalPath, ctx);
  },

  async mergeFile({ logicalPath, base, local, remote }) {
    if (logicalPath.toLowerCase().endsWith('.json')) {
      return mergeJsonKeyLevel(base, local, remote);
    }
    return { status: 'conflict', reason: 'no-auto-merge-strategy' };
  },
};

export default localPluginsModule;
