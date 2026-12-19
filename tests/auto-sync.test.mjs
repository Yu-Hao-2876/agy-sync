import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { resolveAgyPaths } from '../src/core/paths.mjs';
import { atomicWriteJson } from '../src/core/atomic-fs.mjs';
import { loadSettings, updateSettings, upsertProfile, getProfileWithCredentials } from '../src/core/profile-store.mjs';
import { executeSync } from '../src/core/sync-engine.mjs';
import { createTransport } from '../src/transports/index.mjs';
import { computeLocalDirty, createSyncController, createDevServer } from '../sidecars/sync_studio/main.mjs';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function seedMachine(homeDir, opts = {}) {
  const paths = resolveAgyPaths({ homeDir, dataDir: opts.dataDir || path.join(homeDir, '.sync-data') });
  fs.mkdirSync(path.join(paths.soulDataDir, 'characters'), { recursive: true });
  fs.mkdirSync(path.join(paths.soulDataDir, 'memories', 'pairs', 'cat__master'), { recursive: true });
  fs.writeFileSync(path.join(paths.soulDataDir, 'characters', 'cat.md'), '# Cat Persona\n', 'utf8');
  fs.writeFileSync(
    path.join(paths.soulDataDir, 'memories', 'pairs', 'cat__master', 'journal.md'),
    opts.journal || '- [2026-12-16] (#init) Day one memory.\n',
    'utf8',
  );
  fs.writeFileSync(path.join(paths.geminiDir, 'GEMINI.md'), opts.geminiMd || '# Global Rules\nKISS\n', 'utf8');
  return paths;
}

test('settings: persists auto-sync & reminder fields with backward-compatible defaults and clamps interval', () => {
  const root = makeTempDir('agy-sync-settings-');
  try {
    const paths = resolveAgyPaths({ homeDir: path.join(root, 'home'), dataDir: path.join(root, 'data') });

    // Legacy settings without new fields should get safe defaults
    atomicWriteJson(paths.settingsFile, {
      schemaVersion: 1,
      deviceId: 'dev_legacy01',
      deviceLabel: 'Legacy-PC',
    });
    const loadedLegacy = loadSettings(paths);
    assert.equal(loadedLegacy.dirtyReminderEnabled, true);
    assert.equal(loadedLegacy.syncOnOpen, false);
    assert.equal(loadedLegacy.autoSyncEnabled, false);
    assert.equal(loadedLegacy.autoSyncIntervalMinutes, 15);

    // Clamping boundaries: below 5 -> 5, above 180 -> 180, float -> rounded integer
    const sLow = updateSettings(paths, {
      dirtyReminderEnabled: false,
      syncOnOpen: true,
      autoSyncEnabled: true,
      autoSyncIntervalMinutes: 1,
    });
    assert.equal(sLow.dirtyReminderEnabled, false);
    assert.equal(sLow.syncOnOpen, true);
    assert.equal(sLow.autoSyncEnabled, true);
    assert.equal(sLow.autoSyncIntervalMinutes, 5);

    const sHigh = updateSettings(paths, { autoSyncIntervalMinutes: 999 });
    assert.equal(sHigh.autoSyncIntervalMinutes, 180);

    const sRound = updateSettings(paths, { autoSyncIntervalMinutes: 29.6 });
    assert.equal(sRound.autoSyncIntervalMinutes, 30);

    // Invalid value preserves current valid interval
    const sInvalid = updateSettings(paths, { autoSyncIntervalMinutes: 'not-a-number' });
    assert.equal(sInvalid.autoSyncIntervalMinutes, 30);

    // Reload from disk verifies persistence
    const reloaded = loadSettings(paths);
    assert.equal(reloaded.dirtyReminderEnabled, false);
    assert.equal(reloaded.syncOnOpen, true);
    assert.equal(reloaded.autoSyncEnabled, true);
    assert.equal(reloaded.autoSyncIntervalMinutes, 30);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('computeLocalDirty: detects never-synced, added, modified, deleted files and resets to zero after sync', async () => {
  const root = makeTempDir('agy-sync-dirty-');
  try {
    const cloudDir = path.join(root, 'cloud');
    fs.mkdirSync(cloudDir, { recursive: true });
    const paths = seedMachine(path.join(root, 'home'), { dataDir: path.join(root, 'data') });

    // No active profile -> no dirty changes reported
    let settings = loadSettings(paths);
    const noProfileDirty = await computeLocalDirty({ paths, settings });
    assert.equal(noProfileDirty.hasChanges, false);
    assert.equal(noProfileDirty.total, 0);
    assert.equal(noProfileDirty.neverSynced, false);

    // Profile created but never synced -> neverSynced=true and all local files are added
    const prof = upsertProfile(paths, {
      name: 'LocalCloud',
      type: 'folder',
      config: { dirPath: cloudDir, slotName: 'vault' },
    });
    settings = loadSettings(paths);
    const initialDirty = await computeLocalDirty({ paths, settings, profile: prof });
    assert.equal(initialDirty.hasChanges, true);
    assert.equal(initialDirty.neverSynced, true);
    assert.ok(initialDirty.added.includes('core-rules/GEMINI.md'));
    assert.ok(initialDirty.added.includes('soul/memories/pairs/cat__master/journal.md'));
    assert.equal(initialDirty.modified.length, 0);
    assert.equal(initialDirty.deleted.length, 0);

    // Sync -> dirty resets to zero
    const transport = createTransport(getProfileWithCredentials(paths, prof.id), {
      gitWorkspacesDir: paths.gitWorkspacesDir,
    });
    const syncRes = await executeSync({ paths, settings, profile: prof, transport });
    assert.equal(syncRes.status, 'synced');

    const cleanDirty = await computeLocalDirty({
      paths,
      settings: loadSettings(paths),
      profile: getProfileWithCredentials(paths, prof.id),
    });
    assert.equal(cleanDirty.hasChanges, false);
    assert.equal(cleanDirty.total, 0);
    assert.equal(cleanDirty.neverSynced, false);

    // Mutate: add one file, modify one file, delete one file
    fs.writeFileSync(path.join(paths.soulDataDir, 'characters', 'dog.md'), '# Dog Persona\n', 'utf8');
    fs.writeFileSync(path.join(paths.geminiDir, 'GEMINI.md'), '# Global Rules\nUpdated\n', 'utf8');
    fs.unlinkSync(path.join(paths.soulDataDir, 'characters', 'cat.md'));

    const mutatedDirty = await computeLocalDirty({
      paths,
      settings: loadSettings(paths),
      profile: getProfileWithCredentials(paths, prof.id),
    });
    assert.equal(mutatedDirty.hasChanges, true);
    assert.equal(mutatedDirty.neverSynced, false);
    assert.deepEqual(mutatedDirty.added, ['soul/characters/dog.md']);
    assert.deepEqual(mutatedDirty.modified, ['core-rules/GEMINI.md']);
    assert.deepEqual(mutatedDirty.deleted, ['soul/characters/cat.md']);
    assert.equal(mutatedDirty.total, 3);

    // Sync again -> back to zero
    const syncRes2 = await executeSync({
      paths,
      settings: loadSettings(paths),
      profile: getProfileWithCredentials(paths, prof.id),
      transport,
    });
    assert.equal(syncRes2.status, 'synced');

    const afterSecondSync = await computeLocalDirty({
      paths,
      settings: loadSettings(paths),
      profile: getProfileWithCredentials(paths, prof.id),
    });
    assert.equal(afterSecondSync.hasChanges, false);
    assert.equal(afterSecondSync.total, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('auto-sync scheduler: skips bundle profiles, merges folder profiles, prevents re-entrancy & preserves conflicts', async () => {
  const root = makeTempDir('agy-sync-auto-');
  try {
    const cloudDir = path.join(root, 'cloud');
    fs.mkdirSync(cloudDir, { recursive: true });

    const homeA = path.join(root, 'homeA');
    const dataA = path.join(root, 'dataA');
    const pathsA = seedMachine(homeA, {
      dataDir: dataA,
      journal: '- [2026-12-16] (#init) Shared.\n- [2026-12-17] (#a) From A.\n',
    });

    const homeB = path.join(root, 'homeB');
    const dataB = path.join(root, 'dataB');
    const pathsB = seedMachine(homeB, {
      dataDir: dataB,
      journal: '- [2026-12-16] (#init) Shared.\n- [2026-12-18] (#b) From B.\n',
    });

    // Machine A pushes first
    const profA = upsertProfile(pathsA, {
      name: 'CloudA',
      type: 'folder',
      config: { dirPath: cloudDir, slotName: 'slot1' },
    });
    await executeSync({
      paths: pathsA,
      settings: loadSettings(pathsA),
      profile: profA,
      transport: createTransport(getProfileWithCredentials(pathsA, profA.id), { gitWorkspacesDir: pathsA.gitWorkspacesDir }),
    });

    // 1) Bundle profile safely skipped by auto-sync
    const bundleHome = path.join(root, 'homeBundle');
    const bundleData = path.join(root, 'dataBundle');
    const bundlePaths = seedMachine(bundleHome, { dataDir: bundleData });
    atomicWriteJson(bundlePaths.profilesFile, {
      schemaVersion: 1,
      profiles: [{ id: 'prof_bundle_1', name: 'Portable', type: 'bundle', config: {} }],
    });
    updateSettings(bundlePaths, { activeProfileId: 'prof_bundle_1', autoSyncEnabled: true, syncOnOpen: true });

    const bundleCtrl = createSyncController({ homeDir: bundleHome, dataDir: bundleData });
    try {
      const skippedTimer = await bundleCtrl.runAutoSyncOnce('timer');
      assert.equal(skippedTimer.triggered, false);
      assert.equal(skippedTimer.skippedReason, 'bundle-unsupported');
      assert.equal(skippedTimer.autoSync.lastAutoStatus, 'skipped');

      const skippedOpen = await bundleCtrl.dispatchPost('/api/sync/auto-trigger', { reason: 'open' });
      assert.equal(skippedOpen.status, 200);
      assert.equal(skippedOpen.json.triggered, false);
      assert.equal(skippedOpen.json.skippedReason, 'bundle-unsupported');
    } finally {
      bundleCtrl.dispose();
    }

    // 2) Machine B uses folder profile with syncOnOpen + autoSyncEnabled
    upsertProfile(pathsB, {
      name: 'CloudB',
      type: 'folder',
      config: { dirPath: cloudDir, slotName: 'slot1' },
    });
    updateSettings(pathsB, { syncOnOpen: true, autoSyncEnabled: true, autoSyncIntervalMinutes: 10 });

    const devB = createDevServer({ homeDir: homeB, dataDir: dataB, token: 'tok-auto' });
    try {
      const { url } = await devB.listen(0, '127.0.0.1');
      const headers = { 'Content-Type': 'application/json', 'x-sidecar-token': 'tok-auto' };

      // Bootstrap reports localDirty and autoSync config
      const bootRes = await fetch(`${url}/api/bootstrap`, { method: 'POST', headers, body: '{}' });
      const boot = await bootRes.json();
      assert.equal(boot.ok, true);
      assert.equal(boot.localDirty.hasChanges, true);
      assert.equal(boot.autoSync.enabled, true);
      assert.equal(boot.autoSync.syncOnOpen, true);
      assert.equal(boot.autoSync.intervalMinutes, 10);
      assert.ok(boot.autoSync.nextAutoSyncAt);

      // Re-entrancy mutex test: fire two concurrent auto-triggers in the same tick
      const [d1, d2] = await Promise.all([
        devB.controller.dispatchPost('/api/sync/auto-trigger', { reason: 'open' }),
        devB.controller.dispatchPost('/api/sync/auto-trigger', { reason: 'open' }),
      ]);
      const r1 = d1.json;
      const r2 = d2.json;
      const triggeredCount = [r1, r2].filter((x) => x.triggered).length;
      const busyCount = [r1, r2].filter((x) => x.skippedReason === 'sync-in-flight').length;
      assert.equal(triggeredCount, 1);
      assert.equal(busyCount, 1);

      const mergedJournalB = fs.readFileSync(
        path.join(pathsB.soulDataDir, 'memories', 'pairs', 'cat__master', 'journal.md'),
        'utf8',
      );
      assert.ok(mergedJournalB.includes('From A'));
      assert.ok(mergedJournalB.includes('From B'));

      // Local-status endpoint confirms dirty is now 0
      const statusRes = await fetch(`${url}/api/sync/local-status`, { method: 'POST', headers, body: '{}' });
      const statusBody = await statusRes.json();
      assert.equal(statusBody.ok, true);
      assert.equal(statusBody.localDirty.hasChanges, false);
      assert.equal(statusBody.autoSync.lastAutoStatus, 'synced');

      // 3) Conflict preservation: diverge GEMINI.md on both A and B
      fs.writeFileSync(path.join(pathsA.geminiDir, 'GEMINI.md'), '# Global Rules\nSide A\n', 'utf8');
      await executeSync({
        paths: pathsA,
        settings: loadSettings(pathsA),
        profile: profA,
        transport: createTransport(getProfileWithCredentials(pathsA, profA.id), { gitWorkspacesDir: pathsA.gitWorkspacesDir }),
      });
      fs.writeFileSync(path.join(pathsB.geminiDir, 'GEMINI.md'), '# Global Rules\nSide B\n', 'utf8');

      const conflictOutcome = await devB.controller.runAutoSyncOnce('timer');
      assert.equal(conflictOutcome.triggered, true);
      assert.equal(conflictOutcome.result.status, 'conflicts');
      assert.equal(conflictOutcome.autoSync.lastAutoStatus, 'conflicts');
      // Must NEVER overwrite local GEMINI.md on conflict
      assert.ok(fs.readFileSync(path.join(pathsB.geminiDir, 'GEMINI.md'), 'utf8').includes('Side B'));

      // Subsequent open auto-trigger skips safely while pending conflicts remain
      const blockedOpen = await fetch(`${url}/api/sync/auto-trigger`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ reason: 'open' }),
      }).then((r) => r.json());
      assert.equal(blockedOpen.triggered, false);
      assert.equal(blockedOpen.skippedReason, 'pending-conflicts');
    } finally {
      await devB.close();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});


test('executeSync: prunes ghost ledger entries absent from both local and remote so dirty reminder clears', async () => {
  const root = makeTempDir('agy-sync-ghost-');
  try {
    const cloudDir = path.join(root, 'Cloud');
    fs.mkdirSync(cloudDir, { recursive: true });

    const paths = seedMachine(path.join(root, 'Home'));
    const settings = loadSettings(paths);
    const prof = upsertProfile(paths, { name: 'Cloud', type: 'folder', config: { dirPath: cloudDir, slotName: 'slot' } });
    const transport = createTransport(getProfileWithCredentials(paths, prof.id), { gitWorkspacesDir: paths.gitWorkspacesDir });

    await executeSync({ paths, settings, profile: prof, transport });

    // Inject a ghost entry into local ledger that exists on neither local nor remote
    const stateFile = path.join(paths.stateDir, `${prof.id}.json`);
    const ledger = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    ledger.files['conversations/ghost-1111-2222.handoff.json'] = {
      hash: 'deadbeef',
      size: 123,
      syncedAt: '2026-12-19T00:00:00.000Z',
    };
    fs.writeFileSync(stateFile, JSON.stringify(ledger, null, 2), 'utf8');

    const before = await computeLocalDirty({ paths, settings, profile: prof });
    assert.equal(before.hasChanges, true);
    assert.equal(before.deleted.length, 1);

    await executeSync({ paths, settings, profile: prof, transport });

    const after = await computeLocalDirty({ paths, settings, profile: prof });
    assert.equal(after.hasChanges, false);
    assert.equal(after.total, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
