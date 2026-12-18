import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteFile } from '../core/atomic-fs.mjs';
import { collectDiskFile, standardDeleteFile } from './shared.mjs';

const MODULE_ID = 'memewiki-db';
const LOGICAL_PATH = `${MODULE_ID}/memes.db`;

function resolveLocalPath(logicalPath, ctx) {
  if (logicalPath === LOGICAL_PATH) {
    return path.join(ctx.paths.memewikiDataDir, 'memes.db');
  }
  return null;
}

export const memewikiDbModule = {
  id: MODULE_ID,
  name: 'MemeWiki Database',
  description: 'Optional binary sync for agy-memewiki memes.db.',
  defaultEnabled: false,
  category: 'memory',

  async collect(ctx) {
    const files = [];
    const skipped = [];
    const redactionAudit = [];

    const dbPath = resolveLocalPath(LOGICAL_PATH, ctx);
    if (dbPath && fs.existsSync(dbPath)) {
      collectDiskFile({
        absPath: dbPath,
        logicalPath: LOGICAL_PATH,
        moduleId: MODULE_ID,
        ctx,
        files,
        skipped,
        redactionAudit,
        forceBinary: true,
      });
    }

    return { files, skipped, redactionAudit };
  },

  resolveLocalPath,

  async applyFile(logicalPath, content, ctx) {
    const absPath = resolveLocalPath(logicalPath, ctx);
    if (!absPath) {
      return { written: false, absPath: null, summary: `Invalid logical path: ${logicalPath}` };
    }
    atomicWriteFile(absPath, content);
    return { written: true, absPath };
  },

  async deleteFile(logicalPath, ctx) {
    return standardDeleteFile(this, logicalPath, ctx);
  },
};

export default memewikiDbModule;
