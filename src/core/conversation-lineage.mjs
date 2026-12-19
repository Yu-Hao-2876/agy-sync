import path from 'node:path';
import { atomicWriteJson, readJsonSafe, sha256Buffer } from './atomic-fs.mjs';

const SAFE_CONV_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{1,127}$/;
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
    localLineage: {},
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
    lineage: handoff.lineage || null,
  };
  return sha256Buffer(Buffer.from(JSON.stringify(stable), 'utf8'));
}

/**
 * Load the local-only resume & lineage ledger (`dataDir/resume-history.json`).
 * Never synced to remote storage.
 *
 * @param {ReturnType<import('./paths.mjs').resolveAgyPaths>} paths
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
    localLineage:
      raw.localLineage && typeof raw.localLineage === 'object' && !Array.isArray(raw.localLineage)
        ? { ...raw.localLineage }
        : {},
  };
}

/**
 * Persist the local-only resume & lineage ledger atomically.
 */
export function saveResumeHistory(paths, history) {
  const filePath = getResumeHistoryPath(paths);
  const payload = {
    schemaVersion: RESUME_HISTORY_SCHEMA_VERSION,
    resumedSources: history?.resumedSources || {},
    localLineage: history?.localLineage || {},
  };
  atomicWriteJson(filePath, payload);
  return payload;
}

/**
 * Normalize lineage fields from a handoff package (backward compatible with v1 packages without lineage).
 *
 * @param {any} handoff
 */
export function normalizeHandoffLineage(handoff) {
  const raw = handoff?.lineage;
  if (!raw || typeof raw !== 'object') {
    return {
      rootId: handoff?.conversationId || '',
      parents: [],
      kind: 'origin',
    };
  }
  const parents = [];
  if (Array.isArray(raw.parents)) {
    for (const p of raw.parents) {
      if (!p || !isSafeConversationId(p.conversationId)) continue;
      parents.push({
        conversationId: p.conversationId,
        sourceDeviceId: String(p.sourceDeviceId || ''),
        sourceDeviceLabel: String(p.sourceDeviceLabel || ''),
        forkedAtStep: Number(p.forkedAtStep || 0),
        forkedAtUserTurn: Number(p.forkedAtUserTurn || 0),
        forkedAtExportedAt: p.forkedAtExportedAt || null,
        forkedAtHash: String(p.forkedAtHash || ''),
      });
    }
  } else if (isSafeConversationId(raw.parentId)) {
    parents.push({
      conversationId: raw.parentId,
      sourceDeviceId: '',
      sourceDeviceLabel: '',
      forkedAtStep: Number(raw.forkedAtStep || 0),
      forkedAtUserTurn: Number(raw.forkedAtUserTurn || 0),
      forkedAtExportedAt: raw.forkedAtExportedAt || null,
      forkedAtHash: String(raw.forkedAtHash || ''),
    });
  }

  const rootId = isSafeConversationId(raw.rootId)
    ? raw.rootId
    : parents[0]?.conversationId || handoff?.conversationId || '';

  return {
    rootId,
    parents,
    kind: raw.kind === 'merge' ? 'merge' : parents.length > 0 ? 'resume' : 'origin',
  };
}

/**
 * Lookup locally recorded lineage for a conversation created on this machine via resume/merge.
 */
export function getLocalConversationLineage(paths, conversationId) {
  if (!isSafeConversationId(conversationId)) return null;
  const history = loadResumeHistory(paths);
  const entry = history.localLineage[conversationId];
  if (!entry || typeof entry !== 'object') return null;
  return {
    rootId: entry.rootId || conversationId,
    parentId: entry.parents?.[0]?.conversationId || null,
    parents: Array.isArray(entry.parents) ? entry.parents : [],
    kind: entry.kind === 'merge' ? 'merge' : 'resume',
  };
}

function buildParentRefFromHandoff(handoff, fingerprint) {
  return {
    conversationId: handoff.conversationId,
    sourceDeviceId: String(handoff.sourceDeviceId || ''),
    sourceDeviceLabel: String(handoff.sourceDeviceLabel || ''),
    forkedAtStep: Number(handoff.metadata?.stepCount || 0),
    forkedAtUserTurn: Number(handoff.metadata?.userTurnCount || 0),
    forkedAtExportedAt: handoff.exportedAt || null,
    forkedAtHash: fingerprint,
  };
}

/**
 * Record that a remote handoff was resumed (or copied for resume) on this machine,
 * and bind the newly created local conversation's lineage if created via Host API.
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
  const normLineage = normalizeHandoffLineage(handoff);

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
    history.localLineage[localConversationId] = {
      rootId: normLineage.rootId || handoff.conversationId,
      parents: [buildParentRefFromHandoff(handoff, fingerprint)],
      kind: 'resume',
      createdAt: nowIso,
    };
  }

  return saveResumeHistory(paths, history);
}

/**
 * Record that multiple diverged (or user-selected) handoffs were merged into one new conversation.
 */
export function recordMergedSources(
  paths,
  { handoffs, localConversationId = null, localTitle = '', mode = 'create', nowIso = new Date().toISOString() },
) {
  const valid = (Array.isArray(handoffs) ? handoffs : []).filter(
    (h) => h && isSafeConversationId(h.conversationId),
  );
  const history = loadResumeHistory(paths);
  if (valid.length === 0) return history;

  const parentRefs = [];
  const rootCounts = new Map();

  for (const h of valid) {
    const fingerprint = computeHandoffFingerprint(h);
    const norm = normalizeHandoffLineage(h);
    const rId = norm.rootId || h.conversationId;
    rootCounts.set(rId, (rootCounts.get(rId) || 0) + 1);
    parentRefs.push(buildParentRefFromHandoff(h, fingerprint));

    history.resumedSources[h.conversationId] = {
      sourceConversationId: h.conversationId,
      resumedAt: nowIso,
      resumedHash: fingerprint,
      resumedStepCount: Number(h.metadata?.stepCount || 0),
      resumedUserTurnCount: Number(h.metadata?.userTurnCount || 0),
      resumedExportedAt: h.exportedAt || null,
      localConversationId: isSafeConversationId(localConversationId) ? localConversationId : null,
      localTitle: String(localTitle || ''),
      mode: mode === 'copy-only' ? 'merge-copy' : 'merge',
      dismissed: false,
      dismissedHash: null,
    };
  }

  // Pick shared rootId if all/most branches belong to the same thread, otherwise primary branch root
  let chosenRootId = normalizeHandoffLineage(valid[0]).rootId || valid[0].conversationId;
  let maxCount = 0;
  for (const [rId, cnt] of rootCounts.entries()) {
    if (cnt > maxCount) {
      maxCount = cnt;
      chosenRootId = rId;
    }
  }

  if (isSafeConversationId(localConversationId)) {
    history.localLineage[localConversationId] = {
      rootId: chosenRootId,
      parents: parentRefs,
      kind: 'merge',
      createdAt: nowIso,
    };
  }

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
 * Analyze all synced conversation handoffs together with local resume history and optional
 * local conversation summaries:
 * 1. Builds per-thread DAG lineage & detects fast-forward superseding vs. true multi-branch divergence
 *    (including when a remote resumed child diverged from a still-active parent on the current machine).
 * 2. Classifies every handoff into an actionable or archived resumeStatus so already-resumed sessions
 *    do not clutter the "ready to resume" list while surfacing source updates and diverged branches.
 *
 * @param {{
 *   syncedHandoffs: any[],
 *   localConversations?: any[],
 *   settings: any,
 *   resumeHistory: ReturnType<typeof loadResumeHistory>,
 * }} opts
 */
export function analyzeSyncedHandoffs({
  syncedHandoffs = [],
  localConversations = [],
  settings = {},
  resumeHistory = null,
}) {
  const history = resumeHistory || createEmptyResumeHistory();
  const deviceId = String(settings?.deviceId || '');
  const deviceLabel = String(settings?.deviceLabel || '本机');

  const nodeMap = new Map();
  const childrenMap = new Map();

  for (const h of syncedHandoffs) {
    if (!h || !isSafeConversationId(h.conversationId)) continue;
    const fingerprint = computeHandoffFingerprint(h);
    const lineage = normalizeHandoffLineage(h);
    const node = {
      handoff: h,
      source: 'synced',
      conversationId: h.conversationId,
      fingerprint,
      lineage,
      rootId: lineage.rootId || h.conversationId,
      isFromCurrentDevice: h.sourceDeviceId === deviceId,
      stepCount: Number(h.metadata?.stepCount || 0),
      exportedAt: h.exportedAt || null,
    };
    nodeMap.set(h.conversationId, node);
    if (!childrenMap.has(h.conversationId)) childrenMap.set(h.conversationId, []);
  }

  // Synthesize virtual local nodes for local conversations that are referenced as parents/siblings
  // of synced handoffs (so divergence is detected even if the current machine didn't cache its own
  // handoff inside synced-conversations/).
  const referencedIds = new Set();
  for (const node of nodeMap.values()) {
    if (node.rootId) referencedIds.add(node.rootId);
    for (const p of node.lineage.parents) referencedIds.add(p.conversationId);
  }
  for (const localConv of Array.isArray(localConversations) ? localConversations : []) {
    const cid = localConv?.conversationId;
    if (!isSafeConversationId(cid) || nodeMap.has(cid)) continue;
    const localLin = history.localLineage[cid] || null;
    const localRoot = localLin?.rootId || cid;
    const isLinked =
      referencedIds.has(cid) ||
      referencedIds.has(localRoot) ||
      (localLin?.parents || []).some((p) => nodeMap.has(p.conversationId));
    if (!isLinked) continue;

    const syntheticHandoff = {
      conversationId: cid,
      sourceDeviceId: deviceId,
      sourceDeviceLabel: `${deviceLabel}（本机）`,
      exportedAt: localConv.updatedAt || null,
      metadata: {
        title: localConv.title || cid,
        stepCount: Number(localConv.stepCount || 0),
        userTurnCount: 0,
      },
      workspace: {
        projectName: localConv.projectName || '',
        gitBranch: '',
      },
      progress: {
        currentFocus: '',
      },
      lineage: localLin
        ? {
            rootId: localLin.rootId || cid,
            parents: localLin.parents || [],
            kind: localLin.kind || 'resume',
          }
        : null,
    };
    const lineage = normalizeHandoffLineage(syntheticHandoff);
    const node = {
      handoff: syntheticHandoff,
      source: 'local',
      conversationId: cid,
      fingerprint: '',
      lineage,
      rootId: lineage.rootId || cid,
      isFromCurrentDevice: true,
      stepCount: Number(localConv.stepCount || 0),
      exportedAt: localConv.updatedAt || null,
    };
    nodeMap.set(cid, node);
    if (!childrenMap.has(cid)) childrenMap.set(cid, []);
  }

  // Build parent -> children edges among currently present synced handoffs
  for (const node of nodeMap.values()) {
    for (const parentRef of node.lineage.parents) {
      if (!childrenMap.has(parentRef.conversationId)) {
        childrenMap.set(parentRef.conversationId, []);
      }
      childrenMap.get(parentRef.conversationId).push({
        childNode: node,
        parentRef,
      });
    }
  }

  // Group nodes into connected thread families (union-find over rootId & parent links)
  const ufParent = new Map();
  const find = (x) => {
    if (!ufParent.has(x)) ufParent.set(x, x);
    let cur = x;
    while (ufParent.get(cur) !== cur) cur = ufParent.get(cur);
    let walk = x;
    while (ufParent.get(walk) !== cur) {
      const next = ufParent.get(walk);
      ufParent.set(walk, cur);
      walk = next;
    }
    return cur;
  };
  const union = (a, b) => {
    if (!a || !b) return;
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) ufParent.set(rb, ra);
  };

  for (const node of nodeMap.values()) {
    find(node.conversationId);
    if (node.rootId) union(node.conversationId, node.rootId);
    for (const p of node.lineage.parents) {
      union(node.conversationId, p.conversationId);
    }
  }

  /** @type {Map<string, any[]>} */
  const groupsMap = new Map();
  for (const node of nodeMap.values()) {
    const key = find(node.conversationId);
    if (!groupsMap.has(key)) groupsMap.set(key, []);
    groupsMap.get(key).push(node);
  }

  // Analyze each thread group: superseded (fast-forward) vs active heads (diverged if >= 2)
  const supersededByMap = new Map();
  const divergedBranchIds = new Set();
  const divergedThreads = [];
  const nodeThreadRootMap = new Map();

  for (const groupNodes of groupsMap.values()) {
    // Pick canonical rootId for display
    const rootNode =
      groupNodes.find((n) => n.lineage.parents.length === 0) ||
      [...groupNodes].sort((a, b) => String(a.exportedAt || '').localeCompare(String(b.exportedAt || '')))[0];
    const threadRootId = rootNode?.rootId || rootNode?.conversationId || '';
    for (const n of groupNodes) {
      nodeThreadRootMap.set(n.conversationId, threadRootId);
    }

    const activeHeads = [];
    for (const node of groupNodes) {
      const edges = childrenMap.get(node.conversationId) || [];
      if (edges.length === 0) {
        activeHeads.push(node);
        continue;
      }

      // Check whether this parent node progressed AFTER every child forked from it
      let progressedAfterAllChildren = true;
      let latestCleanSuccessor = null;
      for (const { childNode, parentRef } of edges) {
        const parentMoved = hasProgressedSince(
          node.handoff,
          parentRef.forkedAtStep,
          parentRef.forkedAtExportedAt,
          parentRef.forkedAtHash,
          node.fingerprint,
        );
        if (!parentMoved) {
          progressedAfterAllChildren = false;
          if (
            !latestCleanSuccessor ||
            String(childNode.exportedAt || '') > String(latestCleanSuccessor.exportedAt || '')
          ) {
            latestCleanSuccessor = childNode;
          }
        }
      }

      if (progressedAfterAllChildren) {
        // Parent kept growing after child forked -> true divergence! Both parent and child are active heads.
        activeHeads.push(node);
      } else if (latestCleanSuccessor) {
        supersededByMap.set(node.conversationId, {
          conversationId: latestCleanSuccessor.conversationId,
          title: latestCleanSuccessor.handoff.metadata?.title || latestCleanSuccessor.conversationId,
          sourceDeviceLabel: latestCleanSuccessor.handoff.sourceDeviceLabel || '',
          kind: latestCleanSuccessor.lineage.kind,
        });
      }
    }

    // If a thread has >= 2 active unmerged heads, flag as a diverged thread
    if (activeHeads.length >= 2) {
      activeHeads.sort((a, b) => String(b.exportedAt || '').localeCompare(String(a.exportedAt || '')));
      for (const head of activeHeads) {
        divergedBranchIds.add(head.conversationId);
      }
      const baseTitle =
        rootNode?.handoff?.metadata?.title?.replace(/^(\[续\]|\[合\])\s*/, '') ||
        activeHeads[0].handoff.metadata?.title ||
        '分叉对话';
      divergedThreads.push({
        threadRootId,
        title: baseTitle,
        branchCount: activeHeads.length,
        branchIds: activeHeads.map((n) => n.conversationId),
        branches: activeHeads.map((n) => ({
          conversationId: n.conversationId,
          source: n.source || 'synced',
          title: n.handoff.metadata?.title || n.conversationId,
          sourceDeviceId: n.handoff.sourceDeviceId,
          sourceDeviceLabel: n.handoff.sourceDeviceLabel,
          isFromCurrentDevice: n.isFromCurrentDevice,
          stepCount: n.stepCount,
          userTurnCount: Number(n.handoff.metadata?.userTurnCount || 0),
          exportedAt: n.exportedAt,
          projectName: n.handoff.workspace?.projectName || '',
          gitBranch: n.handoff.workspace?.gitBranch || '',
          currentFocus: n.handoff.progress?.currentFocus || '',
        })),
      });
    }
  }

  // Classify each synced handoff into its 4-state UI bucket
  const items = [];
  for (const h of syncedHandoffs) {
    const node = nodeMap.get(h.conversationId);
    if (!node) continue;

    const rec = history.resumedSources[h.conversationId] || null;
    const supersededBy = supersededByMap.get(h.conversationId) || null;
    const isDivergedBranch = divergedBranchIds.has(h.conversationId);

    let resumeStatus = 'pending';
    let actionable = true;
    let deltaSteps = 0;

    if (supersededBy) {
      resumeStatus = 'superseded';
      actionable = false;
    } else if (rec?.dismissed && (!rec.dismissedHash || rec.dismissedHash === node.fingerprint)) {
      resumeStatus = 'dismissed';
      actionable = false;
    } else if (node.isFromCurrentDevice) {
      resumeStatus = 'local-origin';
      actionable = false;
    } else if (rec?.resumedAt) {
      const progressed = hasProgressedSince(
        h,
        rec.resumedStepCount,
        rec.resumedExportedAt,
        rec.resumedHash,
        node.fingerprint,
      );
      if (progressed) {
        resumeStatus = 'updated';
        actionable = true;
        deltaSteps = Math.max(0, node.stepCount - Number(rec.resumedStepCount || 0));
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
      fingerprint: node.fingerprint,
      lineage: node.lineage,
      threadRootId: nodeThreadRootMap.get(h.conversationId) || node.rootId,
      isFromCurrentDevice: node.isFromCurrentDevice,
      resumeStatus,
      actionable,
      deltaSteps,
      supersededBy,
      isDivergedBranch,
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

  // Sort actionable items: updated first, then newest exportedAt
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

  divergedThreads.sort((a, b) => {
    const ta = a.branches[0]?.exportedAt || '';
    const tb = b.branches[0]?.exportedAt || '';
    return String(tb).localeCompare(String(ta));
  });

  const actionableCount = items.filter((i) => i.actionable).length;
  return {
    items,
    divergedThreads,
    counts: {
      total: items.length,
      actionable: actionableCount,
      archived: items.length - actionableCount,
      divergedThreads: divergedThreads.length,
    },
  };
}
