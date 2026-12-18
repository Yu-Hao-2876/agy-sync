import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { createEmptyManifest } from '../src/transports/base.mjs';
import {
  createBundleReadTransport,
  createBundleWriteTransport,
  createFolderTransport,
  createGitTransport,
  createTransport,
  createWebDavTransport,
  detectCloudFolders,
  WEBDAV_PRESETS,
} from '../src/transports/index.mjs';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('folder transport: CRUD, atomic writes, empty dir pruning, and traversal protection', async () => {
  const tmp = makeTempDir('agy-sync-folder-');
  try {
    const missingTransport = createFolderTransport({
      type: 'folder',
      config: { dirPath: path.join(tmp, 'does-not-exist') },
    });
    const missingTest = await missingTransport.testConnection();
    assert.equal(missingTest.ok, false);

    const syncDir = path.join(tmp, 'CloudDrive');
    fs.mkdirSync(syncDir, { recursive: true });

    const transport = createTransport({
      type: 'folder',
      config: { dirPath: syncDir, slotName: 'custom-slot' },
    });
    assert.equal(transport.type, 'folder');

    const initTest = await transport.testConnection();
    assert.equal(initTest.ok, true);
    assert.equal(initTest.hasManifest, false);
    assert.equal(initTest.remoteFileCount, 0);
    assert.equal(await transport.readManifest(), null);

    const binData = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff]);
    await transport.writePayloadFile('soul/characters/gemini.md', Buffer.from('# Gemini\n测试中文', 'utf8'));
    await transport.writePayloadFile('meme/stickers/sample.png', binData);

    const manifest = createEmptyManifest({
      deviceId: 'dev_1122',
      deviceLabel: 'Workstation',
      enabledModules: ['soul', 'meme-collection'],
    });
    manifest.files['soul/characters/gemini.md'] = {
      hash: 'abc123',
      size: 17,
      moduleId: 'soul',
      kind: 'text',
      updatedAt: new Date().toISOString(),
    };
    manifest.files['meme/stickers/sample.png'] = {
      hash: 'def456',
      size: binData.length,
      moduleId: 'meme-collection',
      kind: 'binary',
      updatedAt: new Date().toISOString(),
    };
    await transport.writeManifest(manifest);

    const connectedTest = await transport.testConnection();
    assert.equal(connectedTest.ok, true);
    assert.equal(connectedTest.hasManifest, true);
    assert.equal(connectedTest.remoteFileCount, 2);

    const readBackManifest = await transport.readManifest();
    assert.equal(readBackManifest.updatedByDeviceId, 'dev_1122');
    assert.equal((await transport.readPayloadFile('soul/characters/gemini.md')).toString('utf8'), '# Gemini\n测试中文');
    assert.deepEqual(await transport.readPayloadFile('meme/stickers/sample.png'), binData);
    assert.equal(await transport.readPayloadFile('nonexistent/file.txt'), null);

    // Delete file and verify empty parent dirs are pruned
    await transport.deletePayloadFile('soul/characters/gemini.md');
    assert.equal(await transport.readPayloadFile('soul/characters/gemini.md'), null);
    assert.equal(fs.existsSync(path.join(syncDir, 'custom-slot', 'payload', 'soul')), false);
    assert.equal(fs.existsSync(path.join(syncDir, 'custom-slot', 'payload', 'meme', 'stickers', 'sample.png')), true);

    // Reject traversal
    await assert.rejects(() => transport.writePayloadFile('../outside.txt', Buffer.from('x')));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('detectCloudFolders: detects Windows and macOS/Linux cloud roots with deduplication', () => {
  const winHome = makeTempDir('agy-sync-cloud-win-');
  const posixHome = makeTempDir('agy-sync-cloud-posix-');
  try {
    const oneDriveDir = path.join(winHome, 'OneDrive');
    const nutstoreDir = path.join(winHome, '坚果云');
    const baiduDir = path.join(winHome, 'BaiduSyncdisk');
    const commercialDir = path.join(winHome, 'OneDrive - Corp');
    fs.mkdirSync(oneDriveDir, { recursive: true });
    fs.mkdirSync(nutstoreDir, { recursive: true });
    fs.mkdirSync(baiduDir, { recursive: true });
    fs.mkdirSync(commercialDir, { recursive: true });

    const winDetected = detectCloudFolders({
      platform: 'win32',
      homeDir: winHome,
      env: {
        OneDrive: oneDriveDir, // Overlaps with ~/OneDrive -> must deduplicate
        OneDriveCommercial: commercialDir,
      },
    });
    const winPaths = winDetected.map((d) => d.path);
    assert.equal(winPaths.filter((p) => p.toLowerCase() === path.resolve(oneDriveDir).toLowerCase()).length, 1);
    assert.ok(winPaths.includes(path.resolve(commercialDir)));
    assert.ok(winPaths.includes(path.resolve(nutstoreDir)));
    assert.ok(winPaths.includes(path.resolve(baiduDir)));
    assert.equal(winDetected.some((d) => d.path.endsWith('Dropbox')), false);

    // macOS / Linux CloudStorage detection
    const cloudStorage = path.join(posixHome, 'Library', 'CloudStorage');
    const icloud = path.join(cloudStorage, 'iCloudDrive');
    const gdrive = path.join(cloudStorage, 'GoogleDrive-user');
    const dropbox = path.join(posixHome, 'Dropbox');
    fs.mkdirSync(icloud, { recursive: true });
    fs.mkdirSync(gdrive, { recursive: true });
    fs.mkdirSync(dropbox, { recursive: true });

    const posixDetected = detectCloudFolders({
      platform: 'darwin',
      homeDir: posixHome,
      env: {},
    });
    const posixPaths = posixDetected.map((d) => d.path);
    assert.ok(posixPaths.includes(path.resolve(icloud)));
    assert.ok(posixPaths.includes(path.resolve(gdrive)));
    assert.ok(posixPaths.includes(path.resolve(dropbox)));
  } finally {
    fs.rmSync(winHome, { recursive: true, force: true });
    fs.rmSync(posixHome, { recursive: true, force: true });
  }
});

function createMockWebDavServer({ expectedUser, expectedPass }) {
  const dirs = new Set(['/', '/dav']);
  /** @type {Map<string, Buffer>} */
  const files = new Map();

  function normalizeDavPath(rawUrlPath) {
    const pathname = decodeURIComponent(rawUrlPath.split('?')[0]);
    const clean = pathname.replace(/\/+$/, '') || '/';
    return clean;
  }

  function parentOf(davPath) {
    if (davPath === '/') return '/';
    const idx = davPath.lastIndexOf('/');
    return idx <= 0 ? '/' : davPath.slice(0, idx);
  }

  const server = http.createServer(async (req, res) => {
    const expectedAuth = `Basic ${Buffer.from(`${expectedUser}:${expectedPass}`, 'utf8').toString('base64')}`;
    if (req.headers.authorization !== expectedAuth) {
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="MockDAV"' });
      res.end('Unauthorized');
      return;
    }

    const davPath = normalizeDavPath(req.url || '/');
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);

    if (davPath.includes('__locked__')) {
      res.writeHead(423);
      res.end('Locked');
      return;
    }
    if (davPath.includes('__quota__')) {
      res.writeHead(507);
      res.end('Insufficient Storage');
      return;
    }

    switch (req.method) {
      case 'PROPFIND': {
        if (dirs.has(davPath) || files.has(davPath)) {
          res.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8' });
          res.end('<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:"/>');
        } else {
          res.writeHead(404);
          res.end('Not Found');
        }
        return;
      }
      case 'MKCOL': {
        if (dirs.has(davPath)) {
          res.writeHead(405);
          res.end('Already exists');
          return;
        }
        if (!dirs.has(parentOf(davPath))) {
          res.writeHead(409);
          res.end('Parent missing');
          return;
        }
        dirs.add(davPath);
        res.writeHead(201);
        res.end('Created');
        return;
      }
      case 'PUT': {
        if (!dirs.has(parentOf(davPath))) {
          res.writeHead(409);
          res.end('Parent directory missing');
          return;
        }
        const existed = files.has(davPath);
        files.set(davPath, body);
        res.writeHead(existed ? 204 : 201);
        res.end();
        return;
      }
      case 'GET': {
        if (!files.has(davPath)) {
          res.writeHead(404);
          res.end('Not Found');
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        res.end(files.get(davPath));
        return;
      }
      case 'DELETE': {
        if (!files.has(davPath) && !dirs.has(davPath)) {
          res.writeHead(404);
          res.end('Not Found');
          return;
        }
        files.delete(davPath);
        dirs.delete(davPath);
        res.writeHead(204);
        res.end();
        return;
      }
      default: {
        res.writeHead(405);
        res.end('Method Not Allowed');
      }
    }
  });

  return { server, dirs, files };
}

test('webdav transport: presets, Basic Auth 401 redaction, MKCOL nested dirs, PUT/GET/DELETE', async () => {
  const presetIds = WEBDAV_PRESETS.map((p) => p.id);
  for (const required of ['nutstore', 'alist', 'nextcloud', 'nas', 'custom']) {
    assert.ok(presetIds.includes(required));
  }

  const secretPass = 'app-pass-s3cr3t-!@#';
  const mock = createMockWebDavServer({ expectedUser: 'sync@example.com', expectedPass: secretPass });
  await new Promise((resolve) => mock.server.listen(0, '127.0.0.1', resolve));

  try {
    const addr = mock.server.address();
    const endpoint = `http://127.0.0.1:${addr.port}/dav`;

    // 1. Auth rejection (401) and zero credential leakage
    const badTransport = createWebDavTransport({
      type: 'webdav',
      config: { endpoint, remotePath: '/agy-sync', username: 'sync@example.com' },
      credentials: { password: 'wrong-password-leak-check' },
    });
    const badConn = await badTransport.testConnection();
    assert.equal(badConn.ok, false);
    assert.ok(badConn.message.includes('401'));
    assert.equal(badConn.message.includes('wrong-password-leak-check'), false);
    assert.equal(badConn.message.includes('Basic '), false);

    // 2. Valid connection (even before remotePath folder is created)
    const dav = createTransport({
      type: 'webdav',
      config: { endpoint, remotePath: '/agy-sync', username: 'sync@example.com' },
      credentials: { password: secretPass },
    });
    assert.equal(dav.type, 'webdav');

    const firstConn = await dav.testConnection();
    assert.equal(firstConn.ok, true);
    assert.equal(firstConn.hasManifest, false);

    // 3. Upload nested Chinese UTF-8 & binary files (triggers recursive MKCOL)
    const bin = Buffer.from([0x00, 0x11, 0xfe, 0xff, 0x42]);
    await dav.writePayloadFile('soul/memories/双子日记.md', Buffer.from('记忆内容', 'utf8'));
    await dav.writePayloadFile('meme/icon.bin', bin);

    assert.equal(mock.dirs.has('/dav/agy-sync/payload/soul/memories'), true);

    const manifest = createEmptyManifest({
      deviceId: 'dev_dav',
      deviceLabel: 'WebDAV-Client',
      enabledModules: ['soul', 'meme-collection'],
    });
    manifest.files['soul/memories/双子日记.md'] = {
      hash: 'h1',
      size: 12,
      moduleId: 'soul',
      kind: 'text',
      updatedAt: new Date().toISOString(),
    };
    manifest.files['meme/icon.bin'] = {
      hash: 'h2',
      size: bin.length,
      moduleId: 'meme-collection',
      kind: 'binary',
      updatedAt: new Date().toISOString(),
    };
    await dav.writeManifest(manifest);

    const secondConn = await dav.testConnection();
    assert.equal(secondConn.ok, true);
    assert.equal(secondConn.hasManifest, true);
    assert.equal(secondConn.remoteFileCount, 2);

    const gotManifest = await dav.readManifest();
    assert.equal(gotManifest.updatedByDeviceId, 'dev_dav');
    assert.equal((await dav.readPayloadFile('soul/memories/双子日记.md')).toString('utf8'), '记忆内容');
    assert.deepEqual(await dav.readPayloadFile('meme/icon.bin'), bin);

    // 4. Delete payload
    await dav.deletePayloadFile('meme/icon.bin');
    assert.equal(await dav.readPayloadFile('meme/icon.bin'), null);

    // 5. Status 423 / 507 readable error messages without leaking password
    await assert.rejects(
      () => dav.writePayloadFile('__locked__/file.txt', Buffer.from('x')),
      (err) => err.message.includes('423') && !err.message.includes(secretPass),
    );
    await assert.rejects(
      () => dav.writePayloadFile('__quota__/file.txt', Buffer.from('x')),
      (err) => err.message.includes('507') && !err.message.includes(secretPass),
    );
  } finally {
    await new Promise((resolve) => mock.server.close(resolve));
  }
});

test('git transport: two-device bare repo sync, empty repo init, no token in .git/config, askpass cleanup', async () => {
  const tmp = makeTempDir('agy-sync-git-');
  const token = 'ghp_TestSecretToken_9876543210';

  try {
    const bareRepo = path.join(tmp, 'remote.git');
    fs.mkdirSync(bareRepo, { recursive: true });
    execFileSync('git', ['init', '--bare', bareRepo], { stdio: 'pipe' });

    const dev1Workspaces = path.join(tmp, 'dev1-ws');
    const dev2Workspaces = path.join(tmp, 'dev2-ws');

    const baseProfile = {
      id: 'prof_git_test',
      type: 'git',
      config: {
        repoUrl: bareRepo,
        branch: 'sync-main',
        subdir: 'agy-vault',
        username: 'sync-bot',
        authMode: 'token',
      },
      credentials: { token },
    };

    const dev1 = createTransport(baseProfile, { gitWorkspacesDir: dev1Workspaces });
    const dev2 = createGitTransport(baseProfile, { gitWorkspacesDir: dev2Workspaces });

    // 1. Test connection on empty bare repo
    const connEmpty = await dev1.testConnection();
    assert.equal(connEmpty.ok, true);

    // 2. Device 1 prepares empty repo, writes files + manifest, finalizes
    await dev1.prepare();
    await dev1.writePayloadFile('soul/gemini.md', Buffer.from('Device 1 initial content', 'utf8'));
    await dev1.writePayloadFile('core/rules.json', Buffer.from('{"strict":true}\n', 'utf8'));

    const m1 = createEmptyManifest({
      deviceId: 'dev_001',
      deviceLabel: 'Desktop',
      enabledModules: ['soul', 'core-rules'],
    });
    m1.files['soul/gemini.md'] = {
      hash: 'h1',
      size: 24,
      moduleId: 'soul',
      kind: 'text',
      updatedAt: new Date().toISOString(),
    };
    m1.files['core/rules.json'] = {
      hash: 'h2',
      size: 16,
      moduleId: 'core-rules',
      kind: 'json',
      updatedAt: new Date().toISOString(),
    };
    await dev1.writeManifest(m1);
    await dev1.finalize('device 1 initial sync');

    // No-op finalize should succeed quietly when tree is clean
    await dev1.finalize('should not commit');

    // Verify anonymous commit author & no token in .git/config
    const dev1Tree = path.join(dev1Workspaces, 'prof_git_test');
    const author = execFileSync('git', ['log', '-1', '--format=%an|%ae'], {
      cwd: dev1Tree,
      encoding: 'utf8',
    }).trim();
    assert.equal(author, 'AGY Sync|agy-sync@local');

    const dev1GitConfig = fs.readFileSync(path.join(dev1Tree, '.git', 'config'), 'utf8');
    assert.equal(dev1GitConfig.includes(token), false);

    // 3. Device 2 connects, pulls, reads, modifies & deletes, pushes
    const connPopulated = await dev2.testConnection();
    assert.equal(connPopulated.ok, true);
    assert.ok(connPopulated.message.includes('sync-main'));

    await dev2.prepare();
    const dev2Manifest = await dev2.readManifest();
    assert.equal(dev2Manifest.updatedByDeviceId, 'dev_001');
    assert.equal((await dev2.readPayloadFile('soul/gemini.md')).toString('utf8'), 'Device 1 initial content');

    await dev2.writePayloadFile('soul/gemini.md', Buffer.from('Device 2 updated content', 'utf8'));
    await dev2.deletePayloadFile('core/rules.json');

    const m2 = createEmptyManifest({
      deviceId: 'dev_002',
      deviceLabel: 'Laptop',
      enabledModules: ['soul'],
    });
    m2.files['soul/gemini.md'] = {
      hash: 'h3',
      size: 24,
      moduleId: 'soul',
      kind: 'text',
      updatedAt: new Date().toISOString(),
    };
    await dev2.writeManifest(m2);
    await dev2.finalize('device 2 update');

    const dev2GitConfig = fs.readFileSync(path.join(dev2Workspaces, 'prof_git_test', '.git', 'config'), 'utf8');
    assert.equal(dev2GitConfig.includes(token), false);

    // 4. Device 1 pulls Device 2's changes
    await dev1.prepare();
    const refreshedManifest = await dev1.readManifest();
    assert.equal(refreshedManifest.updatedByDeviceId, 'dev_002');
    assert.equal((await dev1.readPayloadFile('soul/gemini.md')).toString('utf8'), 'Device 2 updated content');
    assert.equal(await dev1.readPayloadFile('core/rules.json'), null);

    // 5. Verify embedded HTTPS password URL is sanitized & never leaked
    const dirtyUrlTransport = createGitTransport(
      {
        id: 'prof_dirty',
        type: 'git',
        config: { repoUrl: 'https://user:superSecretUrlPass@127.0.0.1:1/nonexistent.git', branch: 'main' },
        credentials: { token },
      },
      { gitWorkspacesDir: path.join(tmp, 'dirty-ws') },
    );
    const dirtyConn = await dirtyUrlTransport.testConnection();
    assert.equal(dirtyConn.ok, false);
    assert.equal(dirtyConn.message.includes('superSecretUrlPass'), false);
    assert.equal(dirtyConn.message.includes(token), false);

    // 6. Verify no leftover askpass temp files for current PID
    const leftovers = fs
      .readdirSync(os.tmpdir())
      .filter((name) => name.startsWith(`agy-sync-askpass-${process.pid}-`));
    assert.equal(leftovers.length, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('git transport: GIT_ASKPASS injects credentials over HTTP without leaking or leaving temp scripts', async () => {
  const tokenWithSpecials = 'tok_A&B|C^D%E$123';
  const expectedAuth = `Basic ${Buffer.from(`sync-bot:${tokenWithSpecials}`, 'utf8').toString('base64')}`;
  let authAttempts = 0;

  const server = http.createServer((req, res) => {
    if (req.headers.authorization !== expectedAuth) {
      authAttempts += 1;
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="GitMock"' });
      res.end('Unauthorized');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/x-git-upload-pack-advertisement' });
    res.end('001e# service=git-upload-pack\n00000000');
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const tmp = makeTempDir('agy-sync-git-http-');
  try {
    const port = server.address().port;
    const git = createGitTransport(
      {
        id: 'prof_http_askpass',
        type: 'git',
        config: {
          repoUrl: `http://127.0.0.1:${port}/repo.git`,
          branch: 'main',
          username: 'sync-bot',
          authMode: 'token',
        },
        credentials: { token: tokenWithSpecials },
      },
      { gitWorkspacesDir: tmp },
    );

    const res = await git.testConnection();
    assert.equal(res.ok, true, res.message);
    assert.ok(authAttempts >= 1);

    const leftovers = fs
      .readdirSync(os.tmpdir())
      .filter((name) => name.startsWith(`agy-sync-askpass-${process.pid}-`));
    assert.equal(leftovers.length, 0);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('bundle transport: exports .agysync.zip and reads back UTF-8 and binary payloads identically', async () => {
  const writer = createBundleWriteTransport();
  assert.equal(writer.type, 'bundle');

  const chineseText = '星象猫娘灵魂档案 - 同步测试\n'.repeat(50);
  const binaryData = Buffer.from([0x00, 0x01, 0x7f, 0x80, 0xfe, 0xff, 0x55]);

  await writer.writePayloadFile('soul/记忆/测试日记.md', Buffer.from(chineseText, 'utf8'));
  await writer.writePayloadFile('meme/stickers/raw.bin', binaryData);
  await writer.writePayloadFile('temp/remove-me.txt', Buffer.from('transient', 'utf8'));
  await writer.deletePayloadFile('temp/remove-me.txt');

  const manifest = createEmptyManifest({
    deviceId: 'dev_bundle',
    deviceLabel: 'ArchiveExport',
    enabledModules: ['soul', 'meme-collection'],
  });
  manifest.files['soul/记忆/测试日记.md'] = {
    hash: 'h_zh',
    size: Buffer.byteLength(chineseText, 'utf8'),
    moduleId: 'soul',
    kind: 'text',
    updatedAt: new Date().toISOString(),
  };
  manifest.files['meme/stickers/raw.bin'] = {
    hash: 'h_bin',
    size: binaryData.length,
    moduleId: 'meme-collection',
    kind: 'binary',
    updatedAt: new Date().toISOString(),
  };
  await writer.writeManifest(manifest);

  const zipBuffer = writer.toZipBuffer();
  assert.ok(Buffer.isBuffer(zipBuffer) && zipBuffer.length > 0);

  const reader = createTransport({ type: 'bundle' }, { zipBuffer });
  const directReader = createBundleReadTransport(zipBuffer);

  const conn = await reader.testConnection();
  assert.equal(conn.ok, true);
  assert.equal(conn.hasManifest, true);
  assert.equal(conn.remoteFileCount, 2);

  const readManifest = await reader.readManifest();
  assert.deepEqual(readManifest, manifest);
  assert.equal((await reader.readPayloadFile('soul/记忆/测试日记.md')).toString('utf8'), chineseText);
  assert.deepEqual(await directReader.readPayloadFile('meme/stickers/raw.bin'), binaryData);
  assert.equal(await reader.readPayloadFile('temp/remove-me.txt'), null);

  await assert.rejects(() => reader.writePayloadFile('a.txt', Buffer.from('x')), /read-only/i);
  await assert.rejects(() => reader.deletePayloadFile('a.txt'), /read-only/i);
  await assert.rejects(() => reader.writeManifest(manifest), /read-only/i);
});
