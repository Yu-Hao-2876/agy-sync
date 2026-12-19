import fs from 'node:fs';
import { sha256Buffer } from './atomic-fs.mjs';
import { createRollbackSnapshot } from './rollback.mjs';
import { loadSyncState, saveSyncState, markProfileSynced } from './profile-store.mjs';
import { isLikelyBinaryBuffer } from './secret-guard.mjs';
import { createEmptyManifest } from '../transports/base.mjs';
import { getEnabledModules, getModuleById, comparePluginRoster } from '../modules/registry.mjs';
import { createBundleReadTransport, createBundleWriteTransport } from '../transports/bundle.mjs';

const CONFLICT_PREVIEW_MAX_CHARS = 1200;

function toPreviewText(buf) {
  if (!Buffer.isBuffer(buf)) return '';
  if (isLikelyBinaryBuffer(buf)) {
    return `[Binary file: ${buf.length} bytes]`;
  }
  const text = buf.toString('utf8');
  if (text.length <= CONFLICT_PREVIEW_MAX_CHARS) return text;
  return `${text.slice(0, CONFLICT_PREVIEW_MAX_CHARS)}\n... (${text.length - CONFLICT_PREVIEW_MAX_CHARS} more chars)`;
}

function moduleIdFromLogicalPath(logicalPath) {
  const idx = String(logicalPath || '').indexOf('/');
  return idx > 0 ? logicalPath.slice(0, idx) : '';
}

/**
 * Scan local enabled modules (strictly read-only) and return normalized, sanitized file entries
 * along with per-module stats and redaction audit logs.
 *
 * @param {{ paths: any, settings: any, enabledModules?: string[] }} opts
 */
export async function scanLocalModules({ paths, settings, enabledModules }) {
  const targetIds = Array.isArray(enabledModules) && enabledModules.length > 0
    ? enabledModules
    : settings.enabledModules;
  const adapters = getEnabledModules(targetIds);
  const ctx = { paths, settings };

  /** @type {Map<string, import('../modules/base.mjs').SyncFileEntry>} */
  const files = new Map();
  const moduleSummaries = [];
  const redactionAudit = [];
  const skipped = [];
  let localRoster = null;

  for (const adapter of adapters) {
    const res = await adapter.collect(ctx);
    let totalBytes = 0;
    for (const entry of res.files || []) {
      files.set(entry.logicalPath, entry);
      totalBytes += entry.size;
      if (entry.logicalPath === 'plugin-roster/roster.json') {
        try {
          localRoster = JSON.parse(entry.content.toString('utf8'));
        } catch {
          localRoster = null;
        }
      }
    }
    if (Array.isArray(res.redactionAudit)) {
      redactionAudit.push(...res.redactionAudit);
    }
    if (Array.isArray(res.skipped)) {
      skipped.push(...res.skipped);
    }
    moduleSummaries.push({
      id: adapter.id,
      name: adapter.name,
      description: adapter.description,
      category: adapter.category,
      defaultEnabled: adapter.defaultEnabled,
      fileCount: (res.files || []).length,
      totalBytes,
      skippedCount: (res.skipped || []).length,
      redactionCount: (res.redactionAudit || []).length,
    });
  }

  return {
    enabledIds: adapters.map((a) => a.id),
    files,
    modules: moduleSummaries,
    redactionAudit,
    skipped,
    localRoster,
  };
}

/**
 * Compute a Dry-Run synchronization plan between local machine and a remote TransportAdapter.
 * Strictly read-only on local files; invokes module-specific smart mergers in memory when both sides diverged.
 *
 * @param {{
 *   paths: any,
 *   settings: any,
 *   profile?: any,
 *   transport: import('../transports/base.mjs').TransportAdapter,
 *   mode?: 'bidirectional' | 'push' | 'pull',
 *   enabledModules?: string[],
 *   resolutions?: Record<string, 'keep-local' | 'take-remote'>,
 *   skipPrepare?: boolean,
 * }} opts
 */
export async function planSync({
  paths,
  settings,
  profile = null,
  transport,
  mode = 'bidirectional',
  enabledModules,
  resolutions = {},
  skipPrepare = false,
}) {
  const ctx = { paths, settings };
  if (!skipPrepare && typeof transport.prepare === 'function') {
    await transport.prepare();
  }

  const scan = await scanLocalModules({ paths, settings, enabledModules });
  const enabledSet = new Set(scan.enabledIds);
  const remoteManifest = await transport.readManifest();
  const ledger = profile?.id ? loadSyncState(paths, profile.id) : { files: {} };
  const baseFiles = ledger.files || {};

  const remoteFilesMap = remoteManifest?.files || {};
  const allPaths = new Set();
  for (const p of scan.files.keys()) allPaths.add(p);
  for (const p of Object.keys(remoteFilesMap)) {
    const modId = moduleIdFromLogicalPath(p);
    if (enabledSet.has(modId)) allPaths.add(p);
  }

  const actions = [];
  const conflicts = [];
  const mergedBuffers = new Map();
  const remoteBuffers = new Map();
  let remoteRoster = null;

  const sortedPaths = [...allPaths].sort((a, b) => a.localeCompare(b));

  for (const logicalPath of sortedPaths) {
    const moduleId = moduleIdFromLogicalPath(logicalPath);
    const adapter = getModuleById(moduleId);
    if (!adapter) continue;

    const local = scan.files.get(logicalPath) || null;
    const remoteMeta = remoteFilesMap[logicalPath] || null;
    const baseHash = baseFiles[logicalPath]?.hash || null;

    // Case 1: Only exists remotely
    if (!local && remoteMeta) {
      if (mode === 'push') {
        if (baseHash && baseHash === remoteMeta.hash) {
          actions.push({ type: 'delete-remote', logicalPath, moduleId, size: remoteMeta.size, reason: 'deleted-locally' });
        } else {
          actions.push({ type: 'skip', logicalPath, moduleId, size: remoteMeta.size, reason: 'push-only-preserves-remote' });
        }
        continue;
      }

      if (mode === 'bidirectional' && baseHash && baseHash === remoteMeta.hash) {
        // Deleted locally since last sync, untouched remotely -> propagate deletion remotely
        actions.push({ type: 'delete-remote', logicalPath, moduleId, size: remoteMeta.size, reason: 'deleted-locally' });
      } else {
        actions.push({ type: 'pull', logicalPath, moduleId, size: remoteMeta.size, reason: 'new-on-remote' });
      }
      continue;
    }

    // Case 2: Only exists locally
    if (local && !remoteMeta) {
      // Peer-owned read-only handoff caches must NEVER be re-pushed back to cloud when absent remotely.
      // Clean up orphaned/revoked peer caches quietly on bidirectional/pull sync regardless of ledger state.
      if (local.isRemoteCache) {
        if (mode === 'push') {
          actions.push({ type: 'skip', logicalPath, moduleId, size: local.size, reason: 'remote-cache-not-owned' });
        } else {
          actions.push({ type: 'delete-local', logicalPath, moduleId, size: local.size, reason: 'remote-owner-revoked' });
        }
        continue;
      }

      if (mode === 'pull') {
        // Protective rule: never silently delete local user files during pull
        actions.push({ type: 'skip', logicalPath, moduleId, size: local.size, reason: 'local-only-preserved' });
        continue;
      }

      if (
        mode === 'bidirectional' &&
        remoteManifest &&
        baseHash &&
        baseHash === local.hash &&
        Array.isArray(remoteManifest.enabledModules) &&
        remoteManifest.enabledModules.includes(moduleId)
      ) {
        const resChoice = resolutions[logicalPath];
        if (resChoice === 'keep-local') {
          actions.push({ type: 'push', logicalPath, moduleId, size: local.size, reason: 'resolved-keep-local' });
        } else if (resChoice === 'take-remote') {
          actions.push({ type: 'delete-local', logicalPath, moduleId, size: local.size, reason: 'resolved-delete-local' });
        } else {
          conflicts.push({
            logicalPath,
            moduleId,
            reason: 'deleted-on-remote',
            localSize: local.size,
            remoteSize: 0,
            localPreview: toPreviewText(local.content),
            remotePreview: '(Deleted on remote)',
          });
        }
      } else {
        actions.push({ type: 'push', logicalPath, moduleId, size: local.size, reason: 'new-locally' });
      }
      continue;
    }

    // Case 3: Exists on both sides
    if (local && remoteMeta) {
      if (local.hash === remoteMeta.hash) {
        actions.push({ type: 'unchanged', logicalPath, moduleId, size: local.size, reason: 'identical' });
        continue;
      }

      if (mode === 'push') {
        actions.push({ type: 'push', logicalPath, moduleId, size: local.size, reason: 'forced-push' });
        continue;
      }
      if (mode === 'pull') {
        // Still allow smart merge for soul memories and meme collections when explicitly requested?
        // Pure pull takes remote directly, unless it's a bundle import using bidirectional mode.
        actions.push({ type: 'pull', logicalPath, moduleId, size: remoteMeta.size, reason: 'forced-pull' });
        continue;
      }

      // Bidirectional three-way check
      if (baseHash && local.hash === baseHash && remoteMeta.hash !== baseHash) {
        actions.push({ type: 'pull', logicalPath, moduleId, size: remoteMeta.size, reason: 'updated-on-remote' });
        continue;
      }
      if (baseHash && remoteMeta.hash === baseHash && local.hash !== baseHash) {
        actions.push({ type: 'push', logicalPath, moduleId, size: local.size, reason: 'updated-locally' });
        continue;
      }

      // Both modified (or initial sync without common base)
      const resChoice = resolutions[logicalPath];
      if (resChoice === 'keep-local') {
        actions.push({ type: 'push', logicalPath, moduleId, size: local.size, reason: 'resolved-keep-local' });
        continue;
      }
      if (resChoice === 'take-remote') {
        actions.push({ type: 'pull', logicalPath, moduleId, size: remoteMeta.size, reason: 'resolved-take-remote' });
        continue;
      }

      // Fetch remote content and try smart module merger
      const remoteBuf = await transport.readPayloadFile(logicalPath);
      if (!remoteBuf) {
        actions.push({ type: 'push', logicalPath, moduleId, size: local.size, reason: 'remote-payload-missing' });
        continue;
      }
      remoteBuffers.set(logicalPath, remoteBuf);

      if (typeof adapter.mergeFile === 'function') {
        const mergeRes = await adapter.mergeFile({
          logicalPath,
          base: null,
          local: local.content,
          remote: remoteBuf,
          ctx,
        });
        if (mergeRes && mergeRes.status === 'merged' && Buffer.isBuffer(mergeRes.content)) {
          const mergedHash = sha256Buffer(mergeRes.content);
          mergedBuffers.set(logicalPath, mergeRes.content);
          actions.push({
            type: 'merge',
            logicalPath,
            moduleId,
            size: mergeRes.content.length,
            hash: mergedHash,
            strategy: mergeRes.strategy || 'smart-merge',
            needsLocalWrite: mergedHash !== local.hash,
            needsRemoteWrite: mergedHash !== remoteMeta.hash,
            reason: 'auto-merged',
          });
          continue;
        }
        conflicts.push({
          logicalPath,
          moduleId,
          reason: mergeRes?.reason || 'diverged-both-sides',
          localSize: local.size,
          remoteSize: remoteBuf.length,
          localPreview: toPreviewText(local.content),
          remotePreview: toPreviewText(remoteBuf),
        });
      } else {
        conflicts.push({
          logicalPath,
          moduleId,
          reason: 'diverged-both-sides',
          localSize: local.size,
          remoteSize: remoteBuf.length,
          localPreview: toPreviewText(local.content),
          remotePreview: toPreviewText(remoteBuf),
        });
      }
    }
  }

  // Load remote plugin roster if present for ecosystem comparison
  if (remoteFilesMap['plugin-roster/roster.json']) {
    try {
      const rosterBuf =
        remoteBuffers.get('plugin-roster/roster.json') ||
        (await transport.readPayloadFile('plugin-roster/roster.json'));
      if (rosterBuf) {
        remoteRoster = JSON.parse(rosterBuf.toString('utf8'));
      }
    } catch {
      remoteRoster = null;
    }
  }

  const counts = {
    push: 0,
    pull: 0,
    merge: 0,
    deleteRemote: 0,
    deleteLocal: 0,
    unchanged: 0,
    skip: 0,
    conflict: conflicts.length,
  };
  for (const a of actions) {
    if (a.type === 'push') counts.push += 1;
    else if (a.type === 'pull') counts.pull += 1;
    else if (a.type === 'merge') counts.merge += 1;
    else if (a.type === 'delete-remote') counts.deleteRemote += 1;
    else if (a.type === 'delete-local') counts.deleteLocal += 1;
    else if (a.type === 'unchanged') counts.unchanged += 1;
    else if (a.type === 'skip') counts.skip += 1;
  }

  return {
    mode,
    profileId: profile?.id || null,
    enabledModules: scan.enabledIds,
    remoteMeta: remoteManifest
      ? {
          updatedAt: remoteManifest.updatedAt,
          updatedByDeviceId: remoteManifest.updatedByDeviceId,
          updatedByLabel: remoteManifest.updatedByLabel,
          fileCount: Object.keys(remoteManifest.files || {}).length,
        }
      : null,
    counts,
    actions,
    conflicts,
    modules: scan.modules,
    redactionAudit: scan.redactionAudit,
    skipped: scan.skipped,
    rosterComparison:
      scan.localRoster && remoteRoster
        ? comparePluginRoster(scan.localRoster, remoteRoster)
        : null,
    // Internal execution payload (stripped before JSON serialization to UI)
    _internal: {
      scan,
      remoteManifest,
      mergedBuffers,
      remoteBuffers,
    },
  };
}

/**
 * Strip internal binary Buffers before returning a Dry-Run plan to HTTP/UI callers.
 * @param {Awaited<ReturnType<typeof planSync>>} plan
 */
export function toPublicPlan(plan) {
  const { _internal, ...rest } = plan;
  return rest;
}

/**
 * Execute a synchronization plan with automatic differential rollback snapshot creation
 * before any local file modification.
 *
 * @param {{
 *   paths: any,
 *   settings: any,
 *   profile?: any,
 *   transport: import('../transports/base.mjs').TransportAdapter,
 *   mode?: 'bidirectional' | 'push' | 'pull',
 *   enabledModules?: string[],
 *   resolutions?: Record<string, 'keep-local' | 'take-remote'>,
 *   readOnlyRemote?: boolean,
 * }} opts
 */
export async function executeSync({
  paths,
  settings,
  profile = null,
  transport,
  mode = 'bidirectional',
  enabledModules,
  resolutions = {},
  readOnlyRemote = false,
}) {
  const startedAt = Date.now();
  const ctx = { paths, settings };

  const plan = await planSync({
    paths,
    settings,
    profile,
    transport,
    mode,
    enabledModules,
    resolutions,
  });

  if (plan.conflicts.length > 0) {
    return {
      status: 'conflicts',
      durationMs: Date.now() - startedAt,
      plan: toPublicPlan(plan),
    };
  }

  const { scan, remoteManifest, mergedBuffers, remoteBuffers } = plan._internal;

  // 1. Identify all local files about to be mutated and create differential rollback snapshot
  const localMutationTargets = [];
  for (const action of plan.actions) {
    if (
      action.type === 'pull' ||
      action.type === 'delete-local' ||
      (action.type === 'merge' && action.needsLocalWrite)
    ) {
      const adapter = getModuleById(action.moduleId);
      const absPath = adapter?.resolveLocalPath(action.logicalPath, ctx);
      if (absPath) {
        localMutationTargets.push({ absPath, logicalPath: action.logicalPath });
      }
    }
  }

  let rollbackSnapshot = null;
  if (localMutationTargets.length > 0) {
    rollbackSnapshot = createRollbackSnapshot(paths.backupsDir, localMutationTargets, {
      reason: `sync:${mode}:${profile?.name || transport.type}`,
      profileId: profile?.id || null,
      maxSnapshots: settings.maxRollbackSnapshots,
    });
  }

  // 2. Apply local changes (pull / merge / resolved delete-local)
  const appliedLocalHashes = new Map();
  let pulledCount = 0;
  let mergedCount = 0;
  let pushedCount = 0;
  let deletedRemoteCount = 0;
  let deletedLocalCount = 0;

  for (const action of plan.actions) {
    const adapter = getModuleById(action.moduleId);
    if (!adapter) continue;

    if (action.type === 'pull') {
      const buf = remoteBuffers.get(action.logicalPath) || (await transport.readPayloadFile(action.logicalPath));
      if (!buf) continue;
      await adapter.applyFile(action.logicalPath, buf, ctx);
      appliedLocalHashes.set(action.logicalPath, {
        hash: sha256Buffer(buf),
        size: buf.length,
        kind: remoteManifest?.files?.[action.logicalPath]?.kind || 'text',
        moduleId: action.moduleId,
      });
      pulledCount += 1;
    } else if (action.type === 'merge') {
      const merged = mergedBuffers.get(action.logicalPath);
      if (!merged) continue;
      if (action.needsLocalWrite) {
        await adapter.applyFile(action.logicalPath, merged, ctx);
      }
      appliedLocalHashes.set(action.logicalPath, {
        hash: sha256Buffer(merged),
        size: merged.length,
        kind: scan.files.get(action.logicalPath)?.kind || 'text',
        moduleId: action.moduleId,
      });
      mergedCount += 1;
    } else if (action.type === 'delete-local') {
      if (typeof adapter.deleteFile === 'function') {
        await adapter.deleteFile(action.logicalPath, ctx);
      } else {
        const absPath = adapter.resolveLocalPath(action.logicalPath, ctx);
        if (absPath && fs.existsSync(absPath)) fs.unlinkSync(absPath);
      }
      deletedLocalCount += 1;
    }
  }

  // 3. Push remote changes & commit updated manifest (skipped when importing read-only portable bundle)
  const nextManifest = remoteManifest
    ? {
        ...remoteManifest,
        updatedAt: new Date().toISOString(),
        updatedByDeviceId: settings.deviceId,
        updatedByLabel: settings.deviceLabel,
        enabledModules: [...new Set([...(remoteManifest.enabledModules || []), ...scan.enabledIds])],
        files: { ...(remoteManifest.files || {}) },
      }
    : createEmptyManifest({
        deviceId: settings.deviceId,
        deviceLabel: settings.deviceLabel,
        enabledModules: scan.enabledIds,
      });

  let remoteMutated = false;

  if (!readOnlyRemote) {
    for (const action of plan.actions) {
      if (action.type === 'push') {
        const localEntry = scan.files.get(action.logicalPath);
        if (!localEntry) continue;
        await transport.writePayloadFile(action.logicalPath, localEntry.content);
        nextManifest.files[action.logicalPath] = {
          hash: localEntry.hash,
          size: localEntry.size,
          moduleId: localEntry.moduleId,
          kind: localEntry.kind,
          updatedAt: new Date().toISOString(),
        };
        pushedCount += 1;
        remoteMutated = true;
      } else if (action.type === 'merge' && action.needsRemoteWrite) {
        const merged = mergedBuffers.get(action.logicalPath);
        if (!merged) continue;
        await transport.writePayloadFile(action.logicalPath, merged);
        nextManifest.files[action.logicalPath] = {
          hash: sha256Buffer(merged),
          size: merged.length,
          moduleId: action.moduleId,
          kind: scan.files.get(action.logicalPath)?.kind || 'text',
          updatedAt: new Date().toISOString(),
        };
        remoteMutated = true;
      } else if (action.type === 'delete-remote') {
        await transport.deletePayloadFile(action.logicalPath);
        delete nextManifest.files[action.logicalPath];
        deletedRemoteCount += 1;
        remoteMutated = true;
      }
    }

    const summaryText = `sync(${settings.deviceLabel}): +${pushedCount} push, ${pulledCount} pull, ${mergedCount} merge`;
    if (remoteMutated || !remoteManifest) {
      await transport.writeManifest(nextManifest, summaryText);
      if (typeof transport.finalize === 'function') {
        await transport.finalize(summaryText);
      }
    }
  }

  // 4. Update local three-way sync ledger for this profile
  if (profile?.id) {
    const prevLedger = loadSyncState(paths, profile.id);
    const nextLedgerFiles = { ...(prevLedger.files || {}) };
    const nowIso = new Date().toISOString();

    for (const action of plan.actions) {
      if (action.type === 'push') {
        const localEntry = scan.files.get(action.logicalPath);
        if (localEntry) {
          nextLedgerFiles[action.logicalPath] = { hash: localEntry.hash, size: localEntry.size, syncedAt: nowIso };
        }
      } else if (action.type === 'pull' || action.type === 'merge') {
        const applied = appliedLocalHashes.get(action.logicalPath);
        if (applied) {
          nextLedgerFiles[action.logicalPath] = { hash: applied.hash, size: applied.size, syncedAt: nowIso };
        }
      } else if (action.type === 'unchanged') {
        const localEntry = scan.files.get(action.logicalPath);
        if (localEntry) {
          nextLedgerFiles[action.logicalPath] = { hash: localEntry.hash, size: localEntry.size, syncedAt: nowIso };
        }
      } else if (action.type === 'delete-remote' || action.type === 'delete-local') {
        delete nextLedgerFiles[action.logicalPath];
      }
    }

    // Prune stale ledger entries for enabled modules that no longer exist on either side
    const enabledSet = new Set(scan.enabledIds);
    for (const logicalPath of Object.keys(nextLedgerFiles)) {
      const modId = moduleIdFromLogicalPath(logicalPath);
      if (enabledSet.has(modId) && !scan.files.has(logicalPath) && !nextManifest.files[logicalPath]) {
        delete nextLedgerFiles[logicalPath];
      }
    }

    saveSyncState(paths, profile.id, { files: nextLedgerFiles });
    markProfileSynced(paths, profile.id, {
      mode,
      pushed: pushedCount,
      pulled: pulledCount,
      merged: mergedCount,
      deletedRemote: deletedRemoteCount,
      deletedLocal: deletedLocalCount,
      unchanged: plan.counts.unchanged,
    });
  }

  return {
    status: 'synced',
    durationMs: Date.now() - startedAt,
    rollbackSnapshot,
    summary: {
      pushed: pushedCount,
      pulled: pulledCount,
      merged: mergedCount,
      deletedRemote: deletedRemoteCount,
      deletedLocal: deletedLocalCount,
      unchanged: plan.counts.unchanged,
      skipped: plan.counts.skip,
    },
    redactionAudit: plan.redactionAudit,
    rosterComparison: plan.rosterComparison,
  };
}

/**
 * Export selected local modules into a clean, sanitized `.agysync.zip` Buffer in memory.
 *
 * @param {{ paths: any, settings: any, enabledModules?: string[] }} opts
 */
export async function exportPortableBundle({ paths, settings, enabledModules }) {
  const scan = await scanLocalModules({ paths, settings, enabledModules });
  const writer = createBundleWriteTransport();
  const manifest = createEmptyManifest({
    deviceId: settings.deviceId,
    deviceLabel: settings.deviceLabel,
    enabledModules: scan.enabledIds,
  });

  const nowIso = new Date().toISOString();
  for (const entry of scan.files.values()) {
    await writer.writePayloadFile(entry.logicalPath, entry.content);
    manifest.files[entry.logicalPath] = {
      hash: entry.hash,
      size: entry.size,
      moduleId: entry.moduleId,
      kind: entry.kind,
      updatedAt: nowIso,
    };
  }
  await writer.writeManifest(manifest);

  const zipBuffer = writer.toZipBuffer();
  return {
    zipBuffer,
    manifest,
    modules: scan.modules,
    redactionAudit: scan.redactionAudit,
    summary: {
      fileCount: scan.files.size,
      zipBytes: zipBuffer.length,
    },
  };
}

/**
 * Preview importing a `.agysync.zip` bundle using the same smart-merge engine.
 * @param {{ paths: any, settings: any, zipBuffer: Buffer, enabledModules?: string[], resolutions?: Record<string, 'keep-local' | 'take-remote'> }} opts
 */
export async function previewPortableBundleImport({
  paths,
  settings,
  zipBuffer,
  enabledModules,
  resolutions = {},
}) {
  const reader = createBundleReadTransport(zipBuffer);
  const manifest = await reader.readManifest();
  if (!manifest) {
    throw new Error('Invalid .agysync.zip bundle: missing or corrupted manifest.json');
  }
  const targetModules =
    Array.isArray(enabledModules) && enabledModules.length > 0
      ? enabledModules
      : manifest.enabledModules;

  const plan = await planSync({
    paths,
    settings,
    transport: reader,
    mode: 'bidirectional',
    enabledModules: targetModules,
    resolutions,
    skipPrepare: true,
  });
  return toPublicPlan(plan);
}

/**
 * Apply a `.agysync.zip` bundle import with smart memory merging and automatic rollback snapshot.
 * Never mutates the bundle; only applies pulled/merged updates locally.
 */
export async function applyPortableBundleImport({
  paths,
  settings,
  zipBuffer,
  enabledModules,
  resolutions = {},
}) {
  const reader = createBundleReadTransport(zipBuffer);
  const manifest = await reader.readManifest();
  if (!manifest) {
    throw new Error('Invalid .agysync.zip bundle: missing or corrupted manifest.json');
  }
  const targetModules =
    Array.isArray(enabledModules) && enabledModules.length > 0
      ? enabledModules
      : manifest.enabledModules;

  return executeSync({
    paths,
    settings,
    transport: reader,
    mode: 'bidirectional',
    enabledModules: targetModules,
    resolutions,
    readOnlyRemote: true,
  });
}
