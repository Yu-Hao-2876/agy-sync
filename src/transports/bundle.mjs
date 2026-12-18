import { normalizeRelPath } from '../core/paths.mjs';
import { createZipBuffer, parseZipBuffer } from '../core/zip-codec.mjs';
import { validateManifest } from './base.mjs';

function parseManifestBuffer(buf) {
  if (!buf) return null;
  try {
    const text = buf.toString('utf8');
    if (!text.trim()) return null;
    return validateManifest(JSON.parse(text));
  } catch {
    return null;
  }
}

/**
 * Create a read-only TransportAdapter backed by a `.agysync.zip` archive Buffer.
 *
 * @param {Buffer} zipBuffer
 * @returns {import('./base.mjs').TransportAdapter}
 */
export function createBundleReadTransport(zipBuffer) {
  const entries = parseZipBuffer(zipBuffer);

  return {
    type: 'bundle',

    async testConnection() {
      const started = Date.now();
      const manifest = parseManifestBuffer(entries.get('manifest.json'));
      const hasManifest = Boolean(manifest);
      const remoteFileCount = manifest ? Object.keys(manifest.files).length : 0;
      return {
        ok: true,
        message: hasManifest
          ? `Bundle readable (${remoteFileCount} synced files in manifest)`
          : `Bundle readable (${entries.size} archive entries, no valid manifest)`,
        latencyMs: Date.now() - started,
        hasManifest,
        remoteFileCount,
      };
    },

    async readManifest() {
      return parseManifestBuffer(entries.get('manifest.json'));
    },

    async readPayloadFile(logicalPath) {
      const safeRel = normalizeRelPath(logicalPath);
      const data = entries.get(`payload/${safeRel}`);
      return data ? Buffer.from(data) : null;
    },

    async writePayloadFile() {
      throw new Error('Bundle read transport is read-only');
    },

    async deletePayloadFile() {
      throw new Error('Bundle read transport is read-only');
    },

    async writeManifest() {
      throw new Error('Bundle read transport is read-only');
    },
  };
}

/**
 * Create an in-memory writable TransportAdapter that exports a `.agysync.zip` Buffer.
 *
 * @returns {import('./base.mjs').TransportAdapter & { toZipBuffer: () => Buffer }}
 */
export function createBundleWriteTransport() {
  /** @type {Map<string, Buffer>} */
  const entries = new Map();

  return {
    type: 'bundle',

    async testConnection() {
      const started = Date.now();
      const manifest = parseManifestBuffer(entries.get('manifest.json'));
      const hasManifest = Boolean(manifest);
      const remoteFileCount = manifest ? Object.keys(manifest.files).length : 0;
      return {
        ok: true,
        message: 'In-memory bundle writer ready',
        latencyMs: Date.now() - started,
        hasManifest,
        remoteFileCount,
      };
    },

    async readManifest() {
      return parseManifestBuffer(entries.get('manifest.json'));
    },

    async readPayloadFile(logicalPath) {
      const safeRel = normalizeRelPath(logicalPath);
      const data = entries.get(`payload/${safeRel}`);
      return data ? Buffer.from(data) : null;
    },

    async writePayloadFile(logicalPath, content) {
      const safeRel = normalizeRelPath(logicalPath);
      const buf = Buffer.isBuffer(content) ? Buffer.from(content) : Buffer.from(String(content ?? ''), 'utf8');
      entries.set(`payload/${safeRel}`, buf);
    },

    async deletePayloadFile(logicalPath) {
      const safeRel = normalizeRelPath(logicalPath);
      entries.delete(`payload/${safeRel}`);
    },

    async writeManifest(manifest) {
      const buf = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
      entries.set('manifest.json', buf);
    },

    toZipBuffer() {
      const sortedNames = [...entries.keys()].sort((a, b) => a.localeCompare(b));
      const zipEntries = sortedNames.map((name) => ({
        name,
        data: entries.get(name),
      }));
      return createZipBuffer(zipEntries);
    },
  };
}
