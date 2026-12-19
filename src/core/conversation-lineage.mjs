import path from 'node:path';
import { atomicWriteJson, readJsonSafe, sha256Buffer } from './atomic-fs.mjs';

const SAFE_CONV_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{3,127}$/;
function isSafeConversationId(id) {
  return typeof id === 'string' && SAFE_CONV_ID_RE.test(id);
}

const RESUME_HISTORY_SCHEMA_VERSION = 1;

function getResumeHistoryPath(paths) {
  return paths.resumeHistoryFile || path.join(paths.dataDir, 'resume-history.json');
}

function createEmptyResumeHistory() {
  return {
    schemaVersion: RESUME_HISTORY_SCHEMA_VERSION,
    resumedSources: {},
    localRelays: {},
    supersededLocals: {},
  };
}

/**
 * Strip leading `[续]`, `[续#2]`, `[合]` prefixes so relay chains keep clean, comparable base titles.
 */
export function stripRelayPrefix(title) {
  return String(title || '')
    .trim()
    .replace(/^(?:\[(?:续(?:#\d+)?|合)\]\s*)+/g, '')
    .trim();
}

/**
 * Compute a stable SHA-256 fingerprint for a conversation handoff payload.
 * Used to detect whether a remote source conversation has progressed since it was last resumed.
 *
 * @param {any} handoff
 * @returns {string}
 */
export function computeHandoffFingerprint(handoff) {
  if (!handoff || typeof handoff !== 'object') return '';
  const stable = {
    conversationId: handoff.conversationId || '',
    sourceDeviceId: handoff.sourceDeviceId || '',
    exportedAt: handoff.exportedAt || null,
    compactLevel: handoff.compactLevel || 'balanced',
    stepCount: Number(handoff.metadata?.stepCount || 0),
    userTurnCount: Number(handoff.metadata?.userTurnCount || 0),
    title: handoff.metadata?.title || '',
    currentFocus: handoff.progress?.currentFocus || '',
    modifiedFiles: handoff.progress?.modifiedFiles || [],
    recentTurns: handoff.context?.recentTurns || [],
    timeline: handoff.context?.timeline || [],
    artifacts: (handoff.artifacts || []).map((a) => ({
      name: a.name,
      originalChars: a.originalChars,
      content: a.content,
    })),
    relay: handoff.relay || null,
  };
  return sha256Buffer(Buffer.from(JSON.stringify(stable), 'utf8'));
}

/**
 * Load the local-only resume & relay baton ledger (`dataDir/resume-history.json`).
 * Never synced to remote storage.
 */
export function loadResumeHistory(paths) {
  const filePath = getResumeHistoryPath(paths);
  const raw = readJsonSafe(filePath, null);
  if (!raw || typeof raw !== 'object') {
    return createEmptyResumeHistory();
  }
  const safeObj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? { ...v } : {});
  return {
    schemaVersion: RESUME_HISTORY_SCHEMA_VERSION,
    resumedSources: safeObj(raw.resumedSources),
    localRelays: safeObj(raw.localRelays),
    supersededLocals: safeObj(raw.supersededLocals),
  };
}

/**
 * Persist the local-only resume & relay baton ledger atomically.
 */
export function saveResumeHistory(paths, history) {
  const filePath = getResumeHistoryPath(paths);
  const payload = {
    schemaVersion: RESUME_HISTORY_SCHEMA_VERSION,
    resumedSources: history?.resumedSources || {},
    localRelays: history?.localRelays || {},
    supersededLocals: history?.supersededLocals || {},
  };
  atomicWriteJson(filePath, payload);
  return payload;
}

/**
 * Lookup local relay baton metadata for a conversation created via resume on this machine.
 */
export function getLocalRelayMeta(paths, conversationId) {
  if (!isSafeConversationId(conversationId)) return null;
  const history = loadResumeHistory(paths);
  const entry = history.localRelays[conversationId];
  if (!entry || typeof entry !== 'object') return null;
  return {
    rootId: isSafeConversationId(entry.rootId) ? entry.rootId : conversationId,
    replacesConversationId: isSafeConversationId(entry.replacesConversationId)
      ? entry.replacesConversationId
      : null,
    generation: Math.max(2, Number(entry.generation || 2)),
    replacedAtStep: Number(entry.replacedAtStep || 0),
    replacedAtExportedAt: entry.replacedAtExportedAt || null,
  };
}

/**
 * Record that a remote handoff was resumed (or copied for resume) on this machine,
 * and bind relay baton metadata to the newly created local conversation.
 */
export function recordResumedSource(
  paths,
  { handoff, localConversationId = null, localTitle = '', mode = 'create', nowIso = new Date().toISOString() },
) {
  if (!handoff || !isSafeConversationId(handoff.conversationId)) {
    return loadResumeHistory(paths);
  }
  const history = loadResumeHistory(paths);
  const fingerprint = computeHandoffFingerprint(handoff);
  const baseTitle = stripRelayPrefix(handoff.metadata?.title || localTitle || '');
  const prevGen = Number(handoff.relay?.generation || 1);
  const nextGen = prevGen + 1;
  const rootId = isSafeConversationId(handoff.relay?.rootId)
    ? handoff.relay.rootId
    : handoff.conversationId;

  history.resumedSources[handoff.conversationId] = {
    sourceConversationId: handoff.conversationId,
    resumedAt: nowIso,
    resumedHash: fingerprint,
    resumedStepCount: Number(handoff.metadata?.stepCount || 0),
    resumedUserTurnCount: Number(handoff.metadata?.userTurnCount || 0),
    resumedExportedAt: handoff.exportedAt || null,
    localConversationId: isSafeConversationId(localConversationId) ? localConversationId : null,
    localTitle: String(localTitle || handoff.metadata?.title || ''),
    mode: String(mode || 'create'),
    dismissed: false,
    dismissedHash: null,
  };

  if (isSafeConversationId(localConversationId)) {
    history.localRelays[localConversationId] = {
      rootId,
      replacesConversationId: handoff.conversationId,
      generation: nextGen,
      replacedAtStep: Number(handoff.metadata?.stepCount || 0),
      replacedAtExportedAt: handoff.exportedAt || null,
      baseTitle,
      createdAt: nowIso,
    };
  }

  return saveResumeHistory(paths, history);
}

/**
 * Auto-retire superseded older local conversations when a newer relay baton returns to this machine:
 * - Marks matching older local conversations as `supersededLocals` ("已交棒")
 * - Returns which IDs should be automatically unchecked from `settings.selectedConversationIds`
 *   so stale cloud handoffs are revoked cleanly instead of lingering and re-syncing old progress.
 */
export function retireSupersededLocalConversations({
  paths,
  handoff,
  localConversationId = null,
  localConversations = [],
  selectedConversationIds = [],
  nowIso = new Date().toISOString(),
}) {
  if (!handoff || !isSafeConversationId(handoff.conversationId)) {
    return { retiredIds: [], retiredSelectedIds: [], retiredTitles: [], nextSelectedIds: selectedConversationIds };
  }

  const history = loadResumeHistory(paths);
  const targetBaseTitle = stripRelayPrefix(handoff.metadata?.title || '').toLowerCase();
  const relayRootId = isSafeConversationId(handoff.relay?.rootId) ? handoff.relay.rootId : null;
  const replacesId = isSafeConversationId(handoff.relay?.replacesConversationId)
    ? handoff.relay.replacesConversationId
    : null;

  const retiredSet = new Set();
  const retiredTitles = [];
  const localById = new Map();
  for (const c of Array.isArray(localConversations) ? localConversations : []) {
    if (c && isSafeConversationId(c.conversationId)) localById.set(c.conversationId, c);
  }

  for (const c of localById.values()) {
    const cid = c.conversationId;
    if (cid === handoff.conversationId || cid === localConversationId) continue;

    // 1. Direct relay chain match (exact replacesId / rootId / same localRelay root)
    const cRelay = history.localRelays[cid];
    const matchedByRelay =
      (replacesId && cid === replacesId) ||
      (relayRootId && cid === relayRootId) ||
      (relayRootId && cRelay?.rootId === relayRootId);

    // 2. Fallback match for legacy [续] handoffs without relay metadata: exact same stripped base title
    //    and older than the incoming handoff (or already in selectedConversationIds)
    const cBaseTitle = stripRelayPrefix(c.title || '').toLowerCase();
    const matchedByTitle =
      Boolean(targetBaseTitle && cBaseTitle && cBaseTitle === targetBaseTitle) &&
      (!handoff.exportedAt || !c.updatedAt || String(c.updatedAt) <= String(handoff.exportedAt) || selectedConversationIds.includes(cid));

    if (matchedByRelay || matchedByTitle) {
      retiredSet.add(cid);
      retiredTitles.push(c.title || cid);
      history.supersededLocals[cid] = {
        supersededBy: localConversationId || handoff.conversationId,
        supersededByTitle: localConversationId
          ? `[续] ${stripRelayPrefix(handoff.metadata?.title || '')}`
          : handoff.metadata?.title || handoff.conversationId,
        supersededAt: nowIso,
        reason: matchedByRelay ? 'relay-chain' : 'same-title-relay',
      };
    }
  }

  // Also check any selected IDs that directly match replacesId/relayRootId even if not in localConversations
  for (const sid of Array.isArray(selectedConversationIds) ? selectedConversationIds : []) {
    if (sid === localConversationId || sid === handoff.conversationId) continue;
    if ((replacesId && sid === replacesId) || (relayRootId && sid === relayRootId)) {
      retiredSet.add(sid);
      if (!localById.has(sid)) retiredTitles.push(sid);
    }
  }

  const retiredSelectedIds = (Array.isArray(selectedConversationIds) ? selectedConversationIds : []).filter((id) =>
    retiredSet.has(id),
  );
  const nextSelectedIds = (Array.isArray(selectedConversationIds) ? selectedConversationIds : []).filter(
    (id) => !retiredSet.has(id),
  );

  if (retiredSet.size > 0) {
    saveResumeHistory(paths, history);
  }

  return {
    retiredIds: [...retiredSet],
    retiredSelectedIds,
    retiredTitles: [...new Set(retiredTitles)],
    nextSelectedIds,
  };
}

/**
 * Mark or unmark a synced handoff as manually dismissed on this machine.
 */
export function setSourceDismissed(paths, { conversationId, dismissed = true, handoff = null }) {
  if (!isSafeConversationId(conversationId)) {
    throw new Error(`Invalid conversation ID: ${conversationId}`);
  }
  const history = loadResumeHistory(paths);
  const existing = history.resumedSources[conversationId] || {
    sourceConversationId: conversationId,
    resumedAt: null,
    resumedHash: null,
    resumedStepCount: 0,
    resumedUserTurnCount: 0,
    resumedExportedAt: null,
    localConversationId: null,
    localTitle: '',
    mode: null,
  };
  const fp = handoff ? computeHandoffFingerprint(handoff) : existing.dismissedHash || null;
  if (dismissed) {
    history.resumedSources[conversationId] = {
      ...existing,
      dismissed: true,
      dismissedHash: fp,
    };
  } else if (existing.resumedAt) {
    history.resumedSources[conversationId] = {
      ...existing,
      dismissed: false,
      dismissedHash: null,
    };
  } else {
    delete history.resumedSources[conversationId];
  }
  return saveResumeHistory(paths, history);
}

function hasProgressedSince(handoff, refStep, refExportedAt, refHash, currentHash) {
  const curStep = Number(handoff?.metadata?.stepCount || 0);
  const curExp = String(handoff?.exportedAt || '');
  const prevStep = Number(refStep || 0);
  const prevExp = String(refExportedAt || '');
  if (refHash && currentHash && refHash === currentHash) return false;
  if (curStep > prevStep) return true;
  if (curExp && prevExp && curExp > prevExp) return true;
  return Boolean(refHash && currentHash && refHash !== currentHash);
}

/**
 * Classify every synced handoff into an actionable or archived status, including
 * single-baton relay superseding so stale older generations never resurface in the Receive list
 * when a newer relay baton already exists.
 */
export function classifySyncedHandoffs({ syncedHandoffs = [], settings = {}, resumeHistory = null }) {
  const history = resumeHistory || createEmptyResumeHistory();
  const deviceId = String(settings?.deviceId || '');

  const valid = syncedHandoffs.filter((h) => h && isSafeConversationId(h.conversationId));
  const byId = new Map(valid.map((h) => [h.conversationId, h]));

  // Detect superseded older handoffs when a newer relay generation exists in cloud
  const supersededByMap = new Map();
  for (const hNew of valid) {
    const newGen = Number(hNew.relay?.generation || 1);
    const repId = isSafeConversationId(hNew.relay?.replacesConversationId)
      ? hNew.relay.replacesConversationId
      : null;

    if (repId && byId.has(repId)) {
      const hOld = byId.get(repId);
      const oldMovedAfterRelay = hasProgressedSince(
        hOld,
        hNew.relay?.replacedAtStep,
        hNew.relay?.replacedAtExportedAt,
        null,
        null,
      );
      if (!oldMovedAfterRelay) {
        supersededByMap.set(repId, {
          conversationId: hNew.conversationId,
          title: hNew.metadata?.title || hNew.conversationId,
          sourceDeviceLabel: hNew.sourceDeviceLabel || '',
          generation: newGen,
        });
      }
    }

    // Legacy fallback: `[续] <same title>` exported strictly later supersedes unprefixed older handoff
    const newTitle = String(hNew.metadata?.title || '');
    const newBase = stripRelayPrefix(newTitle).toLowerCase();
    if (newBase && /^\[续/.test(newTitle.trim())) {
      for (const hOld of valid) {
        if (hOld.conversationId === hNew.conversationId || supersededByMap.has(hOld.conversationId)) continue;
        const oldTitle = String(hOld.metadata?.title || '');
        if (/^\[续/.test(oldTitle.trim())) continue;
        if (stripRelayPrefix(oldTitle).toLowerCase() !== newBase) continue;
        if (String(hNew.exportedAt || '') > String(hOld.exportedAt || '')) {
          supersededByMap.set(hOld.conversationId, {
            conversationId: hNew.conversationId,
            title: hNew.metadata?.title || hNew.conversationId,
            sourceDeviceLabel: hNew.sourceDeviceLabel || '',
            generation: Math.max(2, newGen),
          });
        }
      }
    }
  }

  const items = [];
  for (const h of valid) {
    const fingerprint = computeHandoffFingerprint(h);
    const isFromCurrentDevice = Boolean(deviceId && h.sourceDeviceId === deviceId);
    const rec = history.resumedSources[h.conversationId] || null;
    const supersededBy = supersededByMap.get(h.conversationId) || null;
    const stepCount = Number(h.metadata?.stepCount || 0);
    const relayGeneration = Number(h.relay?.generation || 1);

    let resumeStatus = 'pending';
    let actionable = true;
    let deltaSteps = 0;

    if (supersededBy) {
      resumeStatus = 'superseded';
      actionable = false;
    } else if (rec?.dismissed && (!rec.dismissedHash || rec.dismissedHash === fingerprint)) {
      resumeStatus = 'dismissed';
      actionable = false;
    } else if (isFromCurrentDevice) {
      resumeStatus = 'local-origin';
      actionable = false;
    } else if (rec?.resumedAt) {
      const progressed = hasProgressedSince(
        h,
        rec.resumedStepCount,
        rec.resumedExportedAt,
        rec.resumedHash,
        fingerprint,
      );
      if (progressed) {
        resumeStatus = 'updated';
        actionable = true;
        deltaSteps = Math.max(0, stepCount - Number(rec.resumedStepCount || 0));
      } else {
        resumeStatus = 'resumed';
        actionable = false;
      }
    } else {
      resumeStatus = 'pending';
      actionable = true;
    }

    items.push({
      handoff: h,
      fingerprint,
      isFromCurrentDevice,
      resumeStatus,
      actionable,
      deltaSteps,
      relayGeneration,
      supersededBy,
      resumedInfo: rec?.resumedAt
        ? {
            resumedAt: rec.resumedAt,
            resumedStepCount: rec.resumedStepCount || 0,
            localConversationId: rec.localConversationId || null,
            localTitle: rec.localTitle || '',
            mode: rec.mode || 'create',
          }
        : null,
    });
  }

  const statusRank = {
    updated: 0,
    pending: 1,
    resumed: 2,
    superseded: 3,
    dismissed: 4,
    'local-origin': 5,
  };
  items.sort((a, b) => {
    const ra = statusRank[a.resumeStatus] ?? 9;
    const rb = statusRank[b.resumeStatus] ?? 9;
    if (ra !== rb) return ra - rb;
    return String(b.handoff.exportedAt || '').localeCompare(String(a.handoff.exportedAt || ''));
  });

  const actionableCount = items.filter((i) => i.actionable).length;
  return {
    items,
    counts: {
      total: items.length,
      actionable: actionableCount,
      archived: items.length - actionableCount,
    },
  };
}

/**
 * Annotate local conversations with relay baton roles (`latest` vs `retired` vs `normal`)
 * so the Share list clearly distinguishes the active relay baton from retired older sessions.
 */
export function annotateLocalConversations({
  localConversations = [],
  resumeHistory = null,
  syncedHandoffs = [],
  settings = {},
}) {
  const history = resumeHistory || createEmptyResumeHistory();
  const deviceId = String(settings?.deviceId || '');

  // Also detect local conversations that already have a newer remote relay baton synced from another device
  const remoteSuccessorByLocalId = new Map();
  for (const h of syncedHandoffs) {
    if (!h || h.sourceDeviceId === deviceId) continue;
    const repId = h.relay?.replacesConversationId;
    if (isSafeConversationId(repId)) {
      remoteSuccessorByLocalId.set(repId, h.metadata?.title || h.conversationId);
    }
  }

  return localConversations.map((c) => {
    const cid = c.conversationId;
    const sup = history.supersededLocals[cid] || null;
    const relay = history.localRelays[cid] || null;
    const remoteSuccessorTitle = remoteSuccessorByLocalId.get(cid) || null;

    if (sup) {
      return {
        ...c,
        relayRole: 'retired',
        relayGeneration: relay?.generation || 1,
        supersededByTitle: sup.supersededByTitle || '更新接力会话',
      };
    }
    if (remoteSuccessorTitle) {
      return {
        ...c,
        relayRole: 'retired',
        relayGeneration: relay?.generation || 1,
        supersededByTitle: remoteSuccessorTitle,
      };
    }
    if (relay) {
      return {
        ...c,
        relayRole: 'latest',
        relayGeneration: relay.generation || 2,
        supersededByTitle: null,
      };
    }
    return {
      ...c,
      relayRole: 'normal',
      relayGeneration: 1,
      supersededByTitle: null,
    };
  });
}
