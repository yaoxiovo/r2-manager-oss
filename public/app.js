const $ = id => document.getElementById(id);
const profileDialog = $('profile-dialog');
const profileForm = $('profile');
const objectForm = $('objects');
const pickForm = $('pick-form');
const poolObjectsForm = $('pool-objects-form');
const keyForm = $('key-form');
const AUTO_REFRESH_MS = 5 * 60_000;

let accounts = [], selected, editing, page, generation = 0, capacityGeneration = 0, refreshingAll = false;
let publicOrigin = null;
let defaultBucket = 'r2-pool';
let poolsOverview = [], dispatchLogs = [], apiKeys = [], selectedPool = 'default';
let poolObjectsState = { prefix: '', mediaType: '', tag: '', offset: 0, nextOffset: null };
const capacities = new Map();

async function api(path, method = 'GET', data) {
  const options = { method };
  if (data !== undefined) {
    options.headers = { 'Content-Type': 'application/json' };
    options.body = JSON.stringify(data);
  }
  const response = await fetch(path, options);
  if (response.status === 401) {
    location.assign('/auth/login');
    throw new Error('请重新登录。');
  }
  if (response.status === 204) return;
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || '操作失败。');
  return result;
}
function message(id, value, error = false) {
  $(id).textContent = value;
  $(id).classList.toggle('error', error);
}
function button(label, fn) {
  const item = document.createElement('button');
  item.type = 'button';
  item.textContent = label;
  item.addEventListener('click', fn);
  return item;
}
const asGb = bytes => new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 3 }).format(bytes / 1e9) + ' GB';
function formatBytes(bytes) {
  if (bytes == null) return '-';
  if (bytes >= 1e9) return asGb(bytes);
  if (bytes >= 1e6) return (bytes / 1e6).toFixed(2).replace(/\.?0+$/, '') + ' MB';
  if (bytes >= 1e3) return (bytes / 1e3).toFixed(1).replace(/\.?0+$/, '') + ' KB';
  return bytes + ' B';
}
function formatTime(iso) {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleTimeString('zh-CN', { hour12: false });
}
function formatDateTime(iso) {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
}
function statusMeta(cap) {
  if (!cap || cap.usedBytes == null) return null;
  if (cap.writeLocked) return { cls: 'pill-locked', label: '已锁写', detail: '写入已锁定' };
  if (cap.warning) return { cls: 'pill-warning', label: '告急', detail: '容量告急' };
  return { cls: 'pill-ok', label: '正常', detail: '正常可写' };
}
function activeWriteSet() {
  return new Set(poolsOverview.map(pool => pool.activeWriteAlias).filter(Boolean));
}
function syncCachedCapacities(list) {
  const valid = new Set(list.map(account => account.alias));
  for (const key of capacities.keys()) if (!valid.has(key)) capacities.delete(key);
  for (const account of list) {
    const existing = capacities.get(account.alias);
    if (account.capacity) {
      if (!existing || existing.usedBytes == null || !existing.updatedAt || account.capacity.updatedAt >= existing.updatedAt) {
        capacities.set(account.alias, {
          alias: account.alias,
          label: account.label,
          accountId: account.accountId,
          ok: true,
          configured: account.hasMetricsToken,
          ...account.capacity,
        });
      }
    } else if (!account.hasMetricsToken) {
      capacities.set(account.alias, {
        alias: account.alias,
        label: account.label,
        accountId: account.accountId,
        ok: false,
        configured: false,
        error: '未配置 Cloudflare API Token。',
      });
    }
  }
}
function renderAlerts() {
  const container = $('capacity-alerts');
  const locked = [];
  const warning = [];
  for (const account of accounts) {
    const cap = capacities.get(account.alias);
    if (!cap || cap.usedBytes == null) continue;
    if (cap.writeLocked) locked.push({ account, cap });
    else if (cap.warning) warning.push({ account, cap });
  }
  if (!locked.length && !warning.length) {
    container.hidden = true;
    container.replaceChildren();
    return;
  }
  container.hidden = false;
  container.classList.toggle('is-locked', locked.length > 0);
  const title = document.createElement('strong');
  title.textContent = locked.length
    ? `容量告急 · ${locked.length} 个账号已锁定写入${warning.length ? `，${warning.length} 个账号告急` : ''}`
    : `容量告急提醒 · ${warning.length} 个账号接近 9.9 GB 写入上限`;
  const desc = document.createElement('p');
  desc.textContent = locked.length
    ? '以下账号已达到或超过 9.9 GB（预留 100 MB 安全空间），已自动禁止生成 PUT 写入链接并跳过调度；清理空间降至 9.9 GB 以下并刷新后自动恢复。'
    : '以下账号已用空间超过 9 GB，请及时清理或分流，达到 9.9 GB 时将自动锁定写入并切换到池内下一个可用账号。';
  const chips = document.createElement('div');
  chips.className = 'alert-chips';
  for (const { account, cap } of [...locked, ...warning]) {
    const chip = button(
      `${account.label} (${account.alias}) · ${asGb(cap.usedBytes)} / ${asGb(cap.freeBytes)}${cap.writeLocked ? ' · 已锁写' : ' · 告急'}`,
      () => choose(account.alias),
    );
    chip.className = cap.writeLocked ? 'chip chip-locked' : 'chip chip-warning';
    chips.append(chip);
  }
  container.replaceChildren(title, desc, chips);
}
function renderAccounts() {
  const activeSet = activeWriteSet();
  $('count').textContent = accounts.length + ' 个';
  $('empty').hidden = accounts.length > 0;
  $('refresh-all').hidden = accounts.length === 0;
  if (!accounts.length) $('capacity-summary').hidden = true;
  $('accounts').replaceChildren(...accounts.map(account => {
    const li = document.createElement('li');
    const item = button('', () => choose(account.alias));
    const top = document.createElement('div');
    top.className = 'account-top';
    const label = document.createElement('strong');
    label.textContent = account.label;
    top.append(label);
    const pills = document.createElement('span');
    pills.className = 'pill-group';
    if (activeSet.has(account.alias)) {
      const p = document.createElement('span');
      p.className = 'pill pill-active';
      p.textContent = '主写';
      pills.append(p);
    }
    const cap = capacities.get(account.alias);
    const meta = statusMeta(cap);
    if (meta && (cap.writeLocked || cap.warning)) {
      const pill = document.createElement('span');
      pill.className = 'pill ' + meta.cls;
      pill.textContent = meta.label;
      pills.append(pill);
    }
    if (pills.childElementCount) top.append(pills);

    const bottom = document.createElement('div');
    bottom.className = 'account-meta';
    const code = document.createElement('code');
    code.textContent = account.dispatchEnabled ? `${account.alias} · ${account.poolGroup}` : account.alias;
    const usage = document.createElement('span');
    usage.className = 'account-usage';
    if (cap?.usedBytes != null) {
      usage.textContent = `${asGb(cap.usedBytes)} / ${asGb(cap.freeBytes)}`;
      if (cap.writeLocked) usage.classList.add('is-locked');
      else if (cap.warning) usage.classList.add('is-warning');
    } else if (cap && cap.configured === false) {
      usage.textContent = '未配置 Token';
    } else if (cap?.error) {
      usage.textContent = '刷新失败';
      usage.classList.add('error');
    } else {
      usage.textContent = refreshingAll ? '刷新中…' : '待查询';
    }
    bottom.append(code, usage);
    item.className = 'account';
    item.setAttribute('aria-pressed', String(account === selected));
    item.append(top, bottom);
    li.append(item);
    return li;
  }));
}
function renderSelectedCapacity(loading = false) {
  const badge = $('capacity-badge');
  const bar = $('capacity-bar');
  const fill = $('capacity-fill');
  const metaEl = $('capacity-meta');
  if (!selected) return;
  if (loading) {
    badge.hidden = true;
    metaEl.hidden = true;
    message('capacity-result', '正在查询 Cloudflare…');
    return;
  }
  const cap = capacities.get(selected.alias);
  if (!cap) {
    badge.hidden = true;
    bar.hidden = true;
    metaEl.hidden = true;
    message('capacity-result', selected.hasMetricsToken ? '点击刷新查询账号用量。' : '未配置 Cloudflare API Token，编辑账号填写后可自动监测余量。');
    return;
  }
  if (cap.usedBytes != null) {
    const status = statusMeta(cap);
    badge.hidden = false;
    badge.className = 'pill ' + status.cls;
    badge.textContent = status.detail;
    bar.hidden = false;
    const pct = Math.min(100, Math.max(0, (cap.usedBytes / cap.freeBytes) * 100));
    fill.style.width = pct.toFixed(2) + '%';
    fill.className = 'capacity-fill' + (cap.writeLocked ? ' is-locked' : cap.warning ? ' is-warning' : '');
    const writeHint = cap.writeLocked
      ? `写入已锁定（超过 ${asGb(cap.writeLimitBytes)} 上限，保留 ${asGb(cap.safetyReserveBytes)} 安全空间），空出后自动恢复`
      : `安全可写剩余 ${asGb(cap.writableRemainingBytes)}（距 ${asGb(cap.writeLimitBytes)} 锁写线）`;
    const mainText = `已用 ${asGb(cap.usedBytes)} / ${asGb(cap.freeBytes)} · 总免费余量 ${asGb(cap.remainingBytes)} · ${writeHint}`;
    message('capacity-result', mainText, cap.writeLocked);
    const updated = formatTime(cap.updatedAt);
    const noteParts = [];
    if (updated) noteParts.push(`最近刷新 ${updated}`);
    if (cap.stale && cap.error) noteParts.push(`本次刷新失败：${cap.error}`);
    else if (cap.warning && !cap.writeLocked) noteParts.push('容量告急：请及时清理对象或交由调度池分流。');
    metaEl.hidden = noteParts.length === 0;
    metaEl.textContent = noteParts.join(' · ');
    metaEl.classList.toggle('error', Boolean(cap.stale && cap.error));
    return;
  }
  badge.hidden = true;
  bar.hidden = true;
  metaEl.hidden = true;
  message('capacity-result', cap.error || '点击刷新查询账号用量。', cap.configured !== false);
}
function choose(alias, notice = '') {
  selected = accounts.find(account => account.alias === alias);
  generation++;
  capacityGeneration++;
  page = null;
  $('next').hidden = true;
  $('buckets-list').replaceChildren();
  $('object-list').replaceChildren();
  $('refresh-capacity').disabled = false;
  message('result', '');
  if (notice !== null) message('notice', notice);
  $('detail').hidden = !selected;
  $('unselected').hidden = Boolean(selected);
  renderAccounts();
  renderAlerts();
  if (!selected) return;
  for (const name of ['label', 'alias', 'accountId']) $(name).textContent = selected[name];
  $('jurisdiction').textContent = selected.jurisdiction?.toUpperCase() || '默认';
  $('dispatch-info').textContent = selected.dispatchEnabled
    ? `已启用 · 分组 ${selected.poolGroup} · 优先级 P${selected.dispatchPriority}${selected.bucket ? ` · 默认桶 ${selected.bucket}` : '（缺少默认桶，暂不参与写入）'}`
    : `未参与自动调度（分组 ${selected.poolGroup} · 优先级 P${selected.dispatchPriority}）`;
  objectForm.elements.bucket.value = selected.bucket;
  objectForm.elements.prefix.value = '';
  renderSelectedCapacity();
}
async function refresh(alias, notice = '') {
  accounts = await api('/api/accounts');
  syncCachedCapacities(accounts);
  choose(alias || selected?.alias || accounts[0]?.alias, notice);
}

// === Dispatch Center ===
function currentPoolData() {
  return poolsOverview.find(item => item.pool === selectedPool) || poolsOverview[0] || null;
}
function renderDispatch() {
  const select = $('pool-select');
  if (!poolsOverview.length) return;
  if (!poolsOverview.some(item => item.pool === selectedPool)) selectedPool = poolsOverview[0].pool;
  select.replaceChildren(...poolsOverview.map(item => {
    const opt = document.createElement('option');
    opt.value = item.pool;
    opt.textContent = `${item.pool} (${item.stats.eligibleCount}/${item.stats.enabledCount} 可用)`;
    opt.selected = item.pool === selectedPool;
    return opt;
  }));

  const pool = currentPoolData();
  if (!pool) return;
  $('pool-strategy').value = pool.strategy;
  const pubBtn = $('pool-public-toggle');
  pubBtn.textContent = pool.publicRead ? '公开读取：已开启' : '公开读取：已关闭';
  pubBtn.classList.toggle('primary', Boolean(pool.publicRead));

  const activeNode = pool.accounts.find(item => item.isActiveWrite);
  $('kpi-active').textContent = activeNode ? activeNode.alias : '无可用账号';
  $('kpi-active').classList.toggle('error', !activeNode);
  $('kpi-active-sub').textContent = activeNode
    ? `${activeNode.label} · 桶 ${activeNode.bucket}`
    : (pool.stats.lockedCount ? '启用账号已触发 9.9 GB 写锁' : '请启用账号并配置默认桶');

  $('kpi-nodes').textContent = `${pool.stats.eligibleCount} / ${pool.stats.enabledCount}`;
  const nodeSub = [`共 ${pool.stats.totalAccounts} 个分组账号`];
  if (pool.stats.lockedCount) nodeSub.push(`${pool.stats.lockedCount} 个已锁写`);
  else if (pool.stats.warningCount) nodeSub.push(`${pool.stats.warningCount} 个告急`);
  $('kpi-nodes-sub').textContent = nodeSub.join(' · ');

  $('kpi-writable').textContent = pool.stats.checkedCloudflareAccounts ? asGb(pool.stats.totalWritableRemainingBytes) : '待刷新';
  $('kpi-writable-sub').textContent = pool.stats.checkedCloudflareAccounts
    ? `已用 ${asGb(pool.stats.totalUsedBytes)} / ${asGb(pool.stats.totalFreeBytes)}（${pool.stats.checkedCloudflareAccounts} 个 CF 账号）`
    : '配置 R2 读权限 Token 后自动统计';

  $('kpi-objects').textContent = `${pool.stats.objectCount} 个`;
  $('kpi-objects-sub').textContent = pool.stats.indexedBytes ? `登记大小 ${formatBytes(pool.stats.indexedBytes)}` : '逻辑键 → 物理 R2 路由表';

  $('chain-hint').textContent = pool.strategy === 'sequential'
    ? '按优先级 P 从小到大顺序串联填满，达 9.9 GB 写锁自动切下一个'
    : '按安全可写余量从大到小优先写入，自动跳过锁写账号';

  const chainList = $('chain-list');
  $('chain-empty').hidden = pool.accounts.length > 0;
  chainList.replaceChildren(...pool.accounts.map(node => {
    const li = document.createElement('li');
    li.className = 'chain-item' + (node.isActiveWrite ? ' is-active' : !node.eligible ? ' is-inactive' : '');

    const main = document.createElement('div');
    main.className = 'chain-main';
    const top = document.createElement('div');
    top.className = 'chain-top';

    const rank = document.createElement('span');
    rank.className = 'pill ' + (node.isActiveWrite ? 'pill-active' : node.eligible ? 'pill-ok' : node.capacity?.writeLocked ? 'pill-locked' : 'pill-muted');
    rank.textContent = node.isActiveWrite ? '#1 主写' : node.rank ? `#${node.rank} 备选` : (node.capacity?.writeLocked ? '已锁写' : '未激活');

    const title = document.createElement('strong');
    title.textContent = node.label;
    const code = document.createElement('code');
    code.textContent = `${node.alias}${node.bucket ? ' / ' + node.bucket : ''}`;
    const prio = document.createElement('span');
    prio.className = 'muted-text';
    prio.textContent = `P${node.dispatchPriority}`;
    top.append(rank, title, code, prio);

    const sub = document.createElement('div');
    sub.className = 'chain-sub';
    if (node.skipReason) {
      sub.textContent = `跳过原因：${node.skipReason}`;
      if (node.capacity?.writeLocked) sub.classList.add('error');
    } else if (node.capacity) {
      sub.textContent = `安全可写 ${asGb(node.capacity.writableRemainingBytes)} · 已用 ${asGb(node.capacity.usedBytes)} / ${asGb(node.capacity.freeBytes)}`;
    } else {
      sub.textContent = '未配置容量 Token（无法自动做 9.9 GB 写锁保护）';
    }
    main.append(top, sub);

    const actions = document.createElement('div');
    actions.className = 'chain-actions';
    const toggleBtn = button(node.dispatchEnabled ? '暂停调度' : '加入调度', async () => {
      toggleBtn.disabled = true;
      try {
        await api(`/api/accounts/${node.alias}/dispatch`, 'PATCH', { dispatchEnabled: !node.dispatchEnabled });
        await Promise.all([refresh(selected?.alias, null), refreshDispatch()]);
        message('dispatch-notice', `账号「${node.alias}」已${node.dispatchEnabled ? '移出' : '加入'}自动调度。`);
      } catch (error) {
        message('dispatch-notice', error.message, true);
      } finally {
        toggleBtn.disabled = false;
      }
    });
    toggleBtn.className = 'compact';
    const viewBtn = button('详情', () => {
      choose(node.alias, null);
      window.scrollTo({ top: 0, behavior: 'smooth' });
    });
    viewBtn.className = 'compact';
    actions.append(toggleBtn, viewBtn);

    li.append(main, actions);
    return li;
  }));

  renderDispatchLogs();
  renderApiKeys();
  renderAccounts();
}
function renderApiKeys() {
  const list = $('api-keys-list');
  $('keys-empty').hidden = apiKeys.length > 0;
  list.replaceChildren(...apiKeys.map(item => {
    const li = document.createElement('li');
    li.className = 'vobject-item';
    const info = document.createElement('div');
    info.className = 'vobject-info';
    const title = document.createElement('div');
    title.className = 'chain-top';
    const strong = document.createElement('strong');
    strong.textContent = item.name;
    const prefix = document.createElement('code');
    prefix.textContent = item.prefix + '…';
    const scope = document.createElement('span');
    scope.className = 'pill pill-muted';
    scope.textContent = item.poolScope === '*' ? '全部池' : `池 ${item.poolScope}`;
    title.append(strong, prefix, scope);
    const meta = document.createElement('span');
    meta.className = 'muted-text';
    meta.textContent = `权限 ${item.permissions.join('/')} · 创建 ${formatDateTime(item.createdAt)}${item.lastUsedAt ? ' · 最近使用 ' + formatDateTime(item.lastUsedAt) : ''}`;
    info.append(title, meta);

    const revBtn = button('吊销', async () => {
      if (!confirm(`确认吊销 API Key「${item.name}」？吊销后立即失效。`)) return;
      revBtn.disabled = true;
      try {
        await api('/api/dispatch/keys/' + item.id, 'DELETE');
        message('dispatch-notice', `API Key「${item.name}」已吊销。`);
        await refreshDispatch();
      } catch (error) {
        message('dispatch-notice', error.message, true);
      } finally { revBtn.disabled = false; }
    });
    revBtn.className = 'compact danger';
    li.append(info, revBtn);
    return li;
  }));
}
function renderDispatchLogs() {
  const list = $('dispatch-logs');
  const poolLogs = dispatchLogs.filter(item => item.pool === selectedPool || !selectedPool);
  $('logs-empty').hidden = poolLogs.length > 0;
  const actionMap = {
    put: { text: '写入', cls: 'pill-ok' },
    failover: { text: '切号', cls: 'pill-warning' },
    get: { text: '读取', cls: 'pill-muted' },
    delete: { text: '删除', cls: 'pill-locked' },
    policy: { text: '策略', cls: 'pill-active' },
  };
  list.replaceChildren(...poolLogs.map(log => {
    const li = document.createElement('li');
    li.className = 'log-item';
    const head = document.createElement('div');
    head.className = 'log-head';
    const badge = document.createElement('span');
    const info = log.status === 'error' ? { text: '失败', cls: 'pill-locked' } : (actionMap[log.action] || { text: log.action, cls: 'pill-muted' });
    badge.className = 'pill ' + info.cls;
    badge.textContent = info.text;
    const time = document.createElement('span');
    time.className = 'muted-text';
    time.textContent = formatDateTime(log.createdAt);
    head.append(badge);
    if (log.alias) {
      const aliasEl = document.createElement('code');
      aliasEl.textContent = log.bucket ? `${log.alias}/${log.bucket}` : log.alias;
      head.append(aliasEl);
    }
    if (log.logicalKey) {
      const keyEl = document.createElement('code');
      keyEl.className = 'log-key';
      keyEl.textContent = log.logicalKey;
      head.append(keyEl);
    }
    head.append(time);
    const reason = document.createElement('p');
    reason.className = 'log-reason' + (log.status === 'error' ? ' error' : '');
    reason.textContent = log.reason;
    li.append(head, reason);
    return li;
  }));
}
async function refreshDispatch({ reloadObjects = false } = {}) {
  try {
    const data = await api('/api/dispatch/overview');
    poolsOverview = data.pools || [];
    dispatchLogs = data.logs || [];
    apiKeys = data.keys || [];
    renderDispatch();
    if (reloadObjects) await loadPoolObjects({ prefix: poolObjectsState.prefix, mediaType: poolObjectsState.mediaType, tag: poolObjectsState.tag, offset: 0, append: false });
  } catch (error) {
    message('dispatch-notice', '加载调度信息失败：' + error.message, true);
  }
}
async function loadPoolObjects({ prefix = '', mediaType = '', tag = '', offset = 0, append = false } = {}) {
  const statusEl = $('pool-objects-status');
  const nextBtn = $('pool-objects-next');
  statusEl.textContent = '正在查询逻辑对象路由…';
  statusEl.classList.remove('error');
  nextBtn.hidden = true;
  try {
    const params = { pool: selectedPool, offset: String(offset), limit: '50' };
    if (prefix) params.prefix = prefix;
    if (mediaType) params.mediaType = mediaType;
    if (tag) params.tag = tag;
    const result = await api('/api/dispatch/objects?' + new URLSearchParams(params));
    poolObjectsState = { prefix, mediaType, tag, offset, nextOffset: result.nextOffset };
    const pool = currentPoolData();
    const list = $('pool-objects-list');
    const items = result.objects.map(obj => {
      const li = document.createElement('li');
      li.className = 'vobject-item';
      const info = document.createElement('div');
      info.className = 'vobject-info';
      const key = document.createElement('code');
      key.className = 'vobject-key';
      key.textContent = obj.logicalKey;
      const meta = document.createElement('span');
      meta.className = 'muted-text';
      const tagStr = obj.tags?.length ? ` · #${obj.tags.join(' #')}` : '';
      meta.textContent = `[${obj.mediaType || 'other'}] ${obj.alias}/${obj.bucket} · ${formatBytes(obj.sizeBytes)}${tagStr} · ${formatDateTime(obj.updatedAt)}`;
      info.append(key, meta);

      const ops = document.createElement('div');
      ops.className = 'vobject-ops';
      if (pool?.publicRead && publicOrigin) {
        const pubUrl = `${publicOrigin}/o/${encodeURIComponent(obj.pool)}/${obj.logicalKey.split('/').map(encodeURIComponent).join('/')}`;
        const pubBtn = button('对外链接', async () => {
          let copied = false;
          try { await navigator.clipboard.writeText(pubUrl); copied = true; } catch {}
          message('dispatch-notice', copied ? `已复制对外加速链接：${pubUrl}` : `对外加速链接：${pubUrl}`);
        });
        pubBtn.className = 'compact';
        ops.append(pubBtn);
      }
      const getBtn = button('临时下载', async () => {
        getBtn.disabled = true;
        try {
          const signed = await api('/api/dispatch/objects/url', 'POST', { pool: obj.pool, logicalKey: obj.logicalKey, operation: 'get' });
          let copied = false;
          try { await navigator.clipboard.writeText(signed.url); copied = true; } catch {}
          message('dispatch-notice', copied
            ? `已复制「${obj.logicalKey}」的 5 分钟下载链接（路由自 ${signed.alias}/${signed.bucket}）。`
            : `已签发「${obj.logicalKey}」下载链接（5 分钟有效）：${signed.url}`);
          await refreshDispatch();
        } catch (error) {
          message('dispatch-notice', error.message, true);
        } finally { getBtn.disabled = false; }
      });
      getBtn.className = 'compact';
      const delBtn = button('删除', async () => {
        if (!confirm(`确认从 ${obj.alias}/${obj.bucket} 删除物理对象「${obj.logicalKey}」并移除路由索引？`)) return;
        delBtn.disabled = true;
        try {
          const qsDel = new URLSearchParams({ pool: obj.pool, logicalKey: obj.logicalKey });
          await api('/api/dispatch/objects?' + qsDel, 'DELETE');
          message('dispatch-notice', `已删除逻辑对象「${obj.logicalKey}」。`);
          await Promise.all([refreshDispatch(), loadPoolObjects({ prefix: poolObjectsState.prefix, mediaType: poolObjectsState.mediaType, tag: poolObjectsState.tag, offset: 0, append: false })]);
        } catch (error) {
          message('dispatch-notice', error.message, true);
        } finally { delBtn.disabled = false; }
      });
      delBtn.className = 'compact danger';
      ops.append(getBtn, delBtn);
      li.append(info, ops);
      return li;
    });
    if (append) list.append(...items);
    else list.replaceChildren(...items);
    statusEl.textContent = result.total
      ? `存储池「${result.pool}」共 ${result.total} 个逻辑对象（已显示 ${list.childElementCount} 条）`
      : `存储池「${result.pool}」暂无匹配逻辑对象。`;
    nextBtn.hidden = result.nextOffset == null;
  } catch (error) {
    statusEl.textContent = '查询失败：' + error.message;
    statusEl.classList.add('error');
  }
}

async function refreshSingleCapacity(alias) {
  const target = accounts.find(account => account.alias === alias);
  if (!target) return;
  const isSelected = selected?.alias === alias;
  const current = isSelected ? ++capacityGeneration : null;
  if (isSelected) {
    $('refresh-capacity').disabled = true;
    renderSelectedCapacity(true);
  }
  try {
    const result = await api('/api/accounts/' + alias + '/capacity');
    for (const account of accounts) {
      if (account.accountId === result.accountId) {
        capacities.set(account.alias, {
          ...result,
          alias: account.alias,
          label: account.label,
          ok: true,
          configured: true,
        });
      }
    }
    renderAccounts();
    renderAlerts();
    if (selected?.alias === alias && capacityGeneration === current) renderSelectedCapacity();
    refreshDispatch();
  } catch (error) {
    const prev = capacities.get(alias);
    capacities.set(alias, prev?.usedBytes != null
      ? { ...prev, ok: false, stale: true, error: error.message }
      : { alias, label: target.label, accountId: target.accountId, ok: false, configured: target.hasMetricsToken, error: error.message });
    renderAccounts();
    renderAlerts();
    if (selected?.alias === alias && capacityGeneration === current) renderSelectedCapacity();
  } finally {
    if (selected?.alias === alias && capacityGeneration === current) $('refresh-capacity').disabled = false;
  }
}
async function refreshAllCapacities({ auto = false } = {}) {
  if (refreshingAll || !accounts.length) return;
  refreshingAll = true;
  const summaryEl = $('capacity-summary');
  const refreshAllBtn = $('refresh-all');
  refreshAllBtn.disabled = true;
  summaryEl.hidden = false;
  summaryEl.classList.remove('error');
  summaryEl.textContent = auto ? '正在自动刷新全部账号余量…' : '正在刷新全部账号余量…';
  renderAccounts();
  try {
    const data = await api('/api/accounts/capacity');
    for (const item of data.accounts) {
      capacities.set(item.alias, item);
    }
    renderAccounts();
    renderAlerts();
    renderSelectedCapacity();
    refreshDispatch();
    const { checkedCloudflareAccounts, totalCloudflareAccounts, totalWritableRemainingBytes, lockedCloudflareAccounts, warningCloudflareAccounts, refreshedAt } = data.summary;
    const time = formatTime(refreshedAt);
    if (checkedCloudflareAccounts === 0) {
      summaryEl.textContent = `暂未配置 R2 读权限 Token，无法自动查询余量${time ? ' · ' + time : ''}`;
    } else {
      const parts = [
        `已刷新 ${checkedCloudflareAccounts}/${totalCloudflareAccounts} 个账号`,
        `总安全可写 ${asGb(totalWritableRemainingBytes)}`,
      ];
      if (lockedCloudflareAccounts) parts.push(`${lockedCloudflareAccounts} 个已锁写`);
      else if (warningCloudflareAccounts) parts.push(`${warningCloudflareAccounts} 个告急`);
      if (time) parts.push(time);
      summaryEl.textContent = parts.join(' · ');
    }
  } catch (error) {
    summaryEl.textContent = '刷新全部余量失败：' + error.message;
    summaryEl.classList.add('error');
  } finally {
    refreshingAll = false;
    refreshAllBtn.disabled = false;
    renderAccounts();
  }
}
function edit(account) {
  editing = account?.alias;
  profileForm.reset();
  $('profile-title').textContent = editing ? '编辑账号' : '添加账号';
  message('profile-error', '');
  for (const name of ['label', 'alias', 'accountId', 'jurisdiction', 'bucket'])
    profileForm.elements[name].value = account?.[name] || (!editing && name === 'bucket' ? defaultBucket : '');
  profileForm.elements.dispatchEnabled.checked = Boolean(account?.dispatchEnabled);
  profileForm.elements.poolGroup.value = account?.poolGroup || 'default';
  profileForm.elements.dispatchPriority.value = account?.dispatchPriority ?? 100;
  profileForm.elements.alias.readOnly = Boolean(editing);
  for (const name of ['accessKeyId', 'secretAccessKey']) {
    profileForm.elements[name].required = !editing;
    profileForm.elements[name].placeholder = editing ? '两项留空以保留现有密钥' : '';
  }
  profileForm.elements.metricsToken.placeholder = editing ? '留空保留同一 Account ID 的 Token' : '';
  profileDialog.showModal();
}
profileDialog.addEventListener('close', () => profileForm.reset());
$('add').onclick = () => edit();
$('edit').onclick = () => edit(selected);
for (const item of document.querySelectorAll('[data-close]')) item.onclick = () => item.closest('dialog').close();
profileForm.onsubmit = async event => {
  event.preventDefault();
  const submit = event.submitter;
  submit.disabled = true;
  const data = Object.fromEntries(new FormData(profileForm));
  for (const name in data) data[name] = data[name].trim();
  data.dispatchEnabled = profileForm.elements.dispatchEnabled.checked;
  data.poolGroup = data.poolGroup || 'default';
  data.dispatchPriority = data.dispatchPriority === '' ? 100 : Number(data.dispatchPriority);
  try {
    const saved = await api('/api/accounts' + (editing ? '/' + editing : ''), editing ? 'PUT' : 'POST', data);
    profileDialog.close();
    let noticeMsg = '账号已保存。';
    const bRes = saved?.defaultBucketResult;
    if (!editing && bRes) {
      if (bRes.created) noticeMsg = `账号已保存，并自动创建默认桶 ${bRes.bucket}。`;
      else if (bRes.existed) noticeMsg = `账号已保存，默认桶 ${bRes.bucket} 已存在。`;
      else if (bRes.error) noticeMsg = `账号已保存（默认桶 ${bRes.bucket} 自动创建未完成：${bRes.error}）。`;
    }
    await Promise.all([refresh(data.alias, noticeMsg), refreshDispatch()]);
    if (saved?.hasMetricsToken) refreshSingleCapacity(data.alias);
  } catch (error) {
    message(profileDialog.open ? 'profile-error' : 'notice', error.message, true);
  } finally { submit.disabled = false; }
};
$('remove').onclick = async () => {
  const account = selected;
  if (!confirm('移除「' + account.label + '」及其本机保存的凭据？')) return;
  try {
    await api('/api/accounts/' + account.alias, 'DELETE');
    capacities.delete(account.alias);
    await Promise.all([refresh(undefined, '账号已移除。'), refreshDispatch()]);
  } catch (error) { message('notice', error.message, true); }
};
async function action(name, args, render) {
  const current = ++generation;
  const path = '/api/accounts/' + selected.alias + '/' + name;
  message('result', '正在联系 R2…');
  try {
    const result = await api(path + (args ? '?' + new URLSearchParams(args) : ''));
    if (generation === current) render(result);
  } catch (error) {
    if (generation === current) message('result', error.message, true);
  }
}
$('refresh-capacity').onclick = () => selected && refreshSingleCapacity(selected.alias);
$('refresh-all').onclick = () => refreshAllCapacities({ auto: false });
$('pool-select').onchange = event => {
  selectedPool = event.target.value;
  $('pick-result').hidden = true;
  renderDispatch();
  loadPoolObjects({ prefix: '', offset: 0, append: false });
};
$('pool-strategy').onchange = async event => {
  const strategy = event.target.value;
  try {
    await api('/api/dispatch/pools/' + selectedPool, 'PUT', { strategy });
    message('dispatch-notice', `存储池「${selectedPool}」策略已更新为「${strategy === 'sequential' ? '顺序串联填满' : '最大余量优先'}」。`);
    await refreshDispatch();
  } catch (error) {
    message('dispatch-notice', error.message, true);
    renderDispatch();
  }
};
$('pool-public-toggle').onclick = async () => {
  const pool = currentPoolData();
  if (!pool) return;
  const next = !pool.publicRead;
  if (next && !confirm(`确认开启存储池「${pool.pool}」的匿名公开读取？开启后任何人都可通过 ${publicOrigin || location.origin}/o/${pool.pool}/... 读取池内对象并可由前置 CDN 缓存。`)) return;
  try {
    await api('/api/dispatch/pools/' + pool.pool, 'PUT', { publicRead: next });
    message('dispatch-notice', `存储池「${pool.pool}」对外公开读取已${next ? '开启' : '关闭'}。`);
    await refreshDispatch({ reloadObjects: true });
  } catch (error) {
    message('dispatch-notice', error.message, true);
  }
};
keyForm.onsubmit = async event => {
  event.preventDefault();
  const submit = event.submitter;
  submit.disabled = true;
  const data = Object.fromEntries(new FormData(keyForm));
  try {
    const created = await api('/api/dispatch/keys', 'POST', {
      name: data.name.trim(),
      poolScope: data.poolScope.trim() || '*',
      permissions: data.permissions,
    });
    keyForm.reset();
    keyForm.elements.poolScope.value = '*';
    $('new-key-token').textContent = created.token;
    $('new-key-box').hidden = false;
    message('dispatch-notice', `已创建 API Key「${created.name}」。`);
    await refreshDispatch();
  } catch (error) {
    message('dispatch-notice', error.message, true);
  } finally { submit.disabled = false; }
};
$('copy-new-key').onclick = async () => {
  try {
    await navigator.clipboard.writeText($('new-key-token').textContent);
    message('dispatch-notice', '已复制新生成的 API Key。');
  } catch { message('dispatch-notice', '复制失败，请手动选中密钥。', true); }
};
$('refresh-dispatch').onclick = () => refreshDispatch({ reloadObjects: true });
$('refresh-logs').onclick = () => refreshDispatch();
pickForm.onsubmit = async event => {
  event.preventDefault();
  const box = $('pick-result');
  const form = new FormData(pickForm);
  const logicalKey = String(form.get('logicalKey') || '').trim();
  const sizeMb = Number(form.get('sizeMb') || 0);
  const sizeBytes = Number.isFinite(sizeMb) && sizeMb > 0 ? Math.round(sizeMb * 1e6) : 0;
  box.hidden = false;
  box.classList.remove('error');
  box.textContent = '正在模拟选号…';
  try {
    const result = await api('/api/dispatch/pick', 'POST', {
      pool: selectedPool,
      sizeBytes,
      ...(logicalKey ? { logicalKey } : {}),
      refresh: false,
    });
    const skippedText = result.skipped.length
      ? `；已跳过：${result.skipped.map(s => `${s.alias}(${s.reason})`).join('、')}`
      : '';
    box.textContent = `命中：${result.selected.label} (${result.selected.alias} / ${result.selected.bucket}) · ${result.reason}${skippedText}`;
  } catch (error) {
    box.textContent = error.message;
    box.classList.add('error');
  }
};
poolObjectsForm.onsubmit = event => {
  event.preventDefault();
  const form = new FormData(poolObjectsForm);
  loadPoolObjects({
    prefix: String(form.get('prefix') || '').trim(),
    mediaType: String(form.get('mediaType') || '').trim(),
    tag: String(form.get('tag') || '').trim(),
    offset: 0,
    append: false,
  });
};
$('pool-objects-next').onclick = () => {
  if (poolObjectsState.nextOffset != null) {
    loadPoolObjects({ ...poolObjectsState, offset: poolObjectsState.nextOffset, append: true });
  }
};
$('test').onclick = () => action('test', null, result =>
  message('result', result.bucket ? '已验证桶权限 · ' + result.bucket : '连接成功 · ' + result.buckets.length + ' 个桶'));
$('buckets').onclick = () => action('buckets', null, result => {
  $('buckets-list').replaceChildren(...result.buckets.map(name => button(name, () => {
    objectForm.elements.bucket.value = name;
    objectForm.requestSubmit();
  })));
  message('result', result.buckets.length ? '选择桶以查看对象。' : '当前账号没有桶。');
});
function listObjects(args) {
  $('next').hidden = true;
  action('objects', args, result => {
    $('object-list').replaceChildren(...result.objects.map(object => {
      const item = document.createElement('li');
      for (const value of [object.key, Number(object.size).toLocaleString() + ' B']) {
        const span = document.createElement('span');
        span.textContent = value;
        item.append(span);
      }
      return item;
    }));
    message('result', result.bucket + ' · 本页 ' + result.objects.length + ' 个对象');
    page = result.cursor ? { ...args, cursor: result.cursor } : null;
    $('next').hidden = !page;
  });
}
objectForm.onsubmit = event => {
  event.preventDefault();
  $('object-list').replaceChildren();
  listObjects(Object.fromEntries(new FormData(objectForm)));
};
$('next').onclick = () => listObjects(page);
$('agent').onclick = () => $('agent-dialog').showModal();
$('copy').onclick = async () => {
  try {
    await navigator.clipboard.writeText($('command').textContent);
    message('copy-status', '已复制。');
  } catch { message('copy-status', '复制失败，可手动选中命令。'); }
};
$('logout').onclick = async () => {
  try { await api('/auth/logout', 'POST'); location.assign('/auth/login'); }
  catch (error) { message('notice', error.message, true); }
};
Promise.all([refresh(), refreshDispatch({ reloadObjects: true }), api('/api/session').then(result => {
  $('logout').hidden = !(result.authEnabled ?? result.sso);
  publicOrigin = result.publicOrigin || null;
  if (result.defaultBucket) defaultBucket = result.defaultBucket;
  if (result.mcpCommand) $('command').textContent = result.mcpCommand;
  if (publicOrigin) {
    const link = $('public-docs-link');
    link.href = publicOrigin + '/docs';
    link.hidden = false;
    $('keys-origin').textContent = new URL(publicOrigin).host + '/v1/*';
  }
})])
  .then(() => {
    if (accounts.length) refreshAllCapacities({ auto: true });
    setInterval(() => {
      if (document.visibilityState === 'visible' && accounts.length && !profileDialog.open) {
        refreshAllCapacities({ auto: true });
      }
    }, AUTO_REFRESH_MS);
  })
  .catch(error => message('notice', error.message, true));
