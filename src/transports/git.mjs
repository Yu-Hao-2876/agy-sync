import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  atomicWriteFile,
  atomicWriteJson,
  pruneEmptyDirs,
  readJsonSafe,
  unlinkSafe,
} from '../core/atomic-fs.mjs';
import { normalizeRelPath, resolveInside } from '../core/paths.mjs';
import { validateManifest } from './base.mjs';

const GIT_TIMEOUT_MS = 60_000;
const GIT_MAX_BUFFER = 10 * 1024 * 1024;

function sanitizeRepoUrl(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return '';
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.password) {
        parsed.password = '';
      }
      if (parsed.username && !parsed.password) {
        // Keep explicit username in HTTPS URL only if no password; or strip to avoid leaking
        parsed.username = '';
      }
      return parsed.toString();
    } catch {
      return trimmed;
    }
  }
  return trimmed;
}

function redactSecrets(text, secrets = []) {
  let out = String(text || '');
  out = out.replace(/(https?:\/\/)([^/\s@]+):([^/\s@]+)@/gi, '$1***:***@');
  for (const s of secrets) {
    if (s && s.length >= 2) {
      out = out.split(s).join('***');
    }
  }
  return out;
}

function createAskpassScript(isWindows) {
  const id = crypto.randomBytes(8).toString('hex');
  const ext = isWindows ? '.cmd' : '.sh';
  const scriptPath = path.join(os.tmpdir(), `agy-sync-askpass-${process.pid}-${id}${ext}`);

  if (isWindows) {
    const content = [
      '@echo off',
      'setlocal EnableDelayedExpansion',
      'set "PROMPT=%~1"',
      'echo(!PROMPT!| findstr /I "username" >nul',
      'if !errorlevel! equ 0 (',
      '  echo(!AGY_GIT_USER!',
      ') else (',
      '  echo(!AGY_GIT_PASS!',
      ')',
      '',
    ].join('\r\n');
    fs.writeFileSync(scriptPath, content, { encoding: 'utf8', mode: 0o700 });
  } else {
    const content = [
      '#!/bin/sh',
      'case "$1" in',
      '  *[Uu]sername*) printf \'%s\\n\' "$AGY_GIT_USER" ;;',
      '  *) printf \'%s\\n\' "$AGY_GIT_PASS" ;;',
      'esac',
      '',
    ].join('\n');
    fs.writeFileSync(scriptPath, content, { encoding: 'utf8', mode: 0o700 });
    fs.chmodSync(scriptPath, 0o700);
  }
  return scriptPath;
}

function execFileAsync(cmd, args, options) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, options, (err, stdout, stderr) => {
      if (err) {
        const error = /** @type {Error & { stderr?: string, stdout?: string, code?: unknown }} */ (err);
        error.stdout = stdout;
        error.stderr = stderr;
        reject(error);
        return;
      }
      resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

/**
 * Create a Git repository transport adapter using isolated workspaces and ephemeral GIT_ASKPASS.
 *
 * @param {{
 *   id?: string,
 *   config?: { repoUrl?: string, branch?: string, subdir?: string, username?: string, authMode?: 'token' | 'ssh' | 'system' },
 *   credentials?: { token?: string, password?: string }
 * }} profile
 * @param {{ gitWorkspacesDir?: string }} [opts]
 * @returns {import('./base.mjs').TransportAdapter}
 */
export function createGitTransport(profile, opts = {}) {
  const rawRepoUrl = String(profile?.config?.repoUrl || '').trim();
  const repoUrl = sanitizeRepoUrl(rawRepoUrl);
  const branch = String(profile?.config?.branch || 'main').trim() || 'main';
  const rawSubdir = String(profile?.config?.subdir || '').trim().replace(/^\/+|\/+$/g, '');
  const subdir = rawSubdir ? normalizeRelPath(rawSubdir) : '';
  const username = String(profile?.config?.username || '').trim();
  const authMode = String(profile?.config?.authMode || 'token').trim();
  const token = String(profile?.credentials?.token || '');
  const password = String(profile?.credentials?.password || '');
  const secret = token || password;
  const secrets = [token, password].filter(Boolean);

  const profileId = String(profile?.id || 'default').replace(/[^a-zA-Z0-9._-]/g, '_') || 'default';
  const gitWorkspacesDir = opts.gitWorkspacesDir ? path.resolve(opts.gitWorkspacesDir) : '';

  function getWorktreeDir() {
    if (!gitWorkspacesDir) {
      throw new Error('Git transport requires gitWorkspacesDir option');
    }
    return resolveInside(gitWorkspacesDir, profileId);
  }

  function getSyncRoots() {
    const worktreeDir = getWorktreeDir();
    const syncRoot = subdir ? resolveInside(worktreeDir, subdir) : worktreeDir;
    return {
      worktreeDir,
      syncRoot,
      manifestPath: path.join(syncRoot, 'manifest.json'),
      payloadRoot: path.join(syncRoot, 'payload'),
    };
  }

  async function runGit(args, { cwd, withAuth = false } = {}) {
    if (!repoUrl && args[0] === 'ls-remote') {
      throw new Error('Git repository URL is required');
    }

    const childEnv = {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      LC_ALL: 'C',
    };

    let askpassPath = null;
    let finalArgs = args;
    if (withAuth && authMode !== 'ssh' && secret) {
      askpassPath = createAskpassScript(process.platform === 'win32');
      childEnv.GIT_ASKPASS = askpassPath;
      childEnv.GCM_INTERACTIVE = 'never';
      childEnv.AGY_GIT_USER = username || 'x-access-token';
      childEnv.AGY_GIT_PASS = secret;
      // Disable system/global credential helpers (e.g. GCM) so Git uses GIT_ASKPASS directly
      finalArgs = ['-c', 'credential.helper=', ...args];
    }

    try {
      return await execFileAsync('git', finalArgs, {
        cwd,
        env: childEnv,
        shell: false,
        windowsHide: true,
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: GIT_MAX_BUFFER,
      });
    } catch (err) {
      const stderr = err?.stderr ? String(err.stderr).trim() : '';
      const rawMsg = stderr || (err instanceof Error ? err.message : String(err));
      throw new Error(redactSecrets(rawMsg, secrets));
    } finally {
      if (askpassPath) {
        unlinkSafe(askpassPath);
      }
    }
  }

  async function listRemoteHeads(target = repoUrl, cwd = undefined) {
    const { stdout } = await runGit(['ls-remote', '--heads', target], { cwd, withAuth: true });
    const heads = new Map();
    for (const line of stdout.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const [sha, ref] = trimmed.split(/\s+/);
      if (sha && ref && ref.startsWith('refs/heads/')) {
        heads.set(ref.slice('refs/heads/'.length), sha);
      }
    }
    return heads;
  }

  return {
    type: 'git',

    async testConnection() {
      const started = Date.now();
      try {
        if (!repoUrl) {
          return {
            ok: false,
            message: 'Git repository URL is not configured',
            latencyMs: Date.now() - started,
          };
        }

        const heads = await listRemoteHeads(repoUrl);
        const branchExists = heads.has(branch);
        const isEmpty = heads.size === 0;

        return {
          ok: true,
          message: branchExists
            ? `Git repository reachable (branch "${branch}" found)`
            : isEmpty
              ? `Git repository reachable (empty repository, branch "${branch}" will be initialized on sync)`
              : `Git repository reachable (branch "${branch}" not yet created on remote)`,
          latencyMs: Date.now() - started,
        };
      } catch (err) {
        return {
          ok: false,
          message: redactSecrets(err instanceof Error ? err.message : String(err), secrets),
          latencyMs: Date.now() - started,
        };
      }
    },

    async prepare() {
      if (!repoUrl) {
        throw new Error('Git repository URL is required');
      }
      const worktreeDir = getWorktreeDir();
      const gitMetaDir = path.join(worktreeDir, '.git');

      if (!fs.existsSync(gitMetaDir)) {
        if (fs.existsSync(worktreeDir)) {
          fs.rmSync(worktreeDir, { recursive: true, force: true });
        }
        fs.mkdirSync(path.dirname(worktreeDir), { recursive: true });

        const heads = await listRemoteHeads(repoUrl);
        if (heads.has(branch)) {
          await runGit(
            ['clone', '--depth', '1', '--branch', branch, '--single-branch', repoUrl, worktreeDir],
            { withAuth: true },
          );
        } else {
          // Empty repository or target branch not yet created: initialize local repo cleanly
          fs.mkdirSync(worktreeDir, { recursive: true });
          await runGit(['init'], { cwd: worktreeDir });
          await runGit(['checkout', '-B', branch], { cwd: worktreeDir });
          await runGit(['remote', 'add', 'origin', repoUrl], { cwd: worktreeDir });
        }
        return;
      }

      // Existing local worktree: verify origin URL & align with remote branch
      try {
        await runGit(['remote', 'set-url', 'origin', repoUrl], { cwd: worktreeDir });
      } catch {
        await runGit(['remote', 'add', 'origin', repoUrl], { cwd: worktreeDir });
      }

      const heads = await listRemoteHeads('origin', worktreeDir);
      if (heads.has(branch)) {
        await runGit(['fetch', '--depth', '1', 'origin', branch], { cwd: worktreeDir, withAuth: true });
        await runGit(['checkout', '-B', branch, 'FETCH_HEAD'], { cwd: worktreeDir });
        await runGit(['reset', '--hard', 'FETCH_HEAD'], { cwd: worktreeDir });
      } else {
        await runGit(['checkout', '-B', branch], { cwd: worktreeDir });
      }
    },

    async readManifest() {
      const { manifestPath } = getSyncRoots();
      return validateManifest(readJsonSafe(manifestPath, null));
    },

    async readPayloadFile(logicalPath) {
      const { payloadRoot } = getSyncRoots();
      const absPath = resolveInside(payloadRoot, logicalPath);
      if (!fs.existsSync(absPath)) return null;
      return fs.readFileSync(absPath);
    },

    async writePayloadFile(logicalPath, content) {
      const { payloadRoot } = getSyncRoots();
      const absPath = resolveInside(payloadRoot, logicalPath);
      const buf = Buffer.isBuffer(content) ? content : Buffer.from(String(content ?? ''), 'utf8');
      atomicWriteFile(absPath, buf);
    },

    async deletePayloadFile(logicalPath) {
      const { payloadRoot } = getSyncRoots();
      const absPath = resolveInside(payloadRoot, logicalPath);
      unlinkSafe(absPath);
      pruneEmptyDirs(payloadRoot);
    },

    async writeManifest(manifest) {
      const { manifestPath } = getSyncRoots();
      atomicWriteJson(manifestPath, manifest);
    },

    async finalize(summary) {
      const worktreeDir = getWorktreeDir();
      if (!fs.existsSync(path.join(worktreeDir, '.git'))) {
        throw new Error('Git worktree is not initialized; call prepare() before finalize()');
      }

      const statusBefore = await runGit(['status', '--porcelain'], { cwd: worktreeDir });
      if (!statusBefore.stdout.trim()) {
        return;
      }

      await runGit(['add', '-A'], { cwd: worktreeDir });
      const statusStaged = await runGit(['status', '--porcelain'], { cwd: worktreeDir });
      if (!statusStaged.stdout.trim()) {
        return;
      }

      const commitMsg = summary ? String(summary).trim() : 'sync: update agy-sync snapshot';
      await runGit(
        ['-c', 'user.name=AGY Sync', '-c', 'user.email=agy-sync@local', 'commit', '-m', commitMsg],
        { cwd: worktreeDir },
      );

      await runGit(['push', '-u', 'origin', branch], { cwd: worktreeDir, withAuth: true });
    },
  };
}
