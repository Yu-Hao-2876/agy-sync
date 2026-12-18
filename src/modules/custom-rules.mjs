import fs from 'node:fs';
import path from 'node:path';
import { walkFilesRelative } from '../core/atomic-fs.mjs';
import { normalizeRelPath, resolveInside } from '../core/paths.mjs';
import { checkPathBlocked, isBlockedDirName } from '../core/secret-guard.mjs';
import {
  applyBufferToLocalPath,
  collectDiskFile,
  isPlainObject,
  mergeJsonKeyLevel,
  standardDeleteFile,
  stripModulePrefix,
} from './shared.mjs';

const MODULE_ID = 'custom-rules';
const VALID_RULE_ID_RE = /^[a-zA-Z0-9._-]+$/;

function resolveBaseDir(base, ctx) {
  switch (base) {
    case 'gemini':
      return ctx.paths.geminiDir;
    case 'config':
      return ctx.paths.configDir;
    case 'antigravity':
      return ctx.paths.antigravityDir;
    case 'agents':
      return ctx.paths.agentsDir;
    default:
      return null;
  }
}

function isProtectedHostPath(absPath, ctx) {
  const resolved = path.resolve(absPath);
  const hostConfig = path.resolve(ctx.paths.configDir, 'config.json');
  if (resolved === hostConfig) return true;
  const syncDataDir = path.resolve(ctx.paths.dataDir);
  const relToData = path.relative(syncDataDir, resolved);
  if (relToData === '' || (!relToData.startsWith('..') && !path.isAbsolute(relToData))) {
    return true;
  }
  return false;
}

function validateRule(rawRule, ctx) {
  if (!isPlainObject(rawRule)) {
    return { valid: false, reason: 'invalid-rule' };
  }
  const id = String(rawRule.id || '').trim();
  if (!id || !VALID_RULE_ID_RE.test(id) || id === '.' || id === '..') {
    return { valid: false, reason: 'invalid-rule-id' };
  }
  const baseDir = resolveBaseDir(rawRule.base, ctx);
  if (!baseDir) {
    return { valid: false, reason: 'invalid-base' };
  }
  const mode = rawRule.mode === 'dir' ? 'dir' : rawRule.mode === 'file' ? 'file' : null;
  if (!mode) {
    return { valid: false, reason: 'invalid-mode' };
  }

  let safeRelPath;
  let targetAbs;
  try {
    safeRelPath = normalizeRelPath(rawRule.relPath);
    targetAbs = resolveInside(baseDir, safeRelPath);
  } catch {
    return { valid: false, reason: 'unsafe-rel-path' };
  }

  const blockCheck = checkPathBlocked(safeRelPath);
  if (blockCheck.blocked) {
    return { valid: false, reason: blockCheck.reason || 'blocked', safeRelPath, id };
  }
  if (isProtectedHostPath(targetAbs, ctx)) {
    return { valid: false, reason: 'protected-host-file', safeRelPath, id };
  }

  return {
    valid: true,
    id,
    base: rawRule.base,
    baseDir,
    relPath: safeRelPath,
    mode,
    targetAbs,
  };
}

function resolveLocalPath(logicalPath, ctx) {
  const rel = stripModulePrefix(logicalPath, MODULE_ID);
  if (!rel) return null;
  const slashIdx = rel.indexOf('/');
  if (slashIdx <= 0) return null;

  const ruleId = rel.slice(0, slashIdx);
  const subRel = rel.slice(slashIdx + 1);
  if (!ruleId || !subRel) return null;

  const rules = Array.isArray(ctx.settings?.customRules) ? ctx.settings.customRules : [];
  const rawRule = rules.find((r) => String(r?.id || '').trim() === ruleId);
  if (!rawRule) return null;

  const v = validateRule(rawRule, ctx);
  if (!v.valid) return null;

  if (v.mode === 'file') {
    const expectedName = path.posix.basename(v.relPath);
    if (subRel !== expectedName && subRel !== v.relPath) return null;
    return v.targetAbs;
  }

  if (checkPathBlocked(subRel).blocked || checkPathBlocked(`${v.relPath}/${subRel}`).blocked) {
    return null;
  }
  try {
    const target = resolveInside(v.targetAbs, subRel);
    if (isProtectedHostPath(target, ctx)) return null;
    return target;
  } catch {
    return null;
  }
}

export const customRulesModule = {
  id: MODULE_ID,
  name: 'Custom Sync Rules',
  description: 'User-defined file and directory sync rules gated by path traversal, blocklist, and secret sanitization.',
  defaultEnabled: false,
  category: 'custom',

  async collect(ctx) {
    const files = [];
    const skipped = [];
    const redactionAudit = [];

    const rules = Array.isArray(ctx.settings?.customRules) ? ctx.settings.customRules : [];
    for (const rawRule of rules) {
      const v = validateRule(rawRule, ctx);
      if (!v.valid) {
        const labelId = String(rawRule?.id || 'unknown').trim() || 'unknown';
        const labelRel = String(rawRule?.relPath || '').replace(/\\/g, '/');
        skipped.push({
          logicalPath: labelRel ? `${MODULE_ID}/${labelId}/${labelRel}` : `${MODULE_ID}/${labelId}`,
          reason: v.reason,
        });
        continue;
      }

      if (!fs.existsSync(v.targetAbs)) continue;

      if (v.mode === 'file') {
        const logicalPath = `${MODULE_ID}/${v.id}/${path.posix.basename(v.relPath)}`;
        collectDiskFile({
          absPath: v.targetAbs,
          logicalPath,
          moduleId: MODULE_ID,
          ctx,
          files,
          skipped,
          redactionAudit,
        });
      } else {
        const relFiles = walkFilesRelative(v.targetAbs, {
          shouldSkipDir: (_relDir, name) => isBlockedDirName(name),
        });
        for (const subRel of relFiles) {
          const logicalPath = `${MODULE_ID}/${v.id}/${subRel}`;
          const combinedBlock = checkPathBlocked(`${v.relPath}/${subRel}`);
          if (combinedBlock.blocked) {
            skipped.push({ logicalPath, reason: combinedBlock.reason || 'blocked' });
            continue;
          }
          const absPath = path.join(v.targetAbs, ...subRel.split('/'));
          if (isProtectedHostPath(absPath, ctx)) {
            skipped.push({ logicalPath, reason: 'protected-host-file' });
            continue;
          }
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

export default customRulesModule;
