import fs from 'node:fs';
import path from 'node:path';
import { walkFilesRelative } from '../core/atomic-fs.mjs';
import { resolveInside } from '../core/paths.mjs';
import { checkPathBlocked, isBlockedDirName } from '../core/secret-guard.mjs';
import {
  applyBufferToLocalPath,
  collectDiskFile,
  mergeJsonKeyLevel,
  standardDeleteFile,
  stripModulePrefix,
} from './shared.mjs';

const MODULE_ID = 'skills';

function resolveLocalPath(logicalPath, ctx) {
  const rel = stripModulePrefix(logicalPath, MODULE_ID);
  if (!rel) return null;

  if (rel === 'skills.json') {
    return path.join(ctx.paths.configDir, 'skills.json');
  }
  if (rel.startsWith('config/')) {
    const sub = rel.slice('config/'.length);
    if (!sub || checkPathBlocked(sub).blocked) return null;
    try {
      return resolveInside(ctx.paths.skillsDir, sub);
    } catch {
      return null;
    }
  }
  if (rel.startsWith('agents/')) {
    const sub = rel.slice('agents/'.length);
    if (!sub || checkPathBlocked(sub).blocked) return null;
    try {
      return resolveInside(ctx.paths.agentsSkillsDir, sub);
    } catch {
      return null;
    }
  }
  return null;
}

export const skillsModule = {
  id: MODULE_ID,
  name: 'Skills & Prompts',
  description: 'Synchronizes config/skills/, config/skills.json, and .agents/skills/ with path normalization.',
  defaultEnabled: false,
  category: 'ecosystem',

  async collect(ctx) {
    const files = [];
    const skipped = [];
    const redactionAudit = [];

    const skillsJsonAbs = path.join(ctx.paths.configDir, 'skills.json');
    if (fs.existsSync(skillsJsonAbs)) {
      collectDiskFile({
        absPath: skillsJsonAbs,
        logicalPath: `${MODULE_ID}/skills.json`,
        moduleId: MODULE_ID,
        ctx,
        files,
        skipped,
        redactionAudit,
        strictJson: true,
      });
    }

    const roots = [
      { dir: ctx.paths.skillsDir, prefix: 'config' },
      { dir: ctx.paths.agentsSkillsDir, prefix: 'agents' },
    ];

    for (const { dir, prefix } of roots) {
      if (!fs.existsSync(dir)) continue;
      const relFiles = walkFilesRelative(dir, {
        shouldSkipDir: (_relDir, name) => isBlockedDirName(name),
      });
      for (const relFile of relFiles) {
        const logicalPath = `${MODULE_ID}/${prefix}/${relFile}`;
        const absPath = path.join(dir, ...relFile.split('/'));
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

export default skillsModule;
