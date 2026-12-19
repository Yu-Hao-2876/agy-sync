import os from 'node:os';
import path from 'node:path';

/**
 * Resolve all Antigravity and AGY Sync directories with full dependency injection
 * so unit/integration tests run in complete sandbox isolation without touching real data.
 *
 * @param {{ homeDir?: string, dataDir?: string, env?: Record<string, string | undefined> }} [opts]
 */
export function resolveAgyPaths(opts = {}) {
  const env = opts.env || process.env;
  const homeDir = path.resolve(opts.homeDir || os.homedir());
  const geminiDir = path.join(homeDir, '.gemini');
  const configDir = path.join(geminiDir, 'config');
  const antigravityDir = path.join(geminiDir, 'antigravity');
  const agentsDir = path.join(homeDir, '.agents');

  const dataDir = path.resolve(
    opts.dataDir ||
      env.AGY_SYNC_DATA_DIR ||
      env.ANTIGRAVITY_EXECUTABLE_DATA_DIR ||
      path.join(antigravityDir, 'sidecar_data', 'agy-sync', 'sync_studio', 'data'),
  );

  return {
    homeDir,
    geminiDir,
    configDir,
    antigravityDir,
    agentsDir,
    pluginsDir: path.join(configDir, 'plugins'),
    skillsDir: path.join(configDir, 'skills'),
    agentsSkillsDir: path.join(agentsDir, 'skills'),
    pluginDataDir: path.join(antigravityDir, 'plugin_data'),
    sidecarDataDir: path.join(antigravityDir, 'sidecar_data'),
    soulDataDir: path.resolve(env.AGY_SOUL_DATA_DIR || path.join(configDir, 'agy-soul')),
    memewikiDataDir: path.resolve(env.AGY_MEMEWIKI_DATA_DIR || path.join(configDir, 'agy-memewiki')),
    dataDir,
    profilesFile: path.join(dataDir, 'profiles.json'),
    credentialsFile: path.join(dataDir, 'local-credentials.json'),
    settingsFile: path.join(dataDir, 'settings.json'),
    resumeHistoryFile: path.join(dataDir, 'resume-history.json'),
    stateDir: path.join(dataDir, 'states'),
    backupsDir: path.join(dataDir, 'backups'),
    gitWorkspacesDir: path.join(dataDir, 'git-workspaces'),
  };
}

/**
 * Normalize a relative sync path to POSIX forward slashes with traversal protection.
 * @param {string} relPath
 * @returns {string}
 */
export function normalizeRelPath(relPath) {
  const raw = String(relPath || '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '');
  const normalized = path.posix.normalize(raw);
  if (
    !normalized ||
    normalized === '.' ||
    normalized === '..' ||
    normalized.startsWith('../') ||
    normalized.includes('\0') ||
    /^[a-zA-Z]:/.test(normalized)
  ) {
    throw new Error(`Unsafe relative path: "${relPath}"`);
  }
  return normalized;
}

/**
 * Safely resolve a relative path inside a root directory, rejecting path traversal.
 * @param {string} rootDir
 * @param {string} relPath
 * @returns {string}
 */
export function resolveInside(rootDir, relPath) {
  const safeRel = normalizeRelPath(relPath);
  const absRoot = path.resolve(rootDir);
  const target = path.resolve(absRoot, ...safeRel.split('/'));
  const rel = path.relative(absRoot, target);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Path escapes root directory: "${relPath}"`);
  }
  return target;
}
