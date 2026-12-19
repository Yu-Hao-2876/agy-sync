import path from 'node:path';
import {
  applyBufferToLocalPath,
  collectDiskFile,
  isPlainObject,
  mergeJsonKeyLevel,
  standardDeleteFile,
} from './shared.mjs';

const MODULE_ID = 'plugin-configs';
const AGY_MARKET_PREFS_LOGICAL = `${MODULE_ID}/agy-market/prefs.json`;

/**
 * Core cross-device functional/knowledge plugin settings only.
 * Purely local UI/appearance/layout state (wallpaper prism themes & presets,
 * sidebar/window coordinates, neko-cockpit pat counts, local archive-manager UI meta)
 * is intentionally excluded to save sync storage and eliminate noisy dirty alerts.
 */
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
      logicalPath: `${MODULE_ID}/agy-screen-companion/cli_session_settings.json`,
      absPath: path.join(ctx.paths.pluginDataDir, 'agy-screen-companion', 'cli_session_settings.json'),
    },
    {
      logicalPath: AGY_MARKET_PREFS_LOGICAL,
      absPath: path.join(ctx.paths.sidecarDataDir, 'agy-market', 'market_pane', 'data', 'prefs.json'),
      sanitizeOpts: { extraBlockedKeys: ['githubToken'] },
    },
  ];
}

function resolveLocalPath(logicalPath, ctx) {
  const staticEntry = getStaticFileEntries(ctx).find((item) => item.logicalPath === logicalPath);
  return staticEntry ? staticEntry.absPath : null;
}

export const pluginConfigsModule = {
  id: MODULE_ID,
  name: 'Plugin Configurations (Core)',
  description:
    'Synchronizes core functional & knowledge configs (agy-memewiki, gemini-empire, agy-screen-companion session, agy-market prefs); excludes local UI appearance, wallpaper themes, window positions, and widget counters.',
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

    return { files, skipped, redactionAudit };
  },

  resolveLocalPath,

  async applyFile(logicalPath, content, ctx) {
    const absPath = resolveLocalPath(logicalPath, ctx);
    if (!absPath) {
      return { written: false, absPath: null, summary: `Ignored excluded/unknown plugin config: ${logicalPath}` };
    }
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
