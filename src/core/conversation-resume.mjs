import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { atomicWriteFile, readJsonSafe, sha256Buffer } from './atomic-fs.mjs';
import { expandHomePathsInText } from './path-normalizer.mjs';
import { resolveInside } from './paths.mjs';
import { estimateTokens, isSafeConversationId } from './conversation-compactor.mjs';
import { sanitizeTextSecrets } from './secret-guard.mjs';
import {
  normalizeHandoffLineage,
  recordMergedSources,
  recordResumedSource,
} from './conversation-lineage.mjs';

function uriToFsPath(uri) {
  if (!uri || typeof uri !== 'string') return '';
  const trimmed = uri.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('file://')) {
    // Normalize Windows encoded drive colon (e.g. file:///d%3A/... -> file:///d:/...)
    const fixed = trimmed.replace(/^(file:\/\/\/[a-zA-Z])%3A/i, '$1:');
    try {
      return fileURLToPath(fixed);
    } catch {
      return decodeURIComponent(fixed.replace(/^file:\/\/\/?/i, ''));
    }
  }
  return trimmed;
}

function extractProjectFolderUris(raw) {
  const uris = [];
  if (typeof raw?.folderUri === 'string' && raw.folderUri.trim()) {
    uris.push(raw.folderUri.trim());
  }
  if (typeof raw?.workspaceUri === 'string' && raw.workspaceUri.trim()) {
    uris.push(raw.workspaceUri.trim());
  }
  const resources = raw?.projectResources?.resources;
  if (Array.isArray(resources)) {
    for (const r of resources) {
      if (!r || typeof r !== 'object') continue;
      if (typeof r.folderUri === 'string' && r.folderUri.trim()) {
        uris.push(r.folderUri.trim());
      }
      if (typeof r.gitFolder?.folderUri === 'string' && r.gitFolder.folderUri.trim()) {
        uris.push(r.gitFolder.folderUri.trim());
      }
      if (typeof r.localFolder?.folderUri === 'string' && r.localFolder.folderUri.trim()) {
        uris.push(r.localFolder.folderUri.trim());
      }
    }
  }
  return [...new Set(uris)];
}

function normalizeGitUrlForMatch(url) {
  return String(url || '')
    .trim()
    .toLowerCase()
    .replace(/\.git$/, '')
    .replace(/^git@([^:]+):/, 'https://$1/')
    .replace(/\/+$/, '');
}

function readGitRemoteQuick(folderPath) {
  if (!folderPath || !fs.existsSync(folderPath)) return '';
  const cfgPath = path.join(folderPath, '.git', 'config');
  if (!fs.existsSync(cfgPath)) return '';
  try {
    const raw = fs.readFileSync(cfgPath, 'utf8');
    const block = raw.match(/\[remote\s+"origin"\]([\s\S]*?)(?:\n\[|$)/i);
    const m = block?.[1]?.match(/^\s*url\s*=\s*(.+)$/m);
    return m ? sanitizeTextSecrets(m[1].trim()).text : '';
  } catch {
    return '';
  }
}

/**
 * Read-only scan of `~/.gemini/config/projects/*.json` to discover local workspaces/projects.
 * Never mutates host project files.
 *
 * @param {ReturnType<import('./paths.mjs').resolveAgyPaths>} paths
 */
export function listLocalProjects(paths) {
  const projectsDir = path.join(paths.configDir, 'projects');
  if (!fs.existsSync(projectsDir)) return [];

  let entries = [];
  try {
    entries = fs.readdirSync(projectsDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const projects = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const raw = readJsonSafe(path.join(projectsDir, entry.name), null);
    if (!raw || typeof raw !== 'object') continue;
    // Skip internal plugin sidecar project entries
    if (raw.sidecar) continue;

    const projectId = String(raw.id || raw.projectId || entry.name.replace(/\.json$/, ''));
    const folderUris = extractProjectFolderUris(raw);
    const folderPath = folderUris[0] ? uriToFsPath(folderUris[0]) : '';
    const name =
      String(raw.name || '').trim() ||
      (folderPath ? path.basename(folderPath.replace(/[\\/]+$/, '')) : projectId);

    const exists = folderPath ? fs.existsSync(folderPath) : true;
    const repoRemoteUrl = folderPath ? readGitRemoteQuick(folderPath) : '';

    projects.push({
      projectId,
      name,
      folderPath,
      exists,
      repoRemoteUrl,
    });
  }

  projects.sort((a, b) => {
    if (a.exists !== b.exists) return a.exists ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  return projects;
}

/**
 * Match a remote handoff package's workspace to the best local Antigravity project.
 * Priority: 1. Git origin URL match -> 2. Project directory name match.
 *
 * @param {any} handoff
 * @param {ReturnType<typeof listLocalProjects>} localProjects
 */
export function matchLocalProject(handoff, localProjects) {
  if (!handoff?.workspace || !Array.isArray(localProjects) || localProjects.length === 0) {
    return null;
  }
  const targetRepo = normalizeGitUrlForMatch(handoff.workspace.repoRemoteUrl);
  if (targetRepo) {
    const byRepo = localProjects.find(
      (p) => p.exists && normalizeGitUrlForMatch(p.repoRemoteUrl) === targetRepo,
    );
    if (byRepo) return { ...byRepo, matchReason: 'git-remote' };
  }

  const targetName = String(handoff.workspace.projectName || '').trim().toLowerCase();
  if (targetName) {
    const byName = localProjects.find(
      (p) => p.exists && String(p.name || '').trim().toLowerCase() === targetName,
    );
    if (byName) return { ...byName, matchReason: 'project-name' };
  }

  return null;
}

/**
 * Safely materialize artifacts bundled inside a handoff package into AGY Sync's private
 * `dataDir/handoffs/<conversationId>/` folder (never overwrites user workspace files).
 *
 * @param {ReturnType<import('./paths.mjs').resolveAgyPaths>} paths
 * @param {any} handoff
 * @returns {Array<{ name: string, absPath: string }>}
 */
export function materializeHandoffArtifacts(paths, handoff) {
  const artifacts = Array.isArray(handoff?.artifacts) ? handoff.artifacts : [];
  if (artifacts.length === 0) return [];
  const convId = String(handoff.conversationId || '');
  if (!isSafeConversationId(convId)) return [];

  const targetDir = resolveInside(path.join(paths.dataDir, 'handoffs'), convId);
  const written = [];
  for (const art of artifacts) {
    const baseName = path.posix.basename(String(art?.name || '').replace(/\\/g, '/'));
    if (!baseName || !/\.md$/i.test(baseName)) continue;
    const outAbs = resolveInside(targetDir, baseName);
    const expanded = expandHomePathsInText(String(art.content || ''), { homeDir: paths.homeDir });
    atomicWriteFile(outAbs, Buffer.from(expanded, 'utf8'));
    written.push({ name: baseName, absPath: outAbs });
  }
  return written;
}

/**
 * Build a concise, structured, low-token handoff prompt for seamless continuation.
 *
 * @param {any} handoff
 * @param {{ targetProject?: any, artifactPaths?: Array<{ name: string, absPath: string }> }} [opts]
 * @returns {string}
 */
export function buildResumePrompt(handoff, opts = {}) {
  const lines = [];
  const title = handoff?.metadata?.title || 'Migrated Conversation';
  const sourceLabel = handoff?.sourceDeviceLabel || 'Another Device';
  const ws = handoff?.workspace || {};
  const prog = handoff?.progress || {};
  const ctx = handoff?.context || {};

  lines.push(`# 跨设备对话无缝交接（AGY Sync · ${handoff?.compactLevel || 'balanced'}）`);
  lines.push(`- **原对话标题**：${title}`);
  lines.push(`- **来源设备**：${sourceLabel}（导出时间：${handoff?.exportedAt || 'unknown'}）`);

  if (ws.projectName || ws.repoRemoteUrl) {
    const gitPart = ws.gitBranch
      ? `（分支 \`${ws.gitBranch}\`${ws.gitHeadShort ? ` @ \`${ws.gitHeadShort}\`` : ''}）`
      : '';
    lines.push(`- **源工作区**：${ws.projectName || '未指定'}${gitPart}${ws.repoRemoteUrl ? ` · ${ws.repoRemoteUrl}` : ''}`);
  }
  if (opts.targetProject?.folderPath) {
    lines.push(`- **当前目标工作区**：\`${opts.targetProject.folderPath.replace(/\\/g, '/')}\``);
  }
  if (prog.currentFocus) {
    lines.push(`- **中断前焦点**：${prog.currentFocus}`);
  }

  if (Array.isArray(prog.steps) && prog.steps.length > 0) {
    lines.push('');
    lines.push('## 当前任务进度');
    for (const step of prog.steps) {
      const mark =
        step.status === 'done'
          ? '[x]'
          : step.status === 'in_progress'
            ? '[/]'
            : step.status === 'failed'
              ? '[!]'
              : '[ ]';
      lines.push(`- ${mark} ${step.title} (${step.status})`);
    }
  }

  if (Array.isArray(prog.modifiedFiles) && prog.modifiedFiles.length > 0) {
    lines.push('');
    lines.push('## 近期修改文件');
    for (const f of prog.modifiedFiles) {
      lines.push(`- \`${f}\``);
    }
  }

  if (Array.isArray(prog.recentCommands) && prog.recentCommands.length > 0) {
    lines.push('');
    lines.push('## 近期关键命令');
    for (const c of prog.recentCommands) {
      lines.push(`- ${c}`);
    }
  }

  if (ctx.hasNativeCheckpoint && ctx.checkpointSummary) {
    lines.push('');
    lines.push('## 历史 Compact 摘要');
    lines.push(ctx.checkpointSummary);
  }

  if (Array.isArray(ctx.timeline) && ctx.timeline.length > 0) {
    lines.push('');
    lines.push('## 早期推进时间线');
    for (const item of ctx.timeline) {
      lines.push(`- **第 ${item.turn} 轮**：${item.user}${item.outcome ? ` → ${item.outcome}` : ''}`);
    }
  }

  if (Array.isArray(ctx.recentTurns) && ctx.recentTurns.length > 0) {
    lines.push('');
    lines.push('## 最近高保真上下文');
    for (const t of ctx.recentTurns) {
      lines.push(`### 第 ${t.turn} 轮`);
      lines.push(`- **用户**：${t.user}`);
      if (t.assistant) {
        lines.push(`- **助手**：${t.assistant}`);
      }
    }
  }

  if (Array.isArray(opts.artifactPaths) && opts.artifactPaths.length > 0) {
    lines.push('');
    lines.push('## 已落盘交接文档（按需查阅）');
    for (const a of opts.artifactPaths) {
      lines.push(`- \`${a.name}\`: \`${a.absPath.replace(/\\/g, '/')}\``);
    }
  }

  lines.push('');
  lines.push('## 接续要求');
  lines.push('1. 请先简要确认已完整接手上述上下文与当前任务进度，切勿重复执行已标记 `done` 的步骤。');
  lines.push('2. 若当前工作区存在代码或 Git 状态差异，先快速核对差异后再继续推进 `in_progress` / `pending` 任务。');
  lines.push('3. 确认就绪后直接等待我发出下一步指令，或汇报紧接着要做的下一步。');

  return lines.join('\n');
}

/**
 * Create a resumed conversation via Antigravity's official `ConversationService/CreateConversation`
 * HTTP API when running in managed Sidecar mode, or gracefully return the structured prompt
 * for clipboard handoff in dev/offline mode.
 *
 * @param {{
 *   paths: ReturnType<import('./paths.mjs').resolveAgyPaths>,
 *   env?: Record<string, string | undefined>,
 *   handoff: any,
 *   projectId?: string,
 *   model?: string,
 *   mode?: 'create' | 'copy-only',
 *   fetchImpl?: typeof fetch,
 * }} opts
 */
export async function resumeConversation({
  paths,
  env = process.env,
  handoff,
  projectId = '',
  model = 'flash',
  mode = 'create',
  fetchImpl = globalThis.fetch,
  skipRecordHistory = false,
}) {
  const localProjects = listLocalProjects(paths);
  const targetProject = projectId
    ? localProjects.find((p) => p.projectId === projectId) || { projectId }
    : matchLocalProject(handoff, localProjects);

  const artifactPaths = materializeHandoffArtifacts(paths, handoff);
  const prompt = buildResumePrompt(handoff, { targetProject, artifactPaths });

  const lsAddr = String(env?.ANTIGRAVITY_LS_ADDRESS || '').trim();
  const csrfToken = String(env?.ANTIGRAVITY_CSRF_TOKEN || '').trim();
  const rawTitle = String(handoff?.metadata?.title || 'Migrated Session').trim();
  const resumeTitle = rawTitle.startsWith('[续]') ? rawTitle : `[续] ${rawTitle}`;

  if (mode === 'copy-only' || !lsAddr || !csrfToken) {
    if (!skipRecordHistory) {
      recordResumedSource(paths, {
        handoff,
        localConversationId: null,
        localTitle: resumeTitle,
        mode: 'copy-only',
      });
    }
    return {
      created: false,
      mode: 'copy-only',
      reason: mode === 'copy-only' ? 'requested-copy-only' : 'host-conversation-api-unavailable',
      title: resumeTitle,
      matchedProject: targetProject || null,
      artifactPaths,
      prompt,
    };
  }

  const reqBody = {
    title: resumeTitle,
    model: String(model || 'flash'),
    tags: [...new Set([...(Array.isArray(handoff?.metadata?.tags) ? handoff.metadata.tags : []), 'agy-sync-handoff'])],
    prompt: [{ text: prompt }],
  };
  if (targetProject?.projectId) {
    reqBody.projectId = targetProject.projectId;
  }

  const url = `http://${lsAddr}/product.v1.ConversationService/CreateConversation`;
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Connect-Protocol-Version': '1',
      'x-antigravity-csrf-token': csrfToken,
    },
    body: JSON.stringify(reqBody),
    signal: AbortSignal.timeout(20000),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`ConversationService/CreateConversation failed (HTTP ${res.status}): ${errText.slice(0, 200)}`);
  }

  const data = await res.json();
  const createdConv = data?.conversation || data || {};
  const newConvId = createdConv.conversationId || createdConv.id || null;

  if (!skipRecordHistory) {
    recordResumedSource(paths, {
      handoff,
      localConversationId: newConvId,
      localTitle: resumeTitle,
      mode: 'create',
    });
  }

  return {
    created: true,
    mode: 'create',
    conversationId: newConvId,
    title: resumeTitle,
    matchedProject: targetProject || null,
    artifactPaths,
    prompt,
  };
}

function stripTitlePrefix(title) {
  return String(title || '')
    .trim()
    .replace(/^(\[续\]|\[合\])\s*/g, '')
    .trim();
}

function formatStepMark(status) {
  return status === 'done'
    ? '[x]'
    : status === 'in_progress'
      ? '[/]'
      : status === 'failed'
        ? '[!]'
        : '[ ]';
}

function isBootstrapLikeTurn(turn) {
  if (!turn) return false;
  if (turn.isHandoffBootstrap) return true;
  const u = String(turn.user || '').trimStart();
  return (
    u.startsWith('[AGY Sync 交接引导上下文') ||
    /^#\s*跨设备(?:分叉)?对话(?:无缝|合并)交接/.test(u)
  );
}

/**
 * Compute overlapping modified files across multiple branches (case-insensitive on Windows).
 *
 * @param {any[]} handoffs
 * @returns {Array<{ file: string, branches: string[] }>}
 */
export function detectOverlappingModifiedFiles(handoffs) {
  /** @type {Map<string, { file: string, branches: Set<string> }>} */
  const fileMap = new Map();
  for (let i = 0; i < handoffs.length; i += 1) {
    const h = handoffs[i];
    const branchTag = `${h.sourceDeviceLabel || `分支${i + 1}`} (${h.conversationId.slice(0, 8)})`;
    const files = Array.isArray(h.progress?.modifiedFiles) ? h.progress.modifiedFiles : [];
    for (const f of files) {
      const clean = String(f || '').trim();
      if (!clean) continue;
      const key = clean.toLowerCase();
      if (!fileMap.has(key)) {
        fileMap.set(key, { file: clean, branches: new Set() });
      }
      fileMap.get(key).branches.add(branchTag);
    }
  }
  const overlaps = [];
  for (const entry of fileMap.values()) {
    if (entry.branches.size >= 2) {
      overlaps.push({ file: entry.file, branches: [...entry.branches] });
    }
  }
  overlaps.sort((a, b) => a.file.localeCompare(b.file));
  return overlaps;
}

/**
 * Materialize artifacts from multiple branches into isolated per-branch subdirectories under
 * `dataDir/handoffs/merge_<mergeId>/branch-<n>_<shortId>/` so same-named Markdown artifacts
 * (e.g. implementation_plan.md) never overwrite each other.
 *
 * @param {ReturnType<import('./paths.mjs').resolveAgyPaths>} paths
 * @param {any[]} handoffs
 * @param {string} mergeId
 * @returns {Array<{ conversationId: string, branchDirName: string, artifacts: Array<{ name: string, absPath: string }> }>}
 */
export function materializeMergedArtifacts(paths, handoffs, mergeId) {
  const safeMergeDir = resolveInside(path.join(paths.dataDir, 'handoffs'), `merge_${mergeId}`);
  const results = [];
  for (let i = 0; i < handoffs.length; i += 1) {
    const h = handoffs[i];
    const convId = String(h?.conversationId || '');
    const shortId = isSafeConversationId(convId) ? convId.slice(0, 8) : `b${i + 1}`;
    const branchDirName = `branch-${i + 1}_${shortId}`;
    const targetDir = resolveInside(safeMergeDir, branchDirName);
    const artifacts = Array.isArray(h?.artifacts) ? h.artifacts : [];
    const written = [];

    for (const art of artifacts) {
      const baseName = path.posix.basename(String(art?.name || '').replace(/\\/g, '/'));
      if (!baseName || !/\.md$/i.test(baseName)) continue;
      const outAbs = resolveInside(targetDir, baseName);
      const expanded = expandHomePathsInText(String(art.content || ''), { homeDir: paths.homeDir });
      atomicWriteFile(outAbs, Buffer.from(expanded, 'utf8'));
      written.push({ name: baseName, absPath: outAbs });
    }
    results.push({ conversationId: convId, branchDirName, artifacts: written });
  }
  return results;
}

/**
 * Build a zero-LLM structured Merge Resume Prompt that deduplicates shared pre-fork context,
 * highlights cross-branch overlapping file edits, and presents each branch's post-fork delta
 * clearly for the target session's LLM to synthesize on turn 1.
 *
 * @param {any[]} handoffs
 * @param {{
 *   targetProject?: any,
 *   branchArtifacts?: Array<{ conversationId: string, branchDirName: string, artifacts: Array<{ name: string, absPath: string }> }>,
 *   overlappingFiles?: Array<{ file: string, branches: string[] }>,
 * }} [opts]
 */
export function buildMergeResumePrompt(handoffs, opts = {}) {
  const branches = Array.isArray(handoffs) ? handoffs.filter(Boolean) : [];
  const overlaps = opts.overlappingFiles || detectOverlappingModifiedFiles(branches);
  const artifactsByConv = new Map();
  for (const ba of opts.branchArtifacts || []) {
    artifactsByConv.set(ba.conversationId, ba.artifacts || []);
  }

  // Detect parent-child relationship among the selected branches to extract a single shared ancestor summary
  const byId = new Map(branches.map((b) => [b.conversationId, b]));
  let ancestorHandoff = null;
  let forkPointStep = 0;
  let forkPointTurn = 0;
  const forkRelations = new Map();

  for (const b of branches) {
    const lin = normalizeHandoffLineage(b);
    for (const p of lin.parents) {
      if (byId.has(p.conversationId)) {
        const parentH = byId.get(p.conversationId);
        ancestorHandoff = parentH;
        if (p.forkedAtStep > forkPointStep) forkPointStep = p.forkedAtStep;
        if (p.forkedAtUserTurn > forkPointTurn) forkPointTurn = p.forkedAtUserTurn;
        forkRelations.set(
          b.conversationId,
          `基于「${parentH.sourceDeviceLabel || '源设备'}」第 ${p.forkedAtStep || '?'} 步接续分支`,
        );
        forkRelations.set(
          parentH.conversationId,
          `原主线分支（分叉点第 ${p.forkedAtStep || '?'} 步后继续推进至第 ${parentH.metadata?.stepCount || '?'} 步）`,
        );
      }
    }
  }

  const baseTitle =
    stripTitlePrefix(ancestorHandoff?.metadata?.title) ||
    stripTitlePrefix(branches[0]?.metadata?.title) ||
    '多分支对话汇流';
  const primaryWs =
    branches.find((b) => b.workspace?.projectName || b.workspace?.repoRemoteUrl)?.workspace || {};

  const lines = [];
  lines.push(`# 跨设备分叉对话合并交接（AGY Sync · ${branches.length} 分支汇流）`);
  lines.push(`- **汇流主题**：${baseTitle}`);
  if (primaryWs.projectName || primaryWs.repoRemoteUrl) {
    lines.push(
      `- **共同工作区**：${primaryWs.projectName || '未指定'}${primaryWs.repoRemoteUrl ? ` · ${primaryWs.repoRemoteUrl}` : ''}`,
    );
  }
  if (opts.targetProject?.folderPath) {
    lines.push(`- **当前目标工作区**：\`${opts.targetProject.folderPath.replace(/\\/g, '/')}\``);
  }
  if (ancestorHandoff && forkPointStep > 0) {
    lines.push(
      `- **分叉锚点**：共同祖先为「${ancestorHandoff.metadata?.title || ancestorHandoff.conversationId}」（分叉于第 ${forkPointStep} 步${forkPointTurn > 0 ? ` / 第 ${forkPointTurn} 轮` : ''}），分叉前背景下方仅保留 1 份以避免重复。`,
    );
  }

  // Shared pre-fork background (deduplicated once)
  const sharedContextLines = [];
  if (ancestorHandoff) {
    const aCtx = ancestorHandoff.context || {};
    if (aCtx.hasNativeCheckpoint && aCtx.checkpointSummary) {
      sharedContextLines.push(aCtx.checkpointSummary);
    }
    if (forkPointTurn > 0 && Array.isArray(aCtx.timeline)) {
      const preForkTimeline = aCtx.timeline.filter(
        (t) => Number(t.turn || 0) <= forkPointTurn && !isBootstrapLikeTurn(t),
      );
      for (const item of preForkTimeline) {
        sharedContextLines.push(
          `- **分叉前第 ${item.turn} 轮**：${item.user}${item.outcome ? ` → ${item.outcome}` : ''}`,
        );
      }
    }
  }
  if (sharedContextLines.length > 0) {
    lines.push('');
    lines.push('## 共同背景（分叉前，去重保留 1 份）');
    lines.push(...sharedContextLines);
  }

  // Highlight cross-branch overlapping file edits
  if (overlaps.length > 0) {
    lines.push('');
    lines.push('## 跨分支重叠修改文件预警（需优先核对 Git 状态）');
    for (const ov of overlaps) {
      lines.push(`- \`${ov.file}\`（同时被修改于：${ov.branches.join('、')}）`);
    }
  }

  // Per-branch post-fork delta sections
  for (let i = 0; i < branches.length; i += 1) {
    const b = branches[i];
    const ws = b.workspace || {};
    const prog = b.progress || {};
    const ctx = b.context || {};
    const relNote = forkRelations.get(b.conversationId) || '';
    const gitPart = ws.gitBranch
      ? ` · Git \`${ws.gitBranch}\`${ws.gitHeadShort ? ` @ \`${ws.gitHeadShort}\`` : ''}`
      : '';

    lines.push('');
    lines.push(
      `## 分支 ${i + 1}：${b.sourceDeviceLabel || '设备'} — ${b.metadata?.title || b.conversationId}`,
    );
    lines.push(
      `- **快照信息**：共 ${b.metadata?.stepCount || 0} 步 / ${b.metadata?.userTurnCount || 0} 轮 · 导出于 ${b.exportedAt || 'unknown'}${gitPart}`,
    );
    if (relNote) {
      lines.push(`- **血缘定位**：${relNote}`);
    }
    if (prog.currentFocus) {
      lines.push(`- **中断前焦点**：${prog.currentFocus}`);
    }

    if (Array.isArray(prog.steps) && prog.steps.length > 0) {
      lines.push('### 任务进度');
      for (const s of prog.steps) {
        lines.push(`- ${formatStepMark(s.status)} ${s.title} (${s.status})`);
      }
    }

    if (Array.isArray(prog.modifiedFiles) && prog.modifiedFiles.length > 0) {
      lines.push(`### 修改文件（${prog.modifiedFiles.length}）`);
      for (const f of prog.modifiedFiles) {
        lines.push(`- \`${f}\``);
      }
    }

    if (Array.isArray(prog.recentCommands) && prog.recentCommands.length > 0) {
      lines.push('### 近期关键命令');
      for (const c of prog.recentCommands) {
        lines.push(`- ${c}`);
      }
    }

    // Filter out pre-fork turns already printed in shared background, plus bootstrap prompt noise
    const isAncestor = ancestorHandoff && b.conversationId === ancestorHandoff.conversationId;
    const rawTimeline = Array.isArray(ctx.timeline) ? ctx.timeline : [];
    const deltaTimeline = rawTimeline.filter((item) => {
      if (isBootstrapLikeTurn(item)) return false;
      if (isAncestor && forkPointTurn > 0 && Number(item.turn || 0) <= forkPointTurn) return false;
      return true;
    });

    if (deltaTimeline.length > 0) {
      lines.push('### 推进时间线（增量）');
      for (const item of deltaTimeline) {
        lines.push(`- **第 ${item.turn} 轮**：${item.user}${item.outcome ? ` → ${item.outcome}` : ''}`);
      }
    }

    const rawRecent = Array.isArray(ctx.recentTurns) ? ctx.recentTurns : [];
    const deltaRecent = rawRecent.filter((t) => {
      if (isBootstrapLikeTurn(t)) return false;
      if (isAncestor && forkPointTurn > 0 && Number(t.turn || 0) <= forkPointTurn) return false;
      return true;
    });

    if (deltaRecent.length > 0) {
      lines.push('### 最近高保真轮次');
      for (const t of deltaRecent) {
        lines.push(`#### 第 ${t.turn} 轮`);
        lines.push(`- **用户**：${t.user}`);
        if (t.assistant) {
          lines.push(`- **助手**：${t.assistant}`);
        }
      }
    }

    const bArts = artifactsByConv.get(b.conversationId) || [];
    if (bArts.length > 0) {
      lines.push('### 已落盘交接文档（独立目录，无覆盖冲突）');
      for (const a of bArts) {
        lines.push(`- \`${a.name}\`: \`${a.absPath.replace(/\\/g, '/')}\``);
      }
    } else if (Array.isArray(b.artifacts) && b.artifacts.length > 0) {
      lines.push(`### 随包交接文档（正式汇流时将自动落盘）：${b.artifacts.map((a) => `\`${a.name}\``).join('、')}`);
    }
  }

  lines.push('');
  lines.push('## 汇流接续要求');
  lines.push('1. 请先简要汇总对比上述各分支的核心结论、已完成工作与未完成事项，确认已完整接手。');
  lines.push('2. 若存在「跨分支重叠修改文件」或两边方案/结论不一致之处，请先核对本机当前 Git 状态与代码真值，将差异列出并向我确认取舍，切勿盲目覆盖。');
  lines.push('3. 切勿重复执行已在任一分支标记为 `done` 且与当前代码一致的步骤。');
  lines.push('4. 汇报统一后的下一步行动清单并等待我确认后推进。');

  return lines.join('\n');
}

/**
 * Merge 2+ diverged (or user-selected) conversation handoffs into a single unified `[合]` session
 * with zero external LLM calls. Supports `preview` (strict read-only), `copy-only`, and `create`.
 *
 * @param {{
 *   paths: ReturnType<import('./paths.mjs').resolveAgyPaths>,
 *   env?: Record<string, string | undefined>,
 *   handoffs: any[],
 *   projectId?: string,
 *   model?: string,
 *   mode?: 'create' | 'copy-only' | 'preview',
 *   fetchImpl?: typeof fetch,
 *   skipRecordHistory?: boolean,
 * }} opts
 */
export async function mergeAndResumeConversations({
  paths,
  env = process.env,
  handoffs = [],
  projectId = '',
  model = 'flash',
  mode = 'create',
  fetchImpl = globalThis.fetch,
  skipRecordHistory = false,
}) {
  const valid = (Array.isArray(handoffs) ? handoffs : []).filter(
    (h) => h && isSafeConversationId(h.conversationId),
  );
  if (valid.length < 2) {
    throw new Error('合并续聊至少需要选择 2 条对话交接包。');
  }

  const localProjects = listLocalProjects(paths);
  let targetProject = null;
  if (projectId) {
    targetProject = localProjects.find((p) => p.projectId === projectId) || { projectId };
  } else {
    for (const h of valid) {
      const m = matchLocalProject(h, localProjects);
      if (m) {
        targetProject = m;
        break;
      }
    }
  }

  const sortedIds = valid.map((h) => h.conversationId).sort();
  const mergeId = sha256Buffer(Buffer.from(sortedIds.join('|'), 'utf8')).slice(0, 10);
  const overlappingFiles = detectOverlappingModifiedFiles(valid);
  const baseTitle = stripTitlePrefix(valid[0]?.metadata?.title) || '多分支汇流';
  const mergeTitle = `[合] ${baseTitle}`;

  if (mode === 'preview') {
    const prompt = buildMergeResumePrompt(valid, { targetProject, overlappingFiles });
    return {
      created: false,
      mode: 'preview',
      mergeId,
      title: mergeTitle,
      branchCount: valid.length,
      overlappingFiles,
      estimatedTokens: estimateTokens(prompt),
      matchedProject: targetProject || null,
      artifactPaths: [],
      prompt,
    };
  }

  const branchArtifacts = materializeMergedArtifacts(paths, valid, mergeId);
  const flatArtifacts = branchArtifacts.flatMap((b) =>
    b.artifacts.map((a) => ({ ...a, branchDirName: b.branchDirName })),
  );
  const prompt = buildMergeResumePrompt(valid, {
    targetProject,
    branchArtifacts,
    overlappingFiles,
  });

  const lsAddr = String(env?.ANTIGRAVITY_LS_ADDRESS || '').trim();
  const csrfToken = String(env?.ANTIGRAVITY_CSRF_TOKEN || '').trim();

  if (mode === 'copy-only' || !lsAddr || !csrfToken) {
    if (!skipRecordHistory) {
      recordMergedSources(paths, {
        handoffs: valid,
        localConversationId: null,
        localTitle: mergeTitle,
        mode: 'copy-only',
      });
    }
    return {
      created: false,
      mode: 'copy-only',
      reason: mode === 'copy-only' ? 'requested-copy-only' : 'host-conversation-api-unavailable',
      mergeId,
      title: mergeTitle,
      branchCount: valid.length,
      overlappingFiles,
      estimatedTokens: estimateTokens(prompt),
      matchedProject: targetProject || null,
      artifactPaths: flatArtifacts,
      prompt,
    };
  }

  const allTags = new Set(['agy-sync-handoff', 'agy-sync-merge']);
  for (const h of valid) {
    if (Array.isArray(h.metadata?.tags)) {
      for (const t of h.metadata.tags) allTags.add(t);
    }
  }

  const reqBody = {
    title: mergeTitle,
    model: String(model || 'flash'),
    tags: [...allTags],
    prompt: [{ text: prompt }],
  };
  if (targetProject?.projectId) {
    reqBody.projectId = targetProject.projectId;
  }

  const url = `http://${lsAddr}/product.v1.ConversationService/CreateConversation`;
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Connect-Protocol-Version': '1',
      'x-antigravity-csrf-token': csrfToken,
    },
    body: JSON.stringify(reqBody),
    signal: AbortSignal.timeout(20000),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`ConversationService/CreateConversation failed (HTTP ${res.status}): ${errText.slice(0, 200)}`);
  }

  const data = await res.json();
  const createdConv = data?.conversation || data || {};
  const newConvId = createdConv.conversationId || createdConv.id || null;

  if (!skipRecordHistory) {
    recordMergedSources(paths, {
      handoffs: valid,
      localConversationId: newConvId,
      localTitle: mergeTitle,
      mode: 'create',
    });
  }

  return {
    created: true,
    mode: 'create',
    mergeId,
    conversationId: newConvId,
    title: mergeTitle,
    branchCount: valid.length,
    overlappingFiles,
    estimatedTokens: estimateTokens(prompt),
    matchedProject: targetProject || null,
    artifactPaths: flatArtifacts,
    prompt,
  };
}
