import crypto from 'node:crypto';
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

const SOUL_ENTRY_DETECT_RE = /^\s*<!--\s*soul-entry\b[\s\S]*?-->/m;
const SOUL_ENTRY_HEADER_LINE_RE = /^\s*<!--\s*soul-entry\b([\s\S]*?)-->\s*$/;
const SOUL_ENTRY_ATTR_RE = /([a-zA-Z0-9_-]+)=(?:"([^"]*)"|'([^']*)')/g;

const CATEGORY_BULLET_RE = /^-\s+([^：:\n]{1,24})([：:])(\s*)(?!\/\/)([\s\S]+)$/;
const NESTED_LIST_RE = /\n\s*[-*+]\s/;

function bufferToUtf8(buf) {
  return Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf || '');
}

function sanitizeHeaderAttr(val) {
  let s = String(val ?? '')
    .replace(/[\r\n\0\t]+/g, ' ')
    .replace(/"/g, "'")
    .replace(/<!--/g, '');
  while (s.includes('-->')) {
    s = s.replaceAll('-->', '->');
  }
  return s.trim();
}

function normalizeTags(input) {
  if (Array.isArray(input)) {
    const out = [];
    const seen = new Set();
    for (const item of input) {
      const cleaned = sanitizeHeaderAttr(String(item ?? '').replace(/[,，]+/g, ' '));
      if (cleaned && !seen.has(cleaned)) {
        seen.add(cleaned);
        out.push(cleaned);
      }
    }
    return out;
  }
  if (typeof input === 'string' && input.trim()) {
    return normalizeTags(input.split(/[,，]/));
  }
  return [];
}

function mergeTags(tagsA, tagsB) {
  return normalizeTags([...(tagsA || []), ...(tagsB || [])]);
}

function normalizeBody(content) {
  return String(content ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .trim();
}

function normalizeJournalFingerprint(content) {
  return normalizeBody(content).replace(/\s+/g, '').trim();
}

function parseHeaderAttrs(attrStr) {
  const attrs = {};
  SOUL_ENTRY_ATTR_RE.lastIndex = 0;
  let match;
  while ((match = SOUL_ENTRY_ATTR_RE.exec(attrStr)) !== null) {
    const key = match[1];
    const value = match[2] !== undefined ? match[2] : match[3] ?? '';
    attrs[key] = value;
  }
  return attrs;
}

function generateLegacyEntryId(date, content, index) {
  return (
    'm_legacy_' +
    crypto
      .createHash('sha256')
      .update(`${date}\n${content}\n${index}`)
      .digest('hex')
      .slice(0, 8)
  );
}

function parseNativeJournalEntries(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  const lines = raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  const entries = [];
  let currentAttrs = null;
  let currentBodyLines = [];

  const flush = () => {
    if (!currentAttrs) return;
    const content = currentBodyLines.join('\n').trim();
    const rawId = typeof currentAttrs.id === 'string' ? currentAttrs.id.trim() : '';
    const date = typeof currentAttrs.date === 'string' ? currentAttrs.date.trim() : '';
    const id = rawId || generateLegacyEntryId(date, content, entries.length);
    entries.push({
      id,
      date,
      pinned: String(currentAttrs.pinned || '').trim().toLowerCase() === 'true',
      tags: normalizeTags(currentAttrs.tags || ''),
      conv: typeof currentAttrs.conv === 'string' ? currentAttrs.conv.trim() : '',
      content,
    });
  };

  for (const line of lines) {
    const match = SOUL_ENTRY_HEADER_LINE_RE.exec(line);
    if (match) {
      flush();
      currentAttrs = parseHeaderAttrs(match[1]);
      currentBodyLines = [];
    } else if (currentAttrs) {
      currentBodyLines.push(line);
    }
  }
  flush();
  return entries;
}

function serializeJournalMd(entries) {
  if (!Array.isArray(entries) || entries.length === 0) return '';
  const blocks = [];
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (!entry || typeof entry !== 'object') continue;
    const body = normalizeBody(entry.content);
    const date = sanitizeHeaderAttr(entry.date);
    const id = sanitizeHeaderAttr(entry.id) || generateLegacyEntryId(date, body, i);
    const pinned = entry.pinned ? 'true' : 'false';
    const tags = normalizeTags(entry.tags).join(',');
    const conv = sanitizeHeaderAttr(entry.conv);
    const header = `<!-- soul-entry id="${id}" date="${date}" pinned="${pinned}" tags="${tags}" conv="${conv}" -->`;
    blocks.push(body ? `${header}\n${body}` : header);
  }
  return blocks.length > 0 ? `${blocks.join('\n\n')}\n` : '';
}

function parseLegacyJournalEntries(text) {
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

function legacyEntryToNative(entry, idx) {
  const date = entry.dateKey || '';
  let text = String(entry.bodyText || '').trim();
  const tags = [];
  const tagLeadMatch = text.match(/^\(([^)]+)\)\s*([\s\S]*)$/);
  if (tagLeadMatch) {
    for (const tok of tagLeadMatch[1].split(/\s+/)) {
      const cleaned = tok.replace(/^#/, '').trim();
      if (cleaned) tags.push(cleaned);
    }
    text = tagLeadMatch[2].trim();
  }
  const content = text || String(entry.bodyText || '').trim();
  return {
    id: generateLegacyEntryId(date, content, idx),
    date,
    pinned: Boolean(entry.hasPin),
    tags: normalizeTags(tags),
    conv: '',
    content,
  };
}

function mergeLegacyJournalMarkdown(localText, remoteText) {
  const localParsed = parseLegacyJournalEntries(localText);
  const remoteParsed = parseLegacyJournalEntries(remoteText);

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

function pickNewerDate(dateA, dateB) {
  const a = String(dateA || '').trim();
  const b = String(dateB || '').trim();
  if (!a) return b;
  if (!b) return a;
  return b.localeCompare(a) > 0 ? b : a;
}

function mergeEntryContent(localContent, remoteContent) {
  const a = normalizeBody(localContent);
  const b = normalizeBody(remoteContent);
  if (!a) return b;
  if (!b) return a;
  if (a === b) return a;
  const fa = normalizeJournalFingerprint(a);
  const fb = normalizeJournalFingerprint(b);
  if (fa === fb) return a.length >= b.length ? a : b;
  if (fa.includes(fb)) return a;
  if (fb.includes(fa)) return b;
  return b.length > a.length ? b : a;
}

function pickPreferredJournalId(a, b) {
  const idA = String(a?.id || '').trim();
  const idB = String(b?.id || '').trim();
  if (!idA) return idB;
  if (!idB) return idA;
  const legA = idA.startsWith('m_legacy_');
  const legB = idB.startsWith('m_legacy_');
  if (legA !== legB) return legA ? idB : idA;

  const tsRe = /^m_(\d{8}_\d{4})_/;
  const mA = tsRe.exec(idA);
  const mB = tsRe.exec(idB);
  if (mA && mB && mA[1] !== mB[1]) {
    return mA[1] < mB[1] ? idA : idB;
  }

  const dA = String(a?.date || '').trim();
  const dB = String(b?.date || '').trim();
  if (dA && dB && dA !== dB) {
    return dA < dB ? idA : idB;
  }
  return idA;
}

function combineNativeEntries(target, incoming) {
  return {
    ...target,
    pinned: Boolean(target.pinned || incoming.pinned),
    tags: mergeTags(target.tags, incoming.tags),
    conv: target.conv || incoming.conv || '',
    date: pickNewerDate(target.date, incoming.date),
    content: mergeEntryContent(target.content, incoming.content),
    seq: Math.min(target.seq, incoming.seq),
  };
}

function mergeNativeJournalMarkdown(localText, remoteText) {
  const parseSide = (text) => {
    if (SOUL_ENTRY_DETECT_RE.test(text)) {
      return parseNativeJournalEntries(text);
    }
    const legacy = parseLegacyJournalEntries(text);
    return legacy.entries.map((entry, idx) => legacyEntryToNative(entry, idx));
  };

  const localEntries = parseSide(localText);
  const remoteEntries = parseSide(remoteText);

  // Pass 1: exact align by id
  const byId = new Map();
  let seq = 0;
  for (const entry of [...localEntries, ...remoteEntries]) {
    const tagged = { ...entry, seq: seq++ };
    const existing = byId.get(tagged.id);
    if (!existing) {
      byId.set(tagged.id, tagged);
    } else {
      byId.set(tagged.id, combineNativeEntries(existing, tagged));
    }
  }

  // Pass 2: deduplicate by normalized content fingerprint (empty bodies stay distinct)
  const deduped = [];
  const byFingerprint = new Map();
  for (const entry of byId.values()) {
    const fp = normalizeJournalFingerprint(entry.content);
    if (!fp) {
      deduped.push(entry);
      continue;
    }
    const existing = byFingerprint.get(fp);
    if (!existing) {
      byFingerprint.set(fp, entry);
      deduped.push(entry);
      continue;
    }
    const preferredId = pickPreferredJournalId(existing, entry);
    const combined = combineNativeEntries(existing, entry);
    combined.id = preferredId;
    Object.assign(existing, combined);
  }

  deduped.sort((a, b) => {
    const da = String(a.date || '');
    const db = String(b.date || '');
    if (da !== db) {
      if (!da) return 1;
      if (!db) return -1;
      return db.localeCompare(da);
    }
    const idCmp = String(b.id || '').localeCompare(String(a.id || ''));
    return idCmp !== 0 ? idCmp : a.seq - b.seq;
  });

  const out = serializeJournalMd(deduped);
  return {
    status: 'merged',
    content: Buffer.from(out, 'utf8'),
    strategy: 'soul-journal-entry-merge',
  };
}

function mergeJournalMarkdown(localBuf, remoteBuf) {
  const localText = bufferToUtf8(localBuf);
  const remoteText = bufferToUtf8(remoteBuf);

  if (SOUL_ENTRY_DETECT_RE.test(localText) || SOUL_ENTRY_DETECT_RE.test(remoteText)) {
    return mergeNativeJournalMarkdown(localText, remoteText);
  }
  return mergeLegacyJournalMarkdown(localText, remoteText);
}

function normalizeLabel(label) {
  return String(label || '').replace(/\s+/g, '').toLowerCase();
}

function normalizeClauseForCompare(clause) {
  return String(clause || '')
    .trim()
    .replace(/\s+/g, ' ')
    .replace(/[。；;，,！!？?.]+$/g, '')
    .trim();
}

function compactForInclude(text) {
  return normalizeClauseForCompare(text).replace(/\s+/g, '').toLowerCase();
}

function compactForBigram(text) {
  return normalizeClauseForCompare(text)
    .replace(/[\s，,、：:;；。！!？?.·""''‘’“”「」『』()（）[\]【】《》<>]+/g, '')
    .toLowerCase();
}

function getBigramMap(str) {
  const map = new Map();
  if (str.length < 2) {
    if (str.length === 1) map.set(str, 1);
    return { map, total: str.length === 1 ? 1 : 0 };
  }
  const total = str.length - 1;
  for (let i = 0; i < total; i += 1) {
    const bg = str.slice(i, i + 2);
    map.set(bg, (map.get(bg) || 0) + 1);
  }
  return { map, total };
}

function tokenizeForOverlap(text) {
  const s = compactForBigram(text);
  if (!s) return new Set();
  const tokens = new Set();
  const matches = s.match(/[a-z0-9]+|[\u4e00-\u9fff]/g) || [];
  for (const m of matches) {
    tokens.add(m);
  }
  return tokens;
}

function charOverlapCoeff(a, b) {
  const setA = tokenizeForOverlap(a);
  const setB = tokenizeForOverlap(b);
  const minSize = Math.min(setA.size, setB.size);
  if (minSize === 0) return 0;
  let inter = 0;
  for (const tok of setA) {
    if (setB.has(tok)) inter += 1;
  }
  return inter / minSize;
}

function commonPrefixLength(a, b) {
  const sa = compactForBigram(a);
  const sb = compactForBigram(b);
  const lim = Math.min(sa.length, sb.length);
  let i = 0;
  while (i < lim && sa[i] === sb[i]) i += 1;
  return i;
}

function bigramDice(a, b) {
  const sa = compactForBigram(a);
  const sb = compactForBigram(b);
  if (!sa || !sb) return 0;
  if (sa === sb) return 1;
  if (sa.length < 2 || sb.length < 2) return sa === sb ? 1 : 0;
  const bgA = getBigramMap(sa);
  const bgB = getBigramMap(sb);
  let intersection = 0;
  for (const [bg, countA] of bgA.map.entries()) {
    const countB = bgB.map.get(bg);
    if (countB) intersection += Math.min(countA, countB);
  }
  return (2 * intersection) / (bgA.total + bgB.total);
}

function isSemanticDuplicateClause(a, b) {
  const dice = bigramDice(a, b);
  if (dice >= 0.58) return true;
  const overlap = charOverlapCoeff(a, b);
  if (overlap >= 0.72 && dice >= 0.34) return true;
  if (commonPrefixLength(a, b) >= 6 && overlap >= 0.55) return true;
  return false;
}

function splitClauses(body) {
  return String(body || '')
    .replace(/\s*\n\s*/g, ' ')
    .split(/[；;。]+/)
    .map((c) => c.trim().replace(/^[；;。]+|[；;。]+$/g, '').trim())
    .filter(Boolean);
}

function mergeClauses(existingClauses, incomingClauses) {
  const result = [...existingClauses];

  for (const inc of incomingClauses) {
    const incNorm = normalizeClauseForCompare(inc).toLowerCase();
    const incInclude = compactForInclude(inc);
    const incBigramLen = compactForBigram(inc).length;
    if (!incInclude) continue;

    let handled = false;
    let replacedIdx = -1;

    for (let i = 0; i < result.length; i += 1) {
      const ex = result[i];
      const exNorm = normalizeClauseForCompare(ex).toLowerCase();
      const exInclude = compactForInclude(ex);
      const exBigramLen = compactForBigram(ex).length;

      if (exNorm === incNorm || exInclude === incInclude) {
        handled = true;
        break;
      }
      if (incInclude.includes(exInclude) && incInclude.length >= exInclude.length) {
        result[i] = inc;
        replacedIdx = i;
        handled = true;
        break;
      }
      if (exInclude.includes(incInclude) && exInclude.length >= incInclude.length) {
        handled = true;
        break;
      }
      if (isSemanticDuplicateClause(ex, inc)) {
        if (incBigramLen > exBigramLen) {
          result[i] = inc;
          replacedIdx = i;
        }
        handled = true;
        break;
      }
    }

    if (replacedIdx !== -1) {
      const winnerInclude = compactForInclude(result[replacedIdx]);
      for (let j = result.length - 1; j >= 0; j -= 1) {
        if (j === replacedIdx) continue;
        const otherInclude = compactForInclude(result[j]);
        if (otherInclude && winnerInclude.includes(otherInclude)) {
          result.splice(j, 1);
          if (j < replacedIdx) replacedIdx -= 1;
        }
      }
    }

    if (!handled) {
      result.push(inc);
    }
  }

  return result;
}

function hasLabelOverlap(labelA, labelB) {
  const a = normalizeLabel(labelA);
  const b = normalizeLabel(labelB);
  if (!a || !b) return false;
  if (a === b) return true;
  if ((a.length >= 2 && b.includes(a)) || (b.length >= 2 && a.includes(b))) return true;
  if (a.length >= 2 && b.length >= 2) {
    const bgA = new Set();
    for (let i = 0; i <= a.length - 2; i += 1) {
      bgA.add(a.slice(i, i + 2));
    }
    for (let i = 0; i <= b.length - 2; i += 1) {
      if (bgA.has(b.slice(i, i + 2))) return true;
    }
  }
  const wordsA = new Set(a.match(/[a-z0-9]{2,}/g) || []);
  const wordsB = b.match(/[a-z0-9]{2,}/g) || [];
  return wordsB.some((w) => wordsA.has(w));
}

function clauseSetSimilarity(clausesA, clausesB) {
  if (clausesA.length === 0 || clausesB.length === 0) return 0;
  const bestScore = (source, target) =>
    source.reduce((sum, ca) => {
      const compA = compactForInclude(ca);
      let best = 0;
      for (const cb of target) {
        const compB = compactForInclude(cb);
        if (compA && compB && (compA.includes(compB) || compB.includes(compA))) {
          best = 1;
          break;
        }
        if (isSemanticDuplicateClause(ca, cb)) {
          best = Math.max(best, 0.85);
          continue;
        }
        const d = bigramDice(ca, cb);
        if (d > best) best = d;
      }
      return sum + (best >= 0.45 ? best : 0);
    }, 0);

  return (
    (bestScore(clausesA, clausesB) + bestScore(clausesB, clausesA)) /
    (clausesA.length + clausesB.length)
  );
}

function computeCategoryBodySimilarity(itemA, itemB) {
  const wholeDice = bigramDice(itemA.clauses.join('；'), itemB.clauses.join('；'));
  const setSim = clauseSetSimilarity(itemA.clauses, itemB.clauses);
  return Math.max(wholeDice, setSim);
}

function renderCategoryItem(item) {
  const joined = item.clauses.join('；');
  const ended = !joined ? '' : /[。！？!?]$/.test(joined) ? joined : `${joined}。`;
  return `- ${item.label}${item.colon}${item.spacing}${ended}`;
}

function parseBulletItem(raw) {
  if (!NESTED_LIST_RE.test(raw)) {
    const collapsed = raw.replace(/\s*\n\s*/g, ' ').trim();
    const match = CATEGORY_BULLET_RE.exec(collapsed);
    if (match) {
      const label = match[1].trim();
      const colon = match[2];
      const spacing = match[3];
      const body = match[4].trim();
      const clauses = splitClauses(body);
      if (label && clauses.length > 0) {
        return {
          type: 'category-bullet',
          label,
          labelNorm: normalizeLabel(label),
          colon,
          spacing,
          clauses,
          text: collapsed,
        };
      }
    }
  }
  const key = `bullet:${raw.replace(/\s+/g, ' ').trim()}`;
  return { type: 'bullet', key, text: raw };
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
        items.push(parseBulletItem(bulletLines.join('\n')));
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

function mergeCategoryItemIntoSection(targetSection, incoming) {
  const categoryItems = targetSection.items.filter((it) => it.type === 'category-bullet');

  // 1. Exact normalized label match
  let matched = categoryItems.find((it) => it.labelNorm === incoming.labelNorm);

  // 2. Approximate label + high semantic overlap merge
  if (!matched) {
    let bestCandidate = null;
    let bestScore = 0;
    for (const candidate of categoryItems) {
      const sim = computeCategoryBodySimilarity(candidate, incoming);
      const labelShared = hasLabelOverlap(candidate.label, incoming.label);
      const threshold = labelShared ? 0.45 : 0.65;
      if (sim >= threshold && sim > bestScore) {
        bestScore = sim;
        bestCandidate = candidate;
      }
    }
    matched = bestCandidate;
  }

  if (!matched) {
    targetSection.items.push({
      ...incoming,
      clauses: mergeClauses([], incoming.clauses),
    });
    return;
  }

  if (incoming.labelNorm.length > matched.labelNorm.length) {
    matched.label = incoming.label;
    matched.labelNorm = incoming.labelNorm;
    if (incoming.colon === '：') {
      matched.colon = incoming.colon;
      matched.spacing = incoming.spacing;
    }
  }
  matched.clauses = mergeClauses(matched.clauses, incoming.clauses);
}

function mergeSectionedMarkdown(localBuf, remoteBuf) {
  const localSections = parseMarkdownSections(bufferToUtf8(localBuf));
  const remoteSections = parseMarkdownSections(bufferToUtf8(remoteBuf));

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
      if (item.type === 'category-bullet') {
        mergeCategoryItemIntoSection(target, item);
      } else if (!target.seenKeys.has(item.key)) {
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
      const isBullet = item.type === 'bullet' || item.type === 'category-bullet';
      if (prevType === 'prose' && isBullet && secLines.length > 0) {
        secLines.push('');
      }
      secLines.push(item.type === 'category-bullet' ? renderCategoryItem(item) : item.text);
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
