import os from 'node:os';
import path from 'node:path';

export const HOME_PLACEHOLDER = '{{AGY_HOME}}';

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Build candidate home path prefixes (current home + user-defined historical aliases)
 * in POSIX, Windows backslash, JSON-escaped backslash, and file:// URI forms.
 *
 * @param {string} homeDir
 * @param {string[]} [legacyHomeAliases]
 * @returns {string[]}
 */
function buildHomeVariants(homeDir, legacyHomeAliases = []) {
  const roots = [homeDir, ...(Array.isArray(legacyHomeAliases) ? legacyHomeAliases : [])]
    .map((p) => String(p || '').trim())
    .filter(Boolean);

  const variants = new Set();
  for (const root of roots) {
    const trimmed = root.replace(/[\\/]+$/, '');
    if (!trimmed) continue;
    const posix = trimmed.replace(/\\/g, '/');
    const win = trimmed.replace(/\//g, '\\');
    const winJsonEscaped = win.replace(/\\/g, '\\\\');

    variants.add(posix);
    variants.add(win);
    variants.add(winJsonEscaped);

    if (/^[a-zA-Z]:\//.test(posix)) {
      variants.add(`file:///${posix}`);
    } else if (posix.startsWith('/')) {
      variants.add(`file://${posix}`);
    }
  }
  // Sort longest-first so more specific prefixes match before shorter ones
  return [...variants].sort((a, b) => b.length - a.length);
}

function normalizeRootInput(rawHomeDir) {
  const raw = String(rawHomeDir || os.homedir()).trim();
  if (/^[a-zA-Z]:[\\/]/.test(raw) || raw.startsWith('/')) {
    return raw.replace(/[\\/]+$/, '');
  }
  return path.resolve(raw).replace(/[\\/]+$/, '');
}

/**
 * Replace local user home directory paths (and any known legacy home aliases)
 * with the cross-machine placeholder `{{AGY_HOME}}`.
 * Also sanitizes foreign OS user profile prefixes like `C:/Users/<other>` inside known config paths
 * when they point directly into `.gemini` or `.agents`.
 *
 * @param {string} text
 * @param {{ homeDir?: string, legacyHomeAliases?: string[], sanitizeForeignGeminiHome?: boolean }} [opts]
 * @returns {string}
 */
export function normalizeHomePathsInText(text, opts = {}) {
  if (typeof text !== 'string' || !text) return text;
  const homeDir = normalizeRootInput(opts.homeDir);
  let out = text;

  const variants = buildHomeVariants(homeDir, opts.legacyHomeAliases);
  for (const variant of variants) {
    const flags = process.platform === 'win32' || /^[a-zA-Z]:/.test(variant) ? 'gi' : 'g';
    const re = new RegExp(escapeRegExp(variant), flags);
    if (variant.startsWith('file:///')) {
      out = out.replace(re, `file:///${HOME_PLACEHOLDER}`);
    } else if (variant.startsWith('file://')) {
      out = out.replace(re, `file://${HOME_PLACEHOLDER}`);
    } else {
      out = out.replace(re, HOME_PLACEHOLDER);
    }
  }

  // Catch lingering paths from another machine's username pointing directly at .gemini or .agents
  if (opts.sanitizeForeignGeminiHome !== false) {
    out = out.replace(
      /(?:[a-zA-Z]:(?:\\\\|\\|\/)Users(?:\\\\|\\|\/)[^\\/"'\s:]+|(?:\/Users|\/home)\/[^/"'\s:]+)(?=(?:\\\\|\\|\/)\.(?:gemini|agents)(?:\\\\|\\|\/|$|["'\s]))/g,
      HOME_PLACEHOLDER,
    );
  }

  return out;
}

/**
 * Expand `{{AGY_HOME}}` placeholders into the target machine's real home directory.
 * Uses forward slashes by default (universally accepted by Node/AGY JSON configs on Windows & POSIX),
 * or native separators if `style === 'native'`.
 *
 * @param {string} text
 * @param {{ homeDir?: string, style?: 'posix' | 'native' }} [opts]
 * @returns {string}
 */
export function expandHomePathsInText(text, opts = {}) {
  if (typeof text !== 'string' || !text || !text.includes(HOME_PLACEHOLDER)) {
    return text;
  }
  const homeDir = normalizeRootInput(opts.homeDir);
  const replacement = opts.style === 'native' ? homeDir : homeDir.replace(/\\/g, '/');
  return text.split(HOME_PLACEHOLDER).join(replacement);
}

/**
 * Recursively normalize all string values in a parsed JSON object/array.
 * @param {unknown} value
 * @param {{ homeDir?: string, legacyHomeAliases?: string[], sanitizeForeignGeminiHome?: boolean }} [opts]
 * @returns {unknown}
 */
export function normalizeHomePathsInJson(value, opts = {}) {
  if (typeof value === 'string') {
    return normalizeHomePathsInText(value, opts);
  }
  if (Array.isArray(value)) {
    return value.map((item) => normalizeHomePathsInJson(item, opts));
  }
  if (value && typeof value === 'object') {
    const result = {};
    for (const [k, v] of Object.entries(value)) {
      const nk = normalizeHomePathsInText(k, opts);
      result[nk] = normalizeHomePathsInJson(v, opts);
    }
    return result;
  }
  return value;
}

/**
 * Recursively expand `{{AGY_HOME}}` in all string values of a parsed JSON object/array.
 * @param {unknown} value
 * @param {{ homeDir?: string, style?: 'posix' | 'native' }} [opts]
 * @returns {unknown}
 */
export function expandHomePathsInJson(value, opts = {}) {
  if (typeof value === 'string') {
    return expandHomePathsInText(value, opts);
  }
  if (Array.isArray(value)) {
    return value.map((item) => expandHomePathsInJson(item, opts));
  }
  if (value && typeof value === 'object') {
    const result = {};
    for (const [k, v] of Object.entries(value)) {
      const nk = expandHomePathsInText(k, opts);
      result[nk] = expandHomePathsInJson(v, opts);
    }
    return result;
  }
  return value;
}
