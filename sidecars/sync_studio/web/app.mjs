(() => {
'use strict';
window.__AGY_SYNC_BOOTED__ = true;

const state = {
  bootstrap: null,
  activeTab: 'overview',
  formType: 'folder',
  editingProfileId: null,
  pendingPlan: null,
  pendingBundleBase64: null,
  conflictChoices: {},
  busy: false,
  openAutoSyncTriggered: false,
  mergeSelectedIds: new Set(),
};

const $ = (id) => document.getElementById(id);

function getSidecarToken() {
  if (window.sidecar && typeof window.sidecar.getToken === 'function') {
    return window.sidecar.getToken() || '';
  }
  const injected = window.__ANTIGRAVITY_SIDECAR_CONFIG__;
  if (injected && typeof injected.token === 'string') return injected.token;
  return new URLSearchParams(window.location.search).get('token') || '';
}

async function apiPost(path, payload = {}) {
  const token = getSidecarToken();
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers['x-sidecar-token'] = token;

  const fetcher =
    window.sidecar && typeof window.sidecar.fetch === 'function'
      ? (url, opts) => window.sidecar.fetch(url, opts)
      : (url, opts) => window.fetch(url, opts);

  const res = await fetcher(path, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
  });
  const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
  if (!res.ok || data.ok === false) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

function formatBytes(bytes) {
  const n = Number(bytes || 0);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function formatTime(iso) {
  if (!iso) return '从未同步';
  try {
    return new Date(iso).toLocaleString();
  } catch {
    return iso;
  }
}

function showBanner(type, text) {
  const el = $('banner');
  el.className = `banner ${type}`;
  el.textContent = text;
  el.classList.remove('hidden');
}

function hideBanner() {
  $('banner').classList.add('hidden');
}

function setBusy(busy, label = '同步中...') {
  state.busy = busy;
  $('btnSyncNow').disabled = busy;
  $('btnPreview').disabled = busy;
  $('btnPushOnly').disabled = busy;
  $('btnPullOnly').disabled = busy;
  if ($('btnDirtySyncNow')) $('btnDirtySyncNow').disabled = busy;
  if ($('btnDirtyCheck')) $('btnDirtyCheck').disabled = busy;
  $('syncSpinner').classList.toggle('spinning', busy);
  $('syncBtnLabel').textContent = busy ? label : '一键同步';
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function switchTab(tabId) {
  state.activeTab = tabId;
  document.querySelectorAll('.tab').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tab === tabId);
  });
  document.querySelectorAll('.tab-panel').forEach((panel) => {
    panel.classList.toggle('active', panel.id === `tab-${tabId}`);
  });
}

function switchFormType(type) {
  state.formType = type;
  document.querySelectorAll('#transportTypeSwitch .pill').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.type === type);
  });
  for (const t of ['folder', 'webdav', 'git', 'bundle']) {
    $(`form-${t}`).classList.toggle('hidden', t !== type);
  }
  $('profileFormActions').classList.toggle('hidden', type === 'bundle');
}

function renderDirtyReminder(settings, localDirty) {
  const bar = $('dirtyReminderBar');
  const textEl = $('dirtyReminderText');
  if (!bar || !textEl) return;

  const enabled = settings?.dirtyReminderEnabled !== false;
  if (!enabled || !localDirty?.hasChanges) {
    bar.classList.add('hidden');
    return;
  }

  const allChanged = [
    ...(localDirty.added || []),
    ...(localDirty.modified || []),
    ...(localDirty.deleted || []),
  ];
  const samples = allChanged.slice(0, 2).map((p) => String(p).split('/').pop() || p);
  const sampleHint = samples.length > 0
    ? `（如 ${samples.join('、')}${localDirty.total > samples.length ? ' 等' : ''}）`
    : '';
  const verb = localDirty.neverSynced ? '尚未进行首次同步' : '尚未同步';
  textEl.textContent = `检测到本机有 ${localDirty.total} 项记忆/配置变动${verb}${sampleHint}`;
  bar.classList.remove('hidden');
}

function renderAutoSyncStatus(settings, autoSync) {
  const pill = $('autoSyncStatus');
  const box = $('s_autoSyncSummaryBox');
  if (pill) {
    if (autoSync?.running) {
      pill.textContent = '自动同步中...';
      pill.className = 'auto-sync-pill';
    } else if (autoSync?.lastAutoStatus === 'conflicts') {
      pill.textContent = '自动同步暂停：存在冲突';
      pill.className = 'auto-sync-pill warn';
    } else if (settings?.autoSyncEnabled) {
      pill.textContent = `自动同步：每 ${settings.autoSyncIntervalMinutes || 15} 分钟`;
      pill.className = 'auto-sync-pill ok';
    } else if (settings?.syncOnOpen) {
      pill.textContent = '打开面板时自动同步';
      pill.className = 'auto-sync-pill';
    } else {
      pill.textContent = '';
      pill.className = 'auto-sync-pill hidden';
    }
  }

  if (box) {
    if (autoSync?.lastAutoStatus === 'conflicts') {
      box.textContent = autoSync.lastAutoSummary || '发现冲突，已暂停自动同步等待处理';
    } else if (settings?.autoSyncEnabled) {
      const base = `每 ${settings.autoSyncIntervalMinutes || 15} 分钟自动双向同步`;
      box.textContent = autoSync?.lastAutoSyncAt
        ? `${base} · 上次：${formatTime(autoSync.lastAutoSyncAt)}（${autoSync.lastAutoSummary || '已同步'}）`
        : `${base} · 等待首次定时触发`;
    } else if (autoSync?.lastAutoSyncAt) {
      box.textContent = `未启用定时 · 上次自动同步：${formatTime(autoSync.lastAutoSyncAt)}（${autoSync.lastAutoSummary || autoSync.lastAutoStatus}）`;
    } else if (settings?.syncOnOpen) {
      box.textContent = '仅开启「打开面板时自动同步」';
    } else {
      box.textContent = '未启用定时自动同步';
    }
  }
}

function renderAll() {
  const data = state.bootstrap;
  if (!data) return;

  // Health pill
  const h = data.runtimeHealth || {};
  $('healthText').textContent = `0 Token · ${h.rssMb || '?'} MB · ${data.settings.deviceLabel}`;

  // Active profile dropdown
  const sel = $('activeProfileSelect');
  const profiles = data.profiles || [];
  if (profiles.length === 0) {
    sel.innerHTML = `<option value="">未配置同步目标（点“同步方式”添加）</option>`;
    $('lastSyncInfo').textContent = '请先在「同步方式」添加云盘/WebDAV/Git 或使用便携包';
  } else {
    sel.innerHTML = profiles
      .map((p) => {
        const tag = p.type === 'folder' ? '云盘目录' : p.type === 'webdav' ? 'WebDAV' : 'Git';
        const selected = p.id === data.settings.activeProfileId ? 'selected' : '';
        return `<option value="${escapeHtml(p.id)}" ${selected}>[${tag}] ${escapeHtml(p.name)}</option>`;
      })
      .join('');
    const active = profiles.find((p) => p.id === data.settings.activeProfileId) || profiles[0];
    $('lastSyncInfo').textContent = active?.lastSyncAt
      ? `上次同步：${formatTime(active.lastSyncAt)}`
      : '就绪 · 尚未执行首次同步';
  }

  // Modules list
  const modList = $('moduleList');
  let enabledFiles = 0;
  let enabledBytes = 0;
  modList.innerHTML = (data.modules || [])
    .map((m) => {
      if (m.enabled) {
        enabledFiles += m.fileCount;
        enabledBytes += m.totalBytes;
      }
      const smartTag =
        m.id === 'soul' || m.id === 'meme-collection'
          ? '<span class="badge badge-info">智能合并</span>'
          : '';
      return `
        <label class="module-item">
          <input type="checkbox" data-mod-id="${escapeHtml(m.id)}" ${m.enabled ? 'checked' : ''} />
          <div class="module-body">
            <div class="module-title-row">
              <span class="module-name">${escapeHtml(m.name)} ${smartTag}</span>
              <span class="module-meta">${m.fileCount} 项 · ${formatBytes(m.totalBytes)}</span>
            </div>
            <div class="module-desc">${escapeHtml(m.description)}</div>
          </div>
        </label>
      `;
    })
    .join('');
  $('moduleTotalInfo').textContent = `已选 ${enabledFiles} 项 · ${formatBytes(enabledBytes)}`;

  // Redaction Audit
  const audit = data.redactionAudit || [];
  const auditList = $('auditList');
  if (audit.length > 0) {
    $('auditSummary').textContent = `已自动执行脱敏保护（共拦截/清洗 ${audit.length} 处敏感字段或路径特征，不上传任何明文密钥）：`;
    auditList.classList.remove('hidden');
    auditList.innerHTML = audit
      .slice(0, 12)
      .map((a) => `<li>${escapeHtml(a.logicalPath)} — ${escapeHtml(a.field || a.ruleId || 'sanitized')}</li>`)
      .join('');
  } else {
    $('auditSummary').textContent = '已自动启用路径归一化（{{AGY_HOME}}）与敏感文件/密钥正则拦截，本机扫描未发现泄露风险。';
    auditList.classList.add('hidden');
  }

  // Detected cloud folders
  const clouds = data.cloudFolders || [];
  if (clouds.length > 0) {
    $('detectedCloudsWrap').classList.remove('hidden');
    $('detectedClouds').innerHTML = clouds
      .map(
        (c, idx) =>
          `<button type="button" class="chip" data-cloud-idx="${idx}">${escapeHtml(c.label)}</button>`,
      )
      .join('');
  } else {
    $('detectedCloudsWrap').classList.add('hidden');
  }

  // WebDAV presets
  const presets = data.webdavPresets || [];
  $('webdavPresetChips').innerHTML = presets
    .map(
      (p) =>
        `<button type="button" class="chip" data-preset-id="${escapeHtml(p.id)}">${escapeHtml(p.name)}</button>`,
    )
    .join('');

  // Saved profiles
  $('profileCountInfo').textContent = `${profiles.length} 个`;
  const savedEl = $('savedProfileList');
  if (profiles.length === 0) {
    savedEl.innerHTML = '<p class="hint">暂无同步目标。请在下方任选一种方式添加，即可回首页「一键同步」。</p>';
  } else {
    savedEl.innerHTML = profiles
      .map((p) => {
        const isActive = p.id === data.settings.activeProfileId;
        const sub =
          p.type === 'folder'
            ? `${p.config.dirPath} / ${p.config.slotName}`
            : p.type === 'webdav'
              ? `${p.config.endpoint}${p.config.remotePath}`
              : `${p.config.repoUrl} (${p.config.branch})`;
        return `
          <div class="profile-row">
            <div class="profile-info">
              <div class="profile-name">
                <span>${escapeHtml(p.name)}</span>
                <span class="badge badge-muted">${escapeHtml(p.type.toUpperCase())}</span>
                ${isActive ? '<span class="badge badge-ok">当前默认</span>' : ''}
              </div>
              <div class="profile-sub">${escapeHtml(sub)}</div>
            </div>
            <div class="row-end">
              ${!isActive ? `<button class="btn btn-ghost btn-xs" data-use-profile="${escapeHtml(p.id)}">设为默认</button>` : ''}
              <button class="btn btn-ghost btn-xs" data-edit-profile="${escapeHtml(p.id)}">编辑</button>
              <button class="btn btn-danger btn-xs" data-del-profile="${escapeHtml(p.id)}">删除</button>
            </div>
          </div>
        `;
      })
      .join('');
  }

  // Plugin roster comparison
  renderRoster(data.localRoster, data.rosterComparison);

  // Safety & Settings
  $('s_deviceLabel').value = data.settings.deviceLabel || '';
  $('s_maxRollbacks').value = data.settings.maxRollbackSnapshots || 3;
  $('s_legacyAliases').value = (data.settings.legacyHomeAliases || []).join(', ');
  $('s_dirtyReminderEnabled').checked = data.settings.dirtyReminderEnabled !== false;
  $('s_syncOnOpen').checked = Boolean(data.settings.syncOnOpen);
  $('s_autoSyncEnabled').checked = Boolean(data.settings.autoSyncEnabled);
  $('s_autoSyncIntervalMinutes').value = data.settings.autoSyncIntervalMinutes || 15;

  renderDirtyReminder(data.settings, data.localDirty);
  renderAutoSyncStatus(data.settings, data.autoSync);

  // Rollbacks
  const rbs = data.rollbacks || [];
  const rbEl = $('rollbackList');
  if (rbs.length === 0) {
    rbEl.innerHTML = '<p class="hint">当前无回滚快照（磁盘占用 0 KB）。</p>';
  } else {
    rbEl.innerHTML = rbs
      .map(
        (r) => `
          <div class="rollback-row">
            <div class="profile-info">
              <div class="profile-name">${escapeHtml(formatTime(r.createdAt))} · ${r.fileCount} 个文件 (${formatBytes(r.totalBytes)})</div>
              <div class="profile-sub">${escapeHtml(r.reason)}</div>
            </div>
            <div class="row-end">
              <button class="btn btn-ghost btn-xs" data-restore-rb="${escapeHtml(r.id)}">一键还原</button>
              <button class="btn btn-danger btn-xs" data-del-rb="${escapeHtml(r.id)}">删除</button>
            </div>
          </div>
        `,
      )
      .join('');
  }

  // Memory logs
  const logs = data.recentLogs || [];
  $('logList').innerHTML =
    logs.length === 0
      ? '<span class="muted">暂无操作记录</span>'
      : logs
          .map(
            (l) =>
              `<div class="log-item ${escapeHtml(l.level)}">[${escapeHtml(l.at.slice(11, 19))}] ${escapeHtml(l.message)}</div>`,
          )
          .join('');
}

function formatInstalledFrom(info) {
  if (!info) return '';
  if (typeof info === 'string') return info;
  return [info.marketplace, info.id, info.version].filter(Boolean).join(' · ');
}

function getRosterPluginName(p) {
  return p?.name || p?.dir || 'unknown';
}

function getRosterRepoUrl(p) {
  return p?.receipt?.repositoryUrl || p?.repositoryUrl || '';
}

function renderRoster(localRoster, cmp) {
  const wrap = $('rosterContainer');
  if (!cmp && localRoster) {
    const items = localRoster.plugins || [];
    wrap.innerHTML =
      `<p class="hint">尚无远端插件清单可对比（完成一次同步后自动对比）。本机当前已识别 ${items.length} 个插件：</p>` +
      items
        .map((p) => {
          const name = getRosterPluginName(p);
          const repo = getRosterRepoUrl(p);
          return `
          <div class="roster-row">
            <div class="profile-info">
              <div class="profile-name">${escapeHtml(name)} <span class="badge badge-muted">${escapeHtml(p.source)}</span></div>
              <div class="profile-sub">${escapeHtml(p.version || 'local')} ${repo ? '· ' + escapeHtml(repo) : ''}</div>
            </div>
          </div>`;
        })
        .join('');
    return;
  }
  if (!cmp) {
    wrap.innerHTML = '<p class="hint">暂无插件清单信息。</p>';
    return;
  }

  const sections = [];
  if (cmp.missingLocally.length > 0) {
    sections.push(
      `<div class="field-label">远端清单有、本机缺失（${cmp.missingLocally.length}）</div>` +
        cmp.missingLocally
          .map((p) => {
            const name = getRosterPluginName(p);
            const repo = getRosterRepoUrl(p);
            const sub = repo || formatInstalledFrom(p.installedFrom) || '本地自研插件（可勾选“本地未上架插件”同步）';
            return `
            <div class="roster-row">
              <div class="profile-info">
                <div class="profile-name">${escapeHtml(name)} <span class="badge badge-info">${escapeHtml(p.source)}</span></div>
                <div class="profile-sub">${escapeHtml(sub)}</div>
              </div>
              ${
                repo
                  ? `<button class="btn btn-ghost btn-xs" data-copy-url="${escapeHtml(repo)}">复制仓库 URL</button>`
                  : ''
              }
            </div>`;
          })
          .join(''),
    );
  }
  if (cmp.versionMismatch.length > 0) {
    sections.push(
      `<div class="field-label">版本不一致（${cmp.versionMismatch.length}）</div>` +
        cmp.versionMismatch
          .map((p) => {
            const name = getRosterPluginName(p);
            return `
            <div class="roster-row">
              <div class="profile-info">
                <div class="profile-name">${escapeHtml(name)} <span class="badge badge-warn">本机 ${escapeHtml(p.localVersion || '?')} / 远端 ${escapeHtml(p.remoteVersion || '?')}</span></div>
              </div>
            </div>`;
          })
          .join(''),
    );
  }
  if (cmp.aligned.length > 0) {
    sections.push(
      `<div class="field-label">双端已对齐（${cmp.aligned.length}）</div><p class="hint">${cmp.aligned
        .map((p) => escapeHtml(getRosterPluginName(p)))
        .join('、')}</p>`,
    );
  }
  wrap.innerHTML = sections.join('') || '<p class="hint">双端插件完全一致！</p>';
}

function renderPlan(plan, { title = '差异预览', allowApply = true, isBundle = false } = {}) {
  state.pendingPlan = { plan, isBundle };
  const card = $('planCard');
  card.classList.remove('hidden');
  $('planTitle').textContent = title;

  const c = plan.counts || {};
  $('planStats').innerHTML = `
    <div class="stat-box"><div class="stat-num">${c.push || 0}</div><div class="stat-label">待上传</div></div>
    <div class="stat-box"><div class="stat-num">${c.pull || 0}</div><div class="stat-label">待拉取</div></div>
    <div class="stat-box"><div class="stat-num">${c.merge || 0}</div><div class="stat-label">智能合并</div></div>
    <div class="stat-box"><div class="stat-num">${c.unchanged || 0}</div><div class="stat-label">已一致</div></div>
  `;

  const visibleActions = (plan.actions || []).filter((a) => a.type !== 'unchanged');
  $('planActionList').innerHTML =
    visibleActions.length === 0
      ? '<p class="hint">双端内容已完全一致，无需变更。</p>'
      : visibleActions
          .map((a) => {
            const cls =
              a.type === 'merge'
                ? 'badge-info'
                : a.type === 'push'
                  ? 'badge-ok'
                  : a.type === 'pull'
                    ? 'badge-warn'
                    : 'badge-muted';
            return `
              <div class="action-row">
                <span class="badge ${cls}">${escapeHtml(a.type)}</span>
                <span class="action-path" title="${escapeHtml(a.logicalPath)}">${escapeHtml(a.logicalPath)}</span>
                <span class="muted">${escapeHtml(a.strategy || a.reason || '')}</span>
              </div>
            `;
          })
          .join('');

  $('planFooter').classList.toggle('hidden', !allowApply || (visibleActions.length === 0 && (plan.conflicts || []).length === 0));

  if ((plan.conflicts || []).length > 0) {
    renderConflicts(plan.conflicts, isBundle);
  } else {
    $('conflictCard').classList.add('hidden');
  }
}

function renderConflicts(conflicts, isBundle = false) {
  state.conflictChoices = {};
  $('conflictCard').classList.remove('hidden');
  $('conflictCountBadge').textContent = String(conflicts.length);
  $('conflictList').innerHTML = conflicts
    .map((c, idx) => {
      state.conflictChoices[c.logicalPath] = 'keep-local';
      return `
        <div class="conflict-item">
          <div class="card-head">
            <span class="action-path">${escapeHtml(c.logicalPath)}</span>
            <span class="badge badge-warn">${escapeHtml(c.reason)}</span>
          </div>
          <div class="conflict-previews">
            <div>
              <div class="field-label">本机 (${formatBytes(c.localSize)})</div>
              <div class="preview-box">${escapeHtml(c.localPreview)}</div>
            </div>
            <div>
              <div class="field-label">${isBundle ? '迁移包' : '远端'} (${formatBytes(c.remoteSize)})</div>
              <div class="preview-box">${escapeHtml(c.remotePreview)}</div>
            </div>
          </div>
          <div class="row-end">
            <label class="chip"><input type="radio" name="cf_${idx}" data-cf-path="${escapeHtml(c.logicalPath)}" value="keep-local" checked /> 保留本机</label>
            <label class="chip"><input type="radio" name="cf_${idx}" data-cf-path="${escapeHtml(c.logicalPath)}" value="take-remote" /> 采用远端</label>
          </div>
        </div>
      `;
    })
    .join('');
}

async function refreshBootstrap() {
  try {
    state.bootstrap = await apiPost('/api/bootstrap', {});
    renderAll();
  } catch (err) {
    showBanner('err', `加载状态失败：${err.message}`);
  }
}

async function refreshLocalStatusOnly({ silent = true } = {}) {
  if (state.busy || !state.bootstrap) return;
  try {
    const res = await apiPost('/api/sync/local-status', {});
    state.bootstrap.localDirty = res.localDirty;
    state.bootstrap.autoSync = res.autoSync;
    renderDirtyReminder(state.bootstrap.settings, res.localDirty);
    renderAutoSyncStatus(state.bootstrap.settings, res.autoSync);
    if (!silent) {
      showBanner(
        res.localDirty?.hasChanges ? 'warn' : 'ok',
        res.localDirty?.hasChanges
          ? `检测到 ${res.localDirty.total} 项本地变更尚未同步`
          : '本机与同步账本一致，暂无未上传变更',
      );
    }
  } catch (err) {
    if (!silent) showBanner('err', `检测本地状态失败：${err.message}`);
  }
}

async function maybeTriggerSyncOnOpen() {
  if (state.openAutoSyncTriggered) return;
  state.openAutoSyncTriggered = true;

  const settings = state.bootstrap?.settings;
  const profiles = state.bootstrap?.profiles || [];
  if (!settings?.syncOnOpen || !settings?.activeProfileId || profiles.length === 0) return;
  if (state.busy) return;

  setBusy(true, '自动同步中...');
  try {
    const res = await apiPost('/api/sync/auto-trigger', { reason: 'open' });
    if (res.autoSync && state.bootstrap) {
      state.bootstrap.autoSync = res.autoSync;
      renderAutoSyncStatus(state.bootstrap.settings, res.autoSync);
    }
    if (res.triggered && res.result) {
      if (res.result.status === 'conflicts') {
        renderPlan(res.result.plan, { title: '自动同步发现冲突（已暂停写入）', allowApply: false });
        showBanner('warn', `打开时自动同步检测到 ${res.result.plan.conflicts.length} 处冲突，请选择保留方案后继续。`);
      } else if (res.result.status === 'synced') {
        const s = res.result.summary;
        await refreshBootstrap();
        if ((s.pushed || 0) + (s.pulled || 0) + (s.merged || 0) > 0) {
          showBanner('ok', `打开面板已自动同步：上传 ${s.pushed} 项 · 拉取 ${s.pulled} 项 · 智能合并 ${s.merged} 项`);
        }
      }
    }
  } catch (err) {
    showBanner('err', `打开时自动同步失败：${err.message}`);
  } finally {
    setBusy(false);
  }
}

async function runSync(mode = 'bidirectional', resolutions = {}) {
  if (state.busy) return;
  const profileId = $('activeProfileSelect').value;
  if (!profileId) {
    switchTab('targets');
    showBanner('warn', '请先添加并保存一个同步目标（云盘目录 / WebDAV / Git）');
    return;
  }
  hideBanner();
  setBusy(true, mode === 'push' ? '上传中...' : mode === 'pull' ? '拉取中...' : '同步中...');
  try {
    const res = await apiPost('/api/sync/run', { profileId, mode, resolutions });
    if (res.result.status === 'conflicts') {
      renderPlan(res.result.plan, { title: '发现冲突（已暂停写入）', allowApply: false });
      showBanner('warn', `检测到 ${res.result.plan.conflicts.length} 处冲突，请选择保留方案后继续。`);
    } else {
      $('conflictCard').classList.add('hidden');
      $('planCard').classList.add('hidden');
      const s = res.result.summary;
      const rbNote = res.result.rollbackSnapshot ? '（已自动建回滚快照）' : '';
      showBanner(
        'ok',
        `同步完成！上传 ${s.pushed} 项 · 拉取 ${s.pulled} 项 · 智能合并 ${s.merged} 项 · 一致 ${s.unchanged} 项 ${rbNote}`,
      );
      await refreshBootstrap();
    }
  } catch (err) {
    showBanner('err', `同步失败：${err.message}`);
  } finally {
    setBusy(false);
  }
}

async function runPreview(mode = 'bidirectional') {
  if (state.busy) return;
  const profileId = $('activeProfileSelect').value;
  if (!profileId) {
    switchTab('targets');
    showBanner('warn', '请先配置一个同步目标');
    return;
  }
  hideBanner();
  setBusy(true, '预览中...');
  try {
    const res = await apiPost('/api/sync/preview', { profileId, mode });
    switchTab('overview');
    renderPlan(res.plan, { title: `差异预览（${mode}）`, allowApply: true });
    showBanner('info', '预览完成（只读，未修改任何本地或远端文件）');
  } catch (err) {
    showBanner('err', `预览失败：${err.message}`);
  } finally {
    setBusy(false);
  }
}

function collectProfileFormPayload() {
  const type = state.formType;
  if (type === 'folder') {
    return {
      id: state.editingProfileId || undefined,
      type: 'folder',
      name: $('f_name').value.trim() || '云盘目录同步',
      config: {
        dirPath: $('f_dirPath').value.trim(),
        slotName: $('f_slotName').value.trim() || 'agy-sync-vault',
      },
    };
  }
  if (type === 'webdav') {
    return {
      id: state.editingProfileId || undefined,
      type: 'webdav',
      name: $('w_name').value.trim() || 'WebDAV 云盘',
      config: {
        endpoint: $('w_endpoint').value.trim(),
        remotePath: $('w_remotePath').value.trim() || '/agy-sync',
        username: $('w_username').value.trim(),
      },
      credentials: {
        password: $('w_password').value,
      },
    };
  }
  return {
    id: state.editingProfileId || undefined,
    type: 'git',
    name: $('g_name').value.trim() || 'Git 私有仓库',
    config: {
      repoUrl: $('g_repoUrl').value.trim(),
      branch: $('g_branch').value.trim() || 'main',
      authMode: $('g_authMode').value,
      username: $('g_username').value.trim(),
    },
    credentials: {
      token: $('g_token').value,
    },
  };
}

function resetProfileForm() {
  state.editingProfileId = null;
  $('formHeading').textContent = '添加同步方式';
  $('btnResetForm').classList.add('hidden');
  $('f_name').value = '';
  $('f_dirPath').value = '';
  $('f_slotName').value = 'agy-sync-vault';
  $('w_name').value = '';
  $('w_endpoint').value = '';
  $('w_remotePath').value = '/agy-sync';
  $('w_username').value = '';
  $('w_password').value = '';
  $('g_name').value = '';
  $('g_repoUrl').value = '';
  $('g_branch').value = 'main';
  $('g_username').value = '';
  $('g_token').value = '';
}

function bindEvents() {
  // Tabs
  document.querySelectorAll('.tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      switchTab(btn.dataset.tab);
      if (btn.dataset.tab === 'conversations') {
        void loadConversationsPanel();
      }
    });
  });

  // Transport type switch
  document.querySelectorAll('#transportTypeSwitch .pill').forEach((btn) => {
    btn.addEventListener('click', () => switchFormType(btn.dataset.type));
  });

  // Hero actions
  $('btnSyncNow').addEventListener('click', () => runSync('bidirectional'));
  $('btnPreview').addEventListener('click', () => runPreview('bidirectional'));
  $('btnPushOnly').addEventListener('click', () => runSync('push'));
  $('btnPullOnly').addEventListener('click', () => runSync('pull'));
  $('btnRefresh').addEventListener('click', () => refreshBootstrap());
  $('btnDirtySyncNow').addEventListener('click', () => runSync('bidirectional'));
  $('btnDirtyCheck').addEventListener('click', () => refreshLocalStatusOnly({ silent: false }));

  $('activeProfileSelect').addEventListener('change', async (e) => {
    const val = e.target.value;
    if (!val) return;
    await apiPost('/api/settings/update', { activeProfileId: val });
    await refreshBootstrap();
  });

  // Module checkbox toggles
  $('moduleList').addEventListener('change', async (e) => {
    if (!e.target.matches('input[data-mod-id]')) return;
    const checked = [...document.querySelectorAll('input[data-mod-id]:checked')].map(
      (el) => el.dataset.modId,
    );
    await apiPost('/api/settings/update', { enabledModules: checked });
    await refreshBootstrap();
  });

  // Plan & Conflict buttons
  $('btnClosePlan').addEventListener('click', () => $('planCard').classList.add('hidden'));
  $('btnCancelConflicts').addEventListener('click', () => $('conflictCard').classList.add('hidden'));

  $('conflictList').addEventListener('change', (e) => {
    if (e.target.matches('input[data-cf-path]')) {
      state.conflictChoices[e.target.dataset.cfPath] = e.target.value;
    }
  });

  $('btnApplyPreview').addEventListener('click', async () => {
    if (!state.pendingPlan) return;
    if (state.pendingPlan.isBundle && state.pendingBundleBase64) {
      await applyPendingBundle(state.conflictChoices);
    } else {
      await runSync(state.pendingPlan.plan.mode || 'bidirectional', state.conflictChoices);
    }
  });

  $('btnResolveAndSync').addEventListener('click', async () => {
    if (state.pendingPlan?.isBundle && state.pendingBundleBase64) {
      await applyPendingBundle(state.conflictChoices);
    } else {
      await runSync(state.pendingPlan?.plan?.mode || 'bidirectional', state.conflictChoices);
    }
  });

  // Detected cloud chips
  $('detectedClouds').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-cloud-idx]');
    if (!btn) return;
    const c = state.bootstrap?.cloudFolders?.[Number(btn.dataset.cloudIdx)];
    if (!c) return;
    $('f_name').value = `${c.label} 同步`;
    $('f_dirPath').value = c.path;
  });

  // WebDAV preset chips
  $('webdavPresetChips').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-preset-id]');
    if (!btn) return;
    const preset = (state.bootstrap?.webdavPresets || []).find((p) => p.id === btn.dataset.presetId);
    if (!preset) return;
    $('w_name').value = preset.name;
    $('w_endpoint').value = preset.defaultEndpoint || '';
    $('w_remotePath').value = preset.defaultRemotePath || '/agy-sync';
    $('webdavPresetHint').textContent = preset.hint || '';
  });

  // Git auth mode toggle
  $('g_authMode').addEventListener('change', (e) => {
    $('gitTokenFields').classList.toggle('hidden', e.target.value !== 'token');
  });

  // Profile Test / Save / Reset
  $('btnResetForm').addEventListener('click', resetProfileForm);

  $('btnTestConn').addEventListener('click', async () => {
    try {
      const payload = collectProfileFormPayload();
      showBanner('info', '正在测试连通性...');
      const res = await apiPost('/api/profiles/test', payload);
      showBanner(
        res.result.ok ? 'ok' : 'err',
        `${res.result.ok ? '连通成功' : '连接失败'} (${res.result.latencyMs}ms)：${res.result.message}`,
      );
    } catch (err) {
      showBanner('err', `测试失败：${err.message}`);
    }
  });

  $('btnSaveProfile').addEventListener('click', async () => {
    try {
      const payload = collectProfileFormPayload();
      const res = await apiPost('/api/profiles/upsert', payload);
      resetProfileForm();
      showBanner('ok', `已保存同步目标「${res.profile.name}」`);
      await refreshBootstrap();
    } catch (err) {
      showBanner('err', `保存失败：${err.message}`);
    }
  });

  // Saved profile row actions
  $('savedProfileList').addEventListener('click', async (e) => {
    const useId = e.target.dataset?.useProfile;
    const editId = e.target.dataset?.editProfile;
    const delId = e.target.dataset?.delProfile;
    if (useId) {
      await apiPost('/api/settings/update', { activeProfileId: useId });
      showBanner('ok', '已切换默认同步目标');
      await refreshBootstrap();
    } else if (editId) {
      const p = (state.bootstrap?.profiles || []).find((x) => x.id === editId);
      if (!p) return;
      state.editingProfileId = p.id;
      $('formHeading').textContent = `编辑目标：${p.name}`;
      $('btnResetForm').classList.remove('hidden');
      switchFormType(p.type);
      if (p.type === 'folder') {
        $('f_name').value = p.name;
        $('f_dirPath').value = p.config.dirPath || '';
        $('f_slotName').value = p.config.slotName || 'agy-sync-vault';
      } else if (p.type === 'webdav') {
        $('w_name').value = p.name;
        $('w_endpoint').value = p.config.endpoint || '';
        $('w_remotePath').value = p.config.remotePath || '/agy-sync';
        $('w_username').value = p.config.username || '';
        $('w_password').value = '';
      } else if (p.type === 'git') {
        $('g_name').value = p.name;
        $('g_repoUrl').value = p.config.repoUrl || '';
        $('g_branch').value = p.config.branch || 'main';
        $('g_authMode').value = p.config.authMode || 'token';
        $('g_username').value = p.config.username || '';
        $('g_token').value = '';
      }
    } else if (delId) {
      await apiPost('/api/profiles/delete', { id: delId });
      showBanner('info', '已删除该同步目标及本地关联凭证');
      await refreshBootstrap();
    }
  });

  // Portable Bundle Export & Import
  $('btnExportBundle').addEventListener('click', async () => {
    try {
      showBanner('info', '正在打包并执行脱敏校验...');
      const res = await apiPost('/api/bundle/export', {});
      const bytes = Uint8Array.from(atob(res.base64), (c) => c.charCodeAt(0));
      const blob = new Blob([bytes], { type: 'application/zip' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = res.filename;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      showBanner('ok', `已导出 ${res.filename}（${res.summary.fileCount} 项，${formatBytes(res.summary.zipBytes)}，已全量脱敏）`);
    } catch (err) {
      showBanner('err', `导出失败：${err.message}`);
    }
  });

  $('bundleFileInput').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const buf = await file.arrayBuffer();
      const bytes = new Uint8Array(buf);
      let binary = '';
      for (let i = 0; i < bytes.length; i += 0x8000) {
        binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      }
      state.pendingBundleBase64 = btoa(binary);
      const res = await apiPost('/api/bundle/preview', { base64: state.pendingBundleBase64 });
      switchTab('overview');
      renderPlan(res.plan, { title: `便携包导入预览：${file.name}`, allowApply: true, isBundle: true });
      showBanner('info', '便携包解析成功，确认无误后点击“确认执行同步”即可智能合并写入（自动建回滚点）');
    } catch (err) {
      showBanner('err', `解析便携包失败：${err.message}`);
    } finally {
      e.target.value = '';
    }
  });

  // Plugin roster copy repo URL
  $('rosterContainer').addEventListener('click', async (e) => {
    const url = e.target.dataset?.copyUrl;
    if (!url) return;
    try {
      await navigator.clipboard.writeText(url);
      showBanner('ok', `已复制仓库地址：${url}（粘贴到 AGY Market 即可安装）`);
    } catch {
      showBanner('info', `仓库地址：${url}`);
    }
  });

  // Safety & Settings
  $('btnSaveSettings').addEventListener('click', async () => {
    try {
      const aliases = $('s_legacyAliases')
        .value.split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const rawInterval = Number($('s_autoSyncIntervalMinutes').value || 15);
      const clampedInterval = Math.min(180, Math.max(5, Math.round(Number.isFinite(rawInterval) ? rawInterval : 15)));
      await apiPost('/api/settings/update', {
        deviceLabel: $('s_deviceLabel').value.trim(),
        maxRollbackSnapshots: Number($('s_maxRollbacks').value || 3),
        legacyHomeAliases: aliases,
        dirtyReminderEnabled: $('s_dirtyReminderEnabled').checked,
        syncOnOpen: $('s_syncOnOpen').checked,
        autoSyncEnabled: $('s_autoSyncEnabled').checked,
        autoSyncIntervalMinutes: clampedInterval,
      });
      showBanner('ok', '设置已保存');
      await refreshBootstrap();
    } catch (err) {
      showBanner('err', `保存失败：${err.message}`);
    }
  });

  // Rollbacks
  $('rollbackList').addEventListener('click', async (e) => {
    const restoreId = e.target.dataset?.restoreRb;
    const delId = e.target.dataset?.delRb;
    if (restoreId) {
      try {
        const res = await apiPost('/api/rollback/restore', { snapshotId: restoreId });
        showBanner('ok', `已还原快照（恢复 ${res.restored.restoredCount} 项，移除新增 ${res.restored.removedCount} 项）`);
        await refreshBootstrap();
      } catch (err) {
        showBanner('err', `回滚失败：${err.message}`);
      }
    } else if (delId) {
      await apiPost('/api/rollback/delete', { snapshotId: delId });
      await refreshBootstrap();
    }
  });

  $('btnClearRollbacks').addEventListener('click', async () => {
    const res = await apiPost('/api/rollback/clear', {});
    showBanner('info', `已清空 ${res.cleared} 份回滚快照`);
    await refreshBootstrap();
  });

  // Conversation Migration Tab
  $('btnConvRefresh').addEventListener('click', () => loadConversationsPanel({ force: true }));
  $('btnCloseConvPreview').addEventListener('click', () => $('convPreviewCard').classList.add('hidden'));
  $('convSearchInput').addEventListener('input', () => renderConversationsPanel());

  $('convCompactSelect').addEventListener('change', async (e) => {
    try {
      const res = await apiPost('/api/conversations/select', {
        conversationCompactLevel: e.target.value,
      });
      if (state.conversationsData) state.conversationsData.compactLevel = e.target.value;
      if (res.localDirty && state.bootstrap) {
        state.bootstrap.localDirty = res.localDirty;
        renderDirtyReminder(res.settings || state.bootstrap.settings, res.localDirty);
      }
      showBanner('ok', `已切换 Compact 压缩档位为 ${e.target.value}`);
    } catch (err) {
      showBanner('err', `更新压缩档位失败：${err.message}`);
    }
  });

  $('localConvList').addEventListener('change', async (e) => {
    if (!e.target.matches('input[data-conv-select]')) return;
    const convId = e.target.dataset.convSelect;
    const checked = e.target.checked;
    const current = new Set(state.conversationsData?.selectedConversationIds || []);
    if (checked) current.add(convId);
    else current.delete(convId);
    const nextIds = [...current];
    try {
      const res = await apiPost('/api/conversations/select', { selectedConversationIds: nextIds });
      if (state.conversationsData) {
        state.conversationsData.selectedConversationIds = nextIds;
        for (const item of state.conversationsData.localConversations || []) {
          item.selected = current.has(item.conversationId);
        }
      }
      if (res.localDirty && state.bootstrap) {
        state.bootstrap.localDirty = res.localDirty;
        renderDirtyReminder(res.settings || state.bootstrap.settings, res.localDirty);
      }
      showBanner('info', checked ? '已勾选该对话纳入下次同步（点顶部「一键同步」即刻上传）' : '已移出同步列表');
    } catch (err) {
      e.target.checked = !checked;
      showBanner('err', `保存选择失败：${err.message}`);
    }
  });

  $('localConvList').addEventListener('click', async (e) => {
    const previewId = e.target.dataset?.convPreview;
    if (previewId) {
      await previewConversationHandoff(previewId, 'local');
    }
  });

  const handleSyncedListClick = async (container, e) => {
    const previewId = e.target.dataset?.syncedPreview;
    const resumeId = e.target.dataset?.syncedResume;
    const copyId = e.target.dataset?.syncedCopy;
    const dismissId = e.target.dataset?.syncedDismiss;
    const restoreId = e.target.dataset?.syncedRestore;
    if (previewId) {
      await previewConversationHandoff(previewId, 'synced');
    } else if (dismissId || restoreId) {
      await toggleConversationDismiss(dismissId || restoreId, Boolean(dismissId));
    } else if (resumeId || copyId) {
      const targetId = resumeId || copyId;
      const sel = container.querySelector(`select[data-project-for="${targetId}"]`);
      const projectId = sel ? sel.value : '';
      await triggerConversationResume(targetId, {
        projectId,
        mode: copyId ? 'copy-only' : 'create',
      });
    }
  };

  const handleMergeCheckboxChange = (e) => {
    if (!e.target.matches('input[data-merge-pick]')) return;
    const id = e.target.dataset.mergePick;
    if (e.target.checked) state.mergeSelectedIds.add(id);
    else state.mergeSelectedIds.delete(id);
    updateMergeSelectedButtons();
  };

  $('syncedConvList').addEventListener('click', (e) => handleSyncedListClick($('syncedConvList'), e));
  $('syncedConvList').addEventListener('change', handleMergeCheckboxChange);
  $('archivedConvList').addEventListener('click', (e) => handleSyncedListClick($('archivedConvList'), e));
  $('archivedConvList').addEventListener('change', handleMergeCheckboxChange);

  $('btnMergeSelectedPreview').addEventListener('click', async () => {
    const ids = [...state.mergeSelectedIds];
    if (ids.length < 2) return;
    await previewMergedHandoff(ids);
  });

  $('btnMergeSelected').addEventListener('click', async () => {
    const ids = [...state.mergeSelectedIds];
    if (ids.length < 2) return;
    const canCreate = Boolean(state.conversationsData?.canCreateConversation);
    await triggerMergedResume(ids, { mode: canCreate ? 'create' : 'copy-only' });
  });

  $('divergedConvList').addEventListener('click', async (e) => {
    const rootPreview = e.target.dataset?.mergeThreadPreview;
    const rootResume = e.target.dataset?.mergeThreadResume;
    const rootCopy = e.target.dataset?.mergeThreadCopy;
    const rootKey = rootPreview || rootResume || rootCopy;
    if (!rootKey) return;
    const thread = (state.conversationsData?.divergedThreads || []).find((t) => t.threadRootId === rootKey);
    if (!thread || thread.branchIds.length < 2) return;
    const sel = $('divergedConvList').querySelector(`select[data-merge-project-for="${rootKey}"]`);
    const projectId = sel ? sel.value : '';
    if (rootPreview) {
      await previewMergedHandoff(thread.branchIds, { projectId });
    } else {
      await triggerMergedResume(thread.branchIds, {
        projectId,
        mode: rootCopy ? 'copy-only' : 'create',
      });
    }
  });
}

function updateMergeSelectedButtons() {
  const n = state.mergeSelectedIds.size;
  const btn = $('btnMergeSelected');
  const btnPrev = $('btnMergeSelectedPreview');
  if (!btn || !btnPrev) return;
  if (n >= 2) {
    btn.classList.remove('hidden');
    btnPrev.classList.remove('hidden');
    btn.textContent = `合并选中 (${n})`;
  } else {
    btn.classList.add('hidden');
    btnPrev.classList.add('hidden');
  }
}

async function loadConversationsPanel() {
  try {
    state.conversationsData = await apiPost('/api/conversations/list', {});
    const validIds = new Set((state.conversationsData.syncedHandoffs || []).map((h) => h.conversationId));
    for (const id of [...state.mergeSelectedIds]) {
      if (!validIds.has(id)) state.mergeSelectedIds.delete(id);
    }
    renderConversationsPanel();
  } catch (err) {
    showBanner('err', `加载对话列表失败：${err.message}`);
  }
}

function buildProjectSelectOptions(projects, matchedProject) {
  return [
    `<option value="">不绑定特定工作区</option>`,
    ...projects.map((p) => {
      const isMatched = matchedProject?.projectId === p.projectId;
      const mark = isMatched ? ' [自动匹配]' : '';
      return `<option value="${escapeHtml(p.projectId)}" ${isMatched ? 'selected' : ''}>${escapeHtml(p.name)}${mark}</option>`;
    }),
  ].join('');
}

function renderSyncedHandoffCard(h, { projects, canCreateConversation, isArchived = false }) {
  const stepBadge =
    h.stepsTotal > 0 ? `<span class="badge badge-info">进度 ${h.stepsDone}/${h.stepsTotal}</span>` : '';
  const artBadge =
    h.artifactNames?.length > 0 ? `<span class="badge badge-ok">文档 ${h.artifactNames.length}</span>` : '';
  const divergedBadge = h.isDivergedBranch
    ? `<span class="badge badge-warn">分叉分支</span>`
    : '';

  let statusBadge = '';
  let statusNote = '';
  if (h.resumeStatus === 'updated') {
    const deltaText = h.deltaSteps > 0 ? `源端 +${h.deltaSteps} 步新进度` : '源端有新进度';
    statusBadge = `<span class="badge badge-warn">${deltaText}</span>`;
    if (h.resumedInfo?.resumedAt) {
      statusNote = `<div class="conv-status-note">上次已接续于 ${escapeHtml(formatTime(h.resumedInfo.resumedAt))}，远端后续又有新进展</div>`;
    }
  } else if (h.resumeStatus === 'resumed') {
    statusBadge = `<span class="badge badge-ok">本机已接续</span>`;
    if (h.resumedInfo?.resumedAt) {
      const modeLabel = h.resumedInfo.mode === 'merge' || h.resumedInfo.mode === 'merge-copy'
        ? '已合并为'
        : h.resumedInfo.mode === 'copy-only'
          ? '已复制交接词'
          : '已接续为';
      const titleSuffix = h.resumedInfo.localTitle ? `「${escapeHtml(h.resumedInfo.localTitle)}」` : '';
      statusNote = `<div class="conv-status-note">${modeLabel}${titleSuffix} · ${escapeHtml(formatTime(h.resumedInfo.resumedAt))}</div>`;
    }
  } else if (h.resumeStatus === 'superseded') {
    statusBadge = `<span class="badge badge-muted">已有更新接力版</span>`;
    if (h.supersededBy) {
      statusNote = `<div class="conv-status-note">已被「${escapeHtml(h.supersededBy.title)}」（${escapeHtml(h.supersededBy.sourceDeviceLabel || '设备')}）快进取代</div>`;
    }
  } else if (h.resumeStatus === 'dismissed') {
    statusBadge = `<span class="badge badge-muted">已忽略</span>`;
  } else if (h.resumeStatus === 'local-origin') {
    statusBadge = `<span class="badge badge-muted">本机导出</span>`;
  }

  const projOptions = buildProjectSelectOptions(projects, h.matchedProject);
  const checkedAttr = state.mergeSelectedIds.has(h.conversationId) ? 'checked' : '';
  const resumeBtnText =
    h.resumeStatus === 'updated'
      ? '更新接续'
      : isArchived
        ? '再次接续'
        : '一键无缝续聊';
  const itemClasses = [
    'conv-item',
    h.resumeStatus === 'updated' ? 'conv-item-updated' : '',
    isArchived ? 'conv-item-archived' : '',
  ]
    .filter(Boolean)
    .join(' ');

  return `
    <div class="${itemClasses}">
      <div class="conv-row-top">
        <label class="conv-check-wrap" title="勾选 2 条以上可手动合并续聊">
          <input type="checkbox" data-merge-pick="${escapeHtml(h.conversationId)}" ${checkedAttr} />
          <div>
            <div class="conv-title">${escapeHtml(h.title)}</div>
            <div class="conv-meta">
              ${statusBadge}
              ${divergedBadge}
              <span>来源：${escapeHtml(h.sourceDeviceLabel || '设备')}</span>
              ${h.projectName ? `<span>工作区：${escapeHtml(h.projectName)}${h.gitBranch ? ` (${escapeHtml(h.gitBranch)})` : ''}</span>` : ''}
              <span>${h.stepCount || 0} 步</span>
              <span>~${h.estimatedTokens} Token</span>
              <span>${escapeHtml(formatTime(h.exportedAt))}</span>
              ${stepBadge}
              ${artBadge}
            </div>
            ${statusNote}
          </div>
        </label>
        <div class="conv-top-btns">
          <button class="btn btn-ghost btn-xs" data-synced-preview="${escapeHtml(h.conversationId)}">摘要</button>
          ${
            !isArchived
              ? `<button class="btn btn-ghost btn-xs" data-synced-dismiss="${escapeHtml(h.conversationId)}" title="移入折叠区，不再提示">忽略</button>`
              : h.resumeStatus === 'dismissed'
                ? `<button class="btn btn-ghost btn-xs" data-synced-restore="${escapeHtml(h.conversationId)}">恢复</button>`
                : ''
          }
        </div>
      </div>
      <div class="conv-resume-bar">
        <select class="select" data-project-for="${escapeHtml(h.conversationId)}">${projOptions}</select>
        ${
          canCreateConversation
            ? `<button class="btn ${isArchived ? 'btn-ghost' : 'btn-primary'} btn-xs" data-synced-resume="${escapeHtml(h.conversationId)}">${resumeBtnText}</button>`
            : ''
        }
        <button class="btn btn-ghost btn-xs" data-synced-copy="${escapeHtml(h.conversationId)}">复制交接词</button>
      </div>
    </div>
  `;
}

function renderConversationsPanel() {
  const data = state.conversationsData;
  if (!data) return;

  $('convCompactSelect').value = data.compactLevel || 'balanced';

  const synced = data.syncedHandoffs || [];
  const projects = data.localProjects || [];
  const diverged = data.divergedThreads || [];

  // 1. Diverged threads alert & one-click merge section
  const divergedCard = $('divergedConvCard');
  const divergedListEl = $('divergedConvList');
  if (diverged.length === 0) {
    divergedCard.classList.add('hidden');
    divergedListEl.innerHTML = '';
  } else {
    divergedCard.classList.remove('hidden');
    $('divergedConvCount').textContent = `${diverged.length} 组`;
    divergedListEl.innerHTML = diverged
      .map((t) => {
        const projOptions = buildProjectSelectOptions(projects, t.matchedProject);
        const branchRows = t.branches
          .map(
            (b, idx) => `
              <div class="conv-branch-row">
                <span class="badge ${b.isFromCurrentDevice ? 'badge-info' : 'badge-warn'}">分支 ${idx + 1}</span>
                <span class="conv-branch-title">${escapeHtml(b.title)}</span>
                <span class="muted">${escapeHtml(b.sourceDeviceLabel || '设备')} · ${b.stepCount || 0} 步${b.gitBranch ? ` · ${escapeHtml(b.gitBranch)}` : ''}</span>
              </div>
            `,
          )
          .join('');
        return `
          <div class="conv-item conv-item-diverged">
            <div class="conv-row-top">
              <div>
                <div class="conv-title">分叉主题：${escapeHtml(t.title)}</div>
                <div class="conv-meta"><span>共 ${t.branchCount} 个独立推进分支</span></div>
              </div>
              <button class="btn btn-ghost btn-xs" data-merge-thread-preview="${escapeHtml(t.threadRootId)}">合并预览</button>
            </div>
            <div class="conv-branch-list">${branchRows}</div>
            <div class="conv-resume-bar">
              <select class="select" data-merge-project-for="${escapeHtml(t.threadRootId)}">${projOptions}</select>
              ${
                data.canCreateConversation
                  ? `<button class="btn btn-primary btn-xs" data-merge-thread-resume="${escapeHtml(t.threadRootId)}">一键合并续聊 [合]</button>`
                  : ''
              }
              <button class="btn btn-ghost btn-xs" data-merge-thread-copy="${escapeHtml(t.threadRootId)}">复制合并交接词</button>
            </div>
          </div>
        `;
      })
      .join('');
  }

  // 2. Split synced handoffs into Actionable vs. Archived/Resumed/Local-Origin
  const actionable = synced.filter((h) => h.actionable);
  const archived = synced.filter((h) => !h.actionable);
  $('syncedConvCount').textContent = `${actionable.length} 条待接续`;
  updateMergeSelectedButtons();

  const syncedEl = $('syncedConvList');
  if (actionable.length === 0) {
    syncedEl.innerHTML =
      archived.length > 0
        ? '<p class="hint">当前没有待接续的新跨机对话，已接续或本机导出的交接包已收纳到下方折叠区。</p>'
        : '<p class="hint">暂无已同步的跨机对话交接包。在另一台电脑勾选对话并点击「一键同步」后，在这里即可一键无缝续聊。</p>';
  } else {
    syncedEl.innerHTML = actionable
      .map((h) =>
        renderSyncedHandoffCard(h, {
          projects,
          canCreateConversation: data.canCreateConversation,
          isArchived: false,
        }),
      )
      .join('');
  }

  const archivedWrap = $('archivedConvWrap');
  const archivedEl = $('archivedConvList');
  if (archived.length === 0) {
    archivedWrap.classList.add('hidden');
    archivedEl.innerHTML = '';
  } else {
    archivedWrap.classList.remove('hidden');
    $('archivedConvSummary').textContent = `已接续 / 已归档 / 本机导出（${archived.length} 条）`;
    archivedEl.innerHTML = archived
      .map((h) =>
        renderSyncedHandoffCard(h, {
          projects,
          canCreateConversation: data.canCreateConversation,
          isArchived: true,
        }),
      )
      .join('');
  }

  const query = ($('convSearchInput')?.value || '').trim().toLowerCase();
  const locals = (data.localConversations || []).filter((c) => {
    if (!query) return true;
    return (
      String(c.title || '').toLowerCase().includes(query) ||
      String(c.projectName || '').toLowerCase().includes(query)
    );
  });
  $('localConvCount').textContent = `${locals.length} 条（已选 ${(data.selectedConversationIds || []).length}）`;

  const localEl = $('localConvList');
  if (locals.length === 0) {
    localEl.innerHTML = '<p class="hint">未找到匹配的本机对话。</p>';
  } else {
    localEl.innerHTML = locals
      .slice(0, 40)
      .map((c) => {
        const sizeLabel = c.rawTranscriptBytes > 0 ? `原始 ${formatBytes(c.rawTranscriptBytes)}` : '';
        return `
          <div class="conv-item">
            <div class="conv-row-top">
              <label class="conv-check-wrap">
                <input type="checkbox" data-conv-select="${escapeHtml(c.conversationId)}" ${c.selected ? 'checked' : ''} />
                <div>
                  <div class="conv-title">${escapeHtml(c.title)}</div>
                  <div class="conv-meta">
                    ${c.projectName ? `<span>工作区：${escapeHtml(c.projectName)}</span>` : ''}
                    <span>${c.stepCount} 步</span>
                    ${sizeLabel ? `<span>${sizeLabel}</span>` : ''}
                    ${c.artifactCount > 0 ? `<span class="badge badge-muted">${c.artifactCount} 份文档</span>` : ''}
                    <span>${escapeHtml(formatTime(c.updatedAt))}</span>
                  </div>
                </div>
              </label>
              <button class="btn btn-ghost btn-xs" data-conv-preview="${escapeHtml(c.conversationId)}">Compact 预览</button>
            </div>
          </div>
        `;
      })
      .join('');
  }
}

async function previewConversationHandoff(conversationId, source = 'local') {
  try {
    showBanner('info', '正在流式生成 Compact 交接预览（0 LLM 耗费）...');
    const res = await apiPost('/api/conversations/preview', { conversationId, source });
    const h = res.handoff;
    const rawBytes = h.metadata?.rawTranscriptBytes || 0;
    const ratio = rawBytes > 0 ? Math.max(0, Math.round((1 - res.serializedBytes / rawBytes) * 100)) : 0;
    $('convPreviewCard').classList.remove('hidden');
    $('convPreviewTitle').textContent = `Compact 预览：${h.metadata?.title || conversationId}`;
    $('convPreviewMeta').textContent =
      `档位 ${h.compactLevel} · 压缩后 ${formatBytes(res.serializedBytes)}` +
      (rawBytes > 0 ? `（原 ${formatBytes(rawBytes)}，省 ${ratio}%）` : '') +
      ` · 估算 ~${h.context?.estimatedTokens || 0} Token · 脱敏 ${h.redactionCount || 0} 处`;

    const lines = [];
    if (h.workspace?.projectName) {
      lines.push(`工作区：${h.workspace.projectName}${h.workspace.gitBranch ? ` (${h.workspace.gitBranch})` : ''}`);
    }
    if (h.progress?.currentFocus) lines.push(`当前焦点：${h.progress.currentFocus}`);
    if (h.progress?.steps?.length) {
      lines.push('\n[任务进度]');
      for (const s of h.progress.steps) lines.push(`- [${s.status}] ${s.title}`);
    }
    if (h.progress?.modifiedFiles?.length) {
      lines.push('\n[修改文件]');
      for (const f of h.progress.modifiedFiles) lines.push(`- ${f}`);
    }
    if (h.context?.recentTurns?.length) {
      lines.push('\n[最近高保真轮次]');
      for (const t of h.context.recentTurns) {
        lines.push(`#${t.turn} 用户：${t.user}`);
        if (t.assistant) lines.push(`#${t.turn} 助手：${t.assistant}`);
      }
    }
    if (h.artifacts?.length) {
      lines.push(`\n[随包文档] ${h.artifacts.map((a) => a.name).join(', ')}`);
    }
    $('convPreviewBody').textContent = lines.join('\n') || '(空会话)';
    hideBanner();
  } catch (err) {
    showBanner('err', `生成预览失败：${err.message}`);
  }
}

async function triggerConversationResume(conversationId, { projectId = '', mode = 'create' } = {}) {
  try {
    showBanner('info', mode === 'create' ? '正在通过官方接口创建无缝衔接对话...' : '正在落盘文档并生成交接词...');
    const res = await apiPost('/api/conversations/resume', {
      conversationId,
      projectId,
      mode,
    });
    const out = res.result;
    if (out.created) {
      showBanner(
        'ok',
        `已成功创建衔接会话「${out.title}」！请直接切到左侧对话列表继续无缝推进（已落盘 ${out.artifactPaths?.length || 0} 份交接文档，该项已归入下方已接续区）。`,
      );
    } else {
      try {
        await navigator.clipboard.writeText(out.prompt);
        showBanner('ok', `已将结构化交接报文复制到剪贴板（并落盘 ${out.artifactPaths?.length || 0} 份文档），直接粘贴到新对话即可无缝接续！`);
      } catch {
        $('convPreviewCard').classList.remove('hidden');
        $('convPreviewTitle').textContent = '结构化交接报文（请全选复制）';
        $('convPreviewMeta').textContent = `已落盘 ${out.artifactPaths?.length || 0} 份交接文档`;
        $('convPreviewBody').textContent = out.prompt;
        showBanner('info', '已在下方展示交接报文，请直接复制使用。');
      }
    }
    await loadConversationsPanel();
  } catch (err) {
    showBanner('err', `接续失败：${err.message}`);
  }
}

async function toggleConversationDismiss(conversationId, dismissed) {
  try {
    await apiPost('/api/conversations/dismiss', { conversationId, dismissed });
    await loadConversationsPanel();
    showBanner('info', dismissed ? '已将该对话移入折叠区（源端有新进度时会自动再提醒）' : '已恢复到待接续列表');
  } catch (err) {
    showBanner('err', `更新状态失败：${err.message}`);
  }
}

async function previewMergedHandoff(conversationIds, { projectId = '' } = {}) {
  try {
    showBanner('info', '正在生成多分支合并交接预览（0 LLM 耗费）...');
    const res = await apiPost('/api/conversations/merge-preview', { conversationIds, projectId });
    const out = res.result;
    const overlapCount = out.overlappingFiles?.length || 0;
    $('convPreviewCard').classList.remove('hidden');
    $('convPreviewTitle').textContent = `合并交接预览：${out.title}`;
    $('convPreviewMeta').textContent =
      `汇流 ${out.branchCount} 个分支 · 估算 ~${out.estimatedTokens || 0} Token` +
      (overlapCount > 0 ? ` · ⚠ ${overlapCount} 个跨分支重叠修改文件` : ' · 无文件修改重叠');
    $('convPreviewBody').textContent = out.prompt || '';
    hideBanner();
  } catch (err) {
    showBanner('err', `生成合并预览失败：${err.message}`);
  }
}

async function triggerMergedResume(conversationIds, { projectId = '', mode = 'create' } = {}) {
  try {
    showBanner(
      'info',
      mode === 'create'
        ? `正在将 ${conversationIds.length} 个分支合并为统一衔接对话 [合]...`
        : '正在落盘各分支文档并生成合并交接词...',
    );
    const res = await apiPost('/api/conversations/merge-resume', {
      conversationIds,
      projectId,
      mode,
    });
    const out = res.result;
    state.mergeSelectedIds.clear();
    if (out.created) {
      const ovHint =
        out.overlappingFiles?.length > 0
          ? `（检测到 ${out.overlappingFiles.length} 个重叠修改文件，已在首轮提示核对）`
          : '';
      showBanner(
        'ok',
        `已成功创建合并会话「${out.title}」${ovHint}！请切到左侧对话列表继续推进（已分目录落盘 ${out.artifactPaths?.length || 0} 份文档）。`,
      );
    } else {
      try {
        await navigator.clipboard.writeText(out.prompt);
        showBanner('ok', `已将 ${out.branchCount} 分支合并交接词复制到剪贴板（分目录落盘 ${out.artifactPaths?.length || 0} 份文档）！`);
      } catch {
        $('convPreviewCard').classList.remove('hidden');
        $('convPreviewTitle').textContent = `合并交接报文：${out.title}（请全选复制）`;
        $('convPreviewMeta').textContent = `汇流 ${out.branchCount} 分支 · 已落盘 ${out.artifactPaths?.length || 0} 份文档`;
        $('convPreviewBody').textContent = out.prompt;
        showBanner('info', '已在下方展示合并交接报文，请直接复制使用。');
      }
    }
    await loadConversationsPanel();
  } catch (err) {
    showBanner('err', `合并续聊失败：${err.message}`);
  }
}

async function applyPendingBundle(resolutions = {}) {
  if (!state.pendingBundleBase64) return;
  setBusy(true, '导入中...');
  try {
    const res = await apiPost('/api/bundle/apply', {
      base64: state.pendingBundleBase64,
      resolutions,
    });
    if (res.result.status === 'conflicts') {
      renderPlan(res.result.plan, { title: '便携包冲突确认', allowApply: false, isBundle: true });
      showBanner('warn', `便携包导入存在 ${res.result.plan.conflicts.length} 处冲突，请确认保留侧`);
    } else {
      state.pendingBundleBase64 = null;
      $('conflictCard').classList.add('hidden');
      $('planCard').classList.add('hidden');
      showBanner('ok', `便携包导入完成！拉取 ${res.result.summary.pulled} 项 · 智能合并 ${res.result.summary.merged} 项`);
      await refreshBootstrap();
    }
  } catch (err) {
    showBanner('err', `便携包导入失败：${err.message}`);
  } finally {
    setBusy(false);
  }
}

bindEvents();
setInterval(() => {
  void refreshLocalStatusOnly({ silent: true });
}, 60000);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    void refreshLocalStatusOnly({ silent: true });
  }
});
(async () => {
  await refreshBootstrap();
  await maybeTriggerSyncOnOpen();
})();
})();
