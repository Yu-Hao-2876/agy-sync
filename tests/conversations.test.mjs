import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import { resolveAgyPaths } from '../src/core/paths.mjs';
import { loadSettings, updateSettings, upsertProfile, getProfileWithCredentials } from '../src/core/profile-store.mjs';
import {
  listLocalConversations,
  buildConversationHandoff,
  HANDOFF_FORMAT,
} from '../src/core/conversation-compactor.mjs';
import {
  listLocalProjects,
  matchLocalProject,
  resumeConversation,
  mergeAndResumeConversations,
} from '../src/core/conversation-resume.mjs';
import {
  analyzeSyncedHandoffs,
  loadResumeHistory,
  setSourceDismissed,
  getLocalConversationLineage,
} from '../src/core/conversation-lineage.mjs';
import { createSyncController } from '../sidecars/sync_studio/main.mjs';
import { executeSync } from '../src/core/sync-engine.mjs';
import { createTransport } from '../src/transports/index.mjs';
import { listSyncedConversationHandoffs, loadSyncedConversationHandoff } from '../src/modules/conversations.mjs';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function seedConversationFixture(homeDir, opts = {}) {
  const paths = resolveAgyPaths({ homeDir, dataDir: path.join(homeDir, '.sync-data') });
  const convId = opts.convId || '11111111-2222-3333-4444-555555555555';
  const wsDir = opts.workspaceDir || path.join(homeDir, 'workspace', 'DemoRepo');
  fs.mkdirSync(path.join(wsDir, '.git', 'refs', 'heads'), { recursive: true });
  fs.writeFileSync(path.join(wsDir, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
  fs.writeFileSync(path.join(wsDir, '.git', 'refs', 'heads', 'main'), 'abcdef1234567890\n', 'utf8');
  fs.writeFileSync(
    path.join(wsDir, '.git', 'config'),
    '[remote "origin"]\n\turl = https://user:secretpass@github.com/example/demo-repo.git\n',
    'utf8',
  );

  // Seed conversation_summaries.db
  fs.mkdirSync(paths.antigravityDir, { recursive: true });
  const dbPath = path.join(paths.antigravityDir, 'conversation_summaries.db');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE IF NOT EXISTS conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      step_count INTEGER,
      workspace_uris TEXT,
      preview TEXT,
      group_id TEXT,
      parent_conversation_id TEXT,
      nesting_depth INTEGER
    );
  `);
  db.prepare(
    'INSERT OR REPLACE INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run(convId, 42, JSON.stringify([pathToFileURL(wsDir).href]), 'Build Demo Feature', null, null, 0);
  // Also insert a child subagent conversation that MUST be filtered out
  db.prepare(
    'INSERT OR REPLACE INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run('subagent-9999-aaaa', 12, JSON.stringify([pathToFileURL(wsDir).href]), 'Child', null, convId, 1);
  db.close();

  // Seed annotation
  const annDir = path.join(paths.antigravityDir, 'annotations');
  fs.mkdirSync(annDir, { recursive: true });
  fs.writeFileSync(
    path.join(annDir, `${convId}.pbtxt`),
    'title: "Demo Feature Migration"\nstarred: true\ntags: "v2"\n',
    'utf8',
  );

  // Seed brain/<convId>/transcript.jsonl + implementation_plan.md
  const brainConvDir = path.join(paths.antigravityDir, 'brain', convId);
  const logsDir = path.join(brainConvDir, '.system_generated', 'logs');
  fs.mkdirSync(logsDir, { recursive: true });

  const lines = [
    JSON.stringify({
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      created_at: '2026-12-18T08:00:00Z',
      content: '<USER_REQUEST>\nHelp me build a compact migration engine.\n</USER_REQUEST>\n<ADDITIONAL_METADATA>noise</ADDITIONAL_METADATA>',
    }),
    JSON.stringify({
      step_index: 1,
      source: 'SYSTEM_SDK',
      type: 'SYSTEM_MESSAGE',
      content: 'HUGE_SYSTEM_PROMPT_'.repeat(300),
    }),
    JSON.stringify({
      step_index: 2,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-neon',
      thinking: 'PRIVATE_THINKING_'.repeat(200),
      content: 'Sure, I have inspected the repository and drafted the plan.',
      tool_calls: [
        { name: 'update_focus', args: { focus: '"Implementing compact engine"' } },
        {
          name: 'update_steps',
          args: {
            steps: [
              { title: 'Design schema', status: 'done' },
              { title: 'Implement compactor', status: 'in_progress' },
              { title: 'Add tests', status: 'pending' },
            ],
          },
        },
        { name: 'write_file', args: { Path: path.join(wsDir, 'src', 'engine.mjs') } },
        { name: 'run_command', args: { toolSummary: 'Run unit tests', CommandLine: 'npm test' } },
      ],
    }),
    JSON.stringify({
      step_index: 3,
      source: 'MODEL',
      type: 'GENERIC',
      content: 'GIANT_TOOL_OUTPUT_'.repeat(400),
    }),
    JSON.stringify({
      step_index: 4,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      created_at: '2026-12-18T08:10:00Z',
      content: '<USER_REQUEST>\nAlso test secret redaction sk-1234567890123456789012345678 and keep going.\n</USER_REQUEST>',
    }),
    JSON.stringify({
      step_index: 5,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-neon',
      created_at: '2026-12-18T08:11:00Z',
      content: 'Redaction verified and engine module is ready for tests.',
    }),
  ];

  if (opts.withCheckpoint) {
    lines.splice(
      4,
      0,
      JSON.stringify({
        step_index: 3,
        type: 'CHECKPOINT',
        content: 'Native compact checkpoint: Design schema done, now implementing compactor.',
      }),
    );
  }

  fs.writeFileSync(path.join(logsDir, 'transcript.jsonl'), `${lines.join('\n')}\n`, 'utf8');
  fs.writeFileSync(
    path.join(brainConvDir, 'implementation_plan.md'),
    `# Plan\nHome path: ${homeDir}/.gemini/config\nToken leak test: ghp_123456789012345678901234567890\n`,
    'utf8',
  );

  // Seed a local project entry in config/projects
  const projectsDir = path.join(paths.configDir, 'projects');
  fs.mkdirSync(projectsDir, { recursive: true });
  fs.writeFileSync(
    path.join(projectsDir, 'proj-demo.json'),
    JSON.stringify({ id: 'proj-demo', name: 'DemoRepo', folderUri: pathToFileURL(wsDir).href }),
    'utf8',
  );

  return { paths, convId, wsDir };
}

test('conversation-compactor: lists interactive sessions, filters subagents, compacts & redacts secrets', async () => {
  const root = makeTempDir('agy-sync-conv-');
  try {
    const { paths, convId } = seedConversationFixture(path.join(root, 'HomeA'));
    const settings = loadSettings(paths);

    const list = await listLocalConversations({ paths });
    assert.equal(list.length, 1);
    assert.equal(list[0].conversationId, convId);
    assert.equal(list[0].title, 'Demo Feature Migration');
    assert.equal(list[0].projectName, 'DemoRepo');

    const handoff = await buildConversationHandoff({
      paths,
      settings,
      conversationId: convId,
      compactLevel: 'balanced',
    });
    assert.equal(handoff.format, HANDOFF_FORMAT);
    assert.equal(handoff.workspace.projectName, 'DemoRepo');
    assert.equal(handoff.workspace.gitBranch, 'main');
    assert.equal(handoff.workspace.gitHeadShort, 'abcdef1');
    assert.ok(!handoff.workspace.repoRemoteUrl.includes('secretpass'), 'Git remote password must be redacted');
    assert.equal(handoff.progress.currentFocus, 'Implementing compact engine');
    assert.equal(handoff.progress.steps.length, 3);
    assert.equal(handoff.progress.modifiedFiles[0], 'src/engine.mjs');
    assert.equal(handoff.artifacts.length, 1);
    assert.equal(handoff.artifacts[0].name, 'implementation_plan.md');

    const serialized = JSON.stringify(handoff);
    assert.ok(!serialized.includes('HUGE_SYSTEM_PROMPT_'), 'System prompts must be dropped');
    assert.ok(!serialized.includes('GIANT_TOOL_OUTPUT_'), 'Raw tool outputs must be dropped');
    assert.ok(!serialized.includes('PRIVATE_THINKING_'), 'Internal thinking must be dropped');
    assert.ok(!serialized.includes('sk-1234567890'), 'API keys must be redacted');
    assert.ok(!serialized.includes('ghp_1234567890'), 'GitHub tokens must be redacted');
    assert.ok(serialized.includes('{{AGY_HOME}}'), 'Home path must be normalized');
    assert.ok(handoff.redactionCount >= 2);
    assert.ok(serialized.length < handoff.metadata.rawTranscriptBytes, 'Compact package must be smaller than raw transcript');

    // Deterministic hash check: repeated compaction without source changes must be byte-identical
    await new Promise((r) => setTimeout(r, 25));
    const handoff2 = await buildConversationHandoff({
      paths,
      settings,
      conversationId: convId,
      compactLevel: 'balanced',
    });
    assert.equal(JSON.stringify(handoff2), serialized, 'Repeated compaction must produce identical deterministic output');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('conversation-compactor: respects native CHECKPOINT boundary to avoid duplicating pre-compact turns', async () => {
  const root = makeTempDir('agy-sync-cp-');
  try {
    const { paths, convId } = seedConversationFixture(path.join(root, 'HomeCP'), { withCheckpoint: true });
    const handoff = await buildConversationHandoff({
      paths,
      settings: loadSettings(paths),
      conversationId: convId,
      compactLevel: 'balanced',
    });
    assert.equal(handoff.context.hasNativeCheckpoint, true);
    assert.ok(handoff.context.checkpointSummary.includes('Native compact checkpoint'));
    // Only post-checkpoint turn should remain in recentTurns
    assert.equal(handoff.context.recentTurns.length, 1);
    assert.ok(handoff.context.recentTurns[0].user.includes('secret redaction'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('conversation migration e2e: syncs selected conversation across two machines and resumes via official ConversationService API', async () => {
  const root = makeTempDir('agy-sync-conv-e2e-');
  try {
    const cloudDir = path.join(root, 'CloudDrive');
    fs.mkdirSync(cloudDir, { recursive: true });

    const { paths: pathsA, convId } = seedConversationFixture(path.join(root, 'MachineA'));
    const pathsB = resolveAgyPaths({
      homeDir: path.join(root, 'MachineB'),
      dataDir: path.join(root, 'MachineB', '.sync-data'),
    });

    // Machine B has the same project in a completely different directory path
    const wsB = path.join(root, 'MachineB', 'Projects', 'DemoRepo');
    fs.mkdirSync(path.join(wsB, '.git'), { recursive: true });
    fs.writeFileSync(
      path.join(wsB, '.git', 'config'),
      '[remote "origin"]\n\turl = https://github.com/example/demo-repo.git\n',
      'utf8',
    );
    fs.mkdirSync(path.join(pathsB.configDir, 'projects'), { recursive: true });
    // Real Antigravity projectResources.resources[].gitFolder.folderUri format + sidecar entry that must be filtered
    const encodedUriB = pathToFileURL(wsB).href.replace(/^(file:\/\/\/[a-zA-Z]):/, '$1%3A');
    fs.writeFileSync(
      path.join(pathsB.configDir, 'projects', 'proj-b.json'),
      JSON.stringify({
        id: 'proj-b',
        name: 'DemoRepo',
        projectResources: {
          resources: [{ gitFolder: { folderUri: encodedUriB, allowWrite: true } }],
        },
      }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(pathsB.configDir, 'projects', 'proj-sidecar.json'),
      JSON.stringify({
        id: 'proj-sidecar',
        name: 'agy-sync/sync_studio',
        projectResources: {},
        sidecar: { sidecarId: 'agy-sync/sync_studio' },
      }),
      'utf8',
    );

    // Select conversation on Machine A and sync to cloud
    const settingsA = updateSettings(pathsA, { selectedConversationIds: [convId], conversationCompactLevel: 'balanced' });
    const profA = upsertProfile(pathsA, { name: 'Cloud', type: 'folder', config: { dirPath: cloudDir, slotName: 'slot' } });
    const tA = createTransport(getProfileWithCredentials(pathsA, profA.id), { gitWorkspacesDir: pathsA.gitWorkspacesDir });
    const resA = await executeSync({ paths: pathsA, settings: settingsA, profile: profA, transport: tA });
    assert.equal(resA.status, 'synced');

    // Machine B syncs and pulls the compact handoff package
    const settingsB = loadSettings(pathsB);
    const profB = upsertProfile(pathsB, { name: 'Cloud', type: 'folder', config: { dirPath: cloudDir, slotName: 'slot' } });
    const tB = createTransport(getProfileWithCredentials(pathsB, profB.id), { gitWorkspacesDir: pathsB.gitWorkspacesDir });
    const resB = await executeSync({ paths: pathsB, settings: settingsB, profile: profB, transport: tB });
    assert.equal(resB.status, 'synced');

    const syncedList = listSyncedConversationHandoffs(pathsB);
    assert.equal(syncedList.length, 1);
    assert.equal(syncedList[0].conversationId, convId);

    // Match project on Machine B automatically via project/git
    const projectsB = listLocalProjects(pathsB);
    const matched = matchLocalProject(syncedList[0], projectsB);
    assert.equal(matched?.projectId, 'proj-b');

    // Resume via mocked official ConversationService/CreateConversation
    let capturedReq = null;
    const mockFetch = async (url, init) => {
      capturedReq = { url, headers: init.headers, body: JSON.parse(init.body) };
      return {
        ok: true,
        status: 200,
        async json() {
          return { conversation: { conversationId: 'resumed-conv-001' } };
        },
      };
    };

    const handoffB = loadSyncedConversationHandoff(pathsB, convId);
    const resumed = await resumeConversation({
      paths: pathsB,
      env: { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:19999', ANTIGRAVITY_CSRF_TOKEN: 'csrf-xyz' },
      handoff: handoffB,
      mode: 'create',
      fetchImpl: mockFetch,
    });

    assert.equal(resumed.created, true);
    assert.equal(resumed.conversationId, 'resumed-conv-001');
    assert.equal(resumed.matchedProject?.projectId, 'proj-b');
    assert.equal(resumed.artifactPaths.length, 1);
    assert.ok(fs.existsSync(resumed.artifactPaths[0].absPath));
    assert.equal(capturedReq.url, 'http://127.0.0.1:19999/product.v1.ConversationService/CreateConversation');
    assert.equal(capturedReq.headers['x-antigravity-csrf-token'], 'csrf-xyz');
    assert.equal(capturedReq.body.projectId, 'proj-b');
    assert.ok(capturedReq.body.title.startsWith('[续]'));
    assert.ok(capturedReq.body.prompt[0].text.includes('Implement compactor'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('conversation-lineage: resume hides completed handoff, surfaces remote updates, and supports dismiss/restore', async () => {
  const root = makeTempDir('agy-sync-conv-state-');
  try {
    const cloudDir = path.join(root, 'Cloud');
    fs.mkdirSync(cloudDir, { recursive: true });
    const { paths: pathsA, convId } = seedConversationFixture(path.join(root, 'MachineA'));
    const pathsB = resolveAgyPaths({
      homeDir: path.join(root, 'MachineB'),
      dataDir: path.join(root, 'MachineB', '.sync-data'),
    });

    const settingsA = updateSettings(pathsA, { selectedConversationIds: [convId] });
    const profA = upsertProfile(pathsA, { name: 'Cloud', type: 'folder', config: { dirPath: cloudDir, slotName: 'slot' } });
    const tA = createTransport(getProfileWithCredentials(pathsA, profA.id), { gitWorkspacesDir: pathsA.gitWorkspacesDir });
    await executeSync({ paths: pathsA, settings: settingsA, profile: profA, transport: tA });

    const settingsB = loadSettings(pathsB);
    const profB = upsertProfile(pathsB, { name: 'Cloud', type: 'folder', config: { dirPath: cloudDir, slotName: 'slot' } });
    const tB = createTransport(getProfileWithCredentials(pathsB, profB.id), { gitWorkspacesDir: pathsB.gitWorkspacesDir });
    await executeSync({ paths: pathsB, settings: settingsB, profile: profB, transport: tB });

    // Before resume: actionable pending
    let analysis = analyzeSyncedHandoffs({
      syncedHandoffs: listSyncedConversationHandoffs(pathsB),
      settings: settingsB,
      resumeHistory: loadResumeHistory(pathsB),
    });
    assert.equal(analysis.counts.actionable, 1);
    assert.equal(analysis.items[0].resumeStatus, 'pending');

    // Resume on Machine B
    const handoffB = loadSyncedConversationHandoff(pathsB, convId);
    const mockFetch = async () => ({
      ok: true,
      status: 200,
      async json() {
        return { conversation: { conversationId: 'conv-b-resumed-01' } };
      },
    });
    const resumed = await resumeConversation({
      paths: pathsB,
      env: { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:19999', ANTIGRAVITY_CSRF_TOKEN: 'tok' },
      handoff: handoffB,
      mode: 'create',
      fetchImpl: mockFetch,
    });
    assert.equal(resumed.created, true);

    // After resume: moved out of actionable list into archived "resumed"
    analysis = analyzeSyncedHandoffs({
      syncedHandoffs: listSyncedConversationHandoffs(pathsB),
      settings: settingsB,
      resumeHistory: loadResumeHistory(pathsB),
    });
    assert.equal(analysis.counts.actionable, 0);
    assert.equal(analysis.items[0].resumeStatus, 'resumed');
    assert.equal(analysis.items[0].resumedInfo?.localConversationId, 'conv-b-resumed-01');

    // Lineage recorded on Machine B for the newly created local conversation
    const linB = getLocalConversationLineage(pathsB, 'conv-b-resumed-01');
    assert.equal(linB?.rootId, convId);
    assert.equal(linB?.parents.length, 1);
    assert.equal(linB?.parents[0].conversationId, convId);

    // Machine A progresses with new turns beyond step 42 and re-syncs
    const logA = path.join(pathsA.antigravityDir, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl');
    fs.appendFileSync(
      logA,
      `${JSON.stringify({
        step_index: 45,
        type: 'USER_INPUT',
        source: 'USER_EXPLICIT',
        created_at: '2026-12-19T08:00:00Z',
        content: 'Add edge case check for empty branch',
      })}\n${JSON.stringify({
        step_index: 46,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-19T08:01:00Z',
        content: 'Added empty branch check.',
      })}\n`,
      'utf8',
    );
    await executeSync({ paths: pathsA, settings: settingsA, profile: profA, transport: tA });
    await executeSync({ paths: pathsB, settings: settingsB, profile: profB, transport: tB });

    // Machine B now sees source update resurface in actionable list with deltaSteps > 0
    analysis = analyzeSyncedHandoffs({
      syncedHandoffs: listSyncedConversationHandoffs(pathsB),
      settings: settingsB,
      resumeHistory: loadResumeHistory(pathsB),
    });
    assert.equal(analysis.counts.actionable, 1);
    assert.equal(analysis.items[0].resumeStatus, 'updated');
    assert.ok(analysis.items[0].deltaSteps > 0);

    // Manual dismiss & restore
    const updatedHandoff = loadSyncedConversationHandoff(pathsB, convId);
    setSourceDismissed(pathsB, { conversationId: convId, dismissed: true, handoff: updatedHandoff });
    analysis = analyzeSyncedHandoffs({
      syncedHandoffs: listSyncedConversationHandoffs(pathsB),
      settings: settingsB,
      resumeHistory: loadResumeHistory(pathsB),
    });
    assert.equal(analysis.counts.actionable, 0);
    assert.equal(analysis.items[0].resumeStatus, 'dismissed');

    setSourceDismissed(pathsB, { conversationId: convId, dismissed: false, handoff: updatedHandoff });
    analysis = analyzeSyncedHandoffs({
      syncedHandoffs: listSyncedConversationHandoffs(pathsB),
      settings: settingsB,
      resumeHistory: loadResumeHistory(pathsB),
    });
    assert.equal(analysis.counts.actionable, 1);
    assert.equal(analysis.items[0].resumeStatus, 'updated');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('conversation-lineage & merge: detects fast-forward relay vs true dual-machine fork and executes zero-LLM merge resume', async () => {
  const root = makeTempDir('agy-sync-conv-fork-');
  try {
    const cloudDir = path.join(root, 'Cloud');
    fs.mkdirSync(cloudDir, { recursive: true });

    const convA = 'conv-stellarator-a01';
    const convB = 'conv-stellarator-b02';
    const { paths: pathsA } = seedConversationFixture(path.join(root, 'MachineA'), {
      convId: convA,
      title: 'Stellarator Coil Optimization',
    });
    const pathsB = resolveAgyPaths({
      homeDir: path.join(root, 'MachineB'),
      dataDir: path.join(root, 'MachineB', '.sync-data'),
    });

    // Step 1: Machine A syncs convA to cloud
    const settingsA = updateSettings(pathsA, { deviceLabel: 'Lab-Desktop', selectedConversationIds: [convA] });
    const profA = upsertProfile(pathsA, { name: 'Cloud', type: 'folder', config: { dirPath: cloudDir, slotName: 'slot' } });
    const tA = createTransport(getProfileWithCredentials(pathsA, profA.id), { gitWorkspacesDir: pathsA.gitWorkspacesDir });
    await executeSync({ paths: pathsA, settings: settingsA, profile: profA, transport: tA });

    // Step 2: Machine B pulls convA and resumes -> creates convB
    const settingsB0 = updateSettings(pathsB, { deviceLabel: 'Dorm-Laptop' });
    const profB = upsertProfile(pathsB, { name: 'Cloud', type: 'folder', config: { dirPath: cloudDir, slotName: 'slot' } });
    const tB = createTransport(getProfileWithCredentials(pathsB, profB.id), { gitWorkspacesDir: pathsB.gitWorkspacesDir });
    await executeSync({ paths: pathsB, settings: settingsB0, profile: profB, transport: tB });

    const handoffAOnB = loadSyncedConversationHandoff(pathsB, convA);
    const resumeRes = await resumeConversation({
      paths: pathsB,
      env: { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:19999', ANTIGRAVITY_CSRF_TOKEN: 'tok' },
      handoff: handoffAOnB,
      mode: 'create',
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        async json() {
          return { conversation: { conversationId: convB } };
        },
      }),
    });
    assert.equal(resumeRes.conversationId, convB);

    // Seed Machine B's local brain for convB (simulating follow-up conversation on B, modifying overlapping file)
    const wsB = path.join(root, 'MachineB', 'Work', 'DemoRepo');
    fs.mkdirSync(wsB, { recursive: true });
    const brainB = path.join(pathsB.antigravityDir, 'brain', convB);
    fs.mkdirSync(path.join(brainB, '.system_generated', 'logs'), { recursive: true });
    fs.mkdirSync(path.join(pathsB.antigravityDir, 'annotations'), { recursive: true });
    fs.writeFileSync(path.join(pathsB.antigravityDir, 'annotations', `${convB}.pbtxt`), 'title: "[续] Stellarator Coil Optimization"\n', 'utf8');
    fs.writeFileSync(path.join(brainB, 'implementation_plan.md'), '# Branch B Plan\nAdd GPU visualization in plot.py and tune solver.py.\n', 'utf8');
    const transcriptB = [
      {
        step_index: 0,
        type: 'USER_INPUT',
        source: 'USER_EXPLICIT',
        created_at: '2026-12-19T01:00:00Z',
        content: resumeRes.prompt,
      },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-19T01:00:30Z',
        content: '已接手上下文。',
      },
      {
        step_index: 2,
        type: 'USER_INPUT',
        source: 'USER_EXPLICIT',
        created_at: '2026-12-19T02:00:00Z',
        content: '在笔记本端把磁场可视化 plot.py 加上，并顺手微调了 src/compactor.mjs 的边界条件',
      },
      {
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-19T02:05:00Z',
        content: '已完成 plot.py 可视化，并调整了 src/compactor.mjs。',
        tool_calls: [
          { name: 'write_file', arguments: { Path: path.join(wsB, 'src', 'compactor.mjs') } },
          { name: 'write_file', arguments: { Path: path.join(wsB, 'src', 'plot.py') } },
          { name: 'update_focus', arguments: { focus: '完成磁场可视化与边界微调' } },
        ],
      },
    ];
    fs.writeFileSync(
      path.join(brainB, '.system_generated', 'logs', 'transcript.jsonl'),
      `${transcriptB.map((r) => JSON.stringify(r)).join('\n')}\n`,
      'utf8',
    );

    // Machine B selects convB and syncs back to cloud -> Fast-forward case first!
    const settingsB = updateSettings(pathsB, { selectedConversationIds: [convB] });
    await executeSync({ paths: pathsB, settings: settingsB, profile: profB, transport: tB });
    await executeSync({ paths: pathsA, settings: settingsA, profile: profA, transport: tA });

    // Before Machine A makes new progress: convA is cleanly superseded by convB (no fork!)
    const localConvsB = await listLocalConversations({ paths: pathsB });
    const ffAnalysis = analyzeSyncedHandoffs({
      syncedHandoffs: listSyncedConversationHandoffs(pathsB),
      localConversations: localConvsB,
      settings: settingsB,
      resumeHistory: loadResumeHistory(pathsB),
    });
    assert.equal(ffAnalysis.divergedThreads.length, 0);
    const aItemFF = ffAnalysis.items.find((i) => i.handoff.conversationId === convA);
    assert.equal(aItemFF?.resumeStatus, 'superseded');
    assert.equal(aItemFF?.supersededBy?.conversationId, convB);

    // Step 3: Machine A ALSO continues chatting on convA (past step 42) -> TRUE FORK!
    const logA = path.join(pathsA.antigravityDir, 'brain', convA, '.system_generated', 'logs', 'transcript.jsonl');
    fs.appendFileSync(
      logA,
      `${JSON.stringify({
        step_index: 48,
        type: 'USER_INPUT',
        source: 'USER_EXPLICIT',
        created_at: '2026-12-19T03:00:00Z',
        content: '台式机这边重构了 src/compactor.mjs 的流式缓冲，并新增了 mesh.py 网格生成',
      })}\n${JSON.stringify({
        step_index: 49,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-19T03:05:00Z',
        content: '已完成台式机侧流式缓冲重构和 mesh.py。',
        tool_calls: [
          { name: 'edit_file', arguments: { Path: path.join(root, 'MachineA', 'Work', 'DemoRepo', 'src', 'compactor.mjs') } },
          { name: 'write_file', arguments: { Path: path.join(root, 'MachineA', 'Work', 'DemoRepo', 'src', 'mesh.py') } },
        ],
      })}\n`,
      'utf8',
    );
    await executeSync({ paths: pathsA, settings: settingsA, profile: profA, transport: tA });
    await executeSync({ paths: pathsB, settings: settingsB, profile: profB, transport: tB });

    // Now Machine B detects the diverged thread (convA from cloud + convB from local machine!)
    const forkAnalysis = analyzeSyncedHandoffs({
      syncedHandoffs: listSyncedConversationHandoffs(pathsB),
      localConversations: await listLocalConversations({ paths: pathsB }),
      settings: settingsB,
      resumeHistory: loadResumeHistory(pathsB),
    });
    assert.equal(forkAnalysis.divergedThreads.length, 1);
    assert.equal(forkAnalysis.divergedThreads[0].branchCount, 2);
    assert.ok(forkAnalysis.divergedThreads[0].branchIds.includes(convA));
    assert.ok(forkAnalysis.divergedThreads[0].branchIds.includes(convB));

    // Step 4: Execute zero-LLM merge-resume via Sidecar API handler
    let mergedReq = null;
    const api = createSyncController({
      homeDir: pathsB.homeDir,
      dataDir: pathsB.dataDir,
      env: { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:19999', ANTIGRAVITY_CSRF_TOKEN: 'tok-merge' },
      fetchImpl: async (url, init) => {
        mergedReq = { url, body: JSON.parse(init.body) };
        return {
          ok: true,
          status: 200,
          async json() {
            return { conversation: { conversationId: 'conv-merged-003' } };
          },
        };
      },
    });
    try {

    const previewResp = await api.dispatchPost('/api/conversations/merge-preview', {
      conversationIds: [convA, convB],
    });
    assert.equal(previewResp.status, 200);
    assert.equal(previewResp.json.result.branchCount, 2);
    assert.ok(
      previewResp.json.result.overlappingFiles.some((ov) => ov.file.includes('compactor.mjs')),
      'Should flag overlapping modified file compactor.mjs',
    );
    assert.ok(previewResp.json.result.prompt.includes('跨分支重叠修改文件预警'));
    assert.ok(!previewResp.json.result.prompt.includes('# 跨设备对话无缝交接（AGY Sync'), 'Bootstrap prompt noise should be filtered out');

    const mergeResp = await api.dispatchPost('/api/conversations/merge-resume', {
      conversationIds: [convA, convB],
      mode: 'create',
    });
    assert.equal(mergeResp.status, 200);
    assert.equal(mergeResp.json.result.created, true);
    assert.equal(mergeResp.json.result.conversationId, 'conv-merged-003');
    assert.ok(mergeResp.json.result.title.startsWith('[合]'));
    assert.equal(mergeResp.json.result.artifactPaths.length, 2, 'Both same-named implementation_plan.md should be isolated into separate branch dirs');
    assert.notEqual(
      mergeResp.json.result.artifactPaths[0].absPath,
      mergeResp.json.result.artifactPaths[1].absPath,
    );
    assert.ok(fs.existsSync(mergeResp.json.result.artifactPaths[0].absPath));
    assert.ok(fs.existsSync(mergeResp.json.result.artifactPaths[1].absPath));
    assert.ok(mergedReq.body.tags.includes('agy-sync-merge'));

    // Verify merged conversation lineage has 2 parents and both old branches are now marked resumed
    const mergedLin = getLocalConversationLineage(pathsB, 'conv-merged-003');
    assert.equal(mergedLin?.kind, 'merge');
    assert.equal(mergedLin?.parents.length, 2);

    const listAfter = await api.dispatchPost('/api/conversations/list', {});
    assert.equal(listAfter.status, 200);
    assert.equal(listAfter.json.counts.actionable, 0);
    const aAfter = listAfter.json.syncedHandoffs.find((h) => h.conversationId === convA);
    assert.equal(aAfter?.resumeStatus, 'resumed');
    } finally {
      api.dispose();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
