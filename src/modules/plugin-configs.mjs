import fs from 'node:fs';
import path from 'node:path';
import { walkFilesRelative } from '../core/atomic-fs.mjs';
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

const MODULE_ID = 'plugin-configs';
const AGY_MARKET_PREFS_LOGICAL = `${MODULE_ID}/agy-market/prefs.json`;
const PRISM_PRESETS_PREFIX = 'agy-wallpaper-prism/presets/';

function getStaticFileEntries(ctx) {
  return [
    {
      logicalPath: `${MODULE_ID}/agy-memewiki/settings.json`,
      absPath: path.join(ctx.paths.memewikiDataDir, 'settings.json'),
    },
    {
      logicalPath: `${MODULE_ID}/agy-memewiki/custom_terms.json`,
      absPath: path.join(ctx.paths.memewikiDataDir, 'custom_terms.json'),
    },
    {
      logicalPath: `${MODULE_ID}/gemini-empire/config.json`,
      absPath: path.join(ctx.paths.pluginDataDir, 'gemini-empire', 'config.json'),
    },
    {
      logicalPath: `${MODULE_ID}/archive-manager/meta.json`,
      absPath: path.join(ctx.paths.sidecarDataDir, 'archive-manager', 'archive_manager', 'data', 'meta.json'),
    },
    {
      logicalPath: `${MODULE_ID}/archive-manager/preferences.json`,
      absPath: path.join(ctx.paths.sidecarDataDir, 'archive-manager', 'archive_manager', 'data', 'preferences.json'),
    },
    {
      logicalPath: `${MODULE_ID}/agy-wallpaper-prism/config.json`,
      absPath: path.join(ctx.paths.sidecarDataDir, 'agy-wallpaper-prism', 'prism_studio', 'data', 'config.json'),
    },
    {
      logicalPath: `${MODULE_ID}/agy-screen-companion/window_prefs.json`,
      absPath: path.join(ctx.paths.pluginDataDir, 'agy-screen-companion', 'window_prefs.json'),
    },
    {
      logicalPath: `${MODULE_ID}/agy-screen-companion/cli_session_settings.json`,
      absPath: path.join(ctx.paths.pluginDataDir, 'agy-screen-companion', 'cli_session_settings.json'),
    },
    {
      logicalPath: AGY_MARKET_PREFS_LOGICAL,
      absPath: path.join(ctx.paths.sidecarDataDir, 'agy-market', 'market_pane', 'data', 'prefs.json'),
      sanitizeOpts: { extraBlockedKeys: ['githubToken'] },
    },
    {
      logicalPath: `${MODULE_ID}/gemini-neko-cockpit/hud_prefs.json`,
      absPath: path.join(ctx.paths.pluginsDir, 'gemini-neko-cockpit', 'hud_prefs.json'),
    },
  ];
}

function getPrismPresetsDir(ctx) {
  return path.join(ctx.paths.sidecarDataDir, 'agy-wallpaper-prism', 'prism_studio', 'data', 'presets');
}

function resolveLocalPath(logicalPath, ctx) {
  const staticEntry = getStaticFileEntries(ctx).find((item) => item.logicalPath === logicalPath);
  if (staticEntry) {
    return staticEntry.absPath;
  }

  const rel = stripModulePrefix(logicalPath, MODULE_ID);
  if (rel && rel.startsWith(PRISM_PRESETS_PREFIX) && rel.toLowerCase().endsWith('.json')) {
    const presetRel = rel.slice(PRISM_PRESETS_PREFIX.length);
    if (!presetRel || checkPathBlocked(presetRel).blocked) return null;
    try {
      return resolveInside(getPrismPresetsDir(ctx), presetRel);
    } catch {
      return null;
    }
  }

  return null;
}

export const pluginConfigsModule = {
  id: MODULE_ID,
  name: 'Plugin Configurations',
  description:
    'Synchronizes lightweight JSON settings for agy-memewiki, gemini-empire, archive-manager, agy-wallpaper-prism, agy-screen-companion, agy-market, and gemini-neko-cockpit.',
  defaultEnabled: true,
  category: 'config',

  async collect(ctx) {
    const files = [];
    const skipped = [];
    const redactionAudit = [];

    for (const item of getStaticFileEntries(ctx)) {
      collectDiskFile({
        absPath: item.absPath,
        logicalPath: item.logicalPath,
        moduleId: MODULE_ID,
        ctx,
        files,
        skipped,
        redactionAudit,
        sanitizeOpts: item.sanitizeOpts || {},
        strictJson: true,
      });
    }

    const presetsDir = getPrismPresetsDir(ctx);
    if (fs.existsSync(presetsDir)) {
      const relFiles = walkFilesRelative(presetsDir, {
        shouldSkipDir: (_relDir, name) => isBlockedDirName(name),
      });
      for (const relFile of relFiles) {
        if (!relFile.toLowerCase().endsWith('.json')) continue;
        const logicalPath = `${MODULE_ID}/${PRISM_PRESETS_PREFIX}${relFile}`;
        const absPath = path.join(presetsDir, ...relFile.split('/'));
        collectDiskFile({
          absPath,
          logicalPath,
          moduleId: MODULE_ID,
          ctx,
          files,
          skipped,
          redactionAudit,
          strictJson: true,
        });
      }
    }

    return { files, skipped, redactionAudit };
  },

  resolveLocalPath,

  async applyFile(logicalPath, content, ctx) {
    const absPath = resolveLocalPath(logicalPath, ctx);
    if (logicalPath === AGY_MARKET_PREFS_LOGICAL) {
      return applyBufferToLocalPath({
        absPath,
        logicalPath,
        content,
        ctx,
        transformJson: (incoming, localExisting) => {
          const out = isPlainObject(incoming) ? { ...incoming } : {};
          if (isPlainObject(localExisting) && Object.hasOwn(localExisting, 'githubToken')) {
            out.githubToken = localExisting.githubToken;
          }
          return out;
        },
      });
    }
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

export default pluginConfigsModule;
