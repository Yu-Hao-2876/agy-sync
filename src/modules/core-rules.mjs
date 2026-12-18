import path from 'node:path';
import {
  applyBufferToLocalPath,
  collectDiskFile,
  mergeJsonKeyLevel,
  standardDeleteFile,
  stripModulePrefix,
} from './shared.mjs';

const MODULE_ID = 'core-rules';

function resolveLocalPath(logicalPath, ctx) {
  const rel = stripModulePrefix(logicalPath, MODULE_ID);
  if (rel === 'GEMINI.md') {
    return path.join(ctx.paths.geminiDir, 'GEMINI.md');
  }
  if (rel === 'settings.json') {
    return path.join(ctx.paths.geminiDir, 'settings.json');
  }
  return null;
}

export const coreRulesModule = {
  id: MODULE_ID,
  name: 'Core Rules & Gemini Settings',
  description: 'Synchronizes ~/.gemini/GEMINI.md and ~/.gemini/settings.json with secret redaction and path normalization.',
  defaultEnabled: true,
  category: 'config',

  async collect(ctx) {
    const files = [];
    const skipped = [];
    const redactionAudit = [];

    collectDiskFile({
      absPath: path.join(ctx.paths.geminiDir, 'GEMINI.md'),
      logicalPath: `${MODULE_ID}/GEMINI.md`,
      moduleId: MODULE_ID,
      ctx,
      files,
      skipped,
      redactionAudit,
    });

    collectDiskFile({
      absPath: path.join(ctx.paths.geminiDir, 'settings.json'),
      logicalPath: `${MODULE_ID}/settings.json`,
      moduleId: MODULE_ID,
      ctx,
      files,
      skipped,
      redactionAudit,
      strictJson: true,
    });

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
    if (logicalPath === `${MODULE_ID}/settings.json`) {
      return mergeJsonKeyLevel(base, local, remote);
    }
    return { status: 'conflict', reason: 'no-auto-merge-strategy' };
  },
};

export default coreRulesModule;
