import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { resolveAgyPaths, normalizeRelPath, resolveInside } from '../src/core/paths.mjs';
import { normalizeHomePathsInText, expandHomePathsInText, normalizeHomePathsInJson, expandHomePathsInJson, HOME_PLACEHOLDER } from '../src/core/path-normalizer.mjs';
import { checkPathBlocked, sanitizeJsonSecrets, sanitizeTextSecrets, REDACTED_MARKER } from '../src/core/secret-guard.mjs';
import { createRollbackSnapshot, listRollbackSnapshots, restoreRollbackSnapshot, clearAllRollbackSnapshots } from '../src/core/rollback.mjs';
import { createZipBuffer, parseZipBuffer } from '../src/core/zip-codec.mjs';
import { loadSettings, upsertProfile, listPublicProfiles, getProfileWithCredentials, deleteProfile } from '../src/core/profile-store.mjs';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('paths: rejects traversal and resolves safely inside root', () => {
  assert.equal(normalizeRelPath('soul\\memories\\journal.md'), 'soul/memories/journal.md');
  assert.throws(() => normalizeRelPath('../secret.txt'));
  assert.throws(() => normalizeRelPath('soul/../../etc/passwd'));
  assert.throws(() => normalizeRelPath('C:/Windows/System32'));

  const root = makeTempDir('agy-sync-paths-');
  try {
    const inside = resolveInside(root, 'a/b/c.json');
    assert.equal(inside, path.resolve(root, 'a', 'b', 'c.json'));
    assert.throws(() => resolveInside(root, '../escape.json'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('path-normalizer: round-trips Windows/POSIX/legacy home directories cleanly', () => {
  const winHome = 'C:\\Users\\28768';
  const legacy = ['C:\\Users\\CUrrENT'];
  const raw = JSON.stringify({
    skills: 'C:/Users/28768/.gemini/config/skills',
    captures: 'C:\\Users\\CUrrENT\\.gemini\\antigravity\\plugin_data\\agy-screen-companion\\captures',
    foreign: '/Users/alice/.gemini/config/agy-soul',
  });

  const normalized = normalizeHomePathsInText(raw, { homeDir: winHome, legacyHomeAliases: legacy });
  assert.ok(!normalized.includes('28768'));
  assert.ok(!normalized.includes('CUrrENT'));
  assert.ok(!normalized.includes('alice'));
  assert.ok(normalized.includes(HOME_PLACEHOLDER));

  const parsed = JSON.parse(normalized);
  const expanded = expandHomePathsInJson(parsed, { homeDir: 'C:\\Users\\NewPC' });
  assert.equal(expanded.skills, 'C:/Users/NewPC/.gemini/config/skills');
  assert.equal(expanded.foreign, 'C:/Users/NewPC/.gemini/config/agy-soul');

  const jsonNorm = normalizeHomePathsInJson({ p: 'C:/Users/28768/.gemini/config' }, { homeDir: winHome });
  assert.equal(jsonNorm.p, `${HOME_PLACEHOLDER}/.gemini/config`);
  assert.equal(expandHomePathsInText(jsonNorm.p, { homeDir: '/home/dev' }), '/home/dev/.gemini/config');
});

test('secret-guard: blocks sensitive files/dirs and redacts JSON fields & inline keys', () => {
  assert.equal(checkPathBlocked('gemini-empire/secrets.json').blocked, true);
  assert.equal(checkPathBlocked('agy-soul/runtime/abc.json').blocked, true);
  assert.equal(checkPathBlocked('agy-wallpaper-prism/cache/thumb.png').blocked, true);
  assert.equal(checkPathBlocked('foo/node_modules/pkg/index.js').blocked, true);
  assert.equal(checkPathBlocked('foo/.env.local').blocked, true);
  assert.equal(checkPathBlocked('agy-soul/memories/pairs/a__b/journal.md').blocked, false);

  const { data, strippedPaths } = sanitizeJsonSecrets(
    {
      locale: 'zh-CN',
      githubToken: 'ghp_abcdefghijklmnopqrstuvwxyz123456',
      nested: { apiKey: 'sk-1234567890123456789012345', safe: true },
      workspaces: { 'D:/SecretProject': { characterId: 'cat' } },
    },
    { extraBlockedKeys: ['workspaces'] },
  );
  assert.equal(data.githubToken, '');
  assert.equal(data.nested.apiKey, '');
  assert.equal(data.nested.safe, true);
  assert.equal('workspaces' in data, false);
  assert.ok(strippedPaths.includes('githubToken'));
  assert.ok(strippedPaths.includes('nested.apiKey'));
  assert.ok(strippedPaths.includes('workspaces'));

  const textRes = sanitizeTextSecrets(
    'key=sk-1234567890123456789012345678\nurl=https://user:superpass@dav.example.com/dav\nnormal=hello',
  );
  assert.ok(!textRes.text.includes('sk-1234567890'));
  assert.ok(!textRes.text.includes('superpass'));
  assert.ok(textRes.text.includes(REDACTED_MARKER));
  assert.equal(textRes.redactions.length, 2);
});

test('rollback: creates differential snapshot, caps retention, restores & clears', () => {
  const tmp = makeTempDir('agy-sync-rb-');
  try {
    const backupsDir = path.join(tmp, 'backups');
    const workDir = path.join(tmp, 'work');
    fs.mkdirSync(workDir, { recursive: true });
    const f1 = path.join(workDir, 'a.md');
    const f2 = path.join(workDir, 'new.md');
    fs.writeFileSync(f1, 'original-a', 'utf8');

    const s1 = createRollbackSnapshot(
      backupsDir,
      [
        { absPath: f1, logicalPath: 'soul/a.md' },
        { absPath: f2, logicalPath: 'soul/new.md' },
      ],
      { maxSnapshots: 2, reason: 'test-1' },
    );

    // Simulate sync mutation
    fs.writeFileSync(f1, 'mutated-a', 'utf8');
    fs.writeFileSync(f2, 'created-by-sync', 'utf8');

    const restored = restoreRollbackSnapshot(backupsDir, s1.id);
    assert.equal(restored.restoredCount, 1);
    assert.equal(restored.removedCount, 1);
    assert.equal(fs.readFileSync(f1, 'utf8'), 'original-a');
    assert.equal(fs.existsSync(f2), false);

    // Test retention cap (maxSnapshots = 2)
    createRollbackSnapshot(backupsDir, [{ absPath: f1, logicalPath: 'soul/a.md' }], { maxSnapshots: 2 });
    createRollbackSnapshot(backupsDir, [{ absPath: f1, logicalPath: 'soul/a.md' }], { maxSnapshots: 2 });
    assert.equal(listRollbackSnapshots(backupsDir).length, 2);

    const cleared = clearAllRollbackSnapshots(backupsDir);
    assert.equal(cleared, 2);
    assert.equal(listRollbackSnapshots(backupsDir).length, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('zip-codec: round-trips UTF-8 filenames and binary payloads with CRC verification', () => {
  const binary = Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe, 0x42, 0x99]);
  const longText = '灵魂记忆同步测试 - AGY Sync\n'.repeat(200);
  const zip = createZipBuffer([
    { name: 'manifest.json', data: '{"ok":true}' },
    { name: 'payload/soul/记忆日记.md', data: longText },
    { name: 'payload/meme/sample.bin', data: binary },
  ]);

  const parsed = parseZipBuffer(zip);
  assert.equal(parsed.size, 3);
  assert.equal(parsed.get('manifest.json').toString('utf8'), '{"ok":true}');
  assert.equal(parsed.get('payload/soul/记忆日记.md').toString('utf8'), longText);
  assert.deepEqual(parsed.get('payload/meme/sample.bin'), binary);
});

test('profile-store: masks credentials from public view and never collects real hostname/username', () => {
  const tmp = makeTempDir('agy-sync-prof-');
  try {
    const paths = resolveAgyPaths({ homeDir: tmp, dataDir: path.join(tmp, 'data') });
    const settings = loadSettings(paths);
    assert.ok(settings.deviceId.startsWith('dev_'));
    assert.ok(!settings.deviceLabel.includes(os.hostname()));

    const created = upsertProfile(paths, {
      name: 'Nutstore WebDAV',
      type: 'webdav',
      config: { endpoint: 'https://dav.jianguoyun.com/dav', remotePath: '/agy-sync', username: 'u@example.com' },
      credentials: { password: 'super-secret-app-password' },
    });
    assert.equal(created.authStatus.hasPassword, true);
    assert.equal('credentials' in created, false);

    const pub = listPublicProfiles(paths);
    assert.equal(pub.length, 1);
    assert.equal(JSON.stringify(pub).includes('super-secret-app-password'), false);

    const full = getProfileWithCredentials(paths, created.id);
    assert.equal(full.credentials.password, 'super-secret-app-password');

    assert.equal(deleteProfile(paths, created.id), true);
    assert.equal(listPublicProfiles(paths).length, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
