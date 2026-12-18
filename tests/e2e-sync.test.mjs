import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { resolveAgyPaths } from '../src/core/paths.mjs';
import { loadSettings, upsertProfile, getProfileWithCredentials } from '../src/core/profile-store.mjs';
import { executeSync, planSync, exportPortableBundle, applyPortableBundleImport } from '../src/core/sync-engine.mjs';
import { restoreRollbackSnapshot } from '../src/core/rollback.mjs';
import { createTransport } from '../src/transports/index.mjs';
import { createDevServer } from '../sidecars/sync_studio/main.mjs';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function seedMachine(homeDir, opts = {}) {
  const paths = resolveAgyPaths({ homeDir, dataDir: path.join(homeDir, '.sync-data') });
  // Soul cards + journal + bindings (with private workspace path that must be stripped)
  fs.mkdirSync(path.join(paths.soulDataDir, 'characters'), { recursive: true });
  fs.mkdirSync(path.join(paths.soulDataDir, 'memories', 'pairs', 'cat__master'), { recursive: true });
  fs.mkdirSync(path.join(paths.soulDataDir, 'runtime'), { recursive: true });
  fs.writeFileSync(path.join(paths.soulDataDir, 'characters', 'cat.md'), '# Cat Persona\n', 'utf8');
  fs.writeFileSync(
    path.join(paths.soulDataDir, 'memories', 'pairs', 'cat__master', 'journal.md'),
    opts.journal || '- [2026-12-16] (#init) Day one memory.\n',
    'utf8',
  );
  fs.writeFileSync(
    path.join(paths.soulDataDir, 'bindings.json'),
    JSON.stringify({
      version: 1,
      global: { characterId: 'cat', userId: 'master' },
      workspaces: { [opts.privateWorkspace || 'D:/PrivateRepo']: { characterId: 'cat' } },
      pendingDraft: { workspacePath: 'D:/SecretDraft' },
    }),
    'utf8',
  );
  fs.writeFileSync(path.join(paths.soulDataDir, 'runtime', 'conv-1.json'), '{"ephemeral":true}', 'utf8');

  // Global GEMINI.md
  fs.writeFileSync(path.join(paths.geminiDir, 'GEMINI.md'), opts.geminiMd || '# Global Rules\nKISS\n', 'utf8');

  // Plugin secrets that MUST NEVER sync + safe config
  const empireDir = path.join(paths.pluginDataDir, 'gemini-empire');
  fs.mkdirSync(empireDir, { recursive: true });
  fs.writeFileSync(path.join(empireDir, 'config.json'), JSON.stringify({ mode: opts.empireMode || 'auto' }), 'utf8');
  fs.writeFileSync(path.join(empireDir, 'secrets.json'), JSON.stringify({ apiKey: 'sk-supersecret123456789012345678' }), 'utf8');

  // agy-market prefs with githubToken that MUST be stripped remotely but preserved locally
  const marketDataDir = path.join(paths.sidecarDataDir, 'agy-market', 'market_pane', 'data');
  fs.mkdirSync(marketDataDir, { recursive: true });
  fs.writeFileSync(
    path.join(marketDataDir, 'prefs.json'),
    JSON.stringify({ locale: 'zh-CN', githubToken: opts.githubToken || '' }),
    'utf8',
  );

  return paths;
}

test('e2e: two machines sync via cloud folder with soul journal smart merge, strict secret isolation & rollback', async () => {
  const root = makeTempDir('agy-sync-e2e-');
  try {
    const cloudDir = path.join(root, 'OneDrive');
    fs.mkdirSync(cloudDir, { recursive: true });

    const pathsA = seedMachine(path.join(root, 'Users', 'MachineA'), {
      journal: '- [2026-12-16] (#init) Shared origin.\n- [2026-12-17] (#pc-a) Learned new physics formula on PC A.\n',
      privateWorkspace: 'D:/MachineA-SecretProject',
      githubToken: 'ghp_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    });
    const pathsB = seedMachine(path.join(root, 'Users', 'MachineB'), {
      journal: '- [2026-12-16] (#init) Shared origin.\n- [2026-12-18] (#pc-b) Built AGY Sync on PC B.\n',
      privateWorkspace: 'E:/MachineB-LocalOnly',
      githubToken: 'ghp_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
    });

    const settingsA = loadSettings(pathsA);
    const settingsB = loadSettings(pathsB);

    const profA = upsertProfile(pathsA, { name: 'Cloud', type: 'folder', config: { dirPath: cloudDir, slotName: 'slot1' } });
    const profB = upsertProfile(pathsB, { name: 'Cloud', type: 'folder', config: { dirPath: cloudDir, slotName: 'slot1' } });

    const transportA = createTransport(getProfileWithCredentials(pathsA, profA.id), { gitWorkspacesDir: pathsA.gitWorkspacesDir });
    const transportB = createTransport(getProfileWithCredentials(pathsB, profB.id), { gitWorkspacesDir: pathsB.gitWorkspacesDir });

    // Step 1: Machine A initial sync pushes its memories & configs
    const resA1 = await executeSync({ paths: pathsA, settings: settingsA, profile: profA, transport: transportA });
    assert.equal(resA1.status, 'synced');
    assert.ok(resA1.summary.pushed >= 4);

    // Verify cloud vault has ZERO secrets, ZERO runtime files, ZERO private workspaces
    const vaultRoot = path.join(cloudDir, 'slot1');
    const allVaultText = (() => {
      const texts = [];
      const walk = (d) => {
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
          const p = path.join(d, e.name);
          if (e.isDirectory()) walk(p);
          else texts.push(fs.readFileSync(p, 'utf8'));
        }
      };
      walk(vaultRoot);
      return texts.join('\n');
    })();
    assert.ok(!allVaultText.includes('sk-supersecret'), 'DeepSeek API key must never reach remote');
    assert.ok(!allVaultText.includes('ghp_aaaaaaaa'), 'GitHub token must never reach remote');
    assert.ok(!allVaultText.includes('MachineA-SecretProject'), 'Private workspace path must be stripped');
    assert.ok(!allVaultText.includes('ephemeral'), 'Runtime folder must be excluded');

    // Step 2: Machine B syncs -> journal.md MUST auto-merge both PC A and PC B entries!
    const resB1 = await executeSync({ paths: pathsB, settings: settingsB, profile: profB, transport: transportB });
    assert.equal(resB1.status, 'synced');
    assert.ok(resB1.summary.merged >= 1);
    assert.ok(resB1.rollbackSnapshot, 'Rollback snapshot must be created before local mutation');

    const journalB = fs.readFileSync(
      path.join(pathsB.soulDataDir, 'memories', 'pairs', 'cat__master', 'journal.md'),
      'utf8',
    );
    assert.ok(journalB.includes('Shared origin'));
    assert.ok(journalB.includes('PC A'));
    assert.ok(journalB.includes('PC B'));

    // Verify Machine B kept its local private workspace & local githubToken untouched
    const bindingsB = JSON.parse(fs.readFileSync(path.join(pathsB.soulDataDir, 'bindings.json'), 'utf8'));
    assert.ok(bindingsB.workspaces['E:/MachineB-LocalOnly']);
    const marketPrefsB = JSON.parse(
      fs.readFileSync(path.join(pathsB.sidecarDataDir, 'agy-market', 'market_pane', 'data', 'prefs.json'), 'utf8'),
    );
    assert.equal(marketPrefsB.githubToken, 'ghp_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb');

    // Step 3: Machine A syncs again -> pulls merged journal from B
    const resA2 = await executeSync({ paths: pathsA, settings: settingsA, profile: profA, transport: transportA });
    assert.equal(resA2.status, 'synced');
    const journalA = fs.readFileSync(
      path.join(pathsA.soulDataDir, 'memories', 'pairs', 'cat__master', 'journal.md'),
      'utf8',
    );
    assert.equal(journalA, journalB);

    // Step 4: Conflict detection when both sides edit GEMINI.md differently
    fs.writeFileSync(path.join(pathsA.geminiDir, 'GEMINI.md'), '# Global Rules\nVersion A\n', 'utf8');
    fs.writeFileSync(path.join(pathsB.geminiDir, 'GEMINI.md'), '# Global Rules\nVersion B\n', 'utf8');
    await executeSync({ paths: pathsA, settings: settingsA, profile: profA, transport: transportA });
    const conflictRes = await executeSync({ paths: pathsB, settings: settingsB, profile: profB, transport: transportB });
    assert.equal(conflictRes.status, 'conflicts');
    assert.equal(conflictRes.plan.conflicts.length, 1);
    assert.equal(conflictRes.plan.conflicts[0].logicalPath, 'core-rules/GEMINI.md');

    // Resolve conflict by choosing remote (Version A) and verify rollback restores Version B
    const resolvedRes = await executeSync({
      paths: pathsB,
      settings: settingsB,
      profile: profB,
      transport: transportB,
      resolutions: { 'core-rules/GEMINI.md': 'take-remote' },
    });
    assert.equal(resolvedRes.status, 'synced');
    assert.ok(fs.readFileSync(path.join(pathsB.geminiDir, 'GEMINI.md'), 'utf8').includes('Version A'));

    restoreRollbackSnapshot(pathsB.backupsDir, resolvedRes.rollbackSnapshot.id);
    assert.ok(fs.readFileSync(path.join(pathsB.geminiDir, 'GEMINI.md'), 'utf8').includes('Version B'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('e2e: portable .agysync.zip bundle export & smart-merge import', async () => {
  const root = makeTempDir('agy-sync-bundle-e2e-');
  try {
    const pathsA = seedMachine(path.join(root, 'Users', 'A'), {
      journal: '- [2026-12-16] (#a) Entry from A.\n',
    });
    const pathsB = seedMachine(path.join(root, 'Users', 'B'), {
      journal: '- [2026-12-17] (#b) Entry from B.\n',
    });

    const exported = await exportPortableBundle({ paths: pathsA, settings: loadSettings(pathsA) });
    assert.ok(exported.zipBuffer.length > 100);

    const applied = await applyPortableBundleImport({
      paths: pathsB,
      settings: loadSettings(pathsB),
      zipBuffer: exported.zipBuffer,
    });
    assert.equal(applied.status, 'synced');

    const mergedJournal = fs.readFileSync(
      path.join(pathsB.soulDataDir, 'memories', 'pairs', 'cat__master', 'journal.md'),
      'utf8',
    );
    assert.ok(mergedJournal.includes('Entry from A'));
    assert.ok(mergedJournal.includes('Entry from B'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('e2e: Sidecar HTTP server enforces token auth and serves UI + bootstrap API cleanly', async () => {
  const root = makeTempDir('agy-sync-http-');
  const dev = createDevServer({
    homeDir: path.join(root, 'home'),
    dataDir: path.join(root, 'data'),
    token: 'test-ui-token-123',
  });
  seedMachine(path.join(root, 'home'));

  try {
    const { url } = await dev.listen(0, '127.0.0.1');

    // Static assets load
    const homeRes = await fetch(`${url}/`);
    assert.equal(homeRes.status, 200);
    assert.ok((await homeRes.text()).includes('AGY Sync'));

    // Unauthorized POST rejected
    const unauth = await fetch(`${url}/api/bootstrap`, { method: 'POST', body: '{}' });
    assert.equal(unauth.status, 401);

    // Authorized bootstrap succeeds and reports zero token overhead
    const authRes = await fetch(`${url}/api/bootstrap`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-sidecar-token': 'test-ui-token-123',
      },
      body: '{}',
    });
    assert.equal(authRes.status, 200);
    const body = await authRes.json();
    assert.equal(body.ok, true);
    assert.equal(body.runtimeHealth.tokenOverhead, 0);
    assert.equal(body.runtimeHealth.invasivePatches, false);
    assert.ok(Array.isArray(body.modules));
  } finally {
    await dev.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
