import fs from 'node:fs';
import path from 'node:path';
import { ensureParentDir, sha256Buffer } from '../core/atomic-fs.mjs';
import { expandHomePathsInJson, normalizeHomePathsInJson } from '../core/path-normalizer.mjs';
import { sanitizeTextSecrets } from '../core/secret-guard.mjs';
import {
  deepEqual,
  getHomeExpandOpts,
  getHomeNormOpts,
  isPlainObject,
  standardDeleteFile,
} from './shared.mjs';

const MODULE_ID = 'meme-collection';
const LOGICAL_PATH = `${MODULE_ID}/stickers.json`;

async function loadDatabaseSync() {
  try {
    const mod = await import('node:sqlite');
    return mod?.DatabaseSync || null;
  } catch {
    return null;
  }
}

function quoteIdent(ident) {
  return `"${String(ident).replace(/"/g, '""')}"`;
}

function isBytesEnvelope(val) {
  return (
    isPlainObject(val) &&
    typeof val.__agyBytesBase64 === 'string' &&
    Object.keys(val).length === 1
  );
}

function encodeCellValue(val, normOpts) {
  if (Buffer.isBuffer(val) || val instanceof Uint8Array) {
    return { __agyBytesBase64: Buffer.from(val).toString('base64') };
  }
  if (typeof val === 'bigint') {
    const num = Number(val);
    return Number.isSafeInteger(num) ? num : String(val);
  }
  if (typeof val === 'string') {
    return normalizeHomePathsInJson(val, normOpts);
  }
  return val ?? null;
}

function decodeCellValue(val, expandOpts) {
  if (isBytesEnvelope(val)) {
    return Buffer.from(val.__agyBytesBase64, 'base64');
  }
  if (typeof val === 'string') {
    return expandHomePathsInJson(val, expandOpts);
  }
  if (val === undefined) return null;
  return val;
}

function getRowMergeKey(row, columns, primaryKeys) {
  if (columns.includes('name') && row.name !== null && row.name !== undefined && row.name !== '') {
    return `name:${String(row.name)}`;
  }
  if (Array.isArray(primaryKeys) && primaryKeys.length > 0) {
    return `pk:${primaryKeys.map((k) => JSON.stringify(row[k] ?? null)).join('|')}`;
  }
  if (columns.length > 0) {
    return `col0:${JSON.stringify(row[columns[0]] ?? null)}`;
  }
  return `row:${JSON.stringify(row)}`;
}

function toCreateIfNotExistsSql(createSql) {
  if (typeof createSql !== 'string' || !createSql.trim()) return '';
  return createSql.replace(/^\s*CREATE\s+TABLE\s+(?!IF\s+NOT\s+EXISTS)/i, 'CREATE TABLE IF NOT EXISTS ');
}

function resolveLocalPath(logicalPath, ctx) {
  if (logicalPath === LOGICAL_PATH) {
    return path.join(ctx.paths.pluginDataDir, 'agy-meme', 'collection.sqlite3');
  }
  return null;
}

export const memeCollectionModule = {
  id: MODULE_ID,
  name: 'Meme Sticker Collection',
  description: 'Synchronizes agy-meme collection.sqlite3 as canonical JSON with row-level union merge.',
  defaultEnabled: true,
  category: 'memory',

  async collect(ctx) {
    const files = [];
    const skipped = [];
    const redactionAudit = [];

    const dbPath = resolveLocalPath(LOGICAL_PATH, ctx);
    if (!dbPath || !fs.existsSync(dbPath)) {
      return { files, skipped, redactionAudit };
    }

    const DatabaseSync = await loadDatabaseSync();
    if (!DatabaseSync) {
      skipped.push({ logicalPath: LOGICAL_PATH, reason: 'sqlite-unavailable' });
      return { files, skipped, redactionAudit };
    }

    const normOpts = getHomeNormOpts(ctx);
    const tables = {};
    let stat;

    let db;
    try {
      stat = fs.statSync(dbPath);
      db = new DatabaseSync(dbPath, { readOnly: true });
      const tableRows = db
        .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name ASC")
        .all();

      for (const tbl of tableRows) {
        const tableName = String(tbl.name);
        const colInfos = db.prepare(`PRAGMA table_info(${quoteIdent(tableName)})`).all();
        const columns = colInfos.map((c) => String(c.name));
        const primaryKeys = colInfos
          .filter((c) => Number(c.pk) > 0)
          .sort((a, b) => Number(a.pk) - Number(b.pk))
          .map((c) => String(c.name));

        const rawRows = db.prepare(`SELECT * FROM ${quoteIdent(tableName)}`).all();
        const encodedRows = rawRows.map((rawRow) => {
          const obj = {};
          for (const col of columns) {
            obj[col] = encodeCellValue(rawRow[col], normOpts);
          }
          return obj;
        });

        encodedRows.sort((a, b) =>
          getRowMergeKey(a, columns, primaryKeys).localeCompare(getRowMergeKey(b, columns, primaryKeys)),
        );

        tables[tableName] = {
          createSql: String(tbl.sql || ''),
          columns,
          primaryKeys,
          rows: encodedRows,
        };
      }
    } catch (err) {
      skipped.push({ logicalPath: LOGICAL_PATH, reason: `sqlite-read-error:${err.message}` });
      return { files, skipped, redactionAudit };
    } finally {
      try {
        db?.close();
      } catch {
        // Ignore close errors
      }
    }

    const snapshot = {
      schemaVersion: 1,
      tables,
    };
    const serialized = `${JSON.stringify(snapshot, null, 2)}\n`;
    const { text: cleanText, redactions } = sanitizeTextSecrets(serialized);
    for (const r of redactions) {
      redactionAudit.push({ logicalPath: LOGICAL_PATH, ruleId: r.ruleId, count: r.count });
    }
    const content = Buffer.from(cleanText, 'utf8');

    files.push({
      logicalPath: LOGICAL_PATH,
      moduleId: MODULE_ID,
      content,
      hash: sha256Buffer(content),
      size: content.length,
      kind: 'json',
      absPath: dbPath,
      mtimeMs: stat?.mtimeMs,
      ...(redactions.length > 0 ? { redactions } : {}),
    });

    return { files, skipped, redactionAudit };
  },

  resolveLocalPath,

  async applyFile(logicalPath, content, ctx) {
    const absPath = resolveLocalPath(logicalPath, ctx);
    if (!absPath) {
      return { written: false, absPath: null, summary: `Invalid logical path: ${logicalPath}` };
    }

    const DatabaseSync = await loadDatabaseSync();
    if (!DatabaseSync) {
      return { written: false, absPath, summary: 'node:sqlite unavailable' };
    }

    let snapshot;
    try {
      snapshot = JSON.parse(content.toString('utf8'));
    } catch {
      return { written: false, absPath, summary: 'Invalid stickers.json payload' };
    }

    const expandOpts = getHomeExpandOpts(ctx);
    const tables = isPlainObject(snapshot?.tables) ? snapshot.tables : {};
    ensureParentDir(absPath);

    let db;
    try {
      db = new DatabaseSync(absPath);
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const [tableName, spec] of Object.entries(tables)) {
          if (!isPlainObject(spec)) continue;
          const existingTbl = db
            .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
            .get(tableName);

          if (!existingTbl && spec.createSql) {
            const createSql = toCreateIfNotExistsSql(spec.createSql);
            if (createSql) db.exec(createSql);
          }

          const colInfos = db.prepare(`PRAGMA table_info(${quoteIdent(tableName)})`).all();
          const dbCols = colInfos.map((c) => String(c.name));
          const specCols = Array.isArray(spec.columns) ? spec.columns.map(String) : dbCols;
          const targetCols = dbCols.length > 0 ? specCols.filter((c) => dbCols.includes(c)) : specCols;
          if (targetCols.length === 0) continue;

          const colListSql = targetCols.map(quoteIdent).join(', ');
          const placeholders = targetCols.map(() => '?').join(', ');
          const stmt = db.prepare(
            `INSERT OR REPLACE INTO ${quoteIdent(tableName)} (${colListSql}) VALUES (${placeholders})`,
          );

          const rows = Array.isArray(spec.rows) ? spec.rows : [];
          for (const row of rows) {
            if (!isPlainObject(row)) continue;
            const values = targetCols.map((c) => decodeCellValue(row[c], expandOpts));
            stmt.run(...values);
          }
        }
        db.exec('COMMIT');
      } catch (err) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // Ignore rollback error
        }
        throw err;
      }
    } finally {
      try {
        db?.close();
      } catch {
        // Ignore close error
      }
    }

    return { written: true, absPath, summary: 'Updated collection.sqlite3' };
  },

  async deleteFile(logicalPath, ctx) {
    return standardDeleteFile(this, logicalPath, ctx);
  },

  async mergeFile({ logicalPath, base, local, remote }) {
    if (logicalPath !== LOGICAL_PATH) {
      return { status: 'conflict', reason: 'unsupported-path' };
    }

    let localDoc;
    let remoteDoc;
    try {
      localDoc = JSON.parse(local.toString('utf8'));
      remoteDoc = JSON.parse(remote.toString('utf8'));
    } catch {
      return { status: 'conflict', reason: 'invalid-json' };
    }

    let baseDoc = null;
    if (Buffer.isBuffer(base) && base.length > 0) {
      try {
        baseDoc = JSON.parse(base.toString('utf8'));
      } catch {
        baseDoc = null;
      }
    }

    const localTables = isPlainObject(localDoc?.tables) ? localDoc.tables : {};
    const remoteTables = isPlainObject(remoteDoc?.tables) ? remoteDoc.tables : {};
    const baseTables = isPlainObject(baseDoc?.tables) ? baseDoc.tables : {};
    const allTableNames = [...new Set([...Object.keys(localTables), ...Object.keys(remoteTables)])].sort();

    const mergedTables = {};

    for (const tableName of allTableNames) {
      const lSpec = localTables[tableName];
      const rSpec = remoteTables[tableName];
      const bSpec = baseTables[tableName];

      const template = lSpec || rSpec;
      const columns = Array.isArray(template?.columns) ? template.columns.map(String) : [];
      const primaryKeys = Array.isArray(template?.primaryKeys) ? template.primaryKeys.map(String) : [];
      const createSql = String(lSpec?.createSql || rSpec?.createSql || '');

      const lRows = Array.isArray(lSpec?.rows) ? lSpec.rows : [];
      const rRows = Array.isArray(rSpec?.rows) ? rSpec.rows : [];
      const bRows = Array.isArray(bSpec?.rows) ? bSpec.rows : [];

      const baseByKey = new Map();
      for (const row of bRows) {
        baseByKey.set(getRowMergeKey(row, columns, primaryKeys), row);
      }

      const keyedByName = columns.includes('name');
      const hasNumericIdPk =
        keyedByName && primaryKeys.length === 1 && primaryKeys[0] === 'id' && columns.includes('id');

      const mergedByKey = new Map();
      const usedNumericIds = new Set();
      let maxNumericId = 0;

      for (const row of lRows) {
        const key = getRowMergeKey(row, columns, primaryKeys);
        const clone = { ...row };
        mergedByKey.set(key, clone);
        if (hasNumericIdPk && typeof clone.id === 'number' && Number.isFinite(clone.id)) {
          usedNumericIds.add(clone.id);
          if (clone.id > maxNumericId) maxNumericId = clone.id;
        }
      }

      for (const row of rRows) {
        const key = getRowMergeKey(row, columns, primaryKeys);
        const existing = mergedByKey.get(key);
        if (!existing) {
          const clone = { ...row };
          if (hasNumericIdPk && typeof clone.id === 'number' && Number.isFinite(clone.id)) {
            if (usedNumericIds.has(clone.id)) {
              maxNumericId += 1;
              clone.id = maxNumericId;
            }
            usedNumericIds.add(clone.id);
            if (clone.id > maxNumericId) maxNumericId = clone.id;
          }
          mergedByKey.set(key, clone);
          continue;
        }

        const baseRow = baseByKey.get(key);
        if (baseRow && deepEqual(existing, baseRow) && !deepEqual(row, baseRow)) {
          const updated = { ...row };
          if (hasNumericIdPk && existing.id !== undefined) {
            updated.id = existing.id;
          }
          mergedByKey.set(key, updated);
        }
      }

      const mergedRows = [...mergedByKey.values()].sort((a, b) =>
        getRowMergeKey(a, columns, primaryKeys).localeCompare(getRowMergeKey(b, columns, primaryKeys)),
      );

      mergedTables[tableName] = {
        createSql,
        columns,
        primaryKeys,
        rows: mergedRows,
      };
    }

    const mergedDoc = {
      schemaVersion: 1,
      tables: mergedTables,
    };

    return {
      status: 'merged',
      content: Buffer.from(`${JSON.stringify(mergedDoc, null, 2)}\n`, 'utf8'),
      strategy: 'sqlite-row-union-merge',
    };
  },
};

export default memeCollectionModule;
