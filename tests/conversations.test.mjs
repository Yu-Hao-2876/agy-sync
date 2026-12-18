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
