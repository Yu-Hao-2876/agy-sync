import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { resolveAgyPaths } from '../src/core/paths.mjs';
import { HOME_PLACEHOLDER } from '../src/core/path-normalizer.mjs';
import { REDACTED_MARKER } from '../src/core/secret-guard.mjs';
import {
  ALL_MODULES,
  comparePluginRoster,
  getEnabledModules,
  getModuleById,
  listModuleDescriptors,
} from '../src/modules/registry.mjs';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeText(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

function writeJson(filePath, data) {
  writeText(filePath, `${JSON.stringify(data, null, 2)}\n`);
}

function makeSandbox(prefix = 'agy-sync-mod-') {
  const root = makeTempDir(prefix);
  const homeDir = path.join(root, 'home');
  const dataDir = path.join(root, 'sync-data');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  const paths = resolveAgyPaths({ homeDir, dataDir });
  const settings = {
    schemaVersion: 1,
    deviceId: 'dev_test01',
    deviceLabel: 'Device-TEST',
    enabledModules: ALL_MODULES.filter((m) => m.defaultEnabled).map((m) => m.id),
    legacyHomeAliases: [],
    customRules: [],
  };
  return { root, ctx: { paths, settings } };
}

test('registry: registers all 10 modules with valid descriptors and filtering', () => {
  assert.equal(ALL_MODULES.length, 10);
  const ids = ALL_MODULES.map((m) => m.id);
  assert.deepEqual(ids, [
    'soul',
    'core-rules',
    'plugin-configs',
    'meme-collection',
    'plugin-roster',
    'conversations',
    'skills',
    'local-plugins',
    'memewiki-db',
    'custom-rules',
  ]);

  const defaults = getEnabledModules();
  assert.deepEqual(
    defaults.map((m) => m.id),
    ['soul', 'core-rules', 'plugin-configs', 'meme-collection', 'plugin-roster', 'conversations'],
  );

  const subset = getEnabledModules(['skills', 'soul']);
  assert.deepEqual(
    subset.map((m) => m.id),
    ['soul', 'skills'],
  );

  assert.equal(getModuleById('custom-rules')?.category, 'custom');
  assert.equal(getModuleById('nonexistent'), null);

  const descriptors = listModuleDescriptors();
  assert.equal(descriptors.length, 10);
  for (const d of descriptors) {
    assert.equal('collect' in d, false);
    assert.equal(typeof d.id, 'string');
    assert.equal(typeof d.defaultEnabled, 'boolean');
  }
});

test('soul: collects allowed paths, skips runtime/host-env, sanitizes bindings & preserves local workspaces', async () => {
  const { root, ctx } = makeSandbox('agy-sync-soul-');
  try {
    const soulDir = ctx.paths.soulDataDir;
    writeText(path.join(soulDir, 'characters', 'hajimi.md'), '# Hajimi\n');
    writeText(path.join(soulDir, 'users', 'master.md'), '# Master\n');
    writeText(path.join(soulDir, 'pairs', 'hajimi__master.md'), '# Pair\n');
    fs.mkdirSync(path.join(soulDir, 'avatars'), { recursive: true });
    fs.writeFileSync(path.join(soulDir, 'avatars', 'hajimi.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
    writeText(path.join(soulDir, 'memories', 'shared', 'facts.md'), '### Prefs\n- KISS\n');
    writeJson(path.join(soulDir, 'settings.json'), { mode: 'companion', autoConsolidate: true });
    writeJson(path.join(soulDir, 'bindings.json'), {
      version: 1,
      global: { characterId: 'hajimi', userId: 'master' },
      favorites: ['hajimi'],
      workspaces: { 'D:/SecretRepo/ProjectX': { characterId: 'other' } },
      pendingDraft: { text: 'private' },
      conversations: { conv_123: { characterId: 'hajimi' } },
    });
    // Must be skipped
    writeJson(path.join(soulDir, 'runtime', 'state.json'), { pid: 1234 });
    writeJson(path.join(soulDir, 'host-env.json'), { os: 'win32' });
    writeText(path.join(soulDir, 'memories', 'old.bak'), 'backup');

    const soul = getModuleById('soul');
    const res = await soul.collect(ctx);
    const paths = res.files.map((f) => f.logicalPath);

    assert.ok(paths.includes('soul/characters/hajimi.md'));
    assert.ok(paths.includes('soul/users/master.md'));
    assert.ok(paths.includes('soul/pairs/hajimi__master.md'));
    assert.ok(paths.includes('soul/avatars/hajimi.png'));
    assert.ok(paths.includes('soul/memories/shared/facts.md'));
    assert.ok(paths.includes('soul/settings.json'));
    assert.ok(paths.includes('soul/bindings.json'));
    assert.equal(paths.some((p) => p.includes('runtime') || p.includes('host-env') || p.includes('.bak')), false);

    const bindingsEntry = res.files.find((f) => f.logicalPath === 'soul/bindings.json');
    const syncedBindings = JSON.parse(bindingsEntry.content.toString('utf8'));
    assert.deepEqual(Object.keys(syncedBindings).sort(), ['favorites', 'global', 'version']);
    assert.equal('workspaces' in syncedBindings, false);
    assert.equal('pendingDraft' in syncedBindings, false);
    assert.equal('conversations' in syncedBindings, false);

    // Apply incoming remote bindings locally: must preserve local workspaces & conversations
    const remoteBindings = Buffer.from(
      JSON.stringify({
        version: 1,
        global: { characterId: 'hajimi-v2', userId: 'master' },
        favorites: ['hajimi-v2', 'other'],
      }),
      'utf8',
    );
    await soul.applyFile('soul/bindings.json', remoteBindings, ctx);

    const updatedLocal = JSON.parse(fs.readFileSync(path.join(soulDir, 'bindings.json'), 'utf8'));
    assert.deepEqual(updatedLocal.global, { characterId: 'hajimi-v2', userId: 'master' });
    assert.deepEqual(updatedLocal.favorites, ['hajimi-v2', 'other']);
    assert.deepEqual(updatedLocal.workspaces, { 'D:/SecretRepo/ProjectX': { characterId: 'other' } });
    assert.deepEqual(updatedLocal.conversations, { conv_123: { characterId: 'hajimi' } });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('soul mergeFile: merges journal entries (dedup, pin, date sort), shared/core markdown, and settings JSON', async () => {
  const { root, ctx } = makeSandbox('agy-sync-soul-merge-');
  try {
    const soul = getModuleById('soul');

    // 1. Journal merge
    const localJournal = Buffer.from(
      [
        '# First-Person Journal',
        '',
        '- [2026-12-16] (#tag1) 今天一起调通了同步内核！',
        '- [2026-12-18] (#local) 本地新增的周五记录。',
        '',
      ].join('\n'),
      'utf8',
    );
    const remoteJournal = Buffer.from(
      [
        '# First-Person Journal',
        '',
        '- [2026-12-15] (#early) 更早的一条记忆。',
        '- [2026-12-16 📌] (#tag1) 今天一起调通了同步内核',
        '- [2026-12-17] (#remote) 远端周四新增记录。',
        '',
      ].join('\n'),
      'utf8',
    );

    const jRes = await soul.mergeFile({
      logicalPath: 'soul/memories/pairs/hajimi__master/journal.md',
      base: null,
      local: localJournal,
      remote: remoteJournal,
      ctx,
    });
    assert.equal(jRes.status, 'merged');
    assert.equal(jRes.strategy, 'soul-journal-entry-merge');
    const jText = jRes.content.toString('utf8');
    const lines = jText.split('\n').filter((l) => l.startsWith('- ['));
    assert.equal(lines.length, 4);
    assert.ok(lines[0].startsWith('- [2026-12-15]'));
    assert.ok(lines[1].startsWith('- [2026-12-16 📌]'));
    assert.ok(lines[2].startsWith('- [2026-12-17]'));
    assert.ok(lines[3].startsWith('- [2026-12-18]'));

    // 2. Shared / Core markdown section merge
    const localCore = Buffer.from(
      [
        '### Shared User Facts',
        '- KISS first',
        '- Windows PowerShell environment',
        '',
        '### Local Only Section',
        '- Local bullet',
        '',
      ].join('\n'),
      'utf8',
    );
    const remoteCore = Buffer.from(
      [
        '### Shared User Facts',
        '- Windows PowerShell environment',
        '- Strict LaTeX formatting',
        '',
        '### Remote New Section',
        '- Remote bullet',
        '',
      ].join('\n'),
      'utf8',
    );

    const sRes = await soul.mergeFile({
      logicalPath: 'soul/memories/shared/facts.md',
      base: null,
      local: localCore,
      remote: remoteCore,
      ctx,
    });
    assert.equal(sRes.status, 'merged');
    assert.equal(sRes.strategy, 'soul-markdown-section-merge');
    const sText = sRes.content.toString('utf8');
    assert.equal(sText.match(/Windows PowerShell environment/g)?.length, 1);
    assert.ok(sText.includes('- Strict LaTeX formatting'));
    assert.ok(sText.includes('### Local Only Section'));
    assert.ok(sText.includes('### Remote New Section'));

    // Also pairs/*/core.md
    const cRes = await soul.mergeFile({
      logicalPath: 'soul/memories/pairs/a__b/core.md',
      base: null,
      local: localCore,
      remote: remoteCore,
      ctx,
    });
    assert.equal(cRes.status, 'merged');
    assert.equal(cRes.strategy, 'soul-markdown-section-merge');

    // 3. JSON three-way merge on soul/settings.json
    const baseJson = Buffer.from(JSON.stringify({ a: 1, b: 2, nested: { x: 1, y: 2 } }), 'utf8');
    const localJson = Buffer.from(JSON.stringify({ a: 10, b: 2, nested: { x: 1, y: 2 } }), 'utf8');
    const remoteJson = Buffer.from(JSON.stringify({ a: 1, b: 20, nested: { x: 1, y: 3 } }), 'utf8');
    const mOk = await soul.mergeFile({
      logicalPath: 'soul/settings.json',
      base: baseJson,
      local: localJson,
      remote: remoteJson,
      ctx,
    });
    assert.equal(mOk.status, 'merged');
    assert.deepEqual(JSON.parse(mOk.content.toString('utf8')), { a: 10, b: 20, nested: { x: 1, y: 3 } });

    const conflictRemote = Buffer.from(JSON.stringify({ a: 99, b: 2 }), 'utf8');
    const mConflict = await soul.mergeFile({
      logicalPath: 'soul/settings.json',
      base: baseJson,
      local: localJson,
      remote: conflictRemote,
      ctx,
    });
    assert.equal(mConflict.status, 'conflict');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('soul mergeFile: merges native <!-- soul-entry --> journal with id/fingerprint dedup, zero loss & exact serialization', async () => {
  const { root, ctx } = makeSandbox('agy-sync-soul-native-journal-');
  try {
    const soul = getModuleById('soul');

    const localJournal = Buffer.from(
      [
        '<!-- soul-entry id="m_20261218_1000_aaaa" date="2026-12-18" pinned="false" tags="agy-sync,共创" conv="conv_a" -->',
        '第一段：主人在修同步内核。',
        '',
        '第二段：跑通了跨机记忆合并。',
        '',
        '<!-- soul-entry id="m_20261217_0900_bbbb" date="2026-12-17" pinned="false" tags="实验" conv="" -->',
        '严守单变量对照原则，抓出热像图闭环。',
        '',
        '<!-- soul-entry id="m_20261216_2100_cccc" date="2026-12-16" pinned="false" tags="入住" conv="conv_c" -->',
        '正式住进主人的本地硬盘啦！',
        '',
      ].join('\n'),
      'utf8',
    );

    const remoteJournal = Buffer.from(
      [
        '<!-- soul-entry id="m_20261218_1530_dddd" date="2026-12-18" pinned="true" tags="毕设,仿星器" conv="conv_d" -->',
        '远端设备新增：切入小型核聚变仿星器装置课题。',
        '',
        '<!-- soul-entry id="m_20261217_0900_bbbb" date="2026-12-17" pinned="true" tags="实验,3D打印" conv="conv_b" -->',
        '严守单变量对照原则，抓出热像图闭环；还做了 0.95g PLA 小手办。',
        '',
        '<!-- soul-entry id="m_20261218_2200_eeee" date="2026-12-16" pinned="true" tags="约定" conv="" -->',
        '正式住进主人的  本地硬盘啦！',
        '',
      ].join('\n'),
      'utf8',
    );

    const res = await soul.mergeFile({
      logicalPath: 'soul/memories/pairs/gemini-hajimi__master/journal.md',
      base: null,
      local: localJournal,
      remote: remoteJournal,
      ctx,
    });
    assert.equal(res.status, 'merged');
    assert.equal(res.strategy, 'soul-journal-entry-merge');

    const text = res.content.toString('utf8');
    assert.ok(text.endsWith('\n'));
    assert.equal(text.endsWith('\n\n'), false);

    // Parse headers to verify exact order, zero loss, and dedup
    const headerRe = /^<!-- soul-entry id="([^"]+)" date="([^"]*)" pinned="(true|false)" tags="([^"]*)" conv="([^"]*)" -->$/gm;
    const headers = [...text.matchAll(headerRe)].map((m) => ({
      id: m[1],
      date: m[2],
      pinned: m[3],
      tags: m[4],
      conv: m[5],
    }));

    // 4 unique entries:
    // 1. 2026-12-18 remote (1530)
    // 2. 2026-12-18 local (1000)
    // 3. 2026-12-17 merged by same id
    // 4. 2026-12-16 deduped by normalized content fingerprint (keep earlier canonical id m_20261216_2100_cccc)
    assert.equal(headers.length, 4);
    assert.equal(headers[0].id, 'm_20261218_1530_dddd');
    assert.equal(headers[1].id, 'm_20261218_1000_aaaa');
    assert.equal(headers[2].id, 'm_20261217_0900_bbbb');
    assert.equal(headers[2].pinned, 'true');
    assert.equal(headers[2].tags, '实验,3D打印');
    assert.equal(headers[2].conv, 'conv_b');
    assert.ok(text.includes('严守单变量对照原则，抓出热像图闭环；还做了 0.95g PLA 小手办。'));
    assert.equal(headers[3].id, 'm_20261216_2100_cccc');
    assert.equal(headers[3].pinned, 'true');
    assert.equal(headers[3].tags, '入住,约定');
    assert.equal(headers[3].conv, 'conv_c');

    // Multi-paragraph body preserved intact
    assert.ok(text.includes('第一段：主人在修同步内核。\n\n第二段：跑通了跨机记忆合并。'));

    // Empty or unrecognized other side must never drop existing entries
    const emptyRes = await soul.mergeFile({
      logicalPath: 'soul/memories/pairs/gemini-hajimi__master/journal.md',
      base: null,
      local: Buffer.from('# Unrecognized Header\n\nSome random notes without entries\n', 'utf8'),
      remote: localJournal,
      ctx,
    });
    const emptyHeaders = [...emptyRes.content.toString('utf8').matchAll(headerRe)];
    assert.equal(emptyHeaders.length, 3);

    // Mixed native + legacy format does not lose legacy entries
    const legacySide = Buffer.from('- [2026-12-15 📌] (#early) 早期列表格式日记。\n', 'utf8');
    const mixedRes = await soul.mergeFile({
      logicalPath: 'soul/memories/pairs/gemini-hajimi__master/journal.md',
      base: null,
      local: localJournal,
      remote: legacySide,
      ctx,
    });
    const mixedText = mixedRes.content.toString('utf8');
    assert.equal([...mixedText.matchAll(headerRe)].length, 4);
    assert.ok(mixedText.includes('早期列表格式日记。'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('soul mergeFile: merges shared/*.md and core.md with clause-level dedup and approximate category rail-merging', async () => {
  const { root, ctx } = makeSandbox('agy-sync-soul-semantic-md-');
  try {
    const soul = getModuleById('soul');

    const localShared = Buffer.from(
      [
        '### Shared User Facts',
        '- 性格与处事：务实清醒；信奉 KISS 原则；对实验变量极度严谨。',
        '- 实操默契：长 PDF 仅单页看改动页；做减法留旧底稿；解谜严禁剧透。',
        '- 独立普通项（无冒号）',
        '',
      ].join('\n'),
      'utf8',
    );
    const remoteShared = Buffer.from(
      [
        '### Shared User Facts',
        '- 性格与处事：务实清醒，有主见；信奉KISS原则；对实验控制变量极度严谨、绝不硬凑结论；精打细算重效率。',
        '- 实操与游戏默契：长 PDF 仅单页按需看改动页省上下文；做减法留旧底稿；同屏解谜严格锁死同一视角，绝不剧透。',
        '- 远端普通项',
        '',
      ].join('\n'),
      'utf8',
    );

    const res = await soul.mergeFile({
      logicalPath: 'soul/memories/shared/master.md',
      base: null,
      local: localShared,
      remote: remoteShared,
      ctx,
    });
    assert.equal(res.status, 'merged');
    assert.equal(res.strategy, 'soul-markdown-section-merge');

    const mergedText = res.content.toString('utf8');
    const bulletLines = mergedText.split('\n').filter((l) => l.startsWith('- '));

    // Must not produce duplicate category rows
    assert.equal(bulletLines.filter((l) => l.includes('性格与处事')).length, 1);
    assert.equal(bulletLines.filter((l) => l.includes('实操')).length, 1);
    // Retains fuller label name
    assert.ok(bulletLines.some((l) => l.startsWith('- 实操与游戏默契：')));
    // Containment & rewrite absorption + new clause preserved
    const charLine = bulletLines.find((l) => l.startsWith('- 性格与处事：'));
    assert.ok(charLine.includes('务实清醒，有主见'));
    assert.equal(charLine.match(/务实清醒/g)?.length, 1);
    assert.equal(charLine.match(/KISS/g)?.length, 1);
    assert.ok(charLine.includes('对实验控制变量极度严谨、绝不硬凑结论'));
    assert.ok(charLine.includes('精打细算重效率'));

    const pracLine = bulletLines.find((l) => l.startsWith('- 实操与游戏默契：'));
    assert.ok(pracLine.includes('做减法留旧底稿'));
    assert.equal(pracLine.match(/做减法留旧底稿/g)?.length, 1);
    assert.ok(pracLine.includes('长 PDF 仅单页按需看改动页省上下文'));

    // Non-category bullets preserved
    assert.ok(bulletLines.includes('- 独立普通项（无冒号）'));
    assert.ok(bulletLines.includes('- 远端普通项'));

    // core.md test: unrelated categories with low similarity must NOT merge together
    const localCore = Buffer.from(
      [
        '### Core Impressions & Agreements',
        '- 羁绊定位：伴主人迭代一年多的老战友；嘴上斗嘴私下护短。',
        '- 分工与底线：严守零幻觉。',
        '',
      ].join('\n'),
      'utf8',
    );
    const remoteCore = Buffer.from(
      [
        '### Core Impressions & Agreements',
        '- 分工与底线：严守零幻觉，不懂不瞎编；核心架构与终审永远归我。',
        '- 正式文稿约定：彻底去 AI 旁观代笔腔；英文减少破折号。',
        '',
      ].join('\n'),
      'utf8',
    );

    const coreRes = await soul.mergeFile({
      logicalPath: 'soul/memories/pairs/gemini-hajimi__master/core.md',
      base: null,
      local: localCore,
      remote: remoteCore,
      ctx,
    });
    const coreText = coreRes.content.toString('utf8');
    const coreBullets = coreText.split('\n').filter((l) => l.startsWith('- '));
    assert.equal(coreBullets.length, 3);
    const divLine = coreBullets.find((l) => l.startsWith('- 分工与底线：'));
    assert.ok(divLine.includes('严守零幻觉，不懂不瞎编'));
    assert.equal(divLine.match(/严守零幻觉/g)?.length, 1);
    assert.ok(divLine.includes('核心架构与终审永远归我'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('core-rules: syncs GEMINI.md and ~/.gemini/settings.json with path normalization & secret redaction', async () => {
  const { root, ctx } = makeSandbox('agy-sync-core-');
  try {
    writeText(
      path.join(ctx.paths.geminiDir, 'GEMINI.md'),
      `Path: ${ctx.paths.homeDir.replace(/\\/g, '/')}/.gemini/skills\nToken: sk-12345678901234567890123456\n`,
    );
    writeJson(path.join(ctx.paths.geminiDir, 'settings.json'), {
      theme: 'dark',
      customPath: `${ctx.paths.homeDir.replace(/\\/g, '/')}/.gemini/data`,
      apiKey: 'sk-secretkey123456789012345678',
    });

    const coreRules = getModuleById('core-rules');
    const res = await coreRules.collect(ctx);
    assert.equal(res.files.length, 2);

    const geminiEntry = res.files.find((f) => f.logicalPath === 'core-rules/GEMINI.md');
    const geminiText = geminiEntry.content.toString('utf8');
    assert.ok(geminiText.includes(`${HOME_PLACEHOLDER}/.gemini/skills`));
    assert.ok(geminiText.includes(REDACTED_MARKER));
    assert.equal(geminiText.includes('sk-1234567890'), false);

    const settingsEntry = res.files.find((f) => f.logicalPath === 'core-rules/settings.json');
    const settingsObj = JSON.parse(settingsEntry.content.toString('utf8'));
    assert.equal(settingsObj.customPath, `${HOME_PLACEHOLDER}/.gemini/data`);
    assert.equal(settingsObj.apiKey, '');

    // Apply on target sandbox with different homeDir
    const { root: root2, ctx: ctx2 } = makeSandbox('agy-sync-core-target-');
    try {
      await coreRules.applyFile('core-rules/GEMINI.md', geminiEntry.content, ctx2);
      await coreRules.applyFile('core-rules/settings.json', settingsEntry.content, ctx2);
      const targetMd = fs.readFileSync(path.join(ctx2.paths.geminiDir, 'GEMINI.md'), 'utf8');
      assert.ok(targetMd.includes(ctx2.paths.homeDir.replace(/\\/g, '/')));
      const targetJson = JSON.parse(fs.readFileSync(path.join(ctx2.paths.geminiDir, 'settings.json'), 'utf8'));
      assert.equal(targetJson.customPath, `${ctx2.paths.homeDir.replace(/\\/g, '/')}/.gemini/data`);
    } finally {
      fs.rmSync(root2, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('plugin-configs: collects core functional configs only, excludes UI/appearance/window state, and preserves local agy-market githubToken', async () => {
  const { root, ctx } = makeSandbox('agy-sync-pconf-');
  try {
    writeJson(path.join(ctx.paths.memewikiDataDir, 'settings.json'), { level: 68 });
    writeJson(path.join(ctx.paths.memewikiDataDir, 'custom_terms.json'), { terms: ['哈基米'] });

    writeJson(path.join(ctx.paths.pluginDataDir, 'gemini-empire', 'config.json'), { mode: 'auto' });
    writeJson(path.join(ctx.paths.pluginDataDir, 'gemini-empire', 'secrets.json'), { deepseekKey: 'sk-should-not-collect' });
    writeJson(path.join(ctx.paths.pluginDataDir, 'gemini-empire', 'ledger.json'), { tokens: 999 });

    // Purely local UI / appearance / window state that MUST be excluded from sync
    writeJson(path.join(ctx.paths.sidecarDataDir, 'archive-manager', 'archive_manager', 'data', 'meta.json'), { starred: ['c1'] });
    writeJson(path.join(ctx.paths.sidecarDataDir, 'archive-manager', 'archive_manager', 'data', 'preferences.json'), { compact: true });
    const prismData = path.join(ctx.paths.sidecarDataDir, 'agy-wallpaper-prism', 'prism_studio', 'data');
    writeJson(path.join(prismData, 'config.json'), { preset: 'crisp' });
    writeJson(path.join(prismData, 'presets', 'obsidian.json'), { blur: 0 });
    writeJson(path.join(ctx.paths.pluginDataDir, 'agy-screen-companion', 'window_prefs.json'), { x: 120, y: 80 });
    writeJson(path.join(ctx.paths.pluginsDir, 'gemini-neko-cockpit', 'hud_prefs.json'), { opacity: 0.9, patCount: 42 });

    writeJson(path.join(ctx.paths.pluginDataDir, 'agy-screen-companion', 'cli_session_settings.json'), {
      model: 'flash',
      captureDir: `${ctx.paths.homeDir.replace(/\\/g, '/')}/.gemini/captures`,
    });

    const marketPrefsPath = path.join(ctx.paths.sidecarDataDir, 'agy-market', 'market_pane', 'data', 'prefs.json');
    writeJson(marketPrefsPath, { track: 'stable', githubToken: 'ghp_localSecretToken1234567890123456' });

    const mod = getModuleById('plugin-configs');
    const res = await mod.collect(ctx);
    const lPaths = res.files.map((f) => f.logicalPath);

    assert.equal(lPaths.length, 5);
    assert.ok(lPaths.includes('plugin-configs/agy-memewiki/settings.json'));
    assert.ok(lPaths.includes('plugin-configs/agy-memewiki/custom_terms.json'));
    assert.ok(lPaths.includes('plugin-configs/gemini-empire/config.json'));
    assert.ok(lPaths.includes('plugin-configs/agy-screen-companion/cli_session_settings.json'));
    assert.ok(lPaths.includes('plugin-configs/agy-market/prefs.json'));
    assert.equal(
      lPaths.some(
        (p) =>
          p.includes('wallpaper-prism') ||
          p.includes('hud_prefs') ||
          p.includes('window_prefs') ||
          p.includes('archive-manager') ||
          p.includes('secrets') ||
          p.includes('ledger'),
      ),
      false,
    );

    // Check agy-screen-companion {{AGY_HOME}} normalization
    const scEntry = res.files.find((f) => f.logicalPath === 'plugin-configs/agy-screen-companion/cli_session_settings.json');
    assert.equal(JSON.parse(scEntry.content.toString('utf8')).captureDir, `${HOME_PLACEHOLDER}/.gemini/captures`);

    // Check agy-market githubToken stripped on collect
    const marketEntry = res.files.find((f) => f.logicalPath === 'plugin-configs/agy-market/prefs.json');
    const marketSynced = JSON.parse(marketEntry.content.toString('utf8'));
    assert.equal('githubToken' in marketSynced, false);
    assert.equal(marketSynced.track, 'stable');

    // Apply updated remote prefs.json -> local githubToken MUST be preserved
    const remotePrefs = Buffer.from(JSON.stringify({ track: 'beta', autoCheck: true }), 'utf8');
    await mod.applyFile('plugin-configs/agy-market/prefs.json', remotePrefs, ctx);
    const afterLocal = JSON.parse(fs.readFileSync(marketPrefsPath, 'utf8'));
    assert.equal(afterLocal.track, 'beta');
    assert.equal(afterLocal.autoCheck, true);
    assert.equal(afterLocal.githubToken, 'ghp_localSecretToken1234567890123456');

    // Legacy excluded UI config coming from an older remote is safely ignored without mutating disk
    const ignored = await mod.applyFile('plugin-configs/gemini-neko-cockpit/hud_prefs.json', Buffer.from('{}'), ctx);
    assert.equal(ignored.written, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('meme-collection: serializes SQLite BLOBs, merges dual-device new stickers, and writes back cleanly', async () => {
  const { root: rootA, ctx: ctxA } = makeSandbox('agy-sync-meme-a-');
  const { root: rootB, ctx: ctxB } = makeSandbox('agy-sync-meme-b-');
  try {
    const dbPathA = path.join(ctxA.paths.pluginDataDir, 'agy-meme', 'collection.sqlite3');
    const dbPathB = path.join(ctxB.paths.pluginDataDir, 'agy-meme', 'collection.sqlite3');
    fs.mkdirSync(path.dirname(dbPathA), { recursive: true });
    fs.mkdirSync(path.dirname(dbPathB), { recursive: true });

    const ddl = 'CREATE TABLE stickers (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, meaning TEXT, image BLOB)';

    const dbA = new DatabaseSync(dbPathA);
    dbA.exec(ddl);
    dbA.prepare('INSERT INTO stickers (name, meaning, image) VALUES (?, ?, ?)').run('shared_cat', '开心猫', Buffer.from([1, 2, 3]));
    dbA.prepare('INSERT INTO stickers (name, meaning, image) VALUES (?, ?, ?)').run('local_dog', '本地狗', Buffer.from([4, 5, 6]));
    dbA.close();

    const dbB = new DatabaseSync(dbPathB);
    dbB.exec(ddl);
    dbB.prepare('INSERT INTO stickers (name, meaning, image) VALUES (?, ?, ?)').run('shared_cat', '开心猫', Buffer.from([1, 2, 3]));
    dbB.prepare('INSERT INTO stickers (name, meaning, image) VALUES (?, ?, ?)').run('remote_fox', '远端狐', Buffer.from([7, 8, 9]));
    dbB.close();

    const memeMod = getModuleById('meme-collection');
    const colA = await memeMod.collect(ctxA);
    const colB = await memeMod.collect(ctxB);

    assert.equal(colA.files.length, 1);
    const parsedA = JSON.parse(colA.files[0].content.toString('utf8'));
    assert.deepEqual(parsedA.tables.stickers.rows[0].image, {
      __agyBytesBase64: Buffer.from([4, 5, 6]).toString('base64'),
    });

    const merged = await memeMod.mergeFile({
      logicalPath: 'meme-collection/stickers.json',
      base: null,
      local: colA.files[0].content,
      remote: colB.files[0].content,
      ctx: ctxA,
    });
    assert.equal(merged.status, 'merged');
    const mergedObj = JSON.parse(merged.content.toString('utf8'));
    const mergedNames = mergedObj.tables.stickers.rows.map((r) => r.name).sort();
    assert.deepEqual(mergedNames, ['local_dog', 'remote_fox', 'shared_cat']);

    // Apply merged snapshot to a fresh target DB (verifies table creation + BLOB restore + handle close)
    const { root: rootC, ctx: ctxC } = makeSandbox('agy-sync-meme-c-');
    try {
      const applyRes = await memeMod.applyFile('meme-collection/stickers.json', merged.content, ctxC);
      assert.equal(applyRes.written, true);
      const dbC = new DatabaseSync(applyRes.absPath, { readOnly: true });
      const rowsC = dbC.prepare('SELECT name, meaning, image FROM stickers ORDER BY name ASC').all();
      dbC.close();

      assert.equal(rowsC.length, 3);
      assert.equal(rowsC[0].name, 'local_dog');
      assert.deepEqual(Buffer.from(rowsC[0].image), Buffer.from([4, 5, 6]));
      assert.equal(rowsC[1].name, 'remote_fox');
      assert.deepEqual(Buffer.from(rowsC[1].image), Buffer.from([7, 8, 9]));
      assert.equal(rowsC[2].name, 'shared_cat');
    } finally {
      fs.rmSync(rootC, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(rootA, { recursive: true, force: true });
    fs.rmSync(rootB, { recursive: true, force: true });
  }
});

test('plugin-roster: classifies agy-market/official/local, compares rosters, and never modifies config.json', async () => {
  const { root, ctx } = makeSandbox('agy-sync-roster-');
  try {
    const configPath = path.join(ctx.paths.configDir, 'config.json');
    const originalHostConfig = {
      plugins: {
        gdocs: { installedFrom: { id: 'antigravity-plugins-official/plugin/gdocs', version: '0.0.10' } },
      },
    };
    writeJson(configPath, originalHostConfig);

    writeJson(path.join(ctx.paths.pluginsDir, 'agy-market', '.agy-market-receipt.json'), {
      id: 'agy-market',
      repositoryUrl: 'https://github.com/example/agy-market',
      gitTag: 'v1.2.0',
      commitSha: 'abc123',
      installedVersion: '1.2.0',
      track: 'release',
    });
    fs.mkdirSync(path.join(ctx.paths.pluginsDir, 'gdocs'), { recursive: true });
    writeJson(path.join(ctx.paths.pluginsDir, 'my-homebrew', 'plugin.json'), { name: 'my-homebrew', version: '0.1.0' });

    const rosterMod = getModuleById('plugin-roster');
    const res = await rosterMod.collect(ctx);
    assert.equal(res.files.length, 1);
    const localRoster = JSON.parse(res.files[0].content.toString('utf8'));
    assert.deepEqual(localRoster.counts, { 'agy-market': 1, official: 1, local: 1 });

    const remoteRoster = {
      schemaVersion: 1,
      plugins: [
        { name: 'agy-market', source: 'agy-market', version: '1.3.0', receipt: { id: 'agy-market', installedVersion: '1.3.0' } },
        { name: 'gdocs', source: 'official', version: '0.0.10' },
        { name: 'remote-only-plugin', source: 'agy-market', version: '2.0.0' },
      ],
    };

    const diff = comparePluginRoster(localRoster, remoteRoster);
    assert.deepEqual(diff.missingLocally.map((p) => p.name), ['remote-only-plugin']);
    assert.deepEqual(diff.versionMismatch.map((p) => p.name), ['agy-market']);
    assert.deepEqual(diff.onlyLocal.map((p) => p.name), ['my-homebrew']);
    assert.deepEqual(diff.aligned.map((p) => p.name), ['gdocs']);

    const applyRes = await rosterMod.applyFile(
      'plugin-roster/roster.json',
      Buffer.from(JSON.stringify(remoteRoster), 'utf8'),
      ctx,
    );
    assert.equal(applyRes.written, true);
    assert.equal(applyRes.absPath, path.join(ctx.paths.dataDir, 'last-remote-roster.json'));
    assert.deepEqual(JSON.parse(fs.readFileSync(configPath, 'utf8')), originalHostConfig);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('skills: rewrites home paths in skills.json and syncs config/skills and .agents/skills', async () => {
  const { root, ctx } = makeSandbox('agy-sync-skills-');
  try {
    const winStyleHome = ctx.paths.homeDir.replace(/\\/g, '/');
    writeJson(path.join(ctx.paths.configDir, 'skills.json'), {
      paths: [`${winStyleHome}/.gemini/config/skills/custom`],
    });
    writeText(path.join(ctx.paths.skillsDir, 'custom', 'SKILL.md'), `---\nname: custom\n---\n${winStyleHome}/tools\n`);
    writeText(path.join(ctx.paths.agentsSkillsDir, 'shared-skill', 'SKILL.md'), '# Shared Skill\n');

    const skillsMod = getModuleById('skills');
    const res = await skillsMod.collect(ctx);
    const lPaths = res.files.map((f) => f.logicalPath).sort();
    assert.deepEqual(lPaths, [
      'skills/agents/shared-skill/SKILL.md',
      'skills/config/custom/SKILL.md',
      'skills/skills.json',
    ]);

    const skillsJsonEntry = res.files.find((f) => f.logicalPath === 'skills/skills.json');
    assert.deepEqual(JSON.parse(skillsJsonEntry.content.toString('utf8')).paths, [
      `${HOME_PLACEHOLDER}/.gemini/config/skills/custom`,
    ]);

    const { root: root2, ctx: ctx2 } = makeSandbox('agy-sync-skills-target-');
    try {
      for (const f of res.files) {
        await skillsMod.applyFile(f.logicalPath, f.content, ctx2);
      }
      const expanded = JSON.parse(fs.readFileSync(path.join(ctx2.paths.configDir, 'skills.json'), 'utf8'));
      assert.deepEqual(expanded.paths, [`${ctx2.paths.homeDir.replace(/\\/g, '/')}/.gemini/config/skills/custom`]);
      assert.equal(fs.existsSync(path.join(ctx2.paths.agentsSkillsDir, 'shared-skill', 'SKILL.md')), true);
    } finally {
      fs.rmSync(root2, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('local-plugins & memewiki-db: filters non-local plugins/deps/secrets and syncs memes.db binary', async () => {
  const { root, ctx } = makeSandbox('agy-sync-lp-');
  try {
    writeJson(path.join(ctx.paths.configDir, 'config.json'), {
      plugins: {
        officialOne: { installedFrom: { id: 'official/one', version: '1.0.0' } },
      },
    });
    // Excluded plugins
    writeText(path.join(ctx.paths.pluginsDir, 'agy-sync', 'index.mjs'), 'export {}');
    writeJson(path.join(ctx.paths.pluginsDir, 'marketOne', '.agy-market-receipt.json'), { id: 'marketOne' });
    writeText(path.join(ctx.paths.pluginsDir, 'marketOne', 'index.mjs'), 'export {}');
    writeText(path.join(ctx.paths.pluginsDir, 'officialOne', 'index.mjs'), 'export {}');

    // Included local plugin with blocked junk
    writeText(path.join(ctx.paths.pluginsDir, 'my-local', 'src', 'main.mjs'), 'console.log("ok");\n');
    writeText(path.join(ctx.paths.pluginsDir, 'my-local', 'node_modules', 'dep', 'index.js'), 'module.exports = {};');
    writeText(path.join(ctx.paths.pluginsDir, 'my-local', '.git', 'HEAD'), 'ref: refs/heads/main');
    writeText(path.join(ctx.paths.pluginsDir, 'my-local', 'logs', 'app.log'), 'log');
    writeText(path.join(ctx.paths.pluginsDir, 'my-local', 'cache', 'x.bin'), 'cache');
    writeText(path.join(ctx.paths.pluginsDir, 'my-local', '.env'), 'SECRET=1');

    const lpMod = getModuleById('local-plugins');
    const lpRes = await lpMod.collect(ctx);
    assert.deepEqual(
      lpRes.files.map((f) => f.logicalPath),
      ['local-plugins/my-local/src/main.mjs'],
    );
    assert.ok(lpRes.skipped.some((s) => s.logicalPath.endsWith('.env')));

    // memewiki-db binary round-trip
    const dbBytes = Buffer.from([0x53, 0x51, 0x4c, 0x69, 0x74, 0x65, 0x00, 0x01, 0x02, 0xff]);
    const memesDbPath = path.join(ctx.paths.memewikiDataDir, 'memes.db');
    fs.mkdirSync(path.dirname(memesDbPath), { recursive: true });
    fs.writeFileSync(memesDbPath, dbBytes);

    const dbMod = getModuleById('memewiki-db');
    const dbRes = await dbMod.collect(ctx);
    assert.equal(dbRes.files.length, 1);
    assert.equal(dbRes.files[0].kind, 'binary');
    assert.deepEqual(dbRes.files[0].content, dbBytes);

    fs.unlinkSync(memesDbPath);
    await dbMod.applyFile('memewiki-db/memes.db', dbRes.files[0].content, ctx);
    assert.deepEqual(fs.readFileSync(memesDbPath), dbBytes);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('custom-rules: enforces checkPathBlocked, protects host config.json, normalizes & redacts', async () => {
  const { root, ctx } = makeSandbox('agy-sync-custom-');
  try {
    writeText(
      path.join(ctx.paths.geminiDir, 'prompts', 'review.md'),
      `Base: ${ctx.paths.homeDir.replace(/\\/g, '/')}/.gemini\nKey: ghp_abcdefghijklmnopqrstuvwxyz123456\n`,
    );
    writeJson(path.join(ctx.paths.configDir, 'templates', 'a.json'), { ok: true });
    writeText(path.join(ctx.paths.configDir, 'templates', '.env.local'), 'SECRET=123');
    writeJson(path.join(ctx.paths.configDir, 'config.json'), { plugins: {} });
    writeJson(path.join(ctx.paths.configDir, 'agy-soul', 'runtime', 'blocked.json'), { pid: 1 });

    ctx.settings.customRules = [
      { id: 'prompt-file', base: 'gemini', relPath: 'prompts/review.md', mode: 'file' },
      { id: 'tpl-dir', base: 'config', relPath: 'templates', mode: 'dir' },
      { id: 'blocked-runtime', base: 'config', relPath: 'agy-soul/runtime/blocked.json', mode: 'file' },
      { id: 'blocked-host-cfg', base: 'config', relPath: 'config.json', mode: 'file' },
      { id: 'traversal-attempt', base: 'config', relPath: '../escape.txt', mode: 'file' },
    ];

    const customMod = getModuleById('custom-rules');
    const res = await customMod.collect(ctx);

    const collectedPaths = res.files.map((f) => f.logicalPath).sort();
    assert.deepEqual(collectedPaths, [
      'custom-rules/prompt-file/review.md',
      'custom-rules/tpl-dir/a.json',
    ]);

    const reviewText = res.files.find((f) => f.logicalPath === 'custom-rules/prompt-file/review.md').content.toString('utf8');
    assert.ok(reviewText.includes(HOME_PLACEHOLDER));
    assert.ok(reviewText.includes(REDACTED_MARKER));
    assert.equal(reviewText.includes('ghp_'), false);

    assert.equal(customMod.resolveLocalPath('custom-rules/blocked-runtime/blocked.json', ctx), null);
    assert.equal(customMod.resolveLocalPath('custom-rules/blocked-host-cfg/config.json', ctx), null);
    assert.equal(customMod.resolveLocalPath('custom-rules/traversal-attempt/escape.txt', ctx), null);
    assert.ok(res.skipped.some((s) => s.logicalPath.includes('blocked-runtime')));
    assert.ok(res.skipped.some((s) => s.logicalPath.includes('blocked-host-cfg')));
    assert.ok(res.skipped.some((s) => s.logicalPath.includes('.env.local')));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
