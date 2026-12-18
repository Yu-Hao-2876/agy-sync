import fs from 'node:fs';
import path from 'node:path';
import { readJsonSafe, walkFilesRelative } from '../core/atomic-fs.mjs';
import { resolveInside } from '../core/paths.mjs';
import { checkPathBlocked, isBlockedDirName } from '../core/secret-guard.mjs';
import {
  applyBufferToLocalPath,
  buildJsonEntry,
  collectDiskFile,
  isPlainObject,
  mergeJsonKeyLevel,
  standardDeleteFile,
  stripModulePrefix,
} from './shared.mjs';

const MODULE_ID = 'soul';
const ALLOWED_SUBDIRS = ['characters', 'users', 'pairs', 'avatars', 'memories'];
const ALLOWED_ROOT_FILES = ['settings.json', 'bindings.json'];
const BINDINGS_ALLOWED_KEYS = new Set(['version', 'global', 'favorites']);

const JOURNAL_PATH_RE = /^soul\/memories\/pairs\/[^/]+\/journal\.md$/;
const SECTION_MD_PATH_RE = /^soul\/memories\/(?:shared\/[^/]+\.md|pairs\/[^/]+\/core\.md)$/;

function isAllowedSoulRelPath(rel) {
  if (ALLOWED_ROOT_FILES.includes(rel)) return true;
  const firstSeg = rel.split('/')[0];
  return ALLOWED_SUBDIRS.includes(firstSeg) && rel.includes('/');
}

function resolveLocalPath(logicalPath, ctx) {
  const rel = stripModulePrefix(logicalPath, MODULE_ID);
  if (!rel || !isAllowedSoulRelPath(rel)) return null;
  if (rel === 'host-env.json' || rel.startsWith('runtime/')) return null;
  if (checkPathBlocked(rel).blocked) return null;
  try {
    return resolveInside(ctx.paths.soulDataDir, rel);
  } catch {
    return null;
  }
}

function sanitizeBindingsForSync(rawObj) {
  const obj = isPlainObject(rawObj) ? rawObj : {};
  const cleaned = {};
  const strippedKeys = [];
  for (const [k, v] of Object.entries(obj)) {
    if (BINDINGS_ALLOWED_KEYS.has(k)) {
      cleaned[k] = v;
    } else {
      strippedKeys.push(k);
    }
  }
  return { cleaned, strippedKeys };
}

function parseJournalEntries(text) {
  const normalized = String(text || '').replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  const headerLines = [];
  const rawBlocks = [];
  let currentBlock = null;

  for (const line of lines) {
    if (/^- \[/.test(line)) {
      if (currentBlock) rawBlocks.push(currentBlock);
      currentBlock = [line];
    } else if (currentBlock) {
      currentBlock.push(line);
    } else {
      headerLines.push(line);
    }
  }
  if (currentBlock) rawBlocks.push(currentBlock);

  const entries = rawBlocks.map((blockLines, idx) => {
    const trimmedLines = [...blockLines];
    while (trimmedLines.length > 1 && trimmedLines[trimmedLines.length - 1].trim() === '') {
      trimmedLines.pop();
    }
    const firstLine = trimmedLines[0];
    const m = firstLine.match(/^- \[([^\]]+)\](.*)$/);
    const bracketRaw = m ? m[1] : '';
    const restFirstLine = m ? m[2] : firstLine.slice(2);
    const hasPin = bracketRaw.includes('📌') || firstLine.includes('📌');
    const bracketWithoutPin = bracketRaw.replace(/\s*📌\s*/g, ' ').replace(/\s+/g, ' ').trim();
    const dateMatch = bracketWithoutPin.match(
      /(\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2})?)?)/,
    );
    const dateKey = dateMatch ? dateMatch[1] : bracketWithoutPin;
    const bodyLines = [restFirstLine, ...trimmedLines.slice(1)];
    const bodyText = bodyLines.join('\n').trimEnd();
    const bodyFingerprint = bodyText
      .replace(/📌/g, '')
      .replace(/[\s\p{P}\p{S}]+/gu, '')
      .toLowerCase();

    return {
      order: idx,
      dateKey,
      bracketText: bracketWithoutPin || dateKey,
      hasPin,
      bodyText,
      fingerprint: `${dateKey}::${bodyFingerprint}`,
    };
  });

  return {
    header: headerLines.join('\n').trim(),
    entries,
  };
}

function mergeJournalMarkdown(localBuf, remoteBuf) {
  const localParsed = parseJournalEntries(localBuf.toString('utf8'));
  const remoteParsed = parseJournalEntries(remoteBuf.toString('utf8'));

  const header = localParsed.header || remoteParsed.header;
  const byFingerprint = new Map();
  let seq = 0;

  const ingest = (entry) => {
    const existing = byFingerprint.get(entry.fingerprint);
    if (!existing) {
      byFingerprint.set(entry.fingerprint, {
        ...entry,
        seq: seq++,
      });
      return;
    }
    existing.hasPin = existing.hasPin || entry.hasPin;
    if (entry.bodyText.length > existing.bodyText.length) {
      existing.bodyText = entry.bodyText;
    }
  };

  for (const e of localParsed.entries) ingest(e);
  for (const e of remoteParsed.entries) ingest(e);

  const merged = [...byFingerprint.values()].sort((a, b) => {
    const cmp = a.dateKey.localeCompare(b.dateKey);
    return cmp !== 0 ? cmp : a.seq - b.seq;
  });

  const renderedEntries = merged.map((e) => {
    const bracket = e.hasPin ? `${e.bracketText} 📌` : e.bracketText;
    return `- [${bracket}]${e.bodyText}`;
  });

  const parts = [];
  if (header) parts.push(header);
  if (renderedEntries.length > 0) parts.push(renderedEntries.join('\n'));
  const out = parts.length > 0 ? `${parts.join('\n\n')}\n` : '';

  return {
    status: 'merged',
    content: Buffer.from(out, 'utf8'),
    strategy: 'soul-journal-entry-merge',
  };
}

function parseMarkdownSections(text) {
  const normalized = String(text || '').replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');

  const sections = [];
  let current = {
    headingKey: '',
    headingLine: '',
    rawLines: [],
  };

  for (const line of lines) {
    if (/^#{1,6}\s+\S/.test(line)) {
      if (current.headingLine || current.rawLines.some((l) => l.trim() !== '')) {
        sections.push(current);
      }
      current = {
        headingKey: line.trim(),
        headingLine: line.trimEnd(),
        rawLines: [],
      };
    } else {
      current.rawLines.push(line);
    }
  }
  if (current.headingLine || current.rawLines.some((l) => l.trim() !== '')) {
    sections.push(current);
  }

  return sections.map((sec) => {
    const items = [];
    let i = 0;
    while (i < sec.rawLines.length) {
      const line = sec.rawLines[i];
      if (line.trim() === '') {
        i += 1;
        continue;
      }
      if (/^- /.test(line)) {
        const bulletLines = [line.trimEnd()];
        i += 1;
        while (
          i < sec.rawLines.length &&
          /^\s+\S/.test(sec.rawLines[i]) &&
          !/^- /.test(sec.rawLines[i]) &&
          !/^#{1,6}\s+\S/.test(sec.rawLines[i])
        ) {
          bulletLines.push(sec.rawLines[i].trimEnd());
          i += 1;
        }
        const raw = bulletLines.join('\n');
        const key = `bullet:${raw.replace(/\s+/g, ' ').trim()}`;
        items.push({ type: 'bullet', key, text: raw });
      } else {
        const trimmed = line.trim();
        items.push({ type: 'prose', key: `prose:${trimmed}`, text: line.trimEnd() });
        i += 1;
      }
    }
    return {
      headingKey: sec.headingKey,
      headingLine: sec.headingLine,
      items,
    };
  });
}

function mergeSectionedMarkdown(localBuf, remoteBuf) {
  const localSections = parseMarkdownSections(localBuf.toString('utf8'));
  const remoteSections = parseMarkdownSections(remoteBuf.toString('utf8'));

  const mergedSections = [];
  const sectionByKey = new Map();

  const ensureSection = (sec) => {
    let target = sectionByKey.get(sec.headingKey);
    if (!target) {
      target = {
        headingKey: sec.headingKey,
        headingLine: sec.headingLine,
        items: [],
        seenKeys: new Set(),
      };
      sectionByKey.set(sec.headingKey, target);
      mergedSections.push(target);
    }
    for (const item of sec.items) {
      if (!target.seenKeys.has(item.key)) {
        target.seenKeys.add(item.key);
        target.items.push(item);
      }
    }
  };

  for (const sec of localSections) ensureSection(sec);
  for (const sec of remoteSections) ensureSection(sec);

  const blocks = [];
  for (const sec of mergedSections) {
    const secLines = [];
    if (sec.headingLine) secLines.push(sec.headingLine);
    let prevType = null;
    for (const item of sec.items) {
      if (prevType === 'prose' && item.type === 'bullet' && secLines.length > 0) {
        secLines.push('');
      }
      secLines.push(item.text);
      prevType = item.type;
    }
    if (secLines.length > 0) {
      blocks.push(secLines.join('\n'));
    }
  }

  const out = blocks.length > 0 ? `${blocks.join('\n\n')}\n` : '';
  return {
    status: 'merged',
    content: Buffer.from(out, 'utf8'),
    strategy: 'soul-markdown-section-merge',
  };
}

export const soulModule = {
  id: MODULE_ID,
  name: 'Soul Persona & Memories',
  description:
    'Synchronizes Soul Studio characters, user cards, pairs, avatars, settings, bindings (privacy-sanitized), and long-term memories.',
  defaultEnabled: true,
  category: 'memory',

  async collect(ctx) {
    const files = [];
    const skipped = [];
    const redactionAudit = [];
    const root = ctx.paths.soulDataDir;

    if (!fs.existsSync(root)) {
      return { files, skipped, redactionAudit };
    }

    for (const subdir of ALLOWED_SUBDIRS) {
      const absSubdir = path.join(root, subdir);
      if (!fs.existsSync(absSubdir)) continue;

      const relFiles = walkFilesRelative(absSubdir, {
        shouldSkipDir: (_relDir, name) => isBlockedDirName(name),
      });

      for (const relFile of relFiles) {
        const relUnderSoul = `${subdir}/${relFile}`;
        const logicalPath = `${MODULE_ID}/${relUnderSoul}`;
        const absPath = path.join(absSubdir, ...relFile.split('/'));
        collectDiskFile({
          absPath,
          logicalPath,
          moduleId: MODULE_ID,
          ctx,
          files,
          skipped,
          redactionAudit,
        });
      }
    }

    const settingsAbs = path.join(root, 'settings.json');
    if (fs.existsSync(settingsAbs)) {
      collectDiskFile({
        absPath: settingsAbs,
        logicalPath: `${MODULE_ID}/settings.json`,
        moduleId: MODULE_ID,
        ctx,
        files,
        skipped,
        redactionAudit,
        strictJson: true,
      });
    }

    const bindingsAbs = path.join(root, 'bindings.json');
    if (fs.existsSync(bindingsAbs)) {
      const logicalPath = `${MODULE_ID}/bindings.json`;
      try {
        const stat = fs.statSync(bindingsAbs);
        const raw = JSON.parse(fs.readFileSync(bindingsAbs, 'utf8'));
        const { cleaned, strippedKeys } = sanitizeBindingsForSync(raw);
        const entry = buildJsonEntry({
          logicalPath,
          moduleId: MODULE_ID,
          rawObj: cleaned,
          absPath: bindingsAbs,
          mtimeMs: stat.mtimeMs,
          ctx,
          redactionAudit,
        });
        if (strippedKeys.length > 0) {
          entry.strippedFields = [...(entry.strippedFields || []), ...strippedKeys];
          for (const field of strippedKeys) {
            redactionAudit.push({ logicalPath, field });
          }
        }
        files.push(entry);
      } catch {
        skipped.push({ logicalPath, reason: 'invalid-json' });
      }
    }

    return { files, skipped, redactionAudit };
  },

  resolveLocalPath,

  async applyFile(logicalPath, content, ctx) {
    const absPath = resolveLocalPath(logicalPath, ctx);
    if (logicalPath === `${MODULE_ID}/bindings.json`) {
      return applyBufferToLocalPath({
        absPath,
        logicalPath,
        content,
        ctx,
        transformJson: (incoming, localExisting) => {
          const base = isPlainObject(localExisting) ? { ...localExisting } : {};
          const next = { ...base };
          if (isPlainObject(incoming)) {
            if (Object.hasOwn(incoming, 'version')) next.version = incoming.version;
            if (Object.hasOwn(incoming, 'global')) next.global = incoming.global;
            if (Object.hasOwn(incoming, 'favorites')) next.favorites = incoming.favorites;
          }
          if (isPlainObject(localExisting)) {
            if (Object.hasOwn(localExisting, 'workspaces')) {
              next.workspaces = localExisting.workspaces;
            }
            if (Object.hasOwn(localExisting, 'conversations')) {
              next.conversations = localExisting.conversations;
            }
          }
          return next;
        },
      });
    }
    return applyBufferToLocalPath({ absPath, logicalPath, content, ctx });
  },

  async deleteFile(logicalPath, ctx) {
    return standardDeleteFile(this, logicalPath, ctx);
  },

  async mergeFile({ logicalPath, base, local, remote }) {
    if (JOURNAL_PATH_RE.test(logicalPath)) {
      return mergeJournalMarkdown(local, remote);
    }
    if (SECTION_MD_PATH_RE.test(logicalPath)) {
      return mergeSectionedMarkdown(local, remote);
    }
    if (logicalPath === `${MODULE_ID}/settings.json` || logicalPath === `${MODULE_ID}/bindings.json`) {
      return mergeJsonKeyLevel(base, local, remote);
    }
    return { status: 'conflict', reason: 'no-auto-merge-strategy' };
  },
};

export default soulModule;
