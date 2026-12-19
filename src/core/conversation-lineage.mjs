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
  };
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
  };
  return sha256Buffer(Buffer.from(JSON.stringify(stable), 'utf8'));
}

/**
 * Load the local-only resume status ledger (`dataDir/resume-history.json`).
 * Never synced to remote storage.
 */
export function loadResumeHistory(paths) {
  const filePath = getResumeHistoryPath(paths);
  const raw = readJsonSafe(filePath, null);
  if (!raw || typeof raw !== 'object') {
    return createEmptyResumeHistory();
  }
  return {
    schemaVersion: RESUME_HISTORY_SCHEMA_VERSION,
    resumedSources:
      raw.resumedSources && typeof raw.resumedSources === 'object' && !Array.isArray(raw.resumedSources)
        ? { ...raw.resumedSources }
        : {},
  };
}

/**
 * Persist the local-only resume status ledger atomically.
 */
export function saveResumeHistory(paths, history) {
  const filePath = getResumeHistoryPath(paths);
  const payload = {
    schemaVersion: RESUME_HISTORY_SCHEMA_VERSION,
    resumedSources: history?.resumedSources || {},
  };
  atomicWriteJson(filePath, payload);
  return payload;
}

/**
 * Record that a remote handoff was resumed (or copied for resume) on this machine
 * so it moves out of the "ready to resume" list and prevents accidental duplicate resumes.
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

  return saveResumeHistory(paths, history);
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
 * Classify every synced handoff into an actionable or archived status:
 * - `updated`: previously resumed on this machine, but source progressed further -> resurfaces
 * - `pending`: from another device, not yet resumed or dismissed -> actionable
 * - `resumed`: already resumed on this machine with no newer source progress -> collapsed
 * - `dismissed`: manually hidden by user (until source updates) -> collapsed
 * - `local-origin`: exported from this machine itself -> collapsed
 */
export function classifySyncedHandoffs({ syncedHandoffs = [], settings = {}, resumeHistory = null }) {
  const history = resumeHistory || createEmptyResumeHistory();
  const deviceId = String(settings?.deviceId || '');

  const items = [];
  for (const h of syncedHandoffs) {
    if (!h || !isSafeConversationId(h.conversationId)) continue;
    const fingerprint = computeHandoffFingerprint(h);
    const isFromCurrentDevice = Boolean(deviceId && h.sourceDeviceId === deviceId);
    const rec = history.resumedSources[h.conversationId] || null;
    const stepCount = Number(h.metadata?.stepCount || 0);

    let resumeStatus = 'pending';
    let actionable = true;
    let deltaSteps = 0;

    if (rec?.dismissed && (!rec.dismissedHash || rec.dismissedHash === fingerprint)) {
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
    dismissed: 3,
    'local-origin': 4,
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
