import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteJson, readJsonSafe, sha256Buffer, unlinkSafe } from '../core/atomic-fs.mjs';
import { resolveInside } from '../core/paths.mjs';
import {
  buildConversationHandoff,
  HANDOFF_FORMAT,
  isSafeConversationId,
} from '../core/conversation-compactor.mjs';
import { stripModulePrefix } from './shared.mjs';

const MODULE_ID = 'conversations';
const SYNCED_DIR_NAME = 'synced-conversations';

function extractConvIdFromLogicalPath(logicalPath) {
  const rel = stripModulePrefix(logicalPath, MODULE_ID);
  if (!rel || !rel.endsWith('.handoff.json') || rel.includes('/')) return null;
  const id = rel.slice(0, -'.handoff.json'.length);
  return isSafeConversationId(id) ? id : null;
}

function getSyncedDir(ctx) {
  return path.join(ctx.paths.dataDir, SYNCED_DIR_NAME);
}

function resolveLocalPath(logicalPath, ctx) {
  const convId = extractConvIdFromLogicalPath(logicalPath);
  if (!convId) return null;
  return resolveInside(getSyncedDir(ctx), `${convId}.handoff.json`);
}

/**
 * List all remote/synced conversation handoff packages currently cached locally in
 * `dataDir/synced-conversations/` (lightweight JSON files, typically 5-30 KB each).
 *
 * @param {ReturnType<import('../core/paths.mjs').resolveAgyPaths>} paths
 */
export function listSyncedConversationHandoffs(paths) {
  const dir = path.join(paths.dataDir, SYNCED_DIR_NAME);
  if (!fs.existsSync(dir)) return [];

  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }

  const list = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.handoff.json')) continue;
    const doc = readJsonSafe(path.join(dir, entry.name), null);
    if (!doc || doc.format !== HANDOFF_FORMAT || !isSafeConversationId(doc.conversationId)) continue;
    list.push(doc);
  }

  list.sort((a, b) => String(b.exportedAt || '').localeCompare(String(a.exportedAt || '')));
  return list;
}

/**
 * Load a single synced conversation handoff package by ID.
 */
export function loadSyncedConversationHandoff(paths, conversationId) {
  if (!isSafeConversationId(conversationId)) return null;
  const filePath = resolveInside(path.join(paths.dataDir, SYNCED_DIR_NAME), `${conversationId}.handoff.json`);
  const doc = readJsonSafe(filePath, null);
  if (!doc || doc.format !== HANDOFF_FORMAT) return null;
  return doc;
}

export const conversationsModule = {
  id: MODULE_ID,
  name: 'Conversation Handoffs (Compact)',
  description:
    'Synchronizes user-selected conversations as lightweight, sanitized compact handoff packages for seamless cross-device continuation.',
  defaultEnabled: true,
  category: 'memory',

  async collect(ctx) {
    const files = [];
    const skipped = [];
    const redactionAudit = [];

    const selectedIds = Array.isArray(ctx.settings?.selectedConversationIds)
      ? [...new Set(ctx.settings.selectedConversationIds.filter(isSafeConversationId))]
      : [];
    const compactLevel = ctx.settings?.conversationCompactLevel || 'balanced';
    const syncedDir = getSyncedDir(ctx);
    const currentDeviceId = String(ctx.settings?.deviceId || '');
    const emittedIds = new Set();

    // 1. Collect conversations explicitly selected on this device
    for (const convId of selectedIds) {
      const logicalPath = `${MODULE_ID}/${convId}.handoff.json`;
      const brainConvDir = path.join(ctx.paths.antigravityDir, 'brain', convId);
      const localCachedPath = path.join(syncedDir, `${convId}.handoff.json`);

      try {
        let handoffDoc;
        if (fs.existsSync(brainConvDir)) {
          handoffDoc = await buildConversationHandoff({
            paths: ctx.paths,
            settings: ctx.settings,
            conversationId: convId,
            compactLevel,
          });
        } else if (fs.existsSync(localCachedPath)) {
          // Preserve a remote handoff already pulled onto this machine if selected
          handoffDoc = readJsonSafe(localCachedPath, null);
        }

        if (!handoffDoc || handoffDoc.format !== HANDOFF_FORMAT) {
          skipped.push({ logicalPath, reason: 'conversation-not-found' });
          continue;
        }

        const content = Buffer.from(`${JSON.stringify(handoffDoc, null, 2)}\n`, 'utf8');
        if (handoffDoc.redactionCount > 0) {
          redactionAudit.push({
            logicalPath,
            ruleId: 'conversation-secret-redacted',
            count: handoffDoc.redactionCount,
          });
        }

        emittedIds.add(convId);
        files.push({
          logicalPath,
          moduleId: MODULE_ID,
          content,
          hash: sha256Buffer(content),
          size: content.length,
          kind: 'json',
          absPath: resolveLocalPath(logicalPath, ctx),
        });
      } catch (err) {
        skipped.push({ logicalPath, reason: `compact-error:${err.message}` });
      }
    }

    // 2. Ownership isolation: ALWAYS preserve synced handoffs originating from OTHER devices
    // so Device B never accidentally deletes Device A's shared conversations during bidirectional sync.
    // Only the originating device can revoke/delete its own shared handoff by unchecking it.
    if (fs.existsSync(syncedDir)) {
      let cachedEntries = [];
      try {
        cachedEntries = fs.readdirSync(syncedDir, { withFileTypes: true });
      } catch {
        cachedEntries = [];
      }
      for (const entry of cachedEntries) {
        if (!entry.isFile() || !entry.name.endsWith('.handoff.json')) continue;
        const convId = entry.name.slice(0, -'.handoff.json'.length);
        if (!isSafeConversationId(convId) || emittedIds.has(convId)) continue;
        const absPath = path.join(syncedDir, entry.name);
        let rawContent;
        let doc;
        try {
          rawContent = fs.readFileSync(absPath);
          doc = JSON.parse(rawContent.toString('utf8'));
        } catch {
          continue;
        }
        if (!doc || doc.format !== HANDOFF_FORMAT) continue;
        // Skip handoffs owned by this device (if unchecked above, they should be revoked cleanly)
        if (currentDeviceId && doc.sourceDeviceId === currentDeviceId) continue;

        const logicalPath = `${MODULE_ID}/${convId}.handoff.json`;
        emittedIds.add(convId);
        files.push({
          logicalPath,
          moduleId: MODULE_ID,
          content: rawContent,
          hash: sha256Buffer(rawContent),
          size: rawContent.length,
          kind: 'json',
          absPath,
          isRemoteCache: true,
        });
      }
    }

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
      return { written: false, absPath: null, summary: 'Invalid handoff JSON' };
    }
    if (!parsed || parsed.format !== HANDOFF_FORMAT) {
      return { written: false, absPath: null, summary: 'Unsupported handoff format' };
    }
    atomicWriteJson(absPath, parsed);
    return {
      written: true,
      absPath,
      summary: `Saved compact conversation handoff (${parsed.metadata?.title || parsed.conversationId})`,
    };
  },

  async deleteFile(logicalPath, ctx) {
    const absPath = resolveLocalPath(logicalPath, ctx);
    if (!absPath) return { deleted: false, absPath: null };
    const existed = fs.existsSync(absPath);
    if (existed) unlinkSafe(absPath);
    return { deleted: existed, absPath };
  },

  async mergeFile({ logicalPath, local, remote }) {
    if (!extractConvIdFromLogicalPath(logicalPath)) {
      return { status: 'conflict', reason: 'unsupported-path' };
    }
    try {
      const localDoc = JSON.parse(local.toString('utf8'));
      const remoteDoc = JSON.parse(remote.toString('utf8'));
      const localSteps = Number(localDoc?.metadata?.stepCount || 0);
      const remoteSteps = Number(remoteDoc?.metadata?.stepCount || 0);
      const localTime = String(localDoc?.exportedAt || '');
      const remoteTime = String(remoteDoc?.exportedAt || '');

      const pickRemote =
        remoteSteps > localSteps || (remoteSteps === localSteps && remoteTime > localTime);
      return {
        status: 'merged',
        content: pickRemote ? remote : local,
        strategy: 'conversation-handoff-latest-wins',
      };
    } catch {
      return { status: 'conflict', reason: 'invalid-handoff-json' };
    }
  },
};

export default conversationsModule;
