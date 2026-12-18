import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteJson, readJsonSafe, unlinkSafe } from './atomic-fs.mjs';
import { resolveInside } from './paths.mjs';

export const DEFAULT_ENABLED_MODULES = Object.freeze([
  'soul',
  'core-rules',
  'plugin-configs',
  'meme-collection',
  'plugin-roster',
  'conversations',
]);

function randomHex(bytes = 4) {
  return crypto.randomBytes(bytes).toString('hex');
}

function normalizeCompactLevel(value, fallback = 'balanced') {
  return ['ultra', 'balanced', 'detailed'].includes(value) ? value : fallback;
}

function normalizeAutoSyncInterval(value, fallback = 15) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(180, Math.max(5, Math.round(n)));
}

/**
 * Load or initialize anonymous device settings.
 * Privacy rule: NEVER collects OS username or real hostname automatically.
 *
 * @param {ReturnType<import('./paths.mjs').resolveAgyPaths>} paths
 */
export function loadSettings(paths) {
  const existing = readJsonSafe(paths.settingsFile, null);
  if (existing && typeof existing === 'object' && existing.deviceId) {
    return {
      schemaVersion: 1,
      deviceId: String(existing.deviceId),
      deviceLabel: String(existing.deviceLabel || `Device-${String(existing.deviceId).slice(-4).toUpperCase()}`),
      activeProfileId: existing.activeProfileId || null,
      enabledModules: Array.isArray(existing.enabledModules)
        ? existing.enabledModules.map(String)
        : [...DEFAULT_ENABLED_MODULES],
      maxRollbackSnapshots: Math.min(10, Math.max(1, Number(existing.maxRollbackSnapshots || 3))),
      legacyHomeAliases: Array.isArray(existing.legacyHomeAliases)
        ? existing.legacyHomeAliases.map(String).filter(Boolean)
        : [],
      customRules: Array.isArray(existing.customRules) ? existing.customRules : [],
      dirtyReminderEnabled: existing.dirtyReminderEnabled !== undefined ? Boolean(existing.dirtyReminderEnabled) : true,
      syncOnOpen: Boolean(existing.syncOnOpen),
      autoSyncEnabled: Boolean(existing.autoSyncEnabled),
      autoSyncIntervalMinutes: normalizeAutoSyncInterval(existing.autoSyncIntervalMinutes, 15),
      selectedConversationIds: Array.isArray(existing.selectedConversationIds)
        ? [...new Set(existing.selectedConversationIds.map(String).filter(Boolean))]
        : [],
      conversationCompactLevel: normalizeCompactLevel(existing.conversationCompactLevel, 'balanced'),
    };
  }

  const deviceId = `dev_${randomHex(4)}`;
  const initial = {
    schemaVersion: 1,
    deviceId,
    deviceLabel: `Device-${deviceId.slice(-4).toUpperCase()}`,
    activeProfileId: null,
    enabledModules: [...DEFAULT_ENABLED_MODULES],
    maxRollbackSnapshots: 3,
    legacyHomeAliases: [],
    customRules: [],
    dirtyReminderEnabled: true,
    syncOnOpen: false,
    autoSyncEnabled: false,
    autoSyncIntervalMinutes: 15,
    selectedConversationIds: [],
    conversationCompactLevel: 'balanced',
  };
  atomicWriteJson(paths.settingsFile, initial);
  return initial;
}

/**
 * Save updated settings.
 * @param {ReturnType<import('./paths.mjs').resolveAgyPaths>} paths
 * @param {Partial<ReturnType<typeof loadSettings>>} patch
 */
export function updateSettings(paths, patch) {
  const current = loadSettings(paths);
  const next = {
    ...current,
    ...(patch.deviceLabel !== undefined ? { deviceLabel: String(patch.deviceLabel).trim().slice(0, 48) || current.deviceLabel } : {}),
    ...(patch.activeProfileId !== undefined ? { activeProfileId: patch.activeProfileId ? String(patch.activeProfileId) : null } : {}),
    ...(Array.isArray(patch.enabledModules) ? { enabledModules: [...new Set(patch.enabledModules.map(String))] } : {}),
    ...(patch.maxRollbackSnapshots !== undefined
      ? { maxRollbackSnapshots: Math.min(10, Math.max(1, Number(patch.maxRollbackSnapshots) || 3)) }
      : {}),
    ...(Array.isArray(patch.legacyHomeAliases)
      ? { legacyHomeAliases: [...new Set(patch.legacyHomeAliases.map((s) => String(s).trim()).filter(Boolean))] }
      : {}),
    ...(Array.isArray(patch.customRules) ? { customRules: patch.customRules } : {}),
    ...(patch.dirtyReminderEnabled !== undefined ? { dirtyReminderEnabled: Boolean(patch.dirtyReminderEnabled) } : {}),
    ...(patch.syncOnOpen !== undefined ? { syncOnOpen: Boolean(patch.syncOnOpen) } : {}),
    ...(patch.autoSyncEnabled !== undefined ? { autoSyncEnabled: Boolean(patch.autoSyncEnabled) } : {}),
    ...(patch.autoSyncIntervalMinutes !== undefined
      ? { autoSyncIntervalMinutes: normalizeAutoSyncInterval(patch.autoSyncIntervalMinutes, current.autoSyncIntervalMinutes) }
      : {}),
    ...(Array.isArray(patch.selectedConversationIds)
      ? { selectedConversationIds: [...new Set(patch.selectedConversationIds.map(String).filter(Boolean))] }
      : {}),
    ...(patch.conversationCompactLevel !== undefined
      ? { conversationCompactLevel: normalizeCompactLevel(patch.conversationCompactLevel, current.conversationCompactLevel) }
      : {}),
  };
  atomicWriteJson(paths.settingsFile, next);
  return next;
}

function readCredentialsMap(paths) {
  const raw = readJsonSafe(paths.credentialsFile, {});
  return raw && typeof raw === 'object' ? raw : {};
}

function writeCredentialsMap(paths, creds) {
  atomicWriteJson(paths.credentialsFile, creds, { mode: 0o600 });
}

/**
 * Read raw profiles (without credentials).
 * @param {ReturnType<import('./paths.mjs').resolveAgyPaths>} paths
 */
export function listRawProfiles(paths) {
  const doc = readJsonSafe(paths.profilesFile, { schemaVersion: 1, profiles: [] });
  return Array.isArray(doc?.profiles) ? doc.profiles : [];
}

/**
 * Return UI-safe profile list with credentials strictly masked (`hasPassword`, `hasToken`).
 * Never leaks raw transport passwords or PATs to the frontend.
 *
 * @param {ReturnType<import('./paths.mjs').resolveAgyPaths>} paths
 */
export function listPublicProfiles(paths) {
  const profiles = listRawProfiles(paths);
  const creds = readCredentialsMap(paths);
  return profiles.map((p) => {
    const c = creds[p.id] || {};
    return {
      ...p,
      authStatus: {
        hasPassword: Boolean(c.password),
        hasToken: Boolean(c.token),
      },
    };
  });
}

/**
 * Resolve full profile + local credentials for server-side transport execution ONLY.
 * @param {ReturnType<import('./paths.mjs').resolveAgyPaths>} paths
 * @param {string} profileId
 */
export function getProfileWithCredentials(paths, profileId) {
  const profile = listRawProfiles(paths).find((p) => p.id === profileId);
  if (!profile) return null;
  const creds = readCredentialsMap(paths)[profileId] || {};
  return {
    ...profile,
    credentials: {
      password: creds.password || '',
      token: creds.token || '',
    },
  };
}

/**
 * Create or update a sync profile. Secret credentials (`password`, `token`) are stripped
 * from `profiles.json` and stored exclusively in `local-credentials.json`.
 *
 * @param {ReturnType<import('./paths.mjs').resolveAgyPaths>} paths
 * @param {Record<string, any>} input
 */
export function upsertProfile(paths, input) {
  const type = String(input.type || '').trim();
  if (!['folder', 'webdav', 'git'].includes(type)) {
    throw new Error(`Unsupported profile type: "${type}". Must be folder, webdav, or git.`);
  }
  const profiles = listRawProfiles(paths);
  const id = input.id ? String(input.id).trim() : `prof_${randomHex(4)}`;
  const now = new Date().toISOString();
  const idx = profiles.findIndex((p) => p.id === id);
  const prev = idx >= 0 ? profiles[idx] : null;

  const cleanConfig = {};
  if (type === 'folder') {
    cleanConfig.dirPath = String(input.config?.dirPath || '').trim();
    cleanConfig.slotName = String(input.config?.slotName || 'agy-sync-vault').trim() || 'agy-sync-vault';
  } else if (type === 'webdav') {
    cleanConfig.endpoint = String(input.config?.endpoint || '').trim().replace(/\/+$/, '');
    cleanConfig.remotePath = String(input.config?.remotePath || '/agy-sync').trim() || '/agy-sync';
    cleanConfig.username = String(input.config?.username || '').trim();
    cleanConfig.preset = String(input.config?.preset || 'custom').trim();
  } else if (type === 'git') {
    cleanConfig.repoUrl = String(input.config?.repoUrl || '').trim();
    cleanConfig.branch = String(input.config?.branch || 'main').trim() || 'main';
    cleanConfig.subdir = String(input.config?.subdir || '').trim().replace(/^\/+|\/+$/g, '');
    cleanConfig.username = String(input.config?.username || '').trim();
    cleanConfig.authMode = String(input.config?.authMode || 'token').trim();
  }

  const record = {
    id,
    name: String(input.name || prev?.name || `${type.toUpperCase()} Sync`).trim().slice(0, 64),
    type,
    config: cleanConfig,
    createdAt: prev?.createdAt || now,
    updatedAt: now,
    lastSyncAt: prev?.lastSyncAt || null,
    lastSyncSummary: prev?.lastSyncSummary || null,
  };

  if (idx >= 0) {
    profiles[idx] = record;
  } else {
    profiles.push(record);
  }
  atomicWriteJson(paths.profilesFile, { schemaVersion: 1, profiles });

  // Update local credentials only when explicitly supplied (blank string preserves existing unless clearAuth is true)
  const creds = readCredentialsMap(paths);
  const prevCred = creds[id] || {};
  const nextCred = { ...prevCred };
  if (input.clearAuth) {
    delete nextCred.password;
    delete nextCred.token;
  } else {
    if (typeof input.credentials?.password === 'string' && input.credentials.password.length > 0) {
      nextCred.password = input.credentials.password;
    }
    if (typeof input.credentials?.token === 'string' && input.credentials.token.length > 0) {
      nextCred.token = input.credentials.token;
    }
  }
  if (Object.keys(nextCred).length > 0) {
    creds[id] = nextCred;
  } else {
    delete creds[id];
  }
  writeCredentialsMap(paths, creds);

  // Set active profile automatically if none is selected
  const settings = loadSettings(paths);
  if (!settings.activeProfileId) {
    updateSettings(paths, { activeProfileId: id });
  }

  return {
    ...record,
    authStatus: {
      hasPassword: Boolean(nextCred.password),
      hasToken: Boolean(nextCred.token),
    },
  };
}

/**
 * Record last sync metadata on a profile.
 */
export function markProfileSynced(paths, profileId, summary) {
  const profiles = listRawProfiles(paths);
  const idx = profiles.findIndex((p) => p.id === profileId);
  if (idx < 0) return;
  profiles[idx] = {
    ...profiles[idx],
    lastSyncAt: new Date().toISOString(),
    lastSyncSummary: summary,
  };
  atomicWriteJson(paths.profilesFile, { schemaVersion: 1, profiles });
}

/**
 * Delete a profile along with its isolated local credentials, sync state, and git workspace.
 */
export function deleteProfile(paths, profileId) {
  const profiles = listRawProfiles(paths);
  const next = profiles.filter((p) => p.id !== profileId);
  if (next.length === profiles.length) return false;
  atomicWriteJson(paths.profilesFile, { schemaVersion: 1, profiles: next });

  const creds = readCredentialsMap(paths);
  if (creds[profileId]) {
    delete creds[profileId];
    writeCredentialsMap(paths, creds);
  }

  try {
    unlinkSafe(resolveInside(paths.stateDir, `${profileId}.json`));
  } catch {
    // Ignore
  }
  try {
    const gitDir = resolveInside(paths.gitWorkspacesDir, profileId);
    if (fs.existsSync(gitDir)) {
      fs.rmSync(gitDir, { recursive: true, force: true });
    }
  } catch {
    // Ignore
  }

  const settings = loadSettings(paths);
  if (settings.activeProfileId === profileId) {
    updateSettings(paths, { activeProfileId: next[0]?.id || null });
  }
  return true;
}

/**
 * Load per-profile three-way sync ledger (`baseHashes`).
 * @param {ReturnType<import('./paths.mjs').resolveAgyPaths>} paths
 * @param {string} profileId
 */
export function loadSyncState(paths, profileId) {
  const statePath = resolveInside(paths.stateDir, `${profileId}.json`);
  const doc = readJsonSafe(statePath, null);
  if (doc && typeof doc === 'object' && doc.files && typeof doc.files === 'object') {
    return doc;
  }
  return { schemaVersion: 1, profileId, updatedAt: null, files: {} };
}

/**
 * Save per-profile three-way sync ledger.
 * @param {ReturnType<import('./paths.mjs').resolveAgyPaths>} paths
 * @param {string} profileId
 * @param {{ files: Record<string, { hash: string, size?: number, syncedAt?: string }> }} state
 */
export function saveSyncState(paths, profileId, state) {
  const statePath = resolveInside(paths.stateDir, `${profileId}.json`);
  atomicWriteJson(statePath, {
    schemaVersion: 1,
    profileId,
    updatedAt: new Date().toISOString(),
    files: state.files || {},
  });
}
