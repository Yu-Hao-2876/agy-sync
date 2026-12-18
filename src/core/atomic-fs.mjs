import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Compute SHA-256 hex digest of a Buffer or UTF-8 string.
 * @param {Buffer | string} content
 * @returns {string}
 */
export function sha256Buffer(content) {
  return crypto.createHash('sha256').update(content).digest('hex');
}

/**
 * Stream-hash a file on disk to avoid loading large files into RAM.
 * @param {string} filePath
 * @returns {Promise<string>}
 */
export function sha256FileStream(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

/**
 * Ensure parent directory exists.
 * @param {string} filePath
 */
export function ensureParentDir(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
}

/**
 * Write file atomically via a same-directory temp file + rename.
 * Preserves crash safety and prevents cloud-drive clients from syncing half-written files.
 * @param {string} filePath
 * @param {Buffer | string} content
 * @param {{ mode?: number }} [opts]
 */
export function atomicWriteFile(filePath, content, opts = {}) {
  ensureParentDir(filePath);
  const rand = crypto.randomBytes(6).toString('hex');
  const tmpPath = `${filePath}.${process.pid}.${rand}.tmp`;
  try {
    const writeOpts = opts.mode ? { mode: opts.mode } : undefined;
    fs.writeFileSync(tmpPath, content, writeOpts);
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup errors
    }
    throw err;
  }
}

/**
 * Atomically write formatted JSON.
 * @param {string} filePath
 * @param {unknown} data
 * @param {{ mode?: number }} [opts]
 */
export function atomicWriteJson(filePath, data, opts = {}) {
  const text = `${JSON.stringify(data, null, 2)}\n`;
  atomicWriteFile(filePath, Buffer.from(text, 'utf8'), opts);
}

/**
 * Read and parse JSON if the file exists; return fallback otherwise.
 * @template T
 * @param {string} filePath
 * @param {T} fallback
 * @returns {T}
 */
export function readJsonSafe(filePath, fallback = null) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const raw = fs.readFileSync(filePath, 'utf8');
    if (!raw.trim()) return fallback;
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

/**
 * Safely delete a file if present.
 * @param {string} filePath
 */
export function unlinkSafe(filePath) {
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch {
    // Ignore
  }
}

/**
 * Recursively walk a directory and return POSIX relative file paths.
 * Skips symlinks to prevent directory loops and unintended reads outside the root.
 *
 * @param {string} rootDir
 * @param {{ shouldSkipDir?: (relDir: string, name: string) => boolean, shouldSkipFile?: (relFile: string, name: string) => boolean }} [opts]
 * @returns {string[]}
 */
export function walkFilesRelative(rootDir, opts = {}) {
  const results = [];
  if (!fs.existsSync(rootDir)) return results;

  const visit = (absDir, relPrefix) => {
    let entries;
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const absPath = path.join(absDir, entry.name);
      if (entry.isDirectory()) {
        if (opts.shouldSkipDir?.(relPath, entry.name)) continue;
        visit(absPath, relPath);
      } else if (entry.isFile()) {
        if (opts.shouldSkipFile?.(relPath, entry.name)) continue;
        results.push(relPath);
      }
    }
  };

  visit(rootDir, '');
  return results;
}

/**
 * Remove empty subdirectories bottom-up without removing rootDir itself.
 * @param {string} rootDir
 */
export function pruneEmptyDirs(rootDir) {
  if (!fs.existsSync(rootDir)) return;
  const visit = (dir, isRoot) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isDirectory() && !entry.isSymbolicLink()) {
        visit(path.join(dir, entry.name), false);
      }
    }
    if (!isRoot) {
      try {
        if (fs.readdirSync(dir).length === 0) {
          fs.rmdirSync(dir);
        }
      } catch {
        // Ignore
      }
    }
  };
  visit(rootDir, true);
}
