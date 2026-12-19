import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { normalizeHomePathsInText } from './path-normalizer.mjs';
import { checkPathBlocked, sanitizeTextSecrets } from './secret-guard.mjs';
import { getLocalConversationLineage } from './conversation-lineage.mjs';

export const HANDOFF_FORMAT = 'agy-conversation-handoff-v1';
export const SAFE_CONV_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{3,127}$/;

const HANDOFF_PROMPT_PREFIX_RE = /^#\s*跨设备(?:分叉)?对话(?:无缝|合并)交接/;

function isHandoffBootstrapPrompt(text) {
  return typeof text === 'string' && HANDOFF_PROMPT_PREFIX_RE.test(text.trimStart());
}

export const COMPACT_PRESETS = Object.freeze({
  ultra: {
    id: 'ultra',
    label: '超省 Token (~1K)',
    maxTotalChars: 3600,
    recentTurnCount: 2,
    maxUserTurnChars: 240,
    maxAssistantTurnChars: 420,
    maxTimelineItems: 10,
    maxTimelineChars: 110,
    maxArtifactChars: 900,
    maxArtifacts: 2,
  },
  balanced: {
    id: 'balanced',
    label: '均衡推荐 (~2.5K)',
    maxTotalChars: 8000,
    recentTurnCount: 4,
    maxUserTurnChars: 420,
    maxAssistantTurnChars: 900,
    maxTimelineItems: 20,
    maxTimelineChars: 140,
    maxArtifactChars: 2400,
    maxArtifacts: 4,
  },
  detailed: {
    id: 'detailed',
    label: '高保真 (~5K)',
    maxTotalChars: 16000,
    recentTurnCount: 8,
    maxUserTurnChars: 700,
    maxAssistantTurnChars: 1600,
    maxTimelineItems: 35,
    maxTimelineChars: 180,
    maxArtifactChars: 4800,
    maxArtifacts: 6,
  },
});

const WRITE_TOOLS = new Set([
  'edit_file',
  'write_file',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
  'apply_patch',
]);

const PATH_ARG_KEYS = ['Path', 'path', 'TargetFile', 'targetFile', 'filePath', 'file_path', 'AbsolutePath', 'absolutePath'];
const PRIORITY_ARTIFACTS = ['implementation_plan.md', 'task.md', 'walkthrough.md'];

export function isSafeConversationId(id) {
  return typeof id === 'string' && SAFE_CONV_ID_RE.test(id);
}

export function resolveCompactPreset(level) {
  return COMPACT_PRESETS[level] || COMPACT_PRESETS.balanced;
}

/**
 * Rough token count estimator for mixed CJK + ASCII text (zero external tokenizer).
 * @param {string} text
 * @returns {number}
 */
export function estimateTokens(text) {
  if (!text || typeof text !== 'string') return 0;
  let cjk = 0;
  let other = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x3000 && code <= 0x303f) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      cjk += 1;
    } else {
      other += 1;
    }
  }
  return Math.ceil(cjk / 1.5 + other / 4);
}

function clipText(text, maxChars) {
  const str = String(text || '').trim();
  if (str.length <= maxChars) return str;
  return `${str.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

function unwrapUserOrAssistantContent(rawContent) {
  let raw = '';
  if (typeof rawContent === 'string') {
    raw = rawContent;
  } else if (rawContent && typeof rawContent === 'object') {
    if (typeof rawContent.text === 'string') raw = rawContent.text;
    else if (Array.isArray(rawContent.parts)) {
      raw = rawContent.parts
        .map((p) => (typeof p?.text === 'string' ? p.text : ''))
        .filter(Boolean)
        .join('\n');
    }
  }
  if (!raw) return '';
  return raw
    .replace(/<(ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|SYSTEM_MESSAGE|CONTEXT_SUMMARY)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/giu, '')
    .replace(/<\/?USER_REQUEST\b[^>]*>/giu, '')
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function sanitizeAndNormalizeText(rawText, normOpts, redactionCounter) {
  if (!rawText) return '';
  const { text: redacted, redactions } = sanitizeTextSecrets(rawText);
  if (redactionCounter && redactions.length > 0) {
    for (const r of redactions) {
      redactionCounter.count += r.count;
      redactionCounter.rules.add(r.ruleId);
    }
  }
  return normalizeHomePathsInText(redacted, normOpts);
}

function parseToolArgs(call) {
  const raw = call?.args ?? call?.arguments;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch {
      // Ignore unparseable args
    }
  }
  return {};
}

function unquoteArgValue(val) {
  if (typeof val !== 'string') return val;
  const trimmed = val.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

function parsePbtxtAnnotation(pbtxtPath) {
  const result = { title: '', archived: false, starred: false, tags: [] };
  if (!fs.existsSync(pbtxtPath)) return result;
  let text = '';
  try {
    text = fs.readFileSync(pbtxtPath, 'utf8');
  } catch {
    return result;
  }
  const titleMatch = text.match(/^\s*title:\s*"((?:[^"\\]|\\.)*)"/m);
  if (titleMatch) {
    try {
      result.title = JSON.parse(`"${titleMatch[1]}"`);
    } catch {
      result.title = titleMatch[1];
    }
  }
  if (/^\s*archived:\s*true\b/m.test(text)) result.archived = true;
  if (/^\s*starred:\s*true\b/m.test(text)) result.starred = true;
  const tagMatches = text.matchAll(/^\s*tags:\s*"((?:[^"\\]|\\.)*)"/gm);
  for (const m of tagMatches) {
    try {
      result.tags.push(JSON.parse(`"${m[1]}"`));
    } catch {
      result.tags.push(m[1]);
    }
  }
  return result;
}

function uriToFsPath(uri) {
  if (!uri || typeof uri !== 'string') return '';
  const trimmed = uri.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('file://')) {
    const fixed = trimmed.replace(/^(file:\/\/\/[a-zA-Z])%3A/i, '$1:');
    try {
      return fileURLToPath(fixed);
    } catch {
      return decodeURIComponent(fixed.replace(/^file:\/\/\/?/i, ''));
    }
  }
  return trimmed;
}

function readGitAnchor(workspaceAbsPath) {
  const anchor = { repoRemoteUrl: '', gitBranch: '', gitHeadShort: '' };
  if (!workspaceAbsPath || !fs.existsSync(workspaceAbsPath)) return anchor;

  // Walk up at most 3 levels to locate .git
  let cursor = path.resolve(workspaceAbsPath);
  let gitDir = '';
  for (let i = 0; i < 4; i += 1) {
    const candidate = path.join(cursor, '.git');
    if (fs.existsSync(candidate)) {
      try {
        const stat = fs.statSync(candidate);
        if (stat.isDirectory()) {
          gitDir = candidate;
        } else if (stat.isFile()) {
          const content = fs.readFileSync(candidate, 'utf8').trim();
          const m = content.match(/^gitdir:\s*(.+)$/i);
          if (m) gitDir = path.resolve(cursor, m[1].trim());
        }
      } catch {
        // Ignore
      }
      break;
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  if (!gitDir || !fs.existsSync(gitDir)) return anchor;

  try {
    const headRaw = fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim();
    const refMatch = headRaw.match(/^ref:\s*refs\/heads\/(.+)$/);
    if (refMatch) {
      anchor.gitBranch = refMatch[1].trim();
      const refFile = path.join(gitDir, 'refs', 'heads', ...anchor.gitBranch.split('/'));
      if (fs.existsSync(refFile)) {
        anchor.gitHeadShort = fs.readFileSync(refFile, 'utf8').trim().slice(0, 7);
      }
    } else if (/^[0-9a-f]{7,40}$/i.test(headRaw)) {
      anchor.gitHeadShort = headRaw.slice(0, 7);
    }
  } catch {
    // Ignore git HEAD errors
  }

  try {
    const cfgRaw = fs.readFileSync(path.join(gitDir, 'config'), 'utf8');
    const originBlock = cfgRaw.match(/\[remote\s+"origin"\]([\s\S]*?)(?:\n\[|$)/i);
    if (originBlock) {
      const urlMatch = originBlock[1].match(/^\s*url\s*=\s*(.+)$/m);
      if (urlMatch) {
        // Strip any embedded credentials from remote URL
        const rawUrl = urlMatch[1].trim();
        anchor.repoRemoteUrl = sanitizeTextSecrets(rawUrl).text;
      }
    }
  } catch {
    // Ignore git config errors
  }

  return anchor;
}

function relativizeModifiedPath(rawPath, workspaceAbsPath, normOpts) {
  const cleaned = String(rawPath || '').trim().replace(/\\/g, '/');
  if (!cleaned) return '';
  if (workspaceAbsPath) {
    const wsNorm = path.resolve(workspaceAbsPath).replace(/\\/g, '/').replace(/\/+$/, '');
    const cmpCleaned = process.platform === 'win32' ? cleaned.toLowerCase() : cleaned;
    const cmpWs = process.platform === 'win32' ? wsNorm.toLowerCase() : wsNorm;
    if (cmpCleaned.startsWith(`${cmpWs}/`)) {
      return cleaned.slice(wsNorm.length + 1);
    }
  }
  return normalizeHomePathsInText(cleaned, normOpts);
}

async function loadDatabaseSync() {
  try {
    const mod = await import('node:sqlite');
    return mod?.DatabaseSync || null;
  } catch {
    return null;
  }
}

/**
 * Read lightweight summary metadata from `conversation_summaries.db` (immediately closes handle).
 */
async function readSummariesMap(antigravityDir) {
  const map = new Map();
  const dbPath = path.join(antigravityDir, 'conversation_summaries.db');
  if (!fs.existsSync(dbPath)) return map;

  const DatabaseSync = await loadDatabaseSync();
  if (!DatabaseSync) return map;

  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const rows = db
      .prepare(
        'SELECT conversation_id, step_count, workspace_uris, preview, group_id, parent_conversation_id, nesting_depth FROM conversation_summaries',
      )
      .all();
    for (const r of rows) {
      const id = String(r.conversation_id || '');
      if (!id) continue;
      let workspaceUris = [];
      if (typeof r.workspace_uris === 'string' && r.workspace_uris.trim()) {
        try {
          const parsed = JSON.parse(r.workspace_uris);
          if (Array.isArray(parsed)) workspaceUris = parsed.map(String);
        } catch {
          // Ignore malformed JSON
        }
      }
      map.set(id, {
        conversationId: id,
        stepCount: Number(r.step_count || 0),
        workspaceUris,
        preview: String(r.preview || ''),
        groupId: r.group_id ? String(r.group_id) : null,
        parentConversationId: r.parent_conversation_id ? String(r.parent_conversation_id) : null,
        nestingDepth: Number(r.nesting_depth || 0),
      });
    }
  } catch {
    // Graceful fallback if db is locked or missing columns
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore
    }
  }
  return map;
}

function listTopLevelArtifacts(brainConvDir) {
  if (!fs.existsSync(brainConvDir)) return [];
  let entries = [];
  try {
    entries = fs.readdirSync(brainConvDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const mdFiles = entries
    .filter((e) => e.isFile() && !e.isSymbolicLink() && /\.md$/i.test(e.name) && !e.name.endsWith('.metadata.json'))
    .map((e) => e.name);

  mdFiles.sort((a, b) => {
    const ia = PRIORITY_ARTIFACTS.indexOf(a.toLowerCase());
    const ib = PRIORITY_ARTIFACTS.indexOf(b.toLowerCase());
    if (ia >= 0 && ib >= 0) return ia - ib;
    if (ia >= 0) return -1;
    if (ib >= 0) return 1;
    return a.localeCompare(b);
  });
  return mdFiles;
}

/**
 * List local interactive Antigravity conversations (read-only, zero persistent DB lock, skips subagent conversations).
 *
 * @param {{ paths: ReturnType<import('./paths.mjs').resolveAgyPaths>, includeArchived?: boolean }} opts
 */
export async function listLocalConversations({ paths, includeArchived = false }) {
  const summaries = await readSummariesMap(paths.antigravityDir);
  const brainRoot = path.join(paths.antigravityDir, 'brain');
  const annotationsRoot = path.join(paths.antigravityDir, 'annotations');
  const candidateIds = new Set(summaries.keys());

  if (fs.existsSync(brainRoot)) {
    try {
      for (const entry of fs.readdirSync(brainRoot, { withFileTypes: true })) {
        if (entry.isDirectory() && isSafeConversationId(entry.name)) {
          candidateIds.add(entry.name);
        }
      }
    } catch {
      // Ignore
    }
  }

  const list = [];
  for (const id of candidateIds) {
    const summary = summaries.get(id) || null;
    // Skip internal subagent child conversations
    if (summary && (summary.parentConversationId || summary.nestingDepth > 0)) continue;

    const brainConvDir = path.join(brainRoot, id);
    const transcriptPath = path.join(brainConvDir, '.system_generated', 'logs', 'transcript.jsonl');
    const transcriptFullPath = path.join(brainConvDir, '.system_generated', 'logs', 'transcript_full.jsonl');
    const activeTranscript = fs.existsSync(transcriptPath)
      ? transcriptPath
      : fs.existsSync(transcriptFullPath)
        ? transcriptFullPath
        : null;

    if (!activeTranscript && !summary) continue;

    const ann = parsePbtxtAnnotation(path.join(annotationsRoot, `${id}.pbtxt`));
    if (ann.archived && !includeArchived) continue;

    let rawBytes = 0;
    let updatedAtMs = 0;
    if (activeTranscript) {
      try {
        const st = fs.statSync(activeTranscript);
        rawBytes = st.size;
        updatedAtMs = Math.max(updatedAtMs, st.mtimeMs);
      } catch {
        // Ignore
      }
    }
    const dbFile = path.join(paths.antigravityDir, 'conversations', `${id}.db`);
    let dbBytes = 0;
    if (fs.existsSync(dbFile)) {
      try {
        const st = fs.statSync(dbFile);
        dbBytes = st.size;
        updatedAtMs = Math.max(updatedAtMs, st.mtimeMs);
      } catch {
        // Ignore
      }
    }

    const primaryWsPath = summary?.workspaceUris?.[0] ? uriToFsPath(summary.workspaceUris[0]) : '';
    const projectName = primaryWsPath ? path.basename(primaryWsPath.replace(/[\\/]+$/, '')) : '';
    const artifacts = listTopLevelArtifacts(brainConvDir);

    const fallbackTitle = summary?.preview
      ? clipText(unwrapUserOrAssistantContent(summary.preview), 64)
      : `Conversation ${id.slice(0, 8)}`;

    list.push({
      conversationId: id,
      title: ann.title || fallbackTitle,
      archived: ann.archived,
      starred: ann.starred,
      tags: ann.tags,
      stepCount: summary?.stepCount || 0,
      projectName,
      artifactCount: artifacts.length,
      artifacts,
      rawTranscriptBytes: rawBytes,
      rawDbBytes: dbBytes,
      hasTranscript: Boolean(activeTranscript),
      updatedAt: updatedAtMs ? new Date(updatedAtMs).toISOString() : null,
      _updatedAtMs: updatedAtMs,
    });
  }

  list.sort((a, b) => b._updatedAtMs - a._updatedAtMs);
  return list.map(({ _updatedAtMs, ...rest }) => rest);
}

/**
 * Stream-parse `transcript.jsonl` and deterministically build a compact, sanitized,
 * low-token `ConversationHandoffPackage` (0 LLM cost, low RAM footprint).
 *
 * @param {{
 *   paths: ReturnType<import('./paths.mjs').resolveAgyPaths>,
 *   settings: ReturnType<import('./profile-store.mjs').loadSettings>,
 *   conversationId: string,
 *   compactLevel?: 'ultra' | 'balanced' | 'detailed',
 * }} opts
 */
export async function buildConversationHandoff({
  paths,
  settings,
  conversationId,
  compactLevel = 'balanced',
}) {
  if (!isSafeConversationId(conversationId)) {
    throw new Error(`Invalid conversationId: "${conversationId}"`);
  }

  const preset = resolveCompactPreset(compactLevel);
  const normOpts = {
    homeDir: paths.homeDir,
    legacyHomeAliases: settings?.legacyHomeAliases || [],
    sanitizeForeignGeminiHome: true,
  };
  const redactionCounter = { count: 0, rules: new Set() };

  const summaries = await readSummariesMap(paths.antigravityDir);
  const summary = summaries.get(conversationId) || null;
  const ann = parsePbtxtAnnotation(path.join(paths.antigravityDir, 'annotations', `${conversationId}.pbtxt`));

  const brainConvDir = path.join(paths.antigravityDir, 'brain', conversationId);
  const transcriptPath = path.join(brainConvDir, '.system_generated', 'logs', 'transcript.jsonl');
  const transcriptFullPath = path.join(brainConvDir, '.system_generated', 'logs', 'transcript_full.jsonl');
  const activeTranscript = fs.existsSync(transcriptPath)
    ? transcriptPath
    : fs.existsSync(transcriptFullPath)
      ? transcriptFullPath
      : null;

  const primaryWsPath = summary?.workspaceUris?.[0] ? uriToFsPath(summary.workspaceUris[0]) : '';
  const projectName = primaryWsPath ? path.basename(primaryWsPath.replace(/[\\/]+$/, '')) : '';
  const gitAnchor = readGitAnchor(primaryWsPath);

  let stepCount = summary?.stepCount || 0;
  let lastModel = '';
  let lastTimestamp = null;
  let hasNativeCheckpoint = false;
  let checkpointSummary = '';
  let currentFocus = '';
  let latestSteps = [];
  const modifiedFiles = [];
  const modifiedSeen = new Set();
  const recentCommands = [];
  const turns = []; // Array<{ turn, user, assistant }>
  let currentTurn = null;
  let totalUserTurns = 0;
  let rawTranscriptBytes = 0;
  let sourceMtimeMs = 0;

  if (activeTranscript) {
    try {
      const st = fs.statSync(activeTranscript);
      rawTranscriptBytes = st.size;
      sourceMtimeMs = Math.max(sourceMtimeMs, st.mtimeMs || 0);
    } catch {
      rawTranscriptBytes = 0;
    }

    const stream = fs.createReadStream(activeTranscript, { encoding: 'utf8' });
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });

    try {
      for await (const line of rl) {
        if (!line || line[0] !== '{') continue;
        let row;
        try {
          row = JSON.parse(line);
        } catch {
          continue;
        }

        if (Number.isInteger(row.step_index) && row.step_index + 1 > stepCount) {
          stepCount = row.step_index + 1;
        }
        if (typeof row.created_at === 'string') {
          lastTimestamp = row.created_at;
        }

        // Ignore noisy system prompts and raw tool dumps completely
        if (row.type === 'SYSTEM_MESSAGE' || row.type === 'GENERIC') {
          continue;
        }

        if (row.type === 'CHECKPOINT') {
          hasNativeCheckpoint = true;
          const cpText = unwrapUserOrAssistantContent(row.content ?? row.summary ?? row.text);
          if (cpText) {
            checkpointSummary = clipText(
              sanitizeAndNormalizeText(cpText, normOpts, redactionCounter),
              Math.floor(preset.maxTotalChars * 0.35),
            );
          }
          // Reset pre-checkpoint turns so we only keep delta turns after the native /compact
          turns.length = 0;
          currentTurn = null;
          continue;
        }

        if (row.type === 'USER_INPUT' && row.source === 'USER_EXPLICIT') {
          const userText = sanitizeAndNormalizeText(
            unwrapUserOrAssistantContent(row.content ?? row.text),
            normOpts,
            redactionCounter,
          );
          if (!userText) continue;
          totalUserTurns += 1;
          currentTurn = { turn: totalUserTurns, user: userText, assistant: '' };
          turns.push(currentTurn);
          continue;
        }

        if (row.type === 'PLANNER_RESPONSE') {
          if (typeof row.model === 'string' && row.model) lastModel = row.model;

          const replyText = sanitizeAndNormalizeText(
            unwrapUserOrAssistantContent(row.content ?? row.text ?? row.response),
            normOpts,
            redactionCounter,
          );
          if (replyText && currentTurn) {
            currentTurn.assistant = replyText;
          }

          if (Array.isArray(row.tool_calls)) {
            for (const call of row.tool_calls) {
              const name = String(call?.name || '').toLowerCase();
              const args = parseToolArgs(call);

              if (name === 'update_focus') {
                const f = unquoteArgValue(args.focus);
                if (typeof f === 'string' && f.trim()) {
                  currentFocus = clipText(sanitizeAndNormalizeText(f, normOpts, redactionCounter), 140);
                }
              } else if (name === 'update_steps') {
                let stepsArr = args.steps;
                if (typeof stepsArr === 'string') {
                  try {
                    stepsArr = JSON.parse(stepsArr);
                  } catch {
                    stepsArr = null;
                  }
                }
                if (Array.isArray(stepsArr)) {
                  latestSteps = stepsArr
                    .filter((s) => s && typeof s.title === 'string')
                    .slice(0, 12)
                    .map((s) => ({
                      title: clipText(sanitizeAndNormalizeText(s.title, normOpts, redactionCounter), 100),
                      status: String(s.status || 'pending'),
                    }));
                }
              } else if (WRITE_TOOLS.has(name)) {
                for (const key of PATH_ARG_KEYS) {
                  const val = unquoteArgValue(args[key]);
                  if (typeof val !== 'string' || !val.trim()) continue;
                  const rel = relativizeModifiedPath(val, primaryWsPath, normOpts);
                  if (!rel || checkPathBlocked(rel).blocked) continue;
                  const dedupKey = process.platform === 'win32' ? rel.toLowerCase() : rel;
                  if (!modifiedSeen.has(dedupKey)) {
                    modifiedSeen.add(dedupKey);
                    modifiedFiles.push(rel);
                  }
                }
              } else if (name === 'run_command') {
                const summaryVal = unquoteArgValue(args.toolSummary ?? call.toolSummary);
                const cmdVal = unquoteArgValue(args.CommandLine ?? args.command);
                const label = summaryVal || (typeof cmdVal === 'string' ? cmdVal.split(/\r?\n/)[0] : '');
                if (label) {
                  const cleanCmd = clipText(sanitizeAndNormalizeText(label, normOpts, redactionCounter), 110);
                  if (cleanCmd && !recentCommands.includes(cleanCmd)) {
                    recentCommands.push(cleanCmd);
                    if (recentCommands.length > 8) recentCommands.shift();
                  }
                }
              }
            }
          }
        }
      }
    } finally {
      rl.close();
      stream.destroy();
    }
  }

  // Build tiered context: early timeline + high-fidelity recent turns.
  // Collapse auto-injected AGY Sync handoff bootstrap prompts once follow-up turns exist
  // to prevent recursive token bloat across A -> B -> A relays.
  const hasNonBootstrapTurn = turns.some((t) => !isHandoffBootstrapPrompt(t.user));
  const cleanedTurns = turns.map((t) => {
    if (hasNonBootstrapTurn && isHandoffBootstrapPrompt(t.user)) {
      return {
        turn: t.turn,
        user: '[AGY Sync 交接引导上下文（已在血缘父会话中记录，省略重复嵌套）]',
        assistant: t.assistant,
        isHandoffBootstrap: true,
      };
    }
    return t;
  });

  const recentCount = Math.min(preset.recentTurnCount, cleanedTurns.length);
  const splitIdx = Math.max(0, cleanedTurns.length - recentCount);
  const earlyTurns = cleanedTurns.slice(0, splitIdx);
  const recentRaw = cleanedTurns.slice(splitIdx);

  const timeline = earlyTurns.slice(-preset.maxTimelineItems).map((t) => ({
    turn: t.turn,
    user: clipText(t.user.replace(/\s+/g, ' '), preset.maxTimelineChars),
    outcome: t.assistant ? clipText(t.assistant.replace(/\s+/g, ' '), preset.maxTimelineChars) : '',
    ...(t.isHandoffBootstrap ? { isHandoffBootstrap: true } : {}),
  }));

  const recentTurns = recentRaw.map((t) => ({
    turn: t.turn,
    user: clipText(t.user, preset.maxUserTurnChars),
    assistant: clipText(t.assistant, preset.maxAssistantTurnChars),
    ...(t.isHandoffBootstrap ? { isHandoffBootstrap: true } : {}),
  }));

  // Collect key top-level Markdown artifacts (strictly bounded & sanitized)
  const artifactNames = listTopLevelArtifacts(brainConvDir).slice(0, preset.maxArtifacts);
  const artifacts = [];
  for (const name of artifactNames) {
    if (checkPathBlocked(name).blocked) continue;
    const absArtifact = path.join(brainConvDir, name);
    try {
      const st = fs.statSync(absArtifact);
      sourceMtimeMs = Math.max(sourceMtimeMs, st.mtimeMs || 0);
      const raw = fs.readFileSync(absArtifact, 'utf8');
      const clean = sanitizeAndNormalizeText(raw, normOpts, redactionCounter);
      const truncated = clean.length > preset.maxArtifactChars;
      const content = truncated ? clipText(clean, preset.maxArtifactChars) : clean;
      artifacts.push({
        name,
        originalChars: clean.length,
        truncated,
        content,
      });
    } catch {
      // Skip unreadable artifacts
    }
  }

  const title =
    ann.title ||
    (turns[0]?.user ? clipText(turns[0].user.replace(/\s+/g, ' '), 64) : '') ||
    (summary?.preview ? clipText(unwrapUserOrAssistantContent(summary.preview), 64) : '') ||
    `Conversation ${conversationId.slice(0, 8)}`;

  // Use deterministic source timestamp so unchanged conversations keep a stable SHA-256 hash
  const deterministicIso = lastTimestamp || (sourceMtimeMs > 0 ? new Date(sourceMtimeMs).toISOString() : null);
  const localLineage = getLocalConversationLineage(paths, conversationId);

  const payload = {
    schemaVersion: 1,
    format: HANDOFF_FORMAT,
    conversationId,
    sourceDeviceId: settings?.deviceId || 'dev_anon',
    sourceDeviceLabel: settings?.deviceLabel || 'Device',
    exportedAt: deterministicIso,
    compactLevel: preset.id,
    ...(localLineage ? { lineage: localLineage } : {}),
    metadata: {
      title: sanitizeAndNormalizeText(title, normOpts, redactionCounter),
      tags: ann.tags,
      starred: ann.starred,
      stepCount,
      userTurnCount: totalUserTurns,
      lastModel,
      updatedAt: deterministicIso,
      rawTranscriptBytes,
    },
    workspace: {
      projectName,
      repoRemoteUrl: gitAnchor.repoRemoteUrl,
      gitBranch: gitAnchor.gitBranch,
      gitHeadShort: gitAnchor.gitHeadShort,
    },
    progress: {
      currentFocus,
      steps: latestSteps,
      modifiedFiles: modifiedFiles.slice(-16),
      recentCommands: recentCommands.slice(-6),
    },
    context: {
      hasNativeCheckpoint,
      checkpointSummary,
      timeline,
      recentTurns,
      estimatedTokens: 0,
    },
    artifacts,
    redactionCount: redactionCounter.count,
  };

  // Compute realistic token estimate of the resume context
  const tokenSampleParts = [
    payload.metadata.title,
    payload.progress.currentFocus,
    payload.context.checkpointSummary,
    ...payload.progress.steps.map((s) => `${s.status} ${s.title}`),
    ...payload.context.timeline.map((t) => `${t.user} ${t.outcome}`),
    ...payload.context.recentTurns.map((t) => `${t.user}\n${t.assistant}`),
    ...payload.artifacts.map((a) => `${a.name}\n${a.content}`),
  ];
  payload.context.estimatedTokens = estimateTokens(tokenSampleParts.filter(Boolean).join('\n'));

  return payload;
}
