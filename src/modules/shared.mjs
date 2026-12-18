import fs from 'node:fs';
import path from 'node:path';
import {
  atomicWriteFile,
  atomicWriteJson,
  readJsonSafe,
  sha256Buffer,
  unlinkSafe,
} from '../core/atomic-fs.mjs';
import {
  expandHomePathsInJson,
  expandHomePathsInText,
  normalizeHomePathsInJson,
  normalizeHomePathsInText,
} from '../core/path-normalizer.mjs';
import { normalizeRelPath } from '../core/paths.mjs';
import {
  checkPathBlocked,
  isLikelyBinaryBuffer,
  sanitizeJsonSecrets,
  sanitizeTextSecrets,
} from '../core/secret-guard.mjs';

export function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function deepEqual(a, b) {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (typeof a === 'object') {
    if (Array.isArray(b)) return false;
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    if (keysA.length !== keysB.length) return false;
    for (const k of keysA) {
      if (!Object.hasOwn(b, k) || !deepEqual(a[k], b[k])) return false;
    }
    return true;
  }
  return false;
}

export function getHomeNormOpts(ctx) {
  return {
    homeDir: ctx.paths.homeDir,
    legacyHomeAliases: ctx.settings?.legacyHomeAliases || [],
  };
}

export function getHomeExpandOpts(ctx) {
  return {
    homeDir: ctx.paths.homeDir,
    style: 'posix',
  };
}

/**
 * Strip `<moduleId>/` prefix and validate the remainder as a safe POSIX relative path.
 * Returns null if invalid or outside the module namespace.
 *
 * @param {string} logicalPath
 * @param {string} moduleId
 * @returns {string | null}
 */
export function stripModulePrefix(logicalPath, moduleId) {
  try {
    const normalized = normalizeRelPath(logicalPath);
    const prefix = `${moduleId}/`;
    if (!normalized.startsWith(prefix)) return null;
    const rest = normalized.slice(prefix.length);
    return rest ? normalizeRelPath(rest) : null;
  } catch {
    return null;
  }
}

/**
 * Build a sanitized, path-normalized JSON SyncFileEntry and append audit records.
 */
export function buildJsonEntry({
  logicalPath,
  moduleId,
  rawObj,
  absPath,
  mtimeMs,
  ctx,
  sanitizeOpts = {},
  normalizePaths = true,
  redactionAudit = [],
}) {
  const { data: secData, strippedPaths } = sanitizeJsonSecrets(rawObj, sanitizeOpts);
  const normData = normalizePaths ? normalizeHomePathsInJson(secData, getHomeNormOpts(ctx)) : secData;
  const serialized = `${JSON.stringify(normData, null, 2)}\n`;
  const { text: cleanText, redactions } = sanitizeTextSecrets(serialized);
  const content = Buffer.from(cleanText, 'utf8');

  for (const field of strippedPaths) {
    redactionAudit.push({ logicalPath, field });
  }
  for (const r of redactions) {
    redactionAudit.push({ logicalPath, ruleId: r.ruleId, count: r.count });
  }

  return {
    logicalPath,
    moduleId,
    content,
    hash: sha256Buffer(content),
    size: content.length,
    kind: 'json',
    absPath,
    mtimeMs,
    ...(redactions.length > 0 ? { redactions } : {}),
    ...(strippedPaths.length > 0 ? { strippedFields: strippedPaths } : {}),
  };
}

/**
 * Build a sanitized, path-normalized text SyncFileEntry and append audit records.
 */
export function buildTextEntry({
  logicalPath,
  moduleId,
  rawText,
  absPath,
  mtimeMs,
  ctx,
  normalizePaths = true,
  redactionAudit = [],
}) {
  const normText = normalizePaths ? normalizeHomePathsInText(rawText, getHomeNormOpts(ctx)) : rawText;
  const { text: cleanText, redactions } = sanitizeTextSecrets(normText);
  const content = Buffer.from(cleanText, 'utf8');

  for (const r of redactions) {
    redactionAudit.push({ logicalPath, ruleId: r.ruleId, count: r.count });
  }

  return {
    logicalPath,
    moduleId,
    content,
    hash: sha256Buffer(content),
    size: content.length,
    kind: 'text',
    absPath,
    mtimeMs,
    ...(redactions.length > 0 ? { redactions } : {}),
  };
}

/**
 * Build a binary SyncFileEntry without mutating raw bytes.
 */
export function buildBinaryEntry({ logicalPath, moduleId, buffer, absPath, mtimeMs }) {
  return {
    logicalPath,
    moduleId,
    content: buffer,
    hash: sha256Buffer(buffer),
    size: buffer.length,
    kind: 'binary',
    absPath,
    mtimeMs,
  };
}

/**
 * Read a file from disk and convert it into a SyncFileEntry (json, text, or binary),
 * or push into `skipped` if blocked or unreadable/invalid JSON.
 */
export function collectDiskFile({
  absPath,
  logicalPath,
  moduleId,
  ctx,
  files,
  skipped,
  redactionAudit,
  sanitizeOpts = {},
  normalizePaths = true,
  forceBinary = false,
  strictJson = false,
}) {
  const blockCheck = checkPathBlocked(logicalPath);
  if (blockCheck.blocked) {
    skipped.push({ logicalPath, reason: blockCheck.reason || 'blocked' });
    return false;
  }
  if (!fs.existsSync(absPath)) {
    return false;
  }

  let stat;
  let buf;
  try {
    stat = fs.statSync(absPath);
    if (!stat.isFile()) return false;
    buf = fs.readFileSync(absPath);
  } catch (err) {
    skipped.push({ logicalPath, reason: `read-error:${err.code || err.message}` });
    return false;
  }

  if (forceBinary || isLikelyBinaryBuffer(buf)) {
    files.push(
      buildBinaryEntry({
        logicalPath,
        moduleId,
        buffer: buf,
        absPath,
        mtimeMs: stat.mtimeMs,
      }),
    );
    return true;
  }

  const rawText = buf.toString('utf8');
  if (logicalPath.toLowerCase().endsWith('.json')) {
    try {
      const parsed = JSON.parse(rawText);
      files.push(
        buildJsonEntry({
          logicalPath,
          moduleId,
          rawObj: parsed,
          absPath,
          mtimeMs: stat.mtimeMs,
          ctx,
          sanitizeOpts,
          normalizePaths,
          redactionAudit,
        }),
      );
      return true;
    } catch {
      if (strictJson) {
        skipped.push({ logicalPath, reason: 'invalid-json' });
        return false;
      }
    }
  }

  files.push(
    buildTextEntry({
      logicalPath,
      moduleId,
      rawText,
      absPath,
      mtimeMs: stat.mtimeMs,
      ctx,
      normalizePaths,
      redactionAudit,
    }),
  );
  return true;
}

/**
 * Apply canonical content (json/text/binary) safely to an already-resolved local path.
 */
export function applyBufferToLocalPath({
  absPath,
  logicalPath,
  content,
  ctx,
  expandPaths = true,
  transformJson = null,
}) {
  if (!absPath) {
    return { written: false, absPath: null, summary: `Unmapped or blocked path: ${logicalPath}` };
  }

  if (isLikelyBinaryBuffer(content)) {
    atomicWriteFile(absPath, content);
    return { written: true, absPath };
  }

  if (logicalPath.toLowerCase().endsWith('.json')) {
    try {
      const parsed = JSON.parse(content.toString('utf8'));
      let outObj = expandPaths ? expandHomePathsInJson(parsed, getHomeExpandOpts(ctx)) : parsed;
      if (typeof transformJson === 'function') {
        const localExisting = readJsonSafe(absPath, null);
        outObj = transformJson(outObj, localExisting);
      }
      atomicWriteJson(absPath, outObj);
      return { written: true, absPath };
    } catch {
      // Fallback to text write if non-standard JSON
    }
  }

  const rawText = content.toString('utf8');
  const outText = expandPaths ? expandHomePathsInText(rawText, getHomeExpandOpts(ctx)) : rawText;
  atomicWriteFile(absPath, Buffer.from(outText, 'utf8'));
  return { written: true, absPath };
}

export async function standardDeleteFile(adapter, logicalPath, ctx) {
  const absPath = adapter.resolveLocalPath(logicalPath, ctx);
  if (!absPath) {
    return { deleted: false, absPath: null };
  }
  const existed = fs.existsSync(absPath);
  if (existed) {
    unlinkSafe(absPath);
  }
  return { deleted: existed, absPath };
}

/**
 * JSON key-level three-way merge.
 * Non-conflicting keys across local and remote are merged automatically;
 * plain nested objects are merged recursively;
 * conflicting values on the same key return `{ status: 'conflict', reason }`.
 *
 * @param {Buffer | null} baseBuf
 * @param {Buffer} localBuf
 * @param {Buffer} remoteBuf
 */
export function mergeJsonKeyLevel(baseBuf, localBuf, remoteBuf) {
  let localObj;
  let remoteObj;
  try {
    localObj = JSON.parse(localBuf.toString('utf8'));
    remoteObj = JSON.parse(remoteBuf.toString('utf8'));
  } catch {
    return { status: 'conflict', reason: 'invalid-json' };
  }

  let baseObj = null;
  if (Buffer.isBuffer(baseBuf) && baseBuf.length > 0) {
    try {
      baseObj = JSON.parse(baseBuf.toString('utf8'));
    } catch {
      baseObj = null;
    }
  }

  if (deepEqual(localObj, remoteObj)) {
    return {
      status: 'merged',
      content: Buffer.from(`${JSON.stringify(localObj, null, 2)}\n`, 'utf8'),
      strategy: 'json-key-three-way-merge',
    };
  }

  if (!isPlainObject(localObj) || !isPlainObject(remoteObj)) {
    if (baseObj !== null && deepEqual(localObj, baseObj)) {
      return {
        status: 'merged',
        content: Buffer.from(`${JSON.stringify(remoteObj, null, 2)}\n`, 'utf8'),
        strategy: 'json-key-three-way-merge',
      };
    }
    if (baseObj !== null && deepEqual(remoteObj, baseObj)) {
      return {
        status: 'merged',
        content: Buffer.from(`${JSON.stringify(localObj, null, 2)}\n`, 'utf8'),
        strategy: 'json-key-three-way-merge',
      };
    }
    return { status: 'conflict', reason: 'non-object-json-conflict' };
  }

  const conflicts = [];

  const mergeObjects = (bNode, lNode, rNode, prefix) => {
    const out = {};
    const keySet = new Set([
      ...(isPlainObject(bNode) ? Object.keys(bNode) : []),
      ...Object.keys(lNode),
      ...Object.keys(rNode),
    ]);

    for (const k of keySet) {
      const keyPath = prefix ? `${prefix}.${k}` : k;
      const inB = isPlainObject(bNode) && Object.hasOwn(bNode, k);
      const inL = Object.hasOwn(lNode, k);
      const inR = Object.hasOwn(rNode, k);
      const bVal = inB ? bNode[k] : undefined;
      const lVal = inL ? lNode[k] : undefined;
      const rVal = inR ? rNode[k] : undefined;

      if (inL && inR && deepEqual(lVal, rVal)) {
        out[k] = lVal;
        continue;
      }
      if (!inL && !inR) {
        continue;
      }

      if (inB) {
        const localChanged = !(inL && deepEqual(lVal, bVal));
        const remoteChanged = !(inR && deepEqual(rVal, bVal));

        if (!localChanged && remoteChanged) {
          if (inR) out[k] = rVal;
          continue;
        }
        if (localChanged && !remoteChanged) {
          if (inL) out[k] = lVal;
          continue;
        }
        // Both changed
        if (inL && inR && isPlainObject(lVal) && isPlainObject(rVal)) {
          out[k] = mergeObjects(isPlainObject(bVal) ? bVal : null, lVal, rVal, keyPath);
          continue;
        }
        conflicts.push(keyPath);
        continue;
      }

      // Key not in base (or no base provided)
      if (inL && !inR) {
        out[k] = lVal;
        continue;
      }
      if (!inL && inR) {
        out[k] = rVal;
        continue;
      }
      if (isPlainObject(lVal) && isPlainObject(rVal)) {
        out[k] = mergeObjects(null, lVal, rVal, keyPath);
        continue;
      }
      conflicts.push(keyPath);
    }

    return out;
  };

  const merged = mergeObjects(isPlainObject(baseObj) ? baseObj : null, localObj, remoteObj, '');
  if (conflicts.length > 0) {
    return {
      status: 'conflict',
      reason: `Conflicting JSON keys: ${conflicts.join(', ')}`,
    };
  }

  return {
    status: 'merged',
    content: Buffer.from(`${JSON.stringify(merged, null, 2)}\n`, 'utf8'),
    strategy: 'json-key-three-way-merge',
  };
}
