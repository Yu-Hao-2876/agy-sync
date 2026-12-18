/**
 * Standard contract for AGY Sync module adapters.
 *
 * Each module converts a slice of local Antigravity data into canonical,
 * sanitized, path-normalized virtual files (`logicalPath -> SyncFileEntry`),
 * and writes canonical files back to the local filesystem safely.
 *
 * Canonical `logicalPath` MUST always start with `<moduleId>/`, e.g.:
 *   - `soul/characters/gemini-hajimi.md`
 *   - `soul/memories/pairs/gemini-hajimi__master/journal.md`
 *   - `plugin-configs/agy-memewiki/settings.json`
 *
 * @typedef {Object} SyncFileEntry
 * @property {string} logicalPath - POSIX path prefixed with `<moduleId>/`
 * @property {string} moduleId
 * @property {Buffer} content - Canonical sanitized bytes (UTF-8 for text/JSON)
 * @property {string} hash - SHA-256 hex digest of `content`
 * @property {number} size - Byte length of `content`
 * @property {'text' | 'json' | 'binary'} kind
 * @property {string} [absPath] - Local filesystem absolute path (for rollback snapshots)
 * @property {number} [mtimeMs] - Local file mtime if available
 * @property {Array<{ ruleId: string, count: number }>} [redactions] - Secret redaction audit trail
 * @property {string[]} [strippedFields] - Stripped sensitive JSON field paths
 *
 * @typedef {Object} MergeResult
 * @property {'merged' | 'conflict'} status
 * @property {Buffer} [content] - Merged canonical content when `status === 'merged'`
 * @property {string} [strategy] - Human-readable merge strategy label
 * @property {string} [reason] - Conflict reason when `status === 'conflict'`
 *
 * @typedef {Object} ModuleCollectResult
 * @property {SyncFileEntry[]} files
 * @property {Array<{ logicalPath: string, reason: string }>} skipped
 * @property {Array<{ logicalPath: string, ruleId?: string, count?: number, field?: string }>} redactionAudit
 * @property {Record<string, unknown>} [meta]
 *
 * @typedef {Object} SyncModuleAdapter
 * @property {string} id
 * @property {string} name
 * @property {string} description
 * @property {boolean} defaultEnabled
 * @property {string} category - 'memory' | 'config' | 'ecosystem' | 'custom'
 * @property {(ctx: ModuleContext) => Promise<ModuleCollectResult>} collect
 * @property {(logicalPath: string, ctx: ModuleContext) => string | null} resolveLocalPath
 * @property {(logicalPath: string, content: Buffer, ctx: ModuleContext) => Promise<{ written: boolean, absPath: string | null, summary?: string }>} applyFile
 * @property {(logicalPath: string, ctx: ModuleContext) => Promise<{ deleted: boolean, absPath: string | null }>} [deleteFile]
 * @property {(input: { logicalPath: string, base: Buffer | null, local: Buffer, remote: Buffer, ctx: ModuleContext }) => Promise<MergeResult>} [mergeFile]
 *
 * @typedef {Object} ModuleContext
 * @property {ReturnType<import('../core/paths.mjs').resolveAgyPaths>} paths
 * @property {ReturnType<import('../core/profile-store.mjs').loadSettings>} settings
 */

export const MODULE_CONTRACT_VERSION = 1;

/**
 * Helper to validate that a module adapter implements required fields.
 * @param {SyncModuleAdapter} adapter
 */
export function assertValidModuleAdapter(adapter) {
  if (!adapter || typeof adapter.id !== 'string' || !adapter.id) {
    throw new Error('Module adapter missing id');
  }
  if (typeof adapter.collect !== 'function') {
    throw new Error(`Module adapter "${adapter.id}" missing collect()`);
  }
  if (typeof adapter.applyFile !== 'function') {
    throw new Error(`Module adapter "${adapter.id}" missing applyFile()`);
  }
  if (typeof adapter.resolveLocalPath !== 'function') {
    throw new Error(`Module adapter "${adapter.id}" missing resolveLocalPath()`);
  }
  return adapter;
}
