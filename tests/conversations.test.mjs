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
} from '../src/core/conversation-resume.mjs';
import {
  classifySyncedHandoffs,
  loadResumeHistory,
  setSourceDismissed,
} from '../src/core/conversation-lineage.mjs';
import { computeLocalDirty, createSyncController } from '../sidecars/sync_studio/main.mjs';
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
    assert.ok(resumed.briefPath && fs.existsSync(resumed.briefPath), 'HANDOFF.md brief should be materialized');
    assert.equal(resumed.artifactPaths.length, 1);
    assert.ok(fs.existsSync(resumed.artifactPaths[0].absPath));
    assert.equal(capturedReq.url, 'http://127.0.0.1:19999/product.v1.ConversationService/CreateConversation');
    assert.equal(capturedReq.headers['x-antigravity-csrf-token'], 'csrf-xyz');
    assert.equal(capturedReq.body.projectId, 'proj-b');
    assert.ok(capturedReq.body.title.startsWith('[续]'));
    // Lean pointer prompt should stay ultra-compact and point to HANDOFF.md instead of dumping full transcripts
    assert.ok(resumed.promptTokens < 450, `Expected lean pointer prompt (<450 tokens), got ${resumed.promptTokens}`);
    assert.ok(capturedReq.body.prompt[0].text.includes('HANDOFF.md'));
    const briefText = fs.readFileSync(resumed.briefPath, 'utf8');
    assert.ok(briefText.includes('Implement compactor'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('conversations ownership isolation: two devices never delete each other handoffs during repeated syncs, while owner revoke propagates cleanly', async () => {
  const root = makeTempDir('agy-sync-conv-own-');
  try {
    const cloudDir = path.join(root, 'Cloud');
    fs.mkdirSync(cloudDir, { recursive: true });

    const convA1 = 'conv-machine-a-001';
    const convA2 = 'conv-machine-a-002';
    const convB1 = 'conv-machine-b-001';

    const { paths: pathsA } = seedConversationFixture(path.join(root, 'MachineA'), { convId: convA1 });
    // Add a second conversation on Machine A
    const brainA2 = path.join(pathsA.antigravityDir, 'brain', convA2);
    fs.mkdirSync(path.join(brainA2, '.system_generated', 'logs'), { recursive: true });
    fs.writeFileSync(path.join(pathsA.antigravityDir, 'annotations', `${convA2}.pbtxt`), 'title: "NewGame Setup"\n', 'utf8');
    fs.writeFileSync(
      path.join(brainA2, '.system_generated', 'logs', 'transcript.jsonl'),
      `${JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: '2026-12-19T01:00:00Z', content: 'Init NewGame' })}\n`,
      'utf8',
    );

    const { paths: pathsB } = seedConversationFixture(path.join(root, 'MachineB'), { convId: convB1 });

    const settingsA = updateSettings(pathsA, { deviceLabel: 'Desktop-A', selectedConversationIds: [convA1, convA2] });
    const profA = upsertProfile(pathsA, { name: 'Cloud', type: 'folder', config: { dirPath: cloudDir, slotName: 'slot' } });
    const tA = createTransport(getProfileWithCredentials(pathsA, profA.id), { gitWorkspacesDir: pathsA.gitWorkspacesDir });

    const settingsB = updateSettings(pathsB, { deviceLabel: 'Laptop-B', selectedConversationIds: [convB1] });
    const profB = upsertProfile(pathsB, { name: 'Cloud', type: 'folder', config: { dirPath: cloudDir, slotName: 'slot' } });
    const tB = createTransport(getProfileWithCredentials(pathsB, profB.id), { gitWorkspacesDir: pathsB.gitWorkspacesDir });

    // Round 1: A pushes A1 & A2
    const r1 = await executeSync({ paths: pathsA, settings: settingsA, profile: profA, transport: tA });
    assert.equal(r1.status, 'synced');

    // Round 2: B syncs (pulls A1 & A2, pushes B1)
    const r2 = await executeSync({ paths: pathsB, settings: settingsB, profile: profB, transport: tB });
    assert.equal(r2.status, 'synced');

    // Round 3: B syncs AGAIN without selecting A1 & A2 -> MUST NOT delete A1 & A2 from cloud!
    const r3 = await executeSync({ paths: pathsB, settings: settingsB, profile: profB, transport: tB });
    assert.equal(r3.status, 'synced');
    assert.equal(r3.summary.deletedRemote, 0, 'Device B must never delete Device A handoffs');

    // Round 4: A syncs -> MUST NOT have deleted-on-remote conflict, and pulls B1 cleanly
    const r4 = await executeSync({ paths: pathsA, settings: settingsA, profile: profA, transport: tA });
    assert.equal(r4.status, 'synced');
    const syncedOnA = listSyncedConversationHandoffs(pathsA).map((h) => h.conversationId);
    const syncedOnB = listSyncedConversationHandoffs(pathsB).map((h) => h.conversationId);
    assert.ok(syncedOnA.includes(convB1));
    assert.ok(syncedOnB.includes(convA1) && syncedOnB.includes(convA2));

    // Round 5: Device A explicitly unchecks convA2 -> cloud deletes convA2, and Device B cleans up local cache cleanly
    const settingsA2 = updateSettings(pathsA, { selectedConversationIds: [convA1] });
    const r5 = await executeSync({ paths: pathsA, settings: settingsA2, profile: profA, transport: tA });
    assert.equal(r5.status, 'synced');
    const r6 = await executeSync({ paths: pathsB, settings: settingsB, profile: profB, transport: tB });
    assert.equal(r6.status, 'synced');
    const syncedOnBAfterRevoke = listSyncedConversationHandoffs(pathsB).map((h) => h.conversationId);
    assert.ok(syncedOnBAfterRevoke.includes(convA1));
    assert.ok(!syncedOnBAfterRevoke.includes(convA2), 'Revoked handoff from owner should be cleaned on peer');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('conversation resume ledger: hides completed handoff, resurfaces remote updates, and supports dismiss/restore via API', async () => {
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
    let classified = classifySyncedHandoffs({
      syncedHandoffs: listSyncedConversationHandoffs(pathsB),
      settings: settingsB,
      resumeHistory: loadResumeHistory(pathsB),
    });
    assert.equal(classified.counts.actionable, 1);
    assert.equal(classified.items[0].resumeStatus, 'pending');

    // Resume via Sidecar API controller
    const api = createSyncController({
      homeDir: pathsB.homeDir,
      dataDir: pathsB.dataDir,
      env: { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:19999', ANTIGRAVITY_CSRF_TOKEN: 'tok' },
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        async json() {
          return { conversation: { conversationId: 'conv-b-resumed-01' } };
        },
      }),
    });
    try {
      const resResp = await api.dispatchPost('/api/conversations/resume', { conversationId: convId, mode: 'create' });
      assert.equal(resResp.status, 200);
      assert.equal(resResp.json.result.created, true);

      // After resume: moved out of actionable list into archived "resumed"
      let listResp = await api.dispatchPost('/api/conversations/list', {});
      assert.equal(listResp.status, 200);
      assert.equal(listResp.json.counts.actionable, 0);
      assert.equal(listResp.json.syncedHandoffs[0].resumeStatus, 'resumed');
      assert.equal(listResp.json.syncedHandoffs[0].resumedInfo?.localConversationId, 'conv-b-resumed-01');

      // Machine A progresses beyond step 42 and re-syncs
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

      // Machine B sees source update resurface in actionable list with deltaSteps > 0
      listResp = await api.dispatchPost('/api/conversations/list', {});
      assert.equal(listResp.json.counts.actionable, 1);
      assert.equal(listResp.json.syncedHandoffs[0].resumeStatus, 'updated');
      assert.ok(listResp.json.syncedHandoffs[0].deltaSteps > 0);

      // Manual dismiss & restore via API
      const disResp = await api.dispatchPost('/api/conversations/dismiss', { conversationId: convId, dismissed: true });
      assert.equal(disResp.status, 200);
      listResp = await api.dispatchPost('/api/conversations/list', {});
      assert.equal(listResp.json.counts.actionable, 0);
      assert.equal(listResp.json.syncedHandoffs[0].resumeStatus, 'dismissed');

      await api.dispatchPost('/api/conversations/dismiss', { conversationId: convId, dismissed: false });
      listResp = await api.dispatchPost('/api/conversations/list', {});
      assert.equal(listResp.json.counts.actionable, 1);
      assert.equal(listResp.json.syncedHandoffs[0].resumeStatus, 'updated');
    } finally {
      api.dispose();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('single relay baton lifecycle: prevents duplicate [续] prefixes, supersedes stale batons, and auto-retires old local shares on return', async () => {
  const root = makeTempDir('agy-sync-conv-relay-');
  try {
    const cloudDir = path.join(root, 'Cloud');
    fs.mkdirSync(cloudDir, { recursive: true });

    const conv1 = 'conv-relay-gen1-001';
    const conv2 = 'conv-relay-gen2-002';
    const conv3 = 'conv-relay-gen3-003';

    const { paths: pathsA } = seedConversationFixture(path.join(root, 'OfficeLaptop'), { convId: conv1 });
    const pathsB = resolveAgyPaths({
      homeDir: path.join(root, 'HomeDesktop'),
      dataDir: path.join(root, 'HomeDesktop', '.sync-data'),
    });

    // 1. Office laptop selects conv1 and pushes to cloud
    const settingsA = updateSettings(pathsA, { deviceLabel: 'Office-Laptop', selectedConversationIds: [conv1] });
    const profA = upsertProfile(pathsA, { name: 'Cloud', type: 'folder', config: { dirPath: cloudDir, slotName: 'slot' } });
    const tA = createTransport(getProfileWithCredentials(pathsA, profA.id), { gitWorkspacesDir: pathsA.gitWorkspacesDir });
    await executeSync({ paths: pathsA, settings: settingsA, profile: profA, transport: tA });

    // 2. Home desktop pulls conv1 and resumes -> creates conv2 (Gen 2)
    const settingsB0 = updateSettings(pathsB, { deviceLabel: 'Home-Desktop' });
    const profB = upsertProfile(pathsB, { name: 'Cloud', type: 'folder', config: { dirPath: cloudDir, slotName: 'slot' } });
    const tB = createTransport(getProfileWithCredentials(pathsB, profB.id), { gitWorkspacesDir: pathsB.gitWorkspacesDir });
    await executeSync({ paths: pathsB, settings: settingsB0, profile: profB, transport: tB });

    const handoff1OnB = loadSyncedConversationHandoff(pathsB, conv1);
    const resB = await resumeConversation({
      paths: pathsB,
      env: { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:19999', ANTIGRAVITY_CSRF_TOKEN: 'tok-b' },
      handoff: handoff1OnB,
      mode: 'create',
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        async json() {
          return { conversation: { conversationId: conv2 } };
        },
      }),
    });
    assert.equal(resB.title, '[续] Demo Feature Migration');

    // Seed conv2 transcript on Home desktop and push back to cloud
    const brainB2 = path.join(pathsB.antigravityDir, 'brain', conv2);
    fs.mkdirSync(path.join(brainB2, '.system_generated', 'logs'), { recursive: true });
    fs.mkdirSync(path.join(pathsB.antigravityDir, 'annotations'), { recursive: true });
    fs.writeFileSync(path.join(pathsB.antigravityDir, 'annotations', `${conv2}.pbtxt`), 'title: "[续] Demo Feature Migration"\n', 'utf8');
    fs.writeFileSync(
      path.join(brainB2, '.system_generated', 'logs', 'transcript.jsonl'),
      `${JSON.stringify({
        step_index: 5,
        type: 'USER_INPUT',
        source: 'USER_EXPLICIT',
        created_at: '2026-12-19T12:00:00Z',
        content: 'Continue optimization on desktop',
      })}\n`,
      'utf8',
    );
    const settingsB = updateSettings(pathsB, { selectedConversationIds: [conv2] });
    await executeSync({ paths: pathsB, settings: settingsB, profile: profB, transport: tB });

    // Verify stale baton suppression from a third device perspective when both conv1 and conv2 exist in cloud
    const pathsC = resolveAgyPaths({ homeDir: path.join(root, 'PeerC'), dataDir: path.join(root, 'PeerC', '.sync-data') });
    const settingsC = loadSettings(pathsC);
    const profC = upsertProfile(pathsC, { name: 'Cloud', type: 'folder', config: { dirPath: cloudDir, slotName: 'slot' } });
    const tC = createTransport(getProfileWithCredentials(pathsC, profC.id), { gitWorkspacesDir: pathsC.gitWorkspacesDir });
    await executeSync({ paths: pathsC, settings: settingsC, profile: profC, transport: tC });
    const cView = classifySyncedHandoffs({
      syncedHandoffs: listSyncedConversationHandoffs(pathsC),
      settings: settingsC,
      resumeHistory: loadResumeHistory(pathsC),
    });
    assert.equal(cView.counts.actionable, 1, 'Only the latest baton conv2 should be actionable');
    assert.equal(cView.items.find((i) => i.handoff.conversationId === conv2)?.resumeStatus, 'pending');
    assert.equal(cView.items.find((i) => i.handoff.conversationId === conv1)?.resumeStatus, 'superseded');

    // 3. Office laptop pulls conv2 (while still having old conv1 checked in selectedConversationIds!)
    await executeSync({ paths: pathsA, settings: settingsA, profile: profA, transport: tA });
    const apiA = createSyncController({
      homeDir: pathsA.homeDir,
      dataDir: pathsA.dataDir,
      env: { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:19999', ANTIGRAVITY_CSRF_TOKEN: 'tok-a' },
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        async json() {
          return { conversation: { conversationId: conv3 } };
        },
      }),
    });
    try {
      const listBefore = await apiA.dispatchPost('/api/conversations/list', {});
      assert.equal(listBefore.status, 200);
      assert.ok(listBefore.json.localWorkspaces.includes('DemoRepo'));
      const conv1LocalBefore = listBefore.json.localConversations.find((c) => c.conversationId === conv1);
      assert.equal(conv1LocalBefore?.relayRole, 'retired', 'Old conv1 should already show as retired once newer relay conv2 arrives');

      // Office laptop resumes conv2 -> creates conv3 without stacked [续] prefixes AND auto-unchecks old conv1
      const resumeA = await apiA.dispatchPost('/api/conversations/resume', {
        conversationId: conv2,
        mode: 'create',
      });
      assert.equal(resumeA.status, 200);
      assert.equal(resumeA.json.result.title, '[续] Demo Feature Migration', 'Must never stack [续] [续] prefixes');
      assert.equal(resumeA.json.retiredSelections.count, 1, 'Old conv1 must be auto-unchecked from selectedConversationIds');
      assert.ok(!resumeA.json.settings.selectedConversationIds.includes(conv1));

      // Verify after conv3 exists locally, conv3 is annotated as latest Gen 3 and conv1 as retired
      const brainA3 = path.join(pathsA.antigravityDir, 'brain', conv3);
      fs.mkdirSync(path.join(brainA3, '.system_generated', 'logs'), { recursive: true });
      fs.writeFileSync(path.join(pathsA.antigravityDir, 'annotations', `${conv3}.pbtxt`), 'title: "[续] Demo Feature Migration"\n', 'utf8');
      fs.writeFileSync(path.join(brainA3, '.system_generated', 'logs', 'transcript.jsonl'), '{}\n', 'utf8');

      const listAfter = await apiA.dispatchPost('/api/conversations/list', {});
      const conv3Local = listAfter.json.localConversations.find((c) => c.conversationId === conv3);
      const conv1LocalAfter = listAfter.json.localConversations.find((c) => c.conversationId === conv1);
      assert.equal(conv3Local?.relayRole, 'latest');
      assert.equal(conv3Local?.relayGeneration, 3);
      assert.equal(conv1LocalAfter?.relayRole, 'retired');
      assert.equal(conv1LocalAfter?.selected, false);
    } finally {
      apiA.dispose();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('orphaned peer handoff cache: never triggers false dirty reminder and is pruned locally instead of re-pushed to cloud', async () => {
  const root = makeTempDir('agy-sync-conv-orphan-');
  try {
    const cloudDir = path.join(root, 'Cloud');
    fs.mkdirSync(cloudDir, { recursive: true });

    const pathsB = resolveAgyPaths({
      homeDir: path.join(root, 'MachineB'),
      dataDir: path.join(root, 'MachineB', '.sync-data'),
    });
    const settingsB = updateSettings(pathsB, { deviceLabel: 'Desktop-B', selectedConversationIds: [] });
    const profB = upsertProfile(pathsB, { name: 'Cloud', type: 'folder', config: { dirPath: cloudDir, slotName: 'slot' } });
    const tB = createTransport(getProfileWithCredentials(pathsB, profB.id), { gitWorkspacesDir: pathsB.gitWorkspacesDir });

    // Initial clean sync establishes empty cloud & ledger
    const initRes = await executeSync({ paths: pathsB, settings: settingsB, profile: profB, transport: tB });
    assert.equal(initRes.status, 'synced');

    // Simulate an orphaned peer handoff cache lingering in synced-conversations/ while absent from both ledger & cloud
    const orphanId = 'orphan-peer-conv-001';
    const syncedDir = path.join(pathsB.dataDir, 'synced-conversations');
    fs.mkdirSync(syncedDir, { recursive: true });
    fs.writeFileSync(
      path.join(syncedDir, `${orphanId}.handoff.json`),
      JSON.stringify({
        schemaVersion: 1,
        format: HANDOFF_FORMAT,
        conversationId: orphanId,
        sourceDeviceId: 'dev_other_machine',
        sourceDeviceLabel: 'Office-Laptop',
        exportedAt: '2026-12-18T05:52:28Z',
        metadata: { title: 'Stale Peer Session', stepCount: 10 },
      }, null, 2) + '\n',
      'utf8',
    );

    // 1. computeLocalDirty MUST ignore peer-owned remote caches (zero false "1 unsynced change" reminder)
    const dirty = await computeLocalDirty({ paths: pathsB, settings: settingsB, profile: profB });
    assert.equal(dirty.hasChanges, false);
    assert.equal(dirty.total, 0);

    // 2. Bidirectional sync MUST prune the orphaned cache locally and NEVER re-push it to cloud
    const syncRes = await executeSync({ paths: pathsB, settings: settingsB, profile: profB, transport: tB });
    assert.equal(syncRes.status, 'synced');
    assert.equal(syncRes.summary.pushed, 0, 'Must never re-push orphaned peer cache back to cloud');
    assert.equal(syncRes.summary.deletedLocal, 1, 'Should quietly prune orphaned peer cache locally');
    assert.equal(listSyncedConversationHandoffs(pathsB).length, 0);

    const cloudManifest = await tB.readManifest();
    assert.equal(cloudManifest.files[`conversations/${orphanId}.handoff.json`], undefined);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
