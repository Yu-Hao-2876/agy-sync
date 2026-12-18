import path from 'node:path';

export const REDACTED_MARKER = '[REDACTED_BY_AGY_SYNC]';

/**
 * Directory names that must NEVER be scanned, packaged, or uploaded.
 */
export const BLOCKED_DIR_NAMES = new Set([
  'node_modules',
  '.git',
  '.svn',
  '.hg',
  'cache',
  'caches',
  'logs',
  'log',
  'runtime',
  'tmp',
  'temp',
  'backups',
  'captures',
  'crashes',
  'updates',
  'staging',
  'bootstrap-journals',
  '__pycache__',
  '.venv',
  'venv',
]);

/**
 * File name patterns that indicate secrets, credentials, locks, or machine-bound runtime state.
 */
const BLOCKED_FILENAME_PATTERNS = [
  /^secrets?\.json$/i,
  /^local-credentials\.json$/i,
  /^credentials?(\..+)?$/i,
  /^\.env(\..+)?$/i,
  /\.(pem|key|p12|pfx|jks|kdbx|keystore|crt)$/i,
  /^id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/i,
  /^auth(\..+)?\.json$/i,
  /^tokens?(\..+)?\.json$/i,
  /^cookies?(\..+)?$/i,
  /^bridge_info\.json$/i,
  /^server_info\.json$/i,
  /^runtime_server\.json$/i,
  /^runtime_pointer\.json$/i,
  /^active_session\.json$/i,
  /^sidecar-registry\.json$/i,
  /^host-env\.json$/i,
  /^canary\.json$/i,
  /^autostart-cache\.json$/i,
  /^shortcut-backup\.json$/i,
  /^installation_id$/i,
  /^antigravity_state\.pbtxt$/i,
  /^lockfile$/i,
  /\.lock$/i,
  /\.pid$/i,
  /\.log$/i,
  /\.tmp$/i,
  /\.bak$/i,
  /\.(db-shm|db-wal|sqlite3-shm|sqlite3-wal)$/i,
  /(secret|credential|password|passwd|private[_-]?key|oauth)/i,
];

/**
 * JSON property names whose non-empty values must be stripped before sync.
 */
const SENSITIVE_JSON_KEY_PATTERN =
  /^(api[_-]?key|secret|secrets|password|passwd|passphrase|token|github[_-]?token|access[_-]?token|refresh[_-]?token|auth[_-]?token|bearer|private[_-]?key|client[_-]?secret|cookie|cookies|authorization|session[_-]?token)$/i;

/**
 * Content-level secret regex detectors (never log matched raw secrets!).
 */
const CONTENT_SECRET_RULES = [
  {
    id: 'pem-private-key',
    regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  },
  {
    id: 'openai-or-deepseek-key',
    regex: /\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{20,}\b/g,
  },
  {
    id: 'github-pat',
    regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{24,}\b/g,
  },
  {
    id: 'github-fine-grained-pat',
    regex: /\bgithub_pat_[A-Za-z0-9_]{30,}\b/g,
  },
  {
    id: 'gitlab-pat',
    regex: /\bglpat-[A-Za-z0-9_-]{18,}\b/g,
  },
  {
    id: 'google-api-key',
    regex: /\bAIza[0-9A-Za-z_-]{35}\b/g,
  },
  {
    id: 'aws-access-key',
    regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  },
  {
    id: 'slack-token',
    regex: /\bxox[baprs]-[0-9A-Za-z-]{16,}\b/g,
  },
  {
    id: 'bearer-token',
    regex: /\bBearer\s+[A-Za-z0-9._~+/-]{24,}=*\b/g,
  },
  {
    id: 'url-embedded-credentials',
    regex: /\b(https?|webdavs?|git):\/\/([^/\s:@]+):([^/\s@]+)@/gi,
    replace: '$1://$2:[REDACTED_BY_AGY_SYNC]@',
  },
];

/**
 * Determine whether a directory segment should be skipped.
 * @param {string} dirName
 * @returns {boolean}
 */
export function isBlockedDirName(dirName) {
  return BLOCKED_DIR_NAMES.has(String(dirName || '').toLowerCase());
}

/**
 * Check if a relative file path is blocked by path/filename security rules.
 * @param {string} relPath
 * @returns {{ blocked: boolean, reason?: string }}
 */
export function checkPathBlocked(relPath) {
  const normalized = String(relPath || '').replace(/\\/g, '/');
  const parts = normalized.split('/').filter(Boolean);
  for (let i = 0; i < parts.length - 1; i += 1) {
    if (isBlockedDirName(parts[i])) {
      return { blocked: true, reason: `blocked-dir:${parts[i]}` };
    }
  }
  const base = path.posix.basename(normalized);
  for (const pattern of BLOCKED_FILENAME_PATTERNS) {
    if (pattern.test(base)) {
      return { blocked: true, reason: `blocked-file:${base}` };
    }
  }
  return { blocked: false };
}

/**
 * Strip sensitive credential fields and optional extra privacy keys from a JSON object.
 * Mutates nothing; returns a deep sanitized clone and a list of stripped paths (keys only, no values).
 *
 * @param {unknown} value
 * @param {{ stripKeys?: string[], extraBlockedKeys?: string[] }} [opts]
 * @returns {{ data: unknown, strippedPaths: string[] }}
 */
export function sanitizeJsonSecrets(value, opts = {}) {
  const strippedPaths = [];
  const extraSet = new Set([
    ...(opts.stripKeys || []),
    ...(opts.extraBlockedKeys || []),
  ]);

  const walk = (node, keyPath) => {
    if (Array.isArray(node)) {
      return node.map((item, idx) => walk(item, `${keyPath}[${idx}]`));
    }
    if (node && typeof node === 'object') {
      const out = {};
      for (const [k, v] of Object.entries(node)) {
        const nextPath = keyPath ? `${keyPath}.${k}` : k;
        if (extraSet.has(k) || extraSet.has(nextPath)) {
          strippedPaths.push(nextPath);
          continue;
        }
        if (SENSITIVE_JSON_KEY_PATTERN.test(k)) {
          if (typeof v === 'string' && v.trim() !== '') {
            strippedPaths.push(nextPath);
            out[k] = '';
          } else if (v && typeof v === 'object') {
            strippedPaths.push(nextPath);
            out[k] = Array.isArray(v) ? [] : {};
          } else {
            out[k] = v;
          }
          continue;
        }
        out[k] = walk(v, nextPath);
      }
      return out;
    }
    return node;
  };

  return { data: walk(value, ''), strippedPaths };
}

/**
 * Scan and redact high-confidence secret patterns in text content.
 * Returns sanitized text and matched rule IDs (never returns raw matched secret values).
 *
 * @param {string} text
 * @returns {{ text: string, redactions: Array<{ ruleId: string, count: number }> }}
 */
export function sanitizeTextSecrets(text) {
  if (typeof text !== 'string' || !text) {
    return { text, redactions: [] };
  }
  let sanitized = text;
  const redactions = [];

  for (const rule of CONTENT_SECRET_RULES) {
    rule.regex.lastIndex = 0;
    let count = 0;
    sanitized = sanitized.replace(rule.regex, (...args) => {
      count += 1;
      if (typeof rule.replace === 'string') {
        const [full, p1, p2] = args;
        if (rule.id === 'url-embedded-credentials') {
          return `${p1}://${p2}:${REDACTED_MARKER}@`;
        }
        return full.replace(rule.regex, rule.replace);
      }
      return REDACTED_MARKER;
    });
    if (count > 0) {
      redactions.push({ ruleId: rule.id, count });
    }
  }

  return { text: sanitized, redactions };
}

/**
 * Detect whether a Buffer appears to be binary (contains NUL byte in first 8 KiB).
 * @param {Buffer} buf
 * @returns {boolean}
 */
export function isLikelyBinaryBuffer(buf) {
  if (!Buffer.isBuffer(buf)) return false;
  const limit = Math.min(buf.length, 8192);
  for (let i = 0; i < limit; i += 1) {
    if (buf[i] === 0) return true;
  }
  return false;
}
