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
      '/api/settings/update',
      async (body = {}) => {
        const updated = updateSettings(paths, body);
        pushLog('info', 'Updated AGY Sync settings');
        return { ok: true, settings: updated };
      },
    ],
    [
      '/api/profiles/upsert',
      async (body = {}) => {
        const saved = upsertProfile(paths, body);
        pushLog('info', `Saved sync target "${saved.name}" (${saved.type})`);
        return {
          ok: true,
          profile: saved,
          profiles: listPublicProfiles(paths),
          settings: loadSettings(paths),
        };
      },
    ],
    [
      '/api/profiles/delete',
      async (body = {}) => {
        const deleted = deleteProfile(paths, String(body.id || ''));
        if (deleted) pushLog('info', `Deleted sync target ${body.id}`);
        return {
          ok: true,
          deleted,
          profiles: listPublicProfiles(paths),
          settings: loadSettings(paths),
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
        const { settings, profile } = resolveActiveProfile(body.profileId);
        const mode = ['bidirectional', 'push', 'pull'].includes(body.mode) ? body.mode : 'bidirectional';
        const transport = createTransport(profile, { gitWorkspacesDir: paths.gitWorkspacesDir });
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
          pushLog('warn', `Sync paused (${profile.name}): ${result.plan.conflicts.length} conflict(s) require selection`);
        } else {
          const s = result.summary;
          pushLog(
            'info',
            `Synced "${profile.name}" in ${result.durationMs}ms: +${s.pushed} push, ${s.pulled} pull, ${s.merged} merged`,
          );
        }
        return {
          ok: true,
          result,
          profiles: listPublicProfiles(paths),
          rollbacks: listRollbackSnapshots(paths.backupsDir),
        };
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
  ]);

  return {
    paths,
    postHandlers,
    readStatic,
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

  await app.run();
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
