import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { atomicWriteFile, readJsonSafe } from './atomic-fs.mjs';
import { expandHomePathsInText } from './path-normalizer.mjs';
import { resolveInside } from './paths.mjs';
import { isSafeConversationId } from './conversation-compactor.mjs';
import { sanitizeTextSecrets } from './secret-guard.mjs';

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
}) {
  const localProjects = listLocalProjects(paths);
  const targetProject = projectId
    ? localProjects.find((p) => p.projectId === projectId) || { projectId }
    : matchLocalProject(handoff, localProjects);

  const artifactPaths = materializeHandoffArtifacts(paths, handoff);
  const prompt = buildResumePrompt(handoff, { targetProject, artifactPaths });

  const lsAddr = String(env?.ANTIGRAVITY_LS_ADDRESS || '').trim();
  const csrfToken = String(env?.ANTIGRAVITY_CSRF_TOKEN || '').trim();

  if (mode === 'copy-only' || !lsAddr || !csrfToken) {
    return {
      created: false,
      mode: 'copy-only',
      reason: mode === 'copy-only' ? 'requested-copy-only' : 'host-conversation-api-unavailable',
      matchedProject: targetProject || null,
      artifactPaths,
      prompt,
    };
  }

  const rawTitle = String(handoff?.metadata?.title || 'Migrated Session').trim();
  const resumeTitle = rawTitle.startsWith('[续]') ? rawTitle : `[续] ${rawTitle}`;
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
  return {
    created: true,
    mode: 'create',
    conversationId: createdConv.conversationId || createdConv.id || null,
    title: resumeTitle,
    matchedProject: targetProject || null,
    artifactPaths,
    prompt,
  };
}
