#!/usr/bin/env node
import { timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { resolveAgyPaths } from '../../src/core/paths.mjs';
import { readJsonSafe } from '../../src/core/atomic-fs.mjs';
import {
  loadSettings,
  updateSettings,
  listPublicProfiles,
  getProfileWithCredentials,
  upsertProfile,
  deleteProfile,
  loadSyncState,
} from '../../src/core/profile-store.mjs';
import {
  listRollbackSnapshots,
  restoreRollbackSnapshot,
  deleteRollbackSnapshot,
  clearAllRollbackSnapshots,
} from '../../src/core/rollback.mjs';
import {
  scanLocalModules,
  planSync,
  toPublicPlan,
  executeSync,
  exportPortableBundle,
  previewPortableBundleImport,
  applyPortableBundleImport,
} from '../../src/core/sync-engine.mjs';
import {
  createTransport,
  detectCloudFolders,
  WEBDAV_PRESETS,
} from '../../src/transports/index.mjs';
import { listModuleDescriptors, comparePluginRoster } from '../../src/modules/registry.mjs';
import {
  COMPACT_PRESETS,
  listLocalConversations,
  buildConversationHandoff,
} from '../../src/core/conversation-compactor.mjs';
import {
  listLocalProjects,
  matchLocalProject,
  resumeConversation,
  mergeAndResumeConversations,
} from '../../src/core/conversation-resume.mjs';
import {
  analyzeSyncedHandoffs,
  loadResumeHistory,
  setSourceDismissed,
} from '../../src/core/conversation-lineage.mjs';
import {
  listSyncedConversationHandoffs,
  loadSyncedConversationHandoff,
} from '../../src/modules/conversations.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_WEB_DIR = path.join(__dirname, 'web');
const MAX_BODY_BYTES = 35 * 1024 * 1024; // Supports base64-encoded portable ZIP bundles
const MAX_RING_LOGS = 40;

const STATIC_ROUTES = Object.freeze({
  '/': { file: 'index.html', contentType: 'text/html; charset=utf-8' },
  '/index.html': { file: 'index.html', contentType: 'text/html; charset=utf-8' },
  '/styles.css': { file: 'styles.css', contentType: 'text/css; charset=utf-8' },
  '/app.mjs': { file: 'app.mjs', contentType: 'application/javascript; charset=utf-8' },
});

function buildDevPreloadScript(defaultToken = '') {
  const cfg = JSON.stringify({ token: String(defaultToken || '') });
  return `(function () {
  var cfg = ${cfg};
  var params = new URLSearchParams(window.location.search);
  var token = params.get('token') || cfg.token || '';
  window.sidecar = {
    getToken: function () { return token; },
    fetch: function (url, options) {
      var opts = Object.assign({}, options || {});
      var headers = Object.assign({}, opts.headers || {});
      if (token) headers['x-sidecar-token'] = token;
      opts.headers = headers;
      return window.fetch(url, opts);
    }
  };
  window.addEventListener('message', function (event) {
    if (event.data && event.data.type === 'theme-change') {
      var vars = (event.data.payload && event.data.payload.cssVariables) || {};
      Object.keys(vars).forEach(function (k) {
        document.documentElement.style.setProperty(k, vars[k]);
      });
    }
  });
})();`;
}

function safeTokenMatch(expected, provided) {
  if (!expected) return true;
  if (!provided || typeof provided !== 'string') return false;
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(provided, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function moduleIdFromLogicalPath(logicalPath) {
  const idx = String(logicalPath || '').indexOf('/');
  return idx > 0 ? logicalPath.slice(0, idx) : '';
}

/**
 * Pure local dirty check (zero network calls, zero disk writes).
 * Compares currently enabled local module files against the active profile's sync ledger.
 *
 * @param {{
 *   paths: ReturnType<import('../../src/core/paths.mjs').resolveAgyPaths>,
 *   settings: ReturnType<typeof loadSettings>,
 *   scan?: Awaited<ReturnType<typeof scanLocalModules>> | null,
 *   profile?: Record<string, any> | null,
 *   profileId?: string | null,
 * }} opts
 */
export async function computeLocalDirty({ paths, settings, scan = null, profile = null, profileId = null }) {
  const checkedAt = new Date().toISOString();
  const targetProfileId = profile?.id || profileId || settings?.activeProfileId || null;
  if (!targetProfileId) {
    return {
      hasChanges: false,
      added: [],
      modified: [],
      deleted: [],
      total: 0,
      checkedAt,
      neverSynced: false,
    };
  }

  const enabledModules = Array.isArray(settings?.enabledModules) ? settings.enabledModules : [];
  const enabledSet = new Set(enabledModules);
  const localScan = scan || (await scanLocalModules({ paths, settings, enabledModules }));
  const ledger = loadSyncState(paths, targetProfileId);
  const baseFiles = ledger.files || {};

  const added = [];
  const modified = [];
  const deleted = [];
  let localEnabledCount = 0;

  for (const [logicalPath, entry] of localScan.files.entries()) {
    const modId = entry?.moduleId || moduleIdFromLogicalPath(logicalPath);
    if (!enabledSet.has(modId) || modId === 'plugin-roster') continue;
    localEnabledCount += 1;

    const base = baseFiles[logicalPath];
    if (!base) {
      added.push(logicalPath);
    } else if (base.hash !== entry.hash) {
      modified.push(logicalPath);
    }
  }

  for (const logicalPath of Object.keys(baseFiles)) {
    const modId = moduleIdFromLogicalPath(logicalPath);
    if (!enabledSet.has(modId) || modId === 'plugin-roster') continue;
    if (!localScan.files.has(logicalPath)) {
      deleted.push(logicalPath);
    }
  }

  added.sort((a, b) => a.localeCompare(b));
  modified.sort((a, b) => a.localeCompare(b));
  deleted.sort((a, b) => a.localeCompare(b));

  const total = added.length + modified.length + deleted.length;
  const hasNeverSynced =
    !profile?.lastSyncAt &&
    !ledger.updatedAt &&
    Object.keys(baseFiles).length === 0 &&
    localEnabledCount > 0;

  return {
    hasChanges: total > 0,
    added,
    modified,
    deleted,
    total,
    checkedAt,
    neverSynced: hasNeverSynced,
  };
}

/**
 * Create stateless controller for AGY Sync Studio.
 * Holds zero cached file payloads in RAM and writes zero disk log files.
 *
 * @param {{ homeDir?: string, dataDir?: string, env?: Record<string, string | undefined>, webDir?: string }} [opts]
 */
export function createSyncController(opts = {}) {
  const paths = resolveAgyPaths({
    homeDir: opts.homeDir,
    dataDir: opts.dataDir,
    env: opts.env || process.env,
  });
  const webDir = opts.webDir || DEFAULT_WEB_DIR;

  // Bounded in-memory ring log (zero disk log accumulation)
  const logs = [];
  const pushLog = (level, message) => {
    logs.unshift({
      at: new Date().toISOString(),
      level,
      message: String(message || '').slice(0, 300),
    });
    if (logs.length > MAX_RING_LOGS) logs.length = MAX_RING_LOGS;
  };

  const readStatic = (routePath) => {
    const entry = STATIC_ROUTES[routePath];
    if (!entry) return null;
    const abs = path.join(webDir, entry.file);
    if (!fs.existsSync(abs)) return null;
    return {
      status: 200,
      contentType: entry.contentType,
      headers: {
        'Cache-Control': 'no-store, no-cache, must-revalidate',
        Pragma: 'no-cache',
      },
      body: fs.readFileSync(abs, 'utf8'),
    };
  };

  const resolveActiveProfile = (profileId) => {
    const settings = loadSettings(paths);
    const id = profileId || settings.activeProfileId;
    if (!id) {
      throw new Error('No sync target configured yet. Please add a Cloud Folder, WebDAV, or Git target first.');
    }
    const profile = getProfileWithCredentials(paths, id);
    if (!profile) {
      throw new Error(`Sync profile not found: ${id}`);
    }
    return { settings, profile };
  };

  // In-memory mutex & lightweight interval scheduler (only alive while Sidecar runs)
  let syncInFlight = false;
  let autoSyncTimer = null;
  const autoSyncState = {
    lastAutoSyncAt: null,
    lastAutoStatus: 'idle',
    lastAutoSummary: null,
    nextAutoSyncAt: null,
  };

  const getAutoSyncStatus = (settings = loadSettings(paths)) => ({
    enabled: Boolean(settings.autoSyncEnabled),
    syncOnOpen: Boolean(settings.syncOnOpen),
    intervalMinutes: settings.autoSyncIntervalMinutes,
    running: syncInFlight,
    lastAutoSyncAt: autoSyncState.lastAutoSyncAt,
    lastAutoStatus: autoSyncState.lastAutoStatus,
    lastAutoSummary: autoSyncState.lastAutoSummary,
    nextAutoSyncAt: autoSyncState.nextAutoSyncAt,
  });

  const rescheduleAutoSync = (settings = loadSettings(paths)) => {
    if (autoSyncTimer) {
      clearInterval(autoSyncTimer);
      autoSyncTimer = null;
    }
    if (!settings.autoSyncEnabled || !settings.activeProfileId) {
      autoSyncState.nextAutoSyncAt = null;
      return;
    }
    const profile = getProfileWithCredentials(paths, settings.activeProfileId);
    if (!profile || profile.type === 'bundle') {
      autoSyncState.nextAutoSyncAt = null;
      return;
    }
    const intervalMinutes = Math.min(180, Math.max(5, Math.round(Number(settings.autoSyncIntervalMinutes) || 15)));
    const intervalMs = intervalMinutes * 60 * 1000;
    autoSyncState.nextAutoSyncAt = new Date(Date.now() + intervalMs).toISOString();
    autoSyncTimer = setInterval(() => {
      void runAutoSyncOnce('timer');
    }, intervalMs);
    autoSyncTimer.unref?.();
  };

  const runAutoSyncOnce = async (reason = 'timer') => {
    const settings = loadSettings(paths);
    if (reason === 'timer' && !settings.autoSyncEnabled) {
      return { triggered: false, skippedReason: 'autoSync-disabled', autoSync: getAutoSyncStatus(settings) };
    }
    if (reason === 'open' && !settings.syncOnOpen) {
      return { triggered: false, skippedReason: 'syncOnOpen-disabled', autoSync: getAutoSyncStatus(settings) };
    }
    if (syncInFlight) {
      return { triggered: false, skippedReason: 'sync-in-flight', autoSync: getAutoSyncStatus(settings) };
    }
    if (reason === 'open' && autoSyncState.lastAutoStatus === 'conflicts') {
      return { triggered: false, skippedReason: 'pending-conflicts', autoSync: getAutoSyncStatus(settings) };
    }
    if (!settings.activeProfileId) {
      autoSyncState.lastAutoStatus = 'skipped';
      autoSyncState.lastAutoSummary = '尚未配置同步目标';
      return { triggered: false, skippedReason: 'no-active-profile', autoSync: getAutoSyncStatus(settings) };
    }

    const profile = getProfileWithCredentials(paths, settings.activeProfileId);
    if (!profile) {
      autoSyncState.lastAutoStatus = 'skipped';
      autoSyncState.lastAutoSummary = '当前同步目标不存在';
      return { triggered: false, skippedReason: 'profile-not-found', autoSync: getAutoSyncStatus(settings) };
    }
    if (profile.type === 'bundle') {
      autoSyncState.lastAutoStatus = 'skipped';
      autoSyncState.lastAutoSummary = '便携迁移包不支持无人值守自动同步';
      pushLog('info', `Auto-sync skipped (${reason}): bundle profile requires manual import/export`);
      return { triggered: false, skippedReason: 'bundle-unsupported', autoSync: getAutoSyncStatus(settings) };
    }

    syncInFlight = true;
    try {
      const transport = createTransport(profile, { gitWorkspacesDir: paths.gitWorkspacesDir });
      const result = await executeSync({
        paths,
        settings,
        profile,
        transport,
        mode: 'bidirectional',
        enabledModules: settings.enabledModules,
      });

      autoSyncState.lastAutoSyncAt = new Date().toISOString();
      if (result.status === 'conflicts') {
        autoSyncState.lastAutoStatus = 'conflicts';
        autoSyncState.lastAutoSummary = `发现 ${result.plan.conflicts.length} 处冲突，已暂停等待处理`;
        pushLog('warn', `Auto-sync (${reason}, ${profile.name}) paused: ${result.plan.conflicts.length} conflict(s)`);
      } else {
        const s = result.summary;
        autoSyncState.lastAutoStatus = 'synced';
        autoSyncState.lastAutoSummary = `+${s.pushed} 上传 · ${s.pulled} 拉取 · ${s.merged} 合并`;
        pushLog(
          'info',
          `Auto-synced (${reason}, "${profile.name}") in ${result.durationMs}ms: +${s.pushed} push, ${s.pulled} pull, ${s.merged} merged`,
        );
      }

      const refreshedSettings = loadSettings(paths);
      if (refreshedSettings.autoSyncEnabled && autoSyncTimer) {
        const intervalMs = refreshedSettings.autoSyncIntervalMinutes * 60 * 1000;
        autoSyncState.nextAutoSyncAt = new Date(Date.now() + intervalMs).toISOString();
      }

      const profilesAfter = listPublicProfiles(paths);
      const activeAfter = profilesAfter.find((p) => p.id === refreshedSettings.activeProfileId) || null;
      const localDirty = await computeLocalDirty({
        paths,
        settings: refreshedSettings,
        profile: activeAfter,
      });

      return {
        triggered: true,
        result,
        localDirty,
        autoSync: getAutoSyncStatus(refreshedSettings),
        profiles: profilesAfter,
        rollbacks: listRollbackSnapshots(paths.backupsDir),
      };
    } catch (err) {
      const msg = err?.message || String(err);
      autoSyncState.lastAutoSyncAt = new Date().toISOString();
      autoSyncState.lastAutoStatus = 'error';
      autoSyncState.lastAutoSummary = msg;
      pushLog('error', `Auto-sync (${reason}) failed: ${msg}`);
      return {
        triggered: false,
        skippedReason: 'error',
        error: msg,
        autoSync: getAutoSyncStatus(loadSettings(paths)),
      };
    } finally {
      syncInFlight = false;
    }
  };

  rescheduleAutoSync(loadSettings(paths));

  const postHandlers = new Map([
    [
      '/api/bootstrap',
      async () => {
        const settings = loadSettings(paths);
        const profiles = listPublicProfiles(paths);
        const allDescriptors = listModuleDescriptors();
        const scan = await scanLocalModules({
          paths,
          settings,
          enabledModules: allDescriptors.map((m) => m.id),
        });
        const statsById = new Map(scan.modules.map((m) => [m.id, m]));
        const enabledSet = new Set(settings.enabledModules);
        const modules = allDescriptors.map((desc) => {
          const stat = statsById.get(desc.id) || {
            fileCount: 0,
            totalBytes: 0,
            skippedCount: 0,
            redactionCount: 0,
          };
          return {
            ...desc,
            enabled: enabledSet.has(desc.id),
            fileCount: stat.fileCount,
            totalBytes: stat.totalBytes,
            skippedCount: stat.skippedCount,
            redactionCount: stat.redactionCount,
          };
        });

        const lastRemoteRoster = readJsonSafe(path.join(paths.dataDir, 'last-remote-roster.json'), null);
        const rosterComparison =
          scan.localRoster && lastRemoteRoster
            ? comparePluginRoster(scan.localRoster, lastRemoteRoster)
            : null;

        const rssMb = Math.round((process.memoryUsage().rss / (1024 * 1024)) * 10) / 10;
        const activeProfile = profiles.find((p) => p.id === settings.activeProfileId) || null;
        const localDirty = await computeLocalDirty({
          paths,
          settings,
          scan,
          profile: activeProfile,
        });

        return {
          ok: true,
          settings,
          profiles,
          modules,
          redactionAudit: scan.redactionAudit,
          cloudFolders: detectCloudFolders({ homeDir: paths.homeDir, env: opts.env || process.env }),
          webdavPresets: WEBDAV_PRESETS,
          rollbacks: listRollbackSnapshots(paths.backupsDir),
          localRoster: scan.localRoster,
          remoteRoster: lastRemoteRoster,
          rosterComparison,
          localDirty,
          autoSync: getAutoSyncStatus(settings),
          runtimeHealth: {
            rssMb,
            tokenOverhead: 0,
            invasivePatches: false,
            nodeVersion: process.version,
          },
          recentLogs: logs.slice(0, 20),
        };
      },
    ],
    [
      '/api/sync/local-status',
      async () => {
        const settings = loadSettings(paths);
        const profiles = listPublicProfiles(paths);
        const activeProfile = profiles.find((p) => p.id === settings.activeProfileId) || null;
        const localDirty = await computeLocalDirty({
          paths,
          settings,
          profile: activeProfile,
        });
        return {
          ok: true,
          localDirty,
          autoSync: getAutoSyncStatus(settings),
        };
      },
    ],
    [
      '/api/sync/auto-trigger',
      async (body = {}) => {
        const reason = body.reason === 'open' ? 'open' : 'manual';
        const outcome = await runAutoSyncOnce(reason);
        return {
          ok: true,
          ...outcome,
        };
      },
    ],
    [
      '/api/settings/update',
      async (body = {}) => {
        const updated = updateSettings(paths, body);
        rescheduleAutoSync(updated);
        pushLog('info', 'Updated AGY Sync settings');
        return { ok: true, settings: updated, autoSync: getAutoSyncStatus(updated) };
      },
    ],
    [
      '/api/profiles/upsert',
      async (body = {}) => {
        const saved = upsertProfile(paths, body);
        const settings = loadSettings(paths);
        rescheduleAutoSync(settings);
        pushLog('info', `Saved sync target "${saved.name}" (${saved.type})`);
        return {
          ok: true,
          profile: saved,
          profiles: listPublicProfiles(paths),
          settings,
          autoSync: getAutoSyncStatus(settings),
        };
      },
    ],
    [
      '/api/profiles/delete',
      async (body = {}) => {
        const deleted = deleteProfile(paths, String(body.id || ''));
        const settings = loadSettings(paths);
        rescheduleAutoSync(settings);
        if (deleted) pushLog('info', `Deleted sync target ${body.id}`);
        return {
          ok: true,
          deleted,
          profiles: listPublicProfiles(paths),
          settings,
          autoSync: getAutoSyncStatus(settings),
        };
      },
    ],
    [
      '/api/profiles/test',
      async (body = {}) => {
        let profile;
        if (body.profileId) {
          profile = getProfileWithCredentials(paths, String(body.profileId));
          if (!profile) throw new Error(`Sync profile not found: ${body.profileId}`);
        } else {
          // Test unsaved form values (merge stored credentials if editing an existing profile)
          const existing = body.id ? getProfileWithCredentials(paths, String(body.id)) : null;
          profile = {
            id: body.id || 'test_temp',
            name: body.name || 'Test Target',
            type: body.type,
            config: body.config || {},
            credentials: {
              password: body.credentials?.password || existing?.credentials?.password || '',
              token: body.credentials?.token || existing?.credentials?.token || '',
            },
          };
        }
        const transport = createTransport(profile, { gitWorkspacesDir: paths.gitWorkspacesDir });
        const result = await transport.testConnection();
        pushLog(result.ok ? 'info' : 'warn', `Connection test (${profile.type}): ${result.message}`);
        return { ok: true, result };
      },
    ],
    [
      '/api/sync/preview',
      async (body = {}) => {
        const { settings, profile } = resolveActiveProfile(body.profileId);
        const mode = ['bidirectional', 'push', 'pull'].includes(body.mode) ? body.mode : 'bidirectional';
        const transport = createTransport(profile, { gitWorkspacesDir: paths.gitWorkspacesDir });
        const plan = await planSync({
          paths,
          settings,
          profile,
          transport,
          mode,
          enabledModules: Array.isArray(body.enabledModules) ? body.enabledModules : settings.enabledModules,
          resolutions: body.resolutions || {},
        });
        const pubPlan = toPublicPlan(plan);
        pushLog(
          'info',
          `Preview (${profile.name}, ${mode}): ${pubPlan.counts.push} push, ${pubPlan.counts.pull} pull, ${pubPlan.counts.merge} auto-merge, ${pubPlan.counts.conflict} conflict`,
        );
        return { ok: true, plan: pubPlan };
      },
    ],
    [
      '/api/sync/run',
      async (body = {}) => {
        if (syncInFlight) {
          throw new Error('正在执行同步，请稍候...');
        }
        const { settings, profile } = resolveActiveProfile(body.profileId);
        const mode = ['bidirectional', 'push', 'pull'].includes(body.mode) ? body.mode : 'bidirectional';
        const transport = createTransport(profile, { gitWorkspacesDir: paths.gitWorkspacesDir });
        syncInFlight = true;
        try {
          const result = await executeSync({
            paths,
            settings,
            profile,
            transport,
            mode,
            enabledModules: Array.isArray(body.enabledModules) ? body.enabledModules : settings.enabledModules,
            resolutions: body.resolutions || {},
          });
          if (result.status === 'conflicts') {
            autoSyncState.lastAutoStatus = 'conflicts';
            autoSyncState.lastAutoSummary = `发现 ${result.plan.conflicts.length} 处冲突，已暂停等待处理`;
            pushLog('warn', `Sync paused (${profile.name}): ${result.plan.conflicts.length} conflict(s) require selection`);
          } else {
            const s = result.summary;
            if (autoSyncState.lastAutoStatus === 'conflicts') {
              autoSyncState.lastAutoStatus = 'synced';
              autoSyncState.lastAutoSummary = `+${s.pushed} 上传 · ${s.pulled} 拉取 · ${s.merged} 合并`;
            }
            pushLog(
              'info',
              `Synced "${profile.name}" in ${result.durationMs}ms: +${s.pushed} push, ${s.pulled} pull, ${s.merged} merged`,
            );
          }
          const profilesAfter = listPublicProfiles(paths);
          const activeAfter = profilesAfter.find((p) => p.id === settings.activeProfileId) || null;
          const localDirty = await computeLocalDirty({
            paths,
            settings,
            profile: activeAfter,
          });
          return {
            ok: true,
            result,
            localDirty,
            autoSync: getAutoSyncStatus(settings),
            profiles: profilesAfter,
            rollbacks: listRollbackSnapshots(paths.backupsDir),
          };
        } finally {
          syncInFlight = false;
        }
      },
    ],
    [
      '/api/bundle/export',
      async (body = {}) => {
        const settings = loadSettings(paths);
        const enabledModules = Array.isArray(body.enabledModules) ? body.enabledModules : settings.enabledModules;
        const exported = await exportPortableBundle({ paths, settings, enabledModules });
        const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
        const filename = `agy-sync-${settings.deviceLabel.replace(/[^a-zA-Z0-9_-]/g, '_')}-${stamp}.agysync.zip`;
        pushLog('info', `Exported portable bundle (${exported.summary.fileCount} files, ${exported.summary.zipBytes} bytes)`);
        return {
          ok: true,
          filename,
          base64: exported.zipBuffer.toString('base64'),
          summary: exported.summary,
          redactionAudit: exported.redactionAudit,
        };
      },
    ],
    [
      '/api/bundle/preview',
      async (body = {}) => {
        if (!body.base64 || typeof body.base64 !== 'string') {
          throw new Error('Missing bundle base64 payload');
        }
        const settings = loadSettings(paths);
        const zipBuffer = Buffer.from(body.base64, 'base64');
        const plan = await previewPortableBundleImport({
          paths,
          settings,
          zipBuffer,
          enabledModules: Array.isArray(body.enabledModules) ? body.enabledModules : undefined,
          resolutions: body.resolutions || {},
        });
        pushLog('info', `Bundle import preview: ${plan.counts.pull} pull, ${plan.counts.merge} auto-merge, ${plan.counts.conflict} conflict`);
        return { ok: true, plan };
      },
    ],
    [
      '/api/bundle/apply',
      async (body = {}) => {
        if (!body.base64 || typeof body.base64 !== 'string') {
          throw new Error('Missing bundle base64 payload');
        }
        const settings = loadSettings(paths);
        const zipBuffer = Buffer.from(body.base64, 'base64');
        const result = await applyPortableBundleImport({
          paths,
          settings,
          zipBuffer,
          enabledModules: Array.isArray(body.enabledModules) ? body.enabledModules : undefined,
          resolutions: body.resolutions || {},
        });
        if (result.status === 'synced') {
          pushLog('info', `Imported portable bundle: ${result.summary.pulled} pull, ${result.summary.merged} merged`);
        }
        return {
          ok: true,
          result,
          rollbacks: listRollbackSnapshots(paths.backupsDir),
        };
      },
    ],
    [
      '/api/rollback/restore',
      async (body = {}) => {
        const restored = restoreRollbackSnapshot(paths.backupsDir, String(body.snapshotId || ''));
        pushLog('info', `Rolled back snapshot ${restored.snapshotId} (${restored.restoredCount} restored, ${restored.removedCount} removed)`);
        return {
          ok: true,
          restored,
          rollbacks: listRollbackSnapshots(paths.backupsDir),
        };
      },
    ],
    [
      '/api/rollback/delete',
      async (body = {}) => {
        const deleted = deleteRollbackSnapshot(paths.backupsDir, String(body.snapshotId || ''));
        return { ok: true, deleted, rollbacks: listRollbackSnapshots(paths.backupsDir) };
      },
    ],
    [
      '/api/rollback/clear',
      async () => {
        const cleared = clearAllRollbackSnapshots(paths.backupsDir);
        pushLog('info', `Cleared ${cleared} rollback snapshot(s)`);
        return { ok: true, cleared, rollbacks: [] };
      },
    ],
    [
      '/api/conversations/list',
      async (body = {}) => {
        const settings = loadSettings(paths);
        const includeArchived = Boolean(body.includeArchived);
        const localConversations = await listLocalConversations({ paths, includeArchived });
        const syncedHandoffs = listSyncedConversationHandoffs(paths);
        const localProjects = listLocalProjects(paths);
        const resumeHistory = loadResumeHistory(paths);
        const selectedSet = new Set(settings.selectedConversationIds || []);

        const analysis = analyzeSyncedHandoffs({
          syncedHandoffs,
          localConversations,
          settings,
          resumeHistory,
        });

        const remoteItems = analysis.items.map((item) => {
          const h = item.handoff;
          const matched = matchLocalProject(h, localProjects);
          const steps = Array.isArray(h.progress?.steps) ? h.progress.steps : [];
          const doneSteps = steps.filter((s) => s.status === 'done').length;
          return {
            conversationId: h.conversationId,
            title: h.metadata?.title || h.conversationId,
            sourceDeviceId: h.sourceDeviceId,
            sourceDeviceLabel: h.sourceDeviceLabel,
            isFromCurrentDevice: item.isFromCurrentDevice,
            exportedAt: h.exportedAt,
            compactLevel: h.compactLevel || 'balanced',
            stepCount: h.metadata?.stepCount || 0,
            userTurnCount: h.metadata?.userTurnCount || 0,
            estimatedTokens: h.context?.estimatedTokens || 0,
            projectName: h.workspace?.projectName || '',
            gitBranch: h.workspace?.gitBranch || '',
            gitHeadShort: h.workspace?.gitHeadShort || '',
            currentFocus: h.progress?.currentFocus || '',
            stepsTotal: steps.length,
            stepsDone: doneSteps,
            artifactNames: (h.artifacts || []).map((a) => a.name),
            matchedProject: matched,
            resumeStatus: item.resumeStatus,
            actionable: item.actionable,
            deltaSteps: item.deltaSteps,
            resumedInfo: item.resumedInfo,
            supersededBy: item.supersededBy,
            isDivergedBranch: item.isDivergedBranch,
            threadRootId: item.threadRootId,
            lineage: item.lineage,
          };
        });

        const divergedThreads = analysis.divergedThreads.map((t) => {
          let matchedProject = null;
          for (const b of t.branches) {
            const h = loadSyncedConversationHandoff(paths, b.conversationId);
            if (h) {
              matchedProject = matchLocalProject(h, localProjects);
              if (matchedProject) break;
            }
          }
          if (!matchedProject) {
            const firstProj = t.branches.find((b) => b.projectName)?.projectName;
            if (firstProj) {
              matchedProject = matchLocalProject({ workspace: { projectName: firstProj } }, localProjects);
            }
          }
          return { ...t, matchedProject };
        });

        const hostEnv = opts.env || process.env;
        const canCreateConversation = Boolean(
          String(hostEnv.ANTIGRAVITY_LS_ADDRESS || '').trim() &&
            String(hostEnv.ANTIGRAVITY_CSRF_TOKEN || '').trim(),
        );

        return {
          ok: true,
          compactLevel: settings.conversationCompactLevel || 'balanced',
          compactPresets: Object.values(COMPACT_PRESETS),
          selectedConversationIds: [...selectedSet],
          localConversations: localConversations.map((c) => ({
            ...c,
            selected: selectedSet.has(c.conversationId),
          })),
          syncedHandoffs: remoteItems,
          divergedThreads,
          counts: analysis.counts,
          localProjects,
          canCreateConversation,
        };
      },
    ],
    [
      '/api/conversations/select',
      async (body = {}) => {
        const patch = {};
        if (Array.isArray(body.selectedConversationIds)) {
          patch.selectedConversationIds = body.selectedConversationIds;
        }
        if (typeof body.conversationCompactLevel === 'string') {
          patch.conversationCompactLevel = body.conversationCompactLevel;
        }
        const updated = updateSettings(paths, patch);
        pushLog(
          'info',
          `Updated conversation migration selection (${updated.selectedConversationIds.length} selected, compact=${updated.conversationCompactLevel})`,
        );
        const profilesNow = listPublicProfiles(paths);
        const activeNow = profilesNow.find((p) => p.id === updated.activeProfileId) || null;
        const localDirty = await computeLocalDirty({
          paths,
          settings: updated,
          profile: activeNow,
        });
        return { ok: true, settings: updated, localDirty };
      },
    ],
    [
      '/api/conversations/preview',
      async (body = {}) => {
        const settings = loadSettings(paths);
        const convId = String(body.conversationId || '').trim();
        const source = body.source === 'synced' ? 'synced' : 'local';
        const compactLevel = body.compactLevel || settings.conversationCompactLevel || 'balanced';
        let handoff;
        if (source === 'synced') {
          handoff = loadSyncedConversationHandoff(paths, convId);
          if (!handoff) throw new Error(`Synced conversation handoff not found: ${convId}`);
        } else {
          handoff = await buildConversationHandoff({
            paths,
            settings,
            conversationId: convId,
            compactLevel,
          });
        }
        const serializedBytes = Buffer.byteLength(JSON.stringify(handoff), 'utf8');
        return {
          ok: true,
          handoff,
          serializedBytes,
        };
      },
    ],
    [
      '/api/conversations/resume',
      async (body = {}) => {
        const settings = loadSettings(paths);
        const convId = String(body.conversationId || '').trim();
        const source = body.source === 'local' ? 'local' : 'synced';
        let handoff = loadSyncedConversationHandoff(paths, convId);
        if (!handoff && source === 'local') {
          handoff = await buildConversationHandoff({
            paths,
            settings,
            conversationId: convId,
            compactLevel: body.compactLevel || settings.conversationCompactLevel || 'balanced',
          });
        }
        if (!handoff) {
          throw new Error(`Conversation handoff not found: ${convId}`);
        }
        const result = await resumeConversation({
          paths,
          env: opts.env || process.env,
          handoff,
          projectId: body.projectId ? String(body.projectId) : '',
          model: body.model ? String(body.model) : 'flash',
          mode: body.mode === 'copy-only' ? 'copy-only' : 'create',
          fetchImpl: opts.fetchImpl || globalThis.fetch,
        });
        pushLog(
          'info',
          result.created
            ? `Created resumed conversation "${result.title}" (${result.conversationId || 'ok'})`
            : `Prepared handoff prompt for "${handoff.metadata?.title || convId}"`,
        );
        return { ok: true, result };
      },
    ],
    [
      '/api/conversations/dismiss',
      async (body = {}) => {
        const convId = String(body.conversationId || '').trim();
        const dismissed = body.dismissed !== false;
        const handoff = loadSyncedConversationHandoff(paths, convId);
        setSourceDismissed(paths, { conversationId: convId, dismissed, handoff });
        pushLog(
          'info',
          dismissed
            ? `Dismissed synced handoff ${convId} on this device`
            : `Restored synced handoff ${convId} to actionable list`,
        );
        return { ok: true, conversationId: convId, dismissed };
      },
    ],
    [
      '/api/conversations/merge-preview',
      async (body = {}) => {
        const settings = loadSettings(paths);
        const ids = Array.isArray(body.conversationIds)
          ? [...new Set(body.conversationIds.map((x) => String(x || '').trim()).filter(Boolean))]
          : [];
        if (ids.length < 2) {
          throw new Error('合并预览至少需要选择 2 条对话。');
        }
        const compactLevel = body.compactLevel || settings.conversationCompactLevel || 'balanced';
        const handoffs = [];
        for (const id of ids) {
          let h = loadSyncedConversationHandoff(paths, id);
          if (!h) {
            h = await buildConversationHandoff({
              paths,
              settings,
              conversationId: id,
              compactLevel,
            });
          }
          if (h) handoffs.push(h);
        }
        const result = await mergeAndResumeConversations({
          paths,
          env: opts.env || process.env,
          handoffs,
          projectId: body.projectId ? String(body.projectId) : '',
          mode: 'preview',
        });
        return { ok: true, result };
      },
    ],
    [
      '/api/conversations/merge-resume',
      async (body = {}) => {
        const settings = loadSettings(paths);
        const ids = Array.isArray(body.conversationIds)
          ? [...new Set(body.conversationIds.map((x) => String(x || '').trim()).filter(Boolean))]
          : [];
        if (ids.length < 2) {
          throw new Error('合并续聊至少需要选择 2 条对话。');
        }
        const compactLevel = body.compactLevel || settings.conversationCompactLevel || 'balanced';
        const handoffs = [];
        for (const id of ids) {
          let h = loadSyncedConversationHandoff(paths, id);
          if (!h) {
            h = await buildConversationHandoff({
              paths,
              settings,
              conversationId: id,
              compactLevel,
            });
          }
          if (h) handoffs.push(h);
        }
        const result = await mergeAndResumeConversations({
          paths,
          env: opts.env || process.env,
          handoffs,
          projectId: body.projectId ? String(body.projectId) : '',
          model: body.model ? String(body.model) : 'flash',
          mode: body.mode === 'copy-only' ? 'copy-only' : 'create',
          fetchImpl: opts.fetchImpl || globalThis.fetch,
        });
        pushLog(
          'info',
          result.created
            ? `Created merged conversation "${result.title}" from ${result.branchCount} branches (${result.conversationId || 'ok'})`
            : `Prepared merge-handoff prompt from ${result.branchCount} branches`,
        );
        return { ok: true, result };
      },
    ],
  ]);

  return {
    paths,
    postHandlers,
    readStatic,
    runAutoSyncOnce,
    dispose() {
      if (autoSyncTimer) {
        clearInterval(autoSyncTimer);
        autoSyncTimer = null;
      }
      autoSyncState.nextAutoSyncAt = null;
    },
    async dispatchPost(routePath, body) {
      const handler = postHandlers.get(routePath);
      if (!handler) {
        return { status: 404, json: { ok: false, error: 'Route not found' } };
      }
      try {
        const json = await handler(body);
        return { status: 200, json };
      } catch (err) {
        const msg = err?.message || String(err);
        pushLog('error', `${routePath}: ${msg}`);
        return { status: 400, json: { ok: false, error: msg } };
      }
    },
  };
}

/**
 * Create standalone HTTP server for `--dev` mode and automated tests.
 */
export function createDevServer(opts = {}) {
  const controller = createSyncController(opts);
  const token = String(opts.token || '');

  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');

    if (req.method === 'GET' && url.pathname === '/preload.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
      res.end(buildDevPreloadScript(token));
      return;
    }

    if (req.method === 'GET' && STATIC_ROUTES[url.pathname]) {
      const asset = controller.readStatic(url.pathname);
      if (!asset) {
        res.writeHead(404);
        res.end('Not Found');
        return;
      }
      res.writeHead(asset.status, { 'Content-Type': asset.contentType, ...(asset.headers || {}) });
      res.end(asset.body);
      return;
    }

    if (req.method === 'POST' && controller.postHandlers.has(url.pathname)) {
      const provided = String(req.headers['x-sidecar-token'] || url.searchParams.get('token') || '');
      if (!safeTokenMatch(token, provided)) {
        res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: 'Unauthorized' }));
        return;
      }

      const chunks = [];
      let total = 0;
      let aborted = false;

      req.on('data', (chunk) => {
        total += chunk.length;
        if (total > MAX_BODY_BYTES) {
          aborted = true;
          res.writeHead(413, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: 'Payload too large' }));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });

      req.on('end', async () => {
        if (aborted) return;
        let parsed = {};
        try {
          const raw = Buffer.concat(chunks).toString('utf8');
          parsed = raw.trim() ? JSON.parse(raw) : {};
        } catch {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: 'Invalid JSON body' }));
          return;
        }
        const out = await controller.dispatchPost(url.pathname, parsed);
        res.writeHead(out.status, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(out.json));
      });
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: false, error: 'Not Found' }));
  });

  return {
    server,
    controller,
    listen(port = 4742, host = '127.0.0.1') {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          const addr = server.address();
          const actualPort = typeof addr === 'object' && addr ? addr.port : port;
          resolve({ port: actualPort, url: `http://${host}:${actualPort}` });
        });
      });
    },
    close() {
      controller.dispose();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

async function loadSidecarSdk(homeDir) {
  const candidates = [
    path.join(homeDir, '.gemini', 'config', 'node_modules', 'sidecar_sdk', 'index.mjs'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return import(pathToFileURL(candidate).href);
    }
  }
  return import('sidecar_sdk');
}

/**
 * Start managed Antigravity Sidecar using official `sidecar_sdk` (zero host patching).
 */
export async function startManagedSidecar(opts = {}) {
  const uiToken = String(process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || '').trim();
  if (!uiToken) {
    throw new Error('[agy-sync] Refusing managed start without ANTIGRAVITY_SIDECAR_UI_TOKEN');
  }
  const controller = createSyncController(opts);
  const { SidecarApp, Response } = await loadSidecarSdk(controller.paths.homeDir);
  const app = new SidecarApp();

  for (const pagePath of ['/', '/index.html']) {
    app.page(pagePath, () => {
      const asset = controller.readStatic(pagePath);
      return new Response(asset?.body || 'Not Found', {
        status: asset?.status || 404,
        contentType: asset?.contentType || 'text/plain',
        headers: asset?.headers,
      });
    });
  }

  for (const assetPath of ['/styles.css', '/app.mjs']) {
    app.api(
      assetPath,
      () => {
        const asset = controller.readStatic(assetPath);
        return new Response(asset?.body || 'Not Found', {
          status: asset?.status || 404,
          contentType: asset?.contentType || 'text/plain',
        });
      },
      'GET',
    );
  }

  for (const routePath of controller.postHandlers.keys()) {
    app.api(
      routePath,
      async (data) => {
        const out = await controller.dispatchPost(routePath, data || {});
        if (out.status === 200) return out.json;
        return new Response(JSON.stringify(out.json), {
          status: out.status,
          contentType: 'application/json; charset=utf-8',
        });
      },
      'POST',
    );
  }

  process.once('exit', () => controller.dispose());
  await app.run();
  controller.dispose();
  return app;
}

const isMain = (() => {
  try {
    return (
      Boolean(process.argv[1]) &&
      fs.realpathSync(path.resolve(process.argv[1])) === fs.realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
})();

if (isMain) {
  process.stdout?.on('error', (err) => {
    if (err?.code === 'EPIPE') process.exit(0);
  });

  const args = process.argv.slice(2);
  const isDev = args.includes('--dev');
  const portIdx = args.indexOf('--port');
  const port = portIdx >= 0 && args[portIdx + 1] ? Number(args[portIdx + 1]) : 4742;

  if (isDev) {
    const dev = createDevServer({ token: process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || '' });
    dev
      .listen(Number.isFinite(port) ? port : 4742, '127.0.0.1')
      .then(({ url }) => console.log(`[agy-sync] Dev studio running at ${url}`))
      .catch((err) => {
        console.error('[agy-sync] Failed to start dev server:', err?.message || err);
        process.exit(1);
      });
  } else if (process.env.ANTIGRAVITY_SIDECAR_WEB_PORT) {
    startManagedSidecar().catch((err) => {
      console.error('[agy-sync] Managed sidecar error:', err?.message || err);
      process.exit(1);
    });
  } else {
    console.error('[agy-sync] Run inside Antigravity Sidecar runtime or pass --dev [--port 4742]');
    process.exit(1);
  }
}
