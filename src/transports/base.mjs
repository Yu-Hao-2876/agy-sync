/**
 * Canonical remote manifest stored at `<sync-root>/manifest.json` across all transports.
 *
 * @typedef {Object} RemoteManifestFileEntry
 * @property {string} hash - SHA-256 hex of canonical sanitized content
 * @property {number} size - Byte size
 * @property {string} moduleId
 * @property {'text' | 'json' | 'binary'} kind
 * @property {string} updatedAt - ISO timestamp
 *
 * @typedef {Object} RemoteManifest
 * @property {number} schemaVersion
 * @property {string} format - 'agy-sync-v1'
 * @property {string} updatedAt
 * @property {string} updatedByDeviceId - Anonymous random device ID (never OS username/hostname)
 * @property {string} updatedByLabel - User-chosen device label
 * @property {string[]} enabledModules
 * @property {Record<string, RemoteManifestFileEntry>} files - Keyed by logicalPath (e.g. `soul/characters/gemini.md`)
 *
 * @typedef {Object} TransportTestResult
 * @property {boolean} ok
 * @property {string} message
 * @property {number} latencyMs
 * @property {boolean} [hasManifest]
 * @property {number} [remoteFileCount]
 *
 * @typedef {Object} TransportAdapter
 * @property {string} type - 'folder' | 'webdav' | 'git' | 'bundle'
 * @property {() => Promise<TransportTestResult>} testConnection
 * @property {() => Promise<void>} [prepare] - Optional pre-sync pull (e.g. git pull --rebase)
 * @property {() => Promise<RemoteManifest | null>} readManifest
 * @property {(logicalPath: string) => Promise<Buffer | null>} readPayloadFile
 * @property {(logicalPath: string, content: Buffer) => Promise<void>} writePayloadFile
 * @property {(logicalPath: string) => Promise<void>} deletePayloadFile
 * @property {(manifest: RemoteManifest, summary?: string) => Promise<void>} writeManifest
 * @property {(summary?: string) => Promise<void>} [finalize] - Optional post-sync commit/push (e.g. git push)
 */

export const SYNC_MANIFEST_SCHEMA_VERSION = 1;
export const SYNC_MANIFEST_FORMAT = 'agy-sync-v1';

/**
 * Create an empty canonical manifest.
 * @param {{ deviceId: string, deviceLabel: string, enabledModules?: string[] }} opts
 * @returns {RemoteManifest}
 */
export function createEmptyManifest({ deviceId, deviceLabel, enabledModules = [] }) {
  return {
    schemaVersion: SYNC_MANIFEST_SCHEMA_VERSION,
    format: SYNC_MANIFEST_FORMAT,
    updatedAt: new Date().toISOString(),
    updatedByDeviceId: String(deviceId || 'dev_anon'),
    updatedByLabel: String(deviceLabel || 'Device'),
    enabledModules: [...enabledModules],
    files: {},
  };
}

/**
 * Validate a parsed manifest object.
 * @param {unknown} raw
 * @returns {RemoteManifest | null}
 */
export function validateManifest(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const obj = /** @type {Record<string, any>} */ (raw);
  if (obj.format !== SYNC_MANIFEST_FORMAT || !obj.files || typeof obj.files !== 'object') {
    return null;
  }
  return {
    schemaVersion: Number(obj.schemaVersion || SYNC_MANIFEST_SCHEMA_VERSION),
    format: SYNC_MANIFEST_FORMAT,
    updatedAt: String(obj.updatedAt || new Date().toISOString()),
    updatedByDeviceId: String(obj.updatedByDeviceId || 'dev_anon'),
    updatedByLabel: String(obj.updatedByLabel || 'Device'),
    enabledModules: Array.isArray(obj.enabledModules) ? obj.enabledModules.map(String) : [],
    files: obj.files,
  };
}
