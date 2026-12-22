/* Same-origin admin UI. Credentials use HttpOnly cookies; unresolved drafts stay in this page. */
(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const kinds = { project: '项目', project_topic: '专题', process: '流程', template: '模板', session: '会话', workstream: '工作流', execution_task: '执行任务', execution_attempt: '执行尝试', execution_context: '执行上下文', log: '日志' };
  const statuses = { ACTIVE: '使用中', ARCHIVED: '已归档', IDLE: '空闲', COMPLETED: '已完成', WAITING_USER: '等待用户', QUEUED: '排队中', DISPATCHING: '分派中', RUNNING: '运行中', RECONCILING: '核对中', SUCCEEDED: '已成功', FAILED: '失败', CANCELLED: '已取消', PENDING: '待回复', SENT: '已回复', DELIVERED: '已送达', NONE: '尚无回复', UNKNOWN: '结果未知' };
  const documentStatuses = ['ACTIVE', 'ARCHIVED', 'IDLE', 'RUNNING', 'WAITING_USER', 'COMPLETED'];
  const purposeNames = { task:'日常任务', retrieval:'记忆检索', maintenance:'维护', diagnostic:'诊断', unlabelled:'未标注（含历史）' };
  const diagnosticLabels = { field_format: '字段格式', body_budget: '正文预算', other_validation: '其他校验', unclassified: '未分类（含历史）', auto: '已选择专题（含显式指定）', candidates: '仅候选摘要', none: '未选中专题，也无专题候选', unknown: '未观测/失败（含历史）' };
  const state = { authenticated: false, tenant: '', reauth: false, resumeDialog: null, epoch: 0, overview: null, namespace: null, view: 'runtime', tab: 'content', offset: 0, kind: '', project: '', query: '', status: '', sort: 'path', total: 0, remaining: 0, documentsBusy: false, documentSequence: 0, previewSequence: 0, overviewSequence: 0, runtimeSequence: 0, browseSequence: 0, browseBusy: false, browseOffset: 0, browseRemaining: 0, browseFilters: null, browsePages: {}, runtimeCache: new Map(), runtimeDisplayed: null, storageReport: null, storageSequence: 0, routingCache: new Map(), pending: null, mutationBusy: false, fresh: false, editor: null, dirty: false };
  Object.assign(state, { knowledgeOffset: 0, knowledgeRemaining: 0, knowledgeSequence: 0, knowledgeBusy: false, documentSequenceEdit: 0, diagnosisSequence: 0, templateSequence: 0, template: null, previewData: null });
  Object.assign(state, { accessId: null, accessReads: [], copySequence: 0, accessStale: false, pairing: null, pairingTarget: null });
  const pairingsPath = '/admin/api/pairings';
  const controllers = new Set();
  const readControllers = new Map();
  const callFields = {
    days: 'calls-days', outcome: 'calls-outcome', command: 'calls-command',
    namespace: 'calls-namespace', agent_id: 'calls-agent', project: 'calls-project',
    purpose: 'calls-purpose', activity: 'calls-activity', execution_group_id: 'calls-group',
  };
  let callPage = null;
  let callsGrouped = false;
  const routeOutcomes = {
    'no-project': '未找到项目入口', 'no-topics': '暂无启用专题', explicit: '显式指定专题',
    auto: '自动匹配专题', 'candidates-only': '仅请求候选', 'no-query': '未提供检索词',
    ambiguous: '多个专题并列，退回候选', fallback: '未命中专题，退回候选',
  };
  const readActions = { content: '正文', reference: '引用', candidate: '候选摘要', summary: '摘要' };
  const writeActions = { create: '新建', update: '更新', delete: '删除', append: '追加', index: '更新' };
  const historyLabels = { content: '查看历史正文', candidate: '查看候选摘要', append: '查看新增片段', create: '查看新建内容' };
  const writeKinds = {
    project: '长期知识', project_topic: '长期知识', process: '长期知识', template: '模板',
    session: '交接', workstream: '交接', log: '日志',
    execution_task: '执行记录', execution_attempt: '执行记录', execution_context: '执行记录',
  };

  function element(tag, text, className) {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = String(text ?? '');
    if (className) node.className = className;
    return node;
  }
  function button(text, handler, className) {
    const node = element('button', text, className);
    node.type = 'button';
    node.addEventListener('click', handler);
    return node;
  }
  function namespaces() { return state.overview?.namespaces ?? []; }
  function agents() { return state.overview?.agents ?? []; }
  function currentNamespace() { return namespaces().find((n) => n.id === state.namespace); }
  function list(value) { return Array.isArray(value) ? value : []; }
  function names(ids) { return list(ids).map((id) => namespaces().find((n) => n.id === id)?.name || id).join('、') || '未设置'; }
  function notice(message, error = false) {
    $('notice').textContent = message;
    $('notice').className = error ? 'notice error' : 'notice';
    $('notice').hidden = !message;
  }
  function connection(text, status = '') {
    $('connection').textContent = text;
    $('connection').className = `connection ${status}`;
  }
  function errorText(error) {
    if (error.status === 401) return '会话已过期，请重新登录连接。当前草稿与待确认请求仍保留。';
    if (error.status === 403) return '请求未获授权，请检查同源访问方式与管理权限。';
    if (error.status === 429) return '登录尝试过于频繁，请一分钟后重试。';
    if (error.status === 409) return '版本冲突，请刷新并重新审阅最新数据。';
    if (error.status) return `请求失败（HTTP ${error.status}）。${error.message || '请检查输入或服务状态。'}`;
    return '连接中断或请求超时，请检查服务连接后重试。';
  }
  function cancelRead(group) {
    readControllers.get(group)?.abort();
    readControllers.delete(group);
  }
  async function request(path, options = {}) {
    // The bearer is used only for an explicit login exchange, never later requests.
    if (!path.startsWith('/admin/api/') || path.startsWith('//')) throw new Error('无效请求路径');
    if (options.group) cancelRead(options.group);
    const controller = new AbortController();
    const epoch = state.epoch;
    controllers.add(controller);
    if (options.group) readControllers.set(options.group, controller);
    const timeout = setTimeout(() => controller.abort(), 20000);
    try {
      const response = await fetch(path, {
        method: options.method || 'GET', mode: 'same-origin', credentials: 'same-origin',
        redirect: 'error', cache: 'no-store', signal: controller.signal,
        headers: { Accept: 'application/json', 'X-Harness-Admin-Request': '1', ...(state.tenant ? { 'X-Harness-Tenant': state.tenant } : {}), ...(options.bearer ? { Authorization: `Bearer ${options.bearer}` } : {}), ...(options.body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(options.key ? { 'Idempotency-Key': options.key } : {}) },
        ...(options.body !== undefined ? { body: options.body } : {}),
      });
      if (epoch !== state.epoch) throw new Error('已退出');
      if (!response.ok) {
        const error = new Error('');
        error.status = response.status;
        try {
          if (!options.pairing && response.status !== 401 && path !== '/admin/api/login') {
            const data = await response.json();
            const message = typeof data.error === 'string' ? data.error : data.error?.message || data.message;
            if (typeof message === 'string') error.message = message.slice(0, 500);
          }
        } catch { /* The HTTP status still gives a definite failure. */ }
        if (epoch !== state.epoch || controller.signal.aborted) throw new Error('请求已取消');
        if (response.status === 401 && state.authenticated && path !== '/admin/api/login') requireLogin();
        if (response.status === 403 && state.pairing) closePairing();
        throw error;
      }
      if (options.body !== undefined && !options.readBody) return null;
      const data = await response.json();
      if (epoch !== state.epoch || controller.signal.aborted) throw new Error('请求已取消');
      return data;
    } finally {
      clearTimeout(timeout);
      controllers.delete(controller);
      if (options.group && readControllers.get(options.group) === controller) readControllers.delete(options.group);
    }
  }
  function updateControls() {
    const blocked = !state.authenticated || !state.fresh || state.mutationBusy || !!state.pending;
    $('create-namespace').disabled = blocked;
    $('access-create').disabled = blocked;
    const pairingBlocked = blocked || state.accessStale || !pairingEnabled();
    $('runtime-pair').disabled = $('access-pair').disabled = pairingBlocked;
    $('pairing-submit').disabled = pairingBlocked || !$('pairing-default-write').value;
    $('pairing-done').disabled = state.mutationBusy;
    $('access-revoke').disabled = pairingBlocked || $('access-revoke').hidden;
    $('pairing-list').querySelectorAll('button').forEach((node) => { node.disabled = pairingBlocked; });
    $('member-grant').disabled = blocked || !$('member-agent').value;
    $('grant-apply').disabled = blocked || !$('grant-target').value;
    $('edit-namespace').disabled = blocked;
    $('refresh').disabled = state.mutationBusy;
    $('namespace-save').disabled = blocked;
    $('agent-save').disabled = blocked || !canEditAgent(agents().find((agent) => agent.id === state.editor?.id));
    $('document-content').disabled = state.mutationBusy || !!state.pending;
    $('document-preview').disabled = blocked || state.editor?.type !== 'document' || !!state.editor?.busy || !!state.editor?.conflict;
    $('document-save').disabled = blocked || !state.editor?.validated || !!state.editor?.busy || !!state.editor?.conflict;
    $('document-read-latest').disabled = state.mutationBusy || !!state.pending || !!state.editor?.busy;
    $('document-use-latest').disabled = state.mutationBusy || !!state.pending || !state.editor?.latest;
    document.querySelectorAll('[data-edit-agent]').forEach((node) => { node.disabled = blocked; });
    $('access-edit').disabled = blocked || $('access-edit').hidden;
    ['namespace-form', 'agent-form'].forEach((id) => {
      $(id).querySelectorAll('input, textarea, select').forEach((node) => {
        node.disabled = blocked || node.dataset.locked === 'true';
      });
    });
    $('pending-banner').hidden = !state.pending;
    $('retry-mutation').disabled = state.mutationBusy;
    $('abandon-mutation').disabled = state.mutationBusy;
    $('pending-description').textContent = state.pending ? state.pending.label : '';
    if (state.view === 'agents') updateAccessCommand();
    else clearAccessOutput();
  }
  function dirty(value = true) {
    state.dirty = value;
    $('namespace-unsaved').hidden = !value || state.editor?.type !== 'namespace';
    $('agent-unsaved').hidden = !value || state.editor?.type !== 'agent';
    $('document-unsaved').hidden = !value || state.editor?.type !== 'document';
  }
  function closeEditor(force = false) {
    if (!force && state.mutationBusy) return false;
    if (!force && state.dirty && !window.confirm('有未保存的修改。确定放弃这些修改？')) return false;
    cancelRead('document-validation'); cancelRead('document-latest'); state.documentSequenceEdit++;
    ['namespace-dialog', 'agent-dialog', 'document-dialog'].forEach((id) => { if ($(id).open) $(id).close(); });
    state.editor = null;
    dirty(false);
    $('namespace-form').reset();
    $('agent-form').reset();
    $('agent-grants').replaceChildren();
    $('grant-target').replaceChildren();
    $('agent-default-write').replaceChildren();
    $('namespace-form-error').textContent = '';
    $('agent-form-error').textContent = '';
    $('agent-identity').textContent = '';
    $('document-content').value = ''; $('document-error').textContent = '';
    $('document-diff').replaceChildren(); $('document-latest').textContent = ''; $('document-conflict').hidden = true;
    return true;
  }
  function emptyRow(body, columns, message) {
    const cell = element('td', message, 'empty-row');
    cell.colSpan = columns;
    const row = element('tr'); row.append(cell); body.append(row);
  }
  function renderNavigation() {
    $('space-count').textContent = namespaces().length;
    const query = $('namespace-search').value.trim().toLocaleLowerCase();
    const nav = $('namespace-list'); nav.replaceChildren();
    const matches = namespaces().filter((n) => `${n.name} ${n.id}`.toLocaleLowerCase().includes(query));
    for (const namespace of matches) {
      const active = state.view === 'namespace' && namespace.id === state.namespace;
      const node = button('', () => selectNamespace(namespace.id), `namespace-item${active ? ' active' : ''}`);
      if (active) node.setAttribute('aria-current', 'page');
      node.append(element('span', namespace.id === 'shared' ? '共' : '空', 'namespace-icon'));
      const label = element('span');
      label.append(element('strong', namespace.name));
      node.title = namespace.id;
      if (namespace.status === 'ARCHIVED' || namespace.id === 'shared' || namespaces().some((n) => n.id !== namespace.id && n.name === namespace.name)) {
        label.append(element('small', `${namespace.id === 'shared' ? 'shared' : namespace.id.slice(-8)}${namespace.status === 'ARCHIVED' ? ' · 已归档' : ''}`));
      }
      node.append(label); nav.append(node);
    }
    if (!matches.length) nav.append(element('p', query ? '没有匹配的空间' : '暂无空间', 'hint'));
    for (const [id, view] of [['global-agents', 'agents'], ['nav-runtime', 'runtime'], ['nav-calls', 'calls'], ['nav-documents', 'documents'], ['nav-diagnosis', 'diagnosis'], ['nav-handoffs', 'handoffs'], ['nav-executions', 'executions']]) {
      $(id).classList.toggle('active', state.view === view);
      if (state.view === view) $(id).setAttribute('aria-current', 'page');
      else $(id).removeAttribute('aria-current');
    }
  }
  function renderNamespace() {
    const namespace = currentNamespace();
    $('namespace-view').hidden = !namespace || state.view !== 'namespace';
    $('agents-view').hidden = state.view !== 'agents';
    $('runtime-view').hidden = state.view !== 'runtime';
    $('calls-view').hidden = state.view !== 'calls';
    $('browse-view').hidden = !['handoffs', 'executions'].includes(state.view);
    $('knowledge-view').hidden = state.view !== 'documents';
    $('diagnosis-view').hidden = state.view !== 'diagnosis';
    $('empty-view').hidden = !!namespace || state.view !== 'namespace';
    if (!namespace) return;
    $('namespace-title').textContent = namespace.name;
    $('namespace-description').textContent = namespace.description || '暂无描述';
    $('namespace-id').textContent = namespace.id;
    $('namespace-status').textContent = namespace.status === 'ARCHIVED' ? '已归档' : '使用中';
    $('namespace-status').className = `badge${namespace.status === 'ARCHIVED' ? ' archived' : ''}`;
    $('counts').replaceChildren();
    Object.entries(kinds).forEach(([kind, label]) => {
      const card = element('div', undefined, 'count');
      card.append(element('strong', namespace.counts?.[kind] ?? 0), element('span', label));
      $('counts').append(card);
    });
    renderMembers(namespace);
    renderAudit(namespace);
    setTabVisibility();
  }
  function agentEditButton(agent) {
    const node = button('编辑权限', () => openAgent(agent.id), 'text-link');
    node.dataset.editAgent = agent.id;
    return node;
  }
  function renderMembers(namespace) {
    const body = $('members-body'); body.replaceChildren();
    const picker = $('member-agent'); picker.replaceChildren();
    appendOption(picker, '', '选择要授权的 Agent');
    for (const agent of agents()) {
      if (!canEditAgent(agent) || !agent.credential_configured || list(agent.read_namespaces).includes(namespace.id)) continue;
      appendOption(picker, agent.id, agent.name === agent.id ? agent.id : `${agent.name} · ${agent.id}`);
    }
    $('member-setup').hidden = picker.options.length === 1 || namespace.status !== 'ACTIVE';
    for (const member of list(namespace.members)) {
      const row = element('tr');
      const identity = element('td'); identity.append(element('span', member.name || member.id), element('span', member.id, 'hint mono'));
      const action = element('td');
      const agent = agents().find((a) => a.id === member.id);
      action.append(canEditAgent(agent) ? agentEditButton(agent) : element('span', agent ? '已撤销' : '由部署配置管理', 'hint'));
      const revoked = agent?.device_status === 'revoked';
      row.append(identity, element('td', member.read && !revoked ? '允许' : '—'), element('td', member.write && !revoked ? namespace.status === 'ARCHIVED' ? '归档暂停' : '允许' : '—'), action);
      body.append(row);
    }
    if (!body.children.length) emptyRow(body, 4, '该空间暂无授权成员，请在「Agent 接入」中配置。');
  }
  function renderAudit(namespace) {
    const wrap = element('div', undefined, 'table-wrap');
    const table = element('table'); table.append(element('caption', '最近管理操作记录', 'sr-only'));
    const head = element('thead'); const header = element('tr');
    ['时间', '操作', '操作者', '目标'].forEach((label) => { const cell = element('th', label); cell.scope = 'col'; header.append(cell); });
    head.append(header); table.append(head);
    const body = element('tbody');
    const relevant = (record) => typeof record.target === 'string' && (record.target === namespace.id || record.target === `namespace:${namespace.id}` || record.target === `namespaces/${namespace.id}`);
    const records = list(state.overview?.audit).slice().sort((a, b) => Number(relevant(b)) - Number(relevant(a)));
    records.forEach((record) => {
      const row = element('tr');
      ['time', 'action', 'actor', 'target'].forEach((key) => row.append(element('td', typeof record[key] === 'object' ? JSON.stringify(record[key]) : record[key] || '—')));
      body.append(row);
    });
    if (!records.length) emptyRow(body, 4, '暂无操作记录');
    table.append(body); wrap.append(table); $('audit-table').replaceChildren(wrap);
  }
  // The console only prepares CLI arguments. The client verifies live grants before saving.
  const slug = (value) => typeof value === 'string' && /^[a-z0-9][a-z0-9-]{0,127}$/.test(value);
  function loopbackOrigin(origin) {
    return /^https?:\/\/(?:localhost|127(?:\.[0-9]{1,3}){3}|\[::1\])(?::[0-9]+)?$/.test(origin);
  }
  function safeOrigin(origin) {
    return /^https:\/\/(?:[a-z0-9.-]+|\[[0-9a-f:]+\])(?::[0-9]+)?$/.test(origin) || loopbackOrigin(origin);
  }
  function canEditAgent(agent) {
    return !!agent && agent.id !== '@legacy' && (agent.device_status === undefined || agent.device_status === 'active');
  }
  function accessProfiles() {
    const profiles = agents().slice();
    // No registered identities is not proof of legacy access. Require an explicit server flag.
    if (state.overview?.legacy_shared === true) profiles.push({
      id: '@legacy', name: '旧版共享凭据', credential_configured: true,
      read_namespaces: ['shared'], write_namespaces: ['shared'],
      default_read_namespaces: ['shared'], default_write_namespace: 'shared',
    });
    return profiles;
  }
  function accessInfo(agent) {
    const reads = list(agent.read_namespaces).map((id) => namespaces().find((s) => s.id === id)).filter(Boolean);
    const writes = reads.filter((s) => s.status === 'ACTIVE' && list(agent.write_namespaces).includes(s.id));
    const selected = writes.find((s) => s.id === agent.default_write_namespace);
    const info = { reads, writes, selected, ready: false };
    if (agent.device_status === 'active') return { ...info, label: '已配对', issue: '设备已配对，可编辑空间权限。在目标终端运行 harness doctor 检查连接。' };
    if (agent.device_status !== undefined) return { ...info, label: '已撤销', issue: '设备已撤销，原凭据已失效。如需再次接入，请重新添加设备。' };
    if (agent.credential_configured !== true) return { ...info, label: '缺少凭据', issue: '此身份没有可确认的凭据绑定。请在服务部署配置中绑定凭据，重启服务后刷新。' };
    if (!reads.length) return { ...info, label: '待授权', issue: '还没有空间授权。点击「编辑权限」，选择工作空间并填入权限表，确认后保存。' };
    if (!writes.length) return { ...info, label: '仅可读取', issue: '没有可写的在用空间。只读用途可保留现状；要保存交接，请先授权一个未归档的写入空间。' };
    if (agent.default_write_namespace && !selected) return { ...info, label: '默认空间不可写', issue: '原默认空间已归档或不可写。请明确选择其他空间，或编辑权限修正服务默认值。' };
    return { ...info, ready: true, label: selected || writes.length === 1 ? '可接入' : '需选写入空间' };
  }
  function spaceLabel(space) {
    const duplicate = namespaces().some((s) => s.id !== space.id && s.name === space.name);
    return `${space.name}${duplicate ? ` · ${space.id}` : ''}${space.status === 'ARCHIVED' ? '（已归档）' : ''}`;
  }
  function appendOption(select, value, label) {
    const option = element('option', label); option.value = value; select.append(option);
  }
  function renderRoster() {
    const profiles = accessProfiles();
    const query = $('agent-search').value.trim().toLowerCase();
    const grid = $('agents-list'); grid.replaceChildren();
    let activeVisible = false;
    for (const agent of profiles) {
      const info = accessInfo(agent);
      if (![agent.name, agent.id, ...info.reads.flatMap((s) => [s.name, s.id])].join(' ').toLowerCase().includes(query)) continue;
      if (agent.id === state.accessId) activeVisible = true;
      const row = button('', () => { state.pairingTarget = null; selectAgent(agent.id); }, 'agent-row');
      row.setAttribute('aria-pressed', String(agent.id === state.accessId));
      row.append(element('strong', agent.name || agent.id), element('span', info.label, `agent-state${info.ready || agent.device_status === 'active' ? '' : ' attention'}`));
      if (agent.name !== agent.id && agent.id !== '@legacy') row.append(element('code', agent.id));
      grid.append(row);
    }
    $('agent-count').textContent = `${grid.children.length} / ${profiles.length}`;
    $('access-detail').hidden = !!query && !activeVisible;
    $('access-pick').hidden = !$('access-detail').hidden;
    if (!grid.children.length) grid.append(element('p', query ? '没有匹配的身份，请调整搜索条件。' : '暂无可用身份', 'hint'));
  }
  function renderAgents() {
    const profiles = accessProfiles();
    const ready = profiles.filter((a) => accessInfo(a).ready).length;
    const enabled = pairingEnabled();
    $('runtime-pair').hidden = $('access-pair').hidden = !enabled;
    $('runtime-access').classList.toggle('primary', !enabled);
    $('access-intro').textContent = enabled ? '添加设备后，在目标终端配对。配对完成后刷新查看状态。' : '选一个身份，确认读写空间，再到目标设备运行命令。';
    const summary = enabled ? `${profiles.filter((agent) => agent.device_status === 'active').length} 台已配对 · ${pendingPairings().length} 台待配对` : `${ready} 个可接入`;
    $('access-summary').textContent = `${namespaces().length} 个知识空间 · ${profiles.length} 个身份 · ${summary}`;
    renderPairings();
    const limits = state.overview?.limits || {};
    $('limits-text').textContent = [
      `文档上限 ${number(limits.documents, ' 篇')}`,
      `内容上限 ${typeof limits.bytes === 'number' ? number(limits.bytes / 1048576, ' MiB') : '未返回'}`,
      `同时检索 ${number(limits.route_namespaces, ' 个空间')}`,
      `显示最近 ${number(limits.audit_visible, ' 条审计')}`,
    ].join(' · ');
    const paired = profiles.find((agent) => agent.id === state.pairingTarget && agent.device_status === 'active');
    if (!pendingPairings().some((device) => device.id === state.pairingTarget)) state.pairingTarget = null;
    const current = paired || profiles.find((a) => a.id === state.accessId) ||
      profiles.find((agent) => agent.device_status === 'active' || accessInfo(agent).ready) || profiles[0];
    selectAgent(current?.id ?? null);
  }
  function selectAgent(id) {
    state.accessId = id;
    renderRoster();
    const agent = accessProfiles().find((a) => a.id === id);
    const info = agent && accessInfo(agent);
    $('access-name').textContent = agent?.name || id || (pairingEnabled() ? '添加第一台设备' : '先注册 Agent 身份');
    $('access-id').textContent = !agent || id === '@legacy' || id === agent.name ? '' : id;
    $('access-edit').hidden = !canEditAgent(agent);
    $('access-revoke').hidden = !pairingEnabled() || agent?.device_status !== 'active';
    $('access-token-help').hidden = agent?.device_status !== undefined || (!agent && pairingEnabled());
    $('access-grants').hidden = !agent; $('access-grants').open = false;
    const grants = $('access-grant-values'); grants.replaceChildren();
    if (agent) {
      for (const [label, ids] of [
        ['读取授权', agent.read_namespaces], ['写入授权', agent.write_namespaces],
        ['默认读取', agent.default_read_namespaces], ['默认写入', agent.default_write_namespace ? [agent.default_write_namespace] : []],
      ]) {
        const values = list(ids).map((ns) => namespaces().find((s) => s.id === ns)).filter(Boolean);
        grants.append(element('dt', label), element('dd', values.map(spaceLabel).join('、') || '未设置'));
      }
    }
    $('access-issue').textContent = agent ? info.issue || '' : pairingEnabled() ? '点击「添加设备」，选择空间并生成一次性接入码。' : '当前服务没有可接入的身份。请先完成部署中的身份绑定，再刷新此页。';
    $('access-issue').hidden = !$('access-issue').textContent;
    $('access-builder').hidden = !info?.writes.length || agent.device_status !== undefined || agent.credential_configured !== true;
    $('access-project').value = '';
    const select = $('access-write'); select.replaceChildren();
    $('access-reads').replaceChildren();
    state.accessReads = [];
    if (!$('access-builder').hidden) {
      const chosen = info.selected || (!agent.default_write_namespace && info.writes.length === 1 && info.writes[0]);
      if (!chosen) appendOption(select, '', '请选择一个可写空间');
      for (const space of info.writes) appendOption(select, space.id, spaceLabel(space));
      select.value = chosen?.id || '';
      state.accessReads = list(agent.default_read_namespaces).filter((ns) => info.reads.some((s) => s.id === ns));
      for (const space of info.reads) {
        const label = element('label'); label.title = space.id;
        const input = element('input'); input.type = 'checkbox'; input.value = space.id;
        input.checked = state.accessReads.includes(space.id);
        input.addEventListener('change', () => {
          state.accessReads = state.accessReads.filter((ns) => ns !== space.id);
          if (input.checked) state.accessReads.push(space.id);
          updateAccessCommand();
        });
        label.append(input, element('span', spaceLabel(space))); $('access-reads').append(label);
      }
    }
    updateControls();
  }
  function clearAccessOutput() {
    state.copySequence++;
    $('access-command').textContent = ''; $('access-output').hidden = true;
    $('copy-feedback').textContent = ''; $('copy-manual').value = ''; $('copy-manual').hidden = true;
    $('access-verify').textContent = ''; $('access-error').textContent = '';
  }
  function updateAccessCommand() {
    clearAccessOutput();
    const agent = accessProfiles().find((a) => a.id === state.accessId);
    if (!agent || agent.device_status !== undefined || $('access-builder').hidden || $('access-detail').hidden || state.view !== 'agents') return;
    const origin = window.location.origin;
    const write = $('access-write').value;
    const project = $('access-project').value.trim();
    const reads = state.accessReads;
    const { reads: readable, writes } = accessInfo(agent);
    const error = $('access-error');
    $('access-read-count').textContent = `${reads.length} / 8`;
    $('access-scope-note').textContent = [
      '仅配置目标设备，不修改服务授权。',
      write === 'shared' ? '交接也会写入共享空间。' : '',
      write && !reads.includes(write) ? '检索未包含写入空间。' : '',
      reads.length > 1 ? `检索顺序：${reads.map((id) => names([id])).join(' → ')}。` : '',
    ].join('');
    // Use only the console origin and strictly validated IDs in shell commands or AI instructions.
    if (!state.authenticated || !state.fresh || state.pending || state.mutationBusy || state.accessStale) error.textContent = '请等待授权同步，或刷新后重新生成。';
    else if (!safeOrigin(origin)) error.textContent = '请从 HTTPS 或本机回环地址打开后台。';
    else if (!write) error.textContent = '请先选择写入空间。';
    else if (!reads.length || reads.length > 8) error.textContent = '请选择 1 至 8 个检索空间。';
    else if (project && (!slug(project) || project === 'daily')) error.textContent = '项目 ID 仅支持 1–128 位小写字母、数字和连字符，不以连字符开头；daily 会跳过 Harness。';
    else if (agent.credential_configured !== true || (agent.id !== '@legacy' && !slug(agent.id)) ||
      (state.tenant && !slug(state.tenant)) || !slug(write) || !writes.some((s) => s.id === write) ||
      new Set(reads).size !== reads.length || !reads.every((id) => slug(id) && readable.some((s) => s.id === id))) {
      error.textContent = '身份或授权范围无效，请刷新后核对。';
    }
    if (error.textContent) return;
    const args = ['harness', '--url', origin.includes('[') ? `"${origin}"` : origin];
    if (state.tenant) args.push('--tenant', state.tenant);
    if (agent.id !== '@legacy') args.push('--agent-id', agent.id);
    args.push('--namespace', write, '--read-namespaces', reads.join(','), 'setup', '--token-env', 'HARNESS_TOKEN');
    if (project) args.push('--project', project, '--project-root', '.');
    $('access-command').textContent = args.join(' ');
    $('access-verify').textContent = [
      loopbackOrigin(origin) ? '回环地址只连接目标设备本身，跨机器请使用 HTTPS 服务地址。' : '',
      project ? `请在 ${project} 的项目根目录运行，将更新该目录绑定。` : '',
      '返回 connected 后，用 harness doctor 核对连接。',
    ].join('');
    $('access-output').hidden = false;
  }
  async function copyAccess(guide) {
    updateAccessCommand();
    const command = $('access-command').textContent;
    if (!command) return;
    const sequence = state.copySequence;
    const text = guide ? [
      '请帮我接入 Harness。先确认服务地址和运行环境，若没有客户端，从 https://github.com/YS1109/harness-server-public/releases 选择对应平台的正式版并校验 SHA256SUMS。',
      '核对现有配置和环境覆盖项，不替换其他身份或租户；必要时使用独立 HARNESS_CLIENT_CONFIG。请让我在目标环境安全注入 Agent 的 HARNESS_TOKEN，不在聊天中索取、不输出或保存令牌。',
      $('access-verify').textContent, command,
      '用只读检查确认身份、读写空间和项目绑定，不试写记忆；确认后再询问是否接入日常规则。',
    ].join('\n') : command;
    try {
      await window.navigator.clipboard.writeText(text);
      if (sequence === state.copySequence) $('copy-feedback').textContent = guide ? '已复制配置说明，可交给目标设备上的 AI。' : '接入命令已复制。';
    } catch {
      if (sequence !== state.copySequence) return;
      const area = $('copy-manual'); area.hidden = false; area.value = text; area.focus(); area.select();
      $('copy-feedback').textContent = '浏览器未允许自动复制，请手动复制下方已选内容。';
    }
  }
  function pairingEnabled() { return state.overview?.pairing_enabled === true; }
  function pendingPairings() { return pairingEnabled() ? list(state.overview.pending_pairings) : []; }
  function pairingOriginAllowed() {
    return safeOrigin(window.location.origin) && (!state.tenant || slug(state.tenant));
  }
  function renderPairings() {
    const pending = pendingPairings();
    const container = $('pairing-list'); container.replaceChildren();
    $('pending-pairings').hidden = !pending.length;
    for (const device of pending) {
      const row = element('div', undefined, 'pending-device');
      const details = element('div');
      const expires = Date.parse(device.expires_at) <= Date.now() ? '已过期' : `到期：${dateLabel(device.expires_at)}`;
      details.append(element('strong', device.name), element('code', device.id),
        element('div', `${expires} · 读取：${names(device.read_namespaces)} · 写入：${names(device.write_namespaces)}`, 'hint'));
      const cancel = button('取消配对', () => revokePairing(device, true), 'destructive');
      cancel.dataset.cancelPairing = device.id;
      row.append(details, cancel); container.append(row);
    }
    const pairing = state.pairing;
    if (pairing?.code && !pending.some((device) => device.id === pairing.id && device.sha256 === pairing.sha256)) closePairing();
  }
  async function revokePairing(device, pending) {
    if (!device || !state.authenticated || !state.fresh || state.accessStale || state.mutationBusy || state.pending || !pairingEnabled()) return;
    if (pending ? !pendingPairings().includes(device) : device.device_status !== 'active' || !agents().includes(device)) return;
    if (!pairingOriginAllowed()) return notice('请从 HTTPS 或本机回环地址打开后台。', true);
    if (!slug(device.id) || !device.sha256) return notice('缺少设备版本信息，请刷新后重试。', true);
    const label = pending ? '取消配对' : '撤销设备';
    const effect = pending ? '未使用的接入码将失效。' : '此设备的凭据将失效，重新接入需要再次配对。';
    if (!window.confirm(`确定${label}「${device.name}」？\n${device.id}\n${effect}`)) return;
    await submitMutation('POST', `${pairingsPath}/${device.id}/revoke`, { expected_sha256: device.sha256 }, `${label}「${device.name}」`);
  }
  function closePairing() {
    const pairing = state.pairing;
    if (pairing) {
      clearTimeout(pairing.timer);
      pairing.code = '';
      state.pairing = null;
    }
    $('pairing-code').value = ''; $('pairing-code').hidden = true;
    $('pairing-feedback').textContent = ''; $('pairing-expiry').textContent = '';
    $('pairing-error').textContent = ''; $('pairing-title').textContent = '添加设备';
    $('pairing-result').hidden = $('pairing-wait').hidden = true;
    $('pairing-form').reset(); $('pairing-spaces').replaceChildren(); $('pairing-default-write').replaceChildren();
    $('pairing-scope').textContent = ''; $('pairing-count').textContent = '';
    if ($('pairing-dialog').open) $('pairing-dialog').close();
  }
  function pairingGrants() {
    const reads = []; const writes = [];
    for (const row of $('pairing-spaces').children) {
      if (row.querySelector('[data-role="read"]').checked) reads.push(row.dataset.namespace);
      if (row.querySelector('[data-role="write"]').checked) writes.push(row.dataset.namespace);
    }
    const select = $('pairing-default-write');
    const previous = select.value;
    select.replaceChildren();
    for (const id of writes) appendOption(select, id, spaceLabel(namespaces().find((space) => space.id === id)));
    select.value = writes.includes(previous) ? previous : writes.find((id) => id !== 'shared') || writes[0] || '';
    $('pairing-default-field').hidden = writes.length < 2;
    const target = select.value;
    const ordered = target ? [target, ...reads.filter((id) => id !== target)] : reads;
    $('pairing-count').textContent = `${reads.length} / 8`;
    $('pairing-scope').textContent = !select.options.length ? '请至少选择一个写入空间。' :
      `默认写入：${names([target])}。${writes.includes('shared') ? '已允许写入 shared 共享空间。' : ''}`;
    $('pairing-error').textContent = reads.length > 8 ? '最多选择 8 个默认读取空间，请减少选择。' : '';
    $('pairing-submit').disabled = !target || reads.length > 8 || !state.fresh || state.accessStale || !!state.pending;
    return { read_namespaces: ordered, write_namespaces: writes, default_read_namespaces: ordered, default_write_namespace: target };
  }
  function openPairing() {
    if (!state.authenticated || !pairingEnabled() || !state.fresh || state.accessStale || state.pending || state.mutationBusy || state.pairing) return;
    if (!pairingOriginAllowed()) return notice('请从 HTTPS 或本机回环地址打开后台。', true);
    const spaces = namespaces().filter((space) => space.status === 'ACTIVE' && slug(space.id));
    if (!spaces.length) return notice('没有可写空间。请先新建空间或恢复已归档的空间。', true);
    state.pairing = {};
    $('pairing-form').hidden = false;
    for (const space of spaces) {
      const row = element('div', undefined, 'pairing-space'); row.dataset.namespace = space.id;
      const name = element('span', spaceLabel(space));
      if (space.id === 'shared') name.append(element('code', ' shared'));
      row.append(name);
      const controls = {};
      for (const [role, text] of [['read', '读取'], ['write', '写入']]) {
        const label = element('label'); const input = element('input');
        input.type = 'checkbox'; input.dataset.role = role;
        input.setAttribute('aria-label', `${spaceLabel(space)}：${text}`);
        controls[role] = input;
        label.append(input, element('span', text)); row.append(label);
      }
      const { read, write } = controls;
      let explicitRead = false;
      read.addEventListener('change', () => { explicitRead = read.checked; pairingGrants(); });
      write.addEventListener('change', () => {
        read.checked = write.checked || explicitRead; read.disabled = write.checked;
        pairingGrants();
      });
      $('pairing-spaces').append(row);
    }
    pairingGrants(); $('pairing-dialog').showModal(); $('pairing-name').focus();
  }
  async function createPairing(event) {
    event.preventDefault();
    if (!state.pairing || $('pairing-form').hidden || !state.authenticated || !pairingEnabled() || state.accessStale || !state.fresh || state.pending) return;
    const name = $('pairing-name').value.trim();
    const grants = pairingGrants();
    const error = $('pairing-error');
    if (!name) { error.textContent = '设备名称不能为空。'; return; }
    if (!pairingOriginAllowed()) { error.textContent = '请从 HTTPS 或本机回环地址打开后台。'; return; }
    const reads = grants.read_namespaces;
    if (reads.length > 8 || !grants.write_namespaces.includes(grants.default_write_namespace) ||
        !grants.write_namespaces.every((id) => reads.includes(id)) ||
        !reads.every((id) => namespaces().some((space) => space.id === id && space.status === 'ACTIVE'))) {
      error.textContent = '请选择至少一个可写空间，默认读取仅限 1 至 8 个使用中的空间。'; return;
    }
    await submitMutation('POST', pairingsPath, { name, ...grants }, `为「${name}」生成接入码`);
  }
  function checkPairing() {
    const pairing = state.pairing;
    if (!pairing?.code) return false;
    if (Date.now() >= pairing.expires || !state.authenticated || !pairingOriginAllowed() || !$('pairing-dialog').open) {
      closePairing(); notice('接入码已失效或已清除，请刷新查看配对状态。', true); return false;
    }
    return true;
  }
  function showPairing(pairing, result) {
    if (state.pairing !== pairing || !$('pairing-dialog').open || !state.authenticated || !pairingEnabled() || !pairingOriginAllowed()) return;
    pairing.id = result.id; pairing.sha256 = result.sha256;
    pairing.expires = Math.min(Date.parse(result.expires_at), Date.now() + 600000);
    pairing.code = `hp1.${result.code}.${state.tenant || ''}.${window.location.origin}`;
    if (!checkPairing()) return;
    pairing.timer = setTimeout(() => {
      if (state.pairing !== pairing) return;
      closePairing(); notice('接入码已失效，请刷新查看配对状态。', true);
    }, pairing.expires - Date.now());
    $('pairing-wait').hidden = true; $('pairing-result').hidden = false;
    $('pairing-title').textContent = `接入「${result.name}」`;
    $('pairing-expiry').textContent = `仅可使用一次，10 分钟内有效 · ${dateLabel(result.expires_at)} 到期`;
    $('pairing-loopback').hidden = !loopbackOrigin(window.location.origin);
    $('pairing-copy').focus();
  }
  async function copyPairing() {
    if (!checkPairing()) return;
    const pairing = state.pairing;
    try {
      await window.navigator.clipboard.writeText(pairing.code);
      if (pairing !== state.pairing || !checkPairing()) return;
      $('pairing-code').value = ''; $('pairing-code').hidden = true;
      $('pairing-feedback').textContent = '已复制。请在目标终端隐藏粘贴，使用后清空剪贴板。';
    } catch {
      if (pairing !== state.pairing || !checkPairing()) return;
      const area = $('pairing-code'); area.value = pairing.code; area.hidden = false; area.focus(); area.select();
      $('pairing-feedback').textContent = '浏览器未允许自动复制，请手动复制下方接入码。';
    }
  }
  async function loadOverview() {
    const epoch = state.epoch;
    const sequence = ++state.overviewSequence;
    state.fresh = false; updateControls();
    connection('正在同步');
    try {
      const data = await request('/admin/api/overview', { group: 'overview' });
      if (epoch !== state.epoch || sequence !== state.overviewSequence) return false;
      if (!Array.isArray(data.namespaces) || !Array.isArray(data.agents)) throw new Error('无效响应');
      state.overview = data; state.fresh = true; state.accessStale = false;
      if (!currentNamespace()) state.namespace = namespaces()[0]?.id ?? null;
      renderNavigation(); renderNamespace(); renderAgents(); populateSpaces(); updateControls();
      connection('已连接', 'online');
      return true;
    } catch (error) {
      if (epoch !== state.epoch || sequence !== state.overviewSequence) return false;
      state.fresh = false; updateControls(); connection('连接异常', 'offline');
      notice(errorText(error), true);
      return false;
    }
  }
  function setTabVisibility() {
    ['content', 'members', 'audit'].forEach((tab) => {
      $(`panel-${tab}`).hidden = state.tab !== tab;
      $(`tab-${tab}`).setAttribute('aria-selected', String(state.tab === tab));
      $(`tab-${tab}`).tabIndex = state.tab === tab ? 0 : -1;
    });
  }
  function clearDocuments() {
    cancelRead('documents');
    state.documentSequence++; state.previewSequence++; state.documentsBusy = false;
    $('documents-body').replaceChildren();
    $('documents-state').textContent = ''; $('page-label').textContent = '';
    $('previous-page').disabled = true; $('next-page').disabled = true;
    $('documents-body').setAttribute('aria-busy', 'false');
    clearPreview();
  }
  function clearPreview() {
    cancelRead('preview');
    state.previewSequence++;
    $('execution-detail').replaceChildren(); $('execution-detail').hidden = true;
    $('call-history').replaceChildren(); $('call-history').hidden = true;
    $('preview-raw').hidden = false;
    $('preview-raw').open = false;
    $('preview-actions').replaceChildren(); state.previewData = null;
    if ($('preview-dialog').open) $('preview-dialog').close();
    ['preview-title', 'preview-path', 'preview-sha', 'preview-content', 'preview-note', 'preview-state'].forEach((id) => { $(id).textContent = ''; });
  }
  async function selectNamespace(id) {
    if (!closeEditor()) return;
    rememberBrowse(); clearViewReads();
    state.namespace = id; persistBrowse(); state.view = 'namespace'; state.offset = 0;
    clearDocuments(); renderNavigation(); renderNamespace(); updateControls();
    if (state.tab === 'content') await loadDocuments();
  }
  async function loadDocuments() {
    if (!state.authenticated || !currentNamespace()) return;
    const epoch = state.epoch; const sequence = ++state.documentSequence;
    state.documentsBusy = true;
    $('documents-body').setAttribute('aria-busy', 'true');
    $('documents-body').replaceChildren(); $('documents-state').textContent = '正在加载文档…';
    $('page-label').textContent = ''; $('previous-page').disabled = true; $('next-page').disabled = true;
    const query = new URLSearchParams({ namespace: state.namespace, limit: '20', offset: String(state.offset) });
    if (state.kind) query.set('kind', state.kind);
    if (state.project) query.set('project', state.project);
    if (state.query) query.set('q', state.query);
    if (state.status) query.set('status', state.status);
    query.set('sort', state.sort);
    try {
      const data = await request(`/admin/api/documents?${query}`, { group: 'documents' });
      if (epoch !== state.epoch || sequence !== state.documentSequence) return;
      if (!Array.isArray(data.documents ?? data.items)) throw new Error('无效响应');
      const rows = list(data.items ?? data.documents).slice(0, 20);
      state.total = Number.isFinite(data.total) ? Math.max(0, data.total) : rows.length;
      state.remaining = Number.isFinite(data.remaining) ? Math.max(0, data.remaining) : Math.max(0, state.total - state.offset - rows.length);
      for (const item of rows) {
        const field = (key) => item[key] ?? item.metadata?.[key] ?? '';
        const row = element('tr'); const identity = element('td');
        identity.append(button(field('title') || item.path, () => preview(item.path), 'text-link'), element('span', item.path, 'hint mono'));
        const owner = element('td'); owner.append(element('span', field('project') || field('project_id') || '—'), element('span', statusLabel(field('status')), 'hint'));
        row.append(identity, element('td', kinds[field('kind')] || field('kind') || '—'), owner, timeCell(field('updated_at')));
        $('documents-body').append(row);
      }
      if (!rows.length) emptyRow($('documents-body'), 4, state.offset ? '本页已无文档，请返回上一页。' : '暂无匹配文档，可清除筛选条件后查询。');
      connection('已连接', 'online');
      $('documents-state').textContent = '每页最多读取 20 条摘要，点击文档查看原文。';
      $('page-label').textContent = rows.length ? `${state.offset + 1}–${state.offset + rows.length} / ${state.total} 条` : `共 ${state.total} 条`;
      $('previous-page').disabled = state.offset === 0;
      $('next-page').disabled = state.remaining === 0 || rows.length === 0;
    } catch (error) {
      if (epoch !== state.epoch || sequence !== state.documentSequence) return;
      $('documents-body').replaceChildren();
      $('documents-state').textContent = errorText(error);
      emptyRow($('documents-body'), 4, '文档加载失败，可点击查询或刷新重试。');
      $('previous-page').disabled = state.offset === 0;
      if (!error.status) connection('连接异常', 'offline');
    } finally {
      if (epoch === state.epoch && sequence === state.documentSequence) {
        state.documentsBusy = false; $('documents-body').setAttribute('aria-busy', 'false');
      }
    }
  }
  async function preview(path, namespace = state.namespace, execution = false) {
    clearPreview();
    const epoch = state.epoch; const sequence = ++state.previewSequence;
    $('preview-title').textContent = execution ? '执行任务详情' : '文档预览'; $('preview-path').textContent = `${namespace} · ${path}`;
    $('preview-note').textContent = execution ? '只读任务与最近 20 次尝试；不执行或修改任务。' : '只读 Markdown 原文';
    $('preview-raw').classList.toggle('document-raw', !execution);
    $('preview-raw').open = !execution;
    $('preview-state').textContent = '正在读取…';
    if (!$('preview-dialog').open) $('preview-dialog').showModal();
    const query = new URLSearchParams({ namespace, [execution ? 'task_id' : 'path']: path });
    try {
      const data = await request(`/admin/api/${execution ? 'execution' : 'document'}?${query}`, { group: 'preview' });
      if (epoch !== state.epoch || sequence !== state.previewSequence) return;
      $('preview-sha').textContent = execution ? '' : `SHA-256 · ${data.sha256 || '—'}`;
      $('preview-state').textContent = '';
      $('preview-content').textContent = execution ? JSON.stringify({ task: data.task, attempts: data.attempts }, null, 2) : data.content ?? '';
      if (execution) renderExecution(data);
      else {
        state.previewData = { ...data, namespace, path };
        $('preview-note').textContent = `${data.editable ? '可在原空间编辑；身份和核验声明受保护。' : '只读原文；交接、日志或已归档空间使用专用流程。'} ${budgetText(data.budget)}`;
        if (data.editable) {
          const source = state.previewData;
          $('preview-actions').append(button('编辑原文', () => openDocument(source, 'edit')));
          if (data.kind !== 'template') $('preview-actions').append(button(data.status === 'ARCHIVED' ? '恢复到检索' : '归档退出检索', () => openDocument(source, data.status === 'ARCHIVED' ? 'restore' : 'archive')));
        }
        if (data.kind === 'template') {
          const source = state.previewData;
          $('preview-actions').append(button('检查生成文档结构', () => openTemplate(source)));
        }
      }
    } catch (error) {
      if (epoch === state.epoch && sequence === state.previewSequence) $('preview-state').textContent = errorText(error);
    }
  }
  function readable(value) {
    if (value === null || value === undefined || value === '') return '未提供';
    return typeof value === 'object' ? JSON.stringify(value) : String(value);
  }
  function detailFields(entries) {
    const details = element('dl', undefined, 'execution-fields');
    entries.forEach(([label, value]) => details.append(element('dt', label), element('dd', readable(value))));
    return details;
  }
  function checkpointView(checkpoint) {
    const section = element('section', undefined, 'checkpoint');
    section.append(element('h3', '检查点'), detailFields([['当前进度', checkpoint?.current]]));
    for (const [key, label] of [['completed_steps', '已完成'], ['next_steps', '下一步'], ['blockers', '阻塞'], ['verification', '验证'], ['artifacts', '产物']]) {
      section.append(element('h3', label));
      const values = list(checkpoint?.[key]);
      if (!values.length) section.append(element('p', '未提供', 'hint'));
      else { const items = element('ul'); values.forEach((value) => items.append(element('li', readable(value)))); section.append(items); }
    }
    return section;
  }
  function renderExecution(data) {
    const envelope = data.task || {}; const task = envelope.task || envelope;
    const attempts = list(data.attempts?.attempts).slice(0, 20).map((entry) => entry.attempt || entry);
    const latest = attempts.find((attempt) => attempt.attempt_id === task.current_attempt_id) || envelope.latest_attempt || data.latest_attempt;
    const content = $('execution-detail'); content.replaceChildren(); content.hidden = false;
    content.append(element('h2', task.title || task.task_id || '执行任务'), detailFields([
      ['状态', statusLabel(task.status)], ['目标', task.goal], ['验收条件', task.acceptance],
      ['当前尝试', task.current_attempt_id], ['回复状态', statusLabel(task.reply_status ?? task.delivery_status)],
      ['创建时间', dateLabel(task.created_at)], ['更新时间', dateLabel(task.updated_at)],
    ]), element('h2', '当前进展'), checkpointView(latest?.checkpoint || task.checkpoint));
    content.append(element('h2', '尝试时间线（最近 20 次）'));
    const timeline = element('ol', undefined, 'attempt-timeline');
    attempts.forEach((attempt) => {
      const item = element('li');
      item.append(element('h3', `${attempt.sequence !== undefined ? `第 ${attempt.sequence} 次尝试` : '执行尝试'} · ${statusLabel(attempt.status)}`), detailFields([
        ['尝试 ID', attempt.attempt_id], ['执行器', attempt.agent], ['原生会话', attempt.native_session_id],
        ['创建时间', dateLabel(attempt.created_at)], ['开始时间', dateLabel(attempt.started_at)],
        ['更新时间', dateLabel(attempt.updated_at)], ['结束时间', dateLabel(attempt.finished_at ?? attempt.completed_at)],
      ]));
      const checkpoint = element('details'); checkpoint.append(element('summary', '查看尝试检查点'), checkpointView(attempt.checkpoint));
      item.append(checkpoint); timeline.append(item);
    });
    if (!attempts.length) content.append(element('p', '暂无尝试记录', 'hint'));
    else content.append(timeline);
    const remaining = data.attempts?.remaining;
    content.append(element('p', `已展示 ${attempts.length} 次尝试${Number.isFinite(remaining) ? `，剩余 ${number(remaining)} 次` : ''}。服务当前只返回最近 20 次；更早记录未在此加载。`, 'hint'));
  }
  function statusLabel(value) { return statuses[value] || value || '—'; }
  function number(value, unit = '') {
    return typeof value === 'number' && Number.isFinite(value) ? `${value.toLocaleString('zh-CN', { maximumFractionDigits: 2 })}${unit}` : '未观测';
  }
  function dateLabel(value) {
    const date = new Date(value);
    return value && !Number.isNaN(date.getTime()) ? date.toLocaleString('zh-CN', { hour12: false }) : value || '—';
  }
  function timeCell(value) {
    const cell = element('td', dateLabel(value), 'time-cell');
    if (value) cell.title = value;
    return cell;
  }
  function setStatuses(select, values) {
    select.replaceChildren();
    const all = element('option', '全部状态'); all.value = ''; select.append(all);
    values.forEach((value) => { const option = element('option', statusLabel(value)); option.value = value; select.append(option); });
  }
  function populateSpaces() {
    for (const id of ['runtime-namespace', 'calls-namespace', 'browse-namespace', 'knowledge-namespace', 'diagnosis-spaces']) {
      const select = $(id); const previous = select.value;
      select.replaceChildren();
      const allowAll = ['runtime-namespace', 'calls-namespace', 'knowledge-namespace'].includes(id);
      if (allowAll) appendOption(select, '', '全部空间（全局）');
      namespaces().forEach((space) => {
        const option = element('option', spaceLabel(space)); option.title = space.id;
        option.value = space.id; select.append(option);
      });
      select.value = [...select.options].some((option) => option.value === previous) ? previous : (allowAll ? '' : state.namespace || '');
      if (id === 'diagnosis-spaces' && ![...select.options].some((o) => o.selected)) [...select.options].forEach((o) => { o.selected = o.value === 'shared'; });
    }
    $('calls-agents').replaceChildren();
    for (const agent of agents()) appendOption($('calls-agents'), agent.id, agent.name || agent.id);
  }
  function clearRuntime() {
    state.runtimeSequence++; cancelRead('runtime'); cancelRead('routing');
    state.storageSequence++; cancelRead('storage');
    if ($('read-storage').disabled) $('storage-state').textContent = state.storageReport ? `读取已取消，保留上次容量：${sampleLabel(state.storageReport)}` : '读取已取消，可重新读取磁盘容量。';
    $('read-storage').disabled = false;
    ['runtime-content', 'storage-content', 'routing-content'].forEach((id) => $(id).setAttribute('aria-busy', 'false'));
  }
  function clearBrowse() {
    state.browseSequence++; cancelRead('browse'); state.browseBusy = false; state.browseRemaining = 0;
    $('browse-body').replaceChildren(); $('browse-body').setAttribute('aria-busy', 'false');
    $('browse-state').textContent = ''; $('browse-page-label').textContent = '';
    $('browse-previous').disabled = true; $('browse-next').disabled = true;
  }
  function clearViewReads() {
    clearRuntime(); clearBrowse(); clearDocuments();
    clearCalls();
    cancelRead('knowledge'); state.knowledgeSequence++; state.knowledgeBusy = false;
    cancelRead('diagnosis'); state.diagnosisSequence++; $('diagnosis-submit').disabled = false;
  }
  function configureBrowse() {
    const execution = state.view === 'executions';
    $('browse-title').textContent = execution ? '执行任务' : '最近交接';
    $('browse-caption').textContent = $('browse-title').textContent;
    $('browse-eyebrow').textContent = execution ? 'EXECUTIONS' : 'HANDOFFS';
    $('browse-description').textContent = execution ? '按空间浏览任务摘要与执行尝试，仅提供只读查看。按最近更新时间排序。' : '浏览最近更新的会话与工作流，点击标题查看交接原文。按最近更新时间排序。';
    $('browse-type-heading').textContent = execution ? '回复状态' : '类型';
    $('browse-kind-field').hidden = execution;
    $('browse-query').placeholder = execution ? '搜索任务' : '标题或路径';
    populateSpaces();
    setStatuses($('browse-status'), execution ? ['QUEUED', 'DISPATCHING', 'RUNNING', 'WAITING_USER', 'RECONCILING', 'SUCCEEDED', 'FAILED', 'CANCELLED'] : documentStatuses);
    const saved = state.browsePages[state.view] || { namespace: state.namespace || '', kind: 'workstream', q: '', project: '', status: '', offset: 0 };
    state.browseFilters = { ...saved }; state.browseOffset = saved.offset;
    $('browse-namespace').value = saved.namespace;
    $('browse-kind').value = saved.kind; $('browse-query').value = saved.q;
    $('browse-project').value = saved.project; $('browse-status').value = saved.status;
    if (saved.namespace) state.namespace = saved.namespace;
  }
  function rememberBrowse() {
    if (!['handoffs', 'executions'].includes(state.view) || !state.browseFilters) return;
    const previous = state.browseFilters;
    captureBrowseFilters();
    const changed = ['namespace', 'kind', 'q', 'project', 'status'].some((key) => previous[key] !== state.browseFilters[key]);
    if (changed) state.browseOffset = 0;
    state.browsePages[state.view] = { ...state.browseFilters, offset: state.browseOffset };
    persistBrowse();
  }
  const browseSessionKey = () => `harness.console.browse.v1:${state.tenant}`;
  function persistBrowse() {
    if (['handoffs', 'executions'].includes(state.view) && state.browseFilters) {
      state.browsePages[state.view] = { ...state.browseFilters, offset: state.browseOffset };
    }
    try {
      // Only list filters enter session storage. Credentials and reports stay in memory.
      window.sessionStorage.setItem(browseSessionKey(), JSON.stringify({ namespace: state.namespace, pages: state.browsePages }));
    } catch { /* Disabled browser storage still permits in-page navigation. */ }
  }
  function restoreBrowse() {
    try {
      const saved = JSON.parse(window.sessionStorage.getItem(browseSessionKey()) || 'null');
      if (!saved || typeof saved !== 'object') return;
      if (typeof saved.namespace === 'string') state.namespace = saved.namespace;
      for (const view of ['handoffs', 'executions']) {
        const page = saved.pages?.[view];
        if (!page || !['namespace', 'q', 'project', 'status', 'kind'].every((key) => typeof page[key] === 'string') || !Number.isSafeInteger(page.offset) || page.offset < 0 || page.offset % 20) continue;
        state.browsePages[view] = { namespace: page.namespace, q: page.q, project: page.project, status: page.status, kind: page.kind, offset: page.offset };
      }
    } catch { /* Corrupt session filters have no effect on authentication. */ }
  }
  function captureBrowseFilters() {
    state.browseFilters = {
      namespace: $('browse-namespace').value, kind: $('browse-kind').value,
      q: $('browse-query').value.trim(), project: $('browse-project').value.trim(), status: $('browse-status').value,
    };
    if (state.browseFilters.namespace) state.namespace = state.browseFilters.namespace;
  }
  async function selectView(view, callFilters) {
    if (!closeEditor()) return;
    rememberBrowse(); clearViewReads(); state.view = view;
    if (view === 'handoffs' || view === 'executions') configureBrowse();
    if (view === 'calls') setCallFilters(callFilters);
    renderNavigation(); renderNamespace(); updateControls();
    await loadCurrentView();
  }
  async function loadCurrentView() {
    if (state.view === 'runtime') await loadRuntime();
    else if (state.view === 'calls') await loadCalls();
    else if (['handoffs', 'executions'].includes(state.view)) await loadBrowse();
    else if (state.view === 'namespace' && state.tab === 'content') await loadDocuments();
    else if (state.view === 'documents') await loadKnowledge();
  }
  function showCallFilters(expanded) {
    $('calls-extra').hidden = !expanded;
    $('calls-more').setAttribute('aria-expanded', String(expanded));
    const count = [...$('calls-extra').querySelectorAll('input, select')].filter((field) => field.value.trim()).length;
    $('calls-more').textContent = expanded ? '收起筛选' : count ? `更多筛选 (${count})` : '更多筛选';
  }
  function setCallFilters(filters = {}) {
    $('calls-filters').reset();
    for (const [key, value] of Object.entries(filters)) $(callFields[key]).value = value;
    showCallFilters(!!(filters.namespace || filters.purpose || filters.activity || filters.execution_group_id));
  }
  function callQuery() {
    const query = new URLSearchParams();
    for (const [key, id] of Object.entries(callFields)) {
      const value = $(id).value.trim();
      if (value) query.set(key, value);
    }
    return query;
  }
  function clearCalls() {
    cancelRead('calls'); callPage = null;
    if (!$('call-history').hidden) clearPreview();
    $('calls-list').replaceChildren();
    $('calls-list').setAttribute('aria-busy', 'false');
    $('calls-state').textContent = ''; $('calls-page').textContent = '';
    $('calls-retry').hidden = true;
    $('calls-previous').disabled = $('calls-next').disabled = true;
  }
  function callStatus(event) {
    if (event.success === false) return element('span', '失败', 'badge failure');
    if (event.success !== true) return element('span', '未知', 'badge archived');
    if (event.retry) return element('span', '幂等重放', 'badge replay');
    return element('span', '成功', 'badge');
  }
  function callPurpose(event) {
    if (!event.purpose || event.purpose === 'unlabelled') return purposeNames.unlabelled;
    const purpose = purposeNames[event.purpose] || event.purpose;
    if (event.purpose_auto === true) return `${purpose}（自动判定）`;
    if (event.purpose_auto === false) return `${purpose}（显式指定）`;
    return purpose;
  }
  function callSpace(id) {
    const space = namespaces().find((item) => item.id === id);
    return space?.name ? spaceLabel(space) : id || '未知空间';
  }
  function writeCategory(item) {
    return item.action === 'index' ? '索引' : writeKinds[item.kind] || '其他';
  }
  function recordedDetail(event) {
    const detail = event.detail;
    if (event.success !== true || !Array.isArray(detail?.items)) return null;
    if (!event.retry) return detail;
    // Replays return documents, but cannot commit writes or preview the original revision.
    return {
      route_outcome: detail.route_outcome, topic_count: detail.topic_count, omitted: detail.omitted,
      items: detail.items.filter((item) => readActions[item.action]),
    };
  }
  function callActivity(events) {
    const reads = new Map();
    const writes = new Map();
    let failed = 0, replays = 0, unknown = 0, omitted = 0;
    for (const event of events) {
      if (event.success === false) { failed++; continue; }
      if (event.retry) replays++;
      const detail = recordedDetail(event);
      if (!detail) { unknown++; continue; }
      omitted += detail.omitted || 0;
      for (const item of detail.items) {
        const read = readActions[item.action];
        const counts = read ? reads : writes;
        const label = item.action === 'content'
          ? (kinds[item.kind] || '文档') + '正文'
          : read || writeCategory(item);
        counts.set(label, (counts.get(label) || 0) + 1);
      }
    }
    const parts = [];
    for (const [label, counts] of [['返回', reads], ['写入', writes]]) {
      if (counts.size) parts.push(label + ' ' + [...counts].map(([name, count]) => `${name} ${count}`).join('、'));
    }
    if (omitted) parts.push(`另省略 ${number(omitted)} 项`);
    if (failed) parts.push(`失败 ${failed} 次`);
    if (replays) parts.push(`重放 ${replays} 次（未重复写入）`);
    if (unknown) parts.push(`读写未知 ${unknown} 次`);
    return parts.join(' · ') || '无文档读写';
  }
  function callSummary(event) {
    const detail = recordedDetail(event);
    if (!detail) {
      if (event.success === false) return '请求失败，读写未确认';
      if (event.retry) return '返回明细未知，未重复写入';
      return '读写明细未知';
    }
    const parts = [];
    if (detail.session_action) parts.push(detail.session_action === 'created' ? '新建会话' : '续接会话');
    if (detail.route_outcome) parts.push(routeOutcomes[detail.route_outcome] || detail.route_outcome);
    parts.push(callActivity([event]));
    if (detail.memory_updates === 0) parts.push('未更新长期知识');
    return parts.join(' · ');
  }
  function itemCharacters(item) {
    if (item.action === 'append') return Number.isFinite(item.characters) ? `新增 ${number(item.characters)} 字符` : '新增字符未知';
    if (Number.isFinite(item.before_characters)) {
      const after = item.action === 'delete' ? '已删除' : number(item.characters, ' 字符');
      return `${number(item.before_characters, ' 字符')} → ${after}`;
    }
    return Number.isFinite(item.characters) ? number(item.characters, ' 字符') : '字符数未知';
  }
  function callDocumentId(item) {
    const id = item.id || 'ID 未记录';
    return item.kind === 'project_topic' && item.parent ? `${item.parent} / ${id}` : id;
  }
  function callDocuments(event) {
    const detail = recordedDetail(event);
    const section = element('div', undefined, 'call-documents');
    if (!detail) return section;
    const reads = element('ul');
    const writes = element('ul');
    detail.items.forEach((item, index) => {
      const read = readActions[item.action];
      const action = read || writeActions[item.action];
      const entry = element('li');
      const space = element('span', callSpace(item.namespace), 'call-source');
      space.title = item.namespace;
      const kind = kinds[item.kind] || item.kind;
      const identity = element('span', kind, 'call-document');
      identity.append(element('code', callDocumentId(item)));
      entry.append(element('span', read || `${writeCategory(item)} · ${action}`, 'call-action'),
        space, identity, element('span', itemCharacters(item), 'call-characters'));
      if (!event.retry && item.preview === true && event.event_id && /^\d{4}-\d{2}-\d{2}T/.test(event.timestamp)) {
        const label = historyLabels[item.action] || (read ? '查看历史内容' : '查看历史变更');
        const previewButton = button(label, () => previewCall(event, index), 'text-link');
        previewButton.setAttribute('aria-label', `${label} · ${space.textContent} · ${identity.textContent}`);
        entry.append(previewButton);
      }
      (read ? reads : writes).append(entry);
    });
    if (reads.children.length) section.append(element('h3', '返回清单'), reads);
    if (writes.children.length) section.append(element('h3', '写入清单'), writes);
    if (detail.omitted > 0) section.append(element('p', `另有 ${number(detail.omitted)} 项已省略，以上仅统计可见明细。`, 'hint'));
    return section;
  }
  async function previewCall(event, index) {
    if (!state.authenticated || !callPage?.items?.includes(event) || $('logout').disabled) return;
    clearPreview();
    const sequence = state.previewSequence;
    const item = event.detail.items[index];
    const history = $('call-history');
    history.hidden = false;
    $('preview-raw').hidden = true;
    $('preview-title').textContent = item.action === 'candidate' ? '调用时的候选标题与摘要' : '调用时的历史内容';
    $('preview-path').textContent = [callSpace(item.namespace), kinds[item.kind], callDocumentId(item)].join(' · ');
    const action = readActions[item.action] || `${writeCategory(item)} · ${writeActions[item.action]}`;
    $('preview-note').textContent = `${dateLabel(event.timestamp)} · ${event.command} · ${action}`;
    $('preview-state').textContent = '正在读取历史内容…';
    $('preview-dialog').showModal();
    const query = new URLSearchParams({ date: event.timestamp.slice(0, 10), event_id: event.event_id, index });
    try {
      const data = await request(`/admin/api/calls/preview?${query}`, { group: 'preview' });
      if (sequence !== state.previewSequence) return;
      if (typeof data?.content !== 'string') throw new Error('无效响应');
      $('preview-state').textContent = '';
      if (item.action === 'append') {
        history.append(element('h4', '本次新增片段'), element('pre', data.content));
      } else if (typeof data.before === 'string') {
        appendDiff(history, data.before, data.content);
        const full = element('details');
        full.append(element('summary', '查看变更前后全文'), element('h4', '变更前'), element('pre', data.before),
          element('h4', '变更后'), element('pre', data.content));
        history.append(full);
      } else {
        history.append(element('pre', data.content));
      }
    } catch (error) {
      if (sequence !== state.previewSequence) return;
      $('preview-state').textContent = error.status ? `历史内容不可用（HTTP ${error.status}）。` : '历史内容读取失败，请关闭后重试。';
    }
  }
  function groupShortcut(event) {
    const sameGroup = button('查看同组', () => {
      if (!callPage?.items?.includes(event)) return;
      setCallFilters({ days: callPage.filters.get('days'), execution_group_id: event.execution_group_id });
      setCallMode(false);
      loadCalls();
      $('calls-title').scrollIntoView?.();
    }, 'text-link');
    sameGroup.title = '保留时间范围，仅按此执行组查询';
    return sameGroup;
  }
  function callDetails(event) {
    const fields = element('dl', undefined, 'call-fields');
    function add(label, value) {
      const pair = element('div');
      const description = element('dd', value || '—');
      pair.append(element('dt', label), description);
      fields.append(pair);
      return description;
    }
    if (event.success === false || event.error_code || event.validation_reason) {
      const labels = { validation: '参数校验失败', conflict: '版本或状态冲突', forbidden: '权限不足', not_found: '记录不存在', storage: '存储操作失败' };
      const reason = labels[event.error_code];
      add('错误类型', reason ? `${reason} · ${event.error_code}` : event.error_code);
      if (event.error_code === 'validation' || event.validation_reason) {
        add('校验分类', diagnosticLabels[event.validation_reason] || event.validation_reason || '未分类');
      }
    }
    add('锁等待', number(event.lock_wait_ms, ' ms'));
    add('操作', number(event.operation_ms, ' ms'));
    add('提交', number(event.commit_ms, ' ms'));
    const detail = recordedDetail(event);
    if (['route', 'start', 'get'].includes(event.command)) {
      const memory = detail && event.command !== 'get';
      add(memory ? '记忆正文字符' : '返回字符', number(event.returned_characters));
    }
    if (event.command === 'start') add('交接字符', number(event.handoff_characters));
    if (Number.isFinite(detail?.memory_updates)) add('专题 / 流程更新', number(detail.memory_updates, ' 项'));
    if (detail?.route_outcome) add('专题匹配', routeOutcomes[detail.route_outcome] || detail.route_outcome);
    else if (['route', 'start'].includes(event.command)) add('专题匹配', diagnosticLabels[event.route_result] || event.route_result || '未观测');
    if (Number.isFinite(detail?.topic_count)) add('专题总数', number(detail.topic_count));
    add('用途', callPurpose(event));
    add('协议', event.protocol);
    add('服务版本', event.service_version);
    add('Agent ID', event.agent_id);
    add('空间 ID', event.namespace);
    add('事件 ID', event.event_id);
    const group = event.execution_group_id;
    if (group) add('执行组', group).append(groupShortcut(event));
    return fields;
  }
  function callRow(event) {
    const row = element('details', undefined, 'call-row');
    const summary = element('summary', undefined, 'call-grid');
    const time = element('time', dateLabel(event.timestamp));
    if (event.timestamp) { time.dateTime = event.timestamp; time.title = event.timestamp; }
    const agent = agents().find((item) => item.id === event.agent_id);
    const agentName = event.protocol === 'admin' ? '管理后台' : agent?.name || event.agent_id || '未知';
    const scope = element('span', event.project || '—', 'call-scope');
    scope.append(element('small', event.namespace ? callSpace(event.namespace) : '—'));
    const activity = element('span', undefined, 'call-activity');
    if (callsGrouped && !event.execution_group_id) activity.append(element('span', '未分组'));
    activity.append(element('span', callPurpose(event), 'call-purpose'), element('span', callSummary(event)));
    summary.append(time, element('strong', event.command || '—'), element('span', agentName, 'call-agent'),
      scope, callStatus(event), element('span', number(event.handler_ms, ' ms'), 'call-duration'), activity);
    row.append(summary, callDocuments(event), callDetails(event));
    return row;
  }
  function callGroup(events) {
    const first = events[0];
    if (!first.execution_group_id) return callRow(first);
    const group = element('details', undefined, 'call-group');
    const summary = element('summary');
    const projects = [...new Set(events.map((event) => event.project).filter(Boolean))].join('、');
    const commands = [...new Set(events.map((event) => event.command))].join('、');
    const title = element('span', `${projects || '项目未知'} · ${commands}`, 'call-group-title');
    title.append(element('small', `最近 ${dateLabel(first.timestamp)}`));
    const timed = events.filter((event) => Number.isFinite(event.handler_ms));
    const total = timed.reduce((sum, event) => sum + event.handler_ms, 0);
    let duration = timed.length ? number(total, ' ms') : '未观测';
    if (timed.length && timed.length < events.length) duration += `（仅 ${timed.length} 次）`;
    summary.append(title, element('span', `本页 ${events.length} 次请求`),
      element('span', `处理合计 ${duration}`, 'call-duration'), element('span', callActivity(events), 'call-activity'));
    const actions = element('div', undefined, 'call-group-actions');
    actions.append(element('code', `执行组 ${first.execution_group_id}`), groupShortcut(first));
    group.append(summary, actions, ...events.map(callRow));
    return group;
  }
  function setCallMode(grouped) {
    callsGrouped = grouped;
    $('calls-requests').setAttribute('aria-pressed', String(!grouped));
    $('calls-groups').setAttribute('aria-pressed', String(grouped));
    $('calls-group-note').hidden = !grouped;
  }
  function renderCallRows(items) {
    const root = $('calls-list');
    root.replaceChildren();
    if (!items.length) return;
    if (callsGrouped) {
      const groups = new Map();
      for (const event of items) {
        // Keep ungrouped requests separate and preserve newest-first page order.
        const key = event.execution_group_id || Symbol();
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(event);
      }
      root.append(...[...groups.values()].map(callGroup));
    } else {
      const header = element('div', undefined, 'call-grid call-header');
      for (const label of ['本地时间', '命令', 'Agent', '项目 / 空间', '状态', '处理耗时']) header.append(element('span', label));
      root.append(header, ...items.map(callRow));
    }
  }
  function renderCalls(data) {
    renderCallRows(data.items);
    const messages = [];
    if (!data.items.length) messages.push('当前范围暂无调用记录');
    const activity = callPage.filters.get('activity');
    if (activity) {
      const option = [...$('calls-activity').options].find((item) => item.value === activity);
      messages.push(`${option?.textContent || activity}（仅含有读写明细的记录）`);
    }
    if (data.sample_at) messages.push(`采样于 ${dateLabel(data.sample_at)}`);
    const coverage = data.coverage || {};
    for (const [label, count] of [['损坏事件', coverage.malformed_events], ['不可读文件', coverage.unreadable_files], ['本进程丢弃事件', coverage.dropped_events_this_process]]) {
      if (count > 0) messages.push(`${label} ${number(count)}`);
    }
    $('calls-state').textContent = messages.join(' · ');
    $('calls-retry').hidden = data.items.length > 0;
    $('calls-page').textContent = `第 ${callPage.cursors.length + 1} 页 · 本页 ${data.items.length} 条`;
  }
  async function loadCalls(filters = callQuery(), cursors = []) {
    if (!state.authenticated || state.view !== 'calls') return;
    clearCalls();
    // Keep each opaque cursor paired with the submitted filters, independent of form edits.
    const page = { filters, cursors, next: null };
    callPage = page;
    const query = new URLSearchParams(filters);
    query.set('limit', '25');
    if (cursors.length) query.set('cursor', cursors.at(-1));
    $('calls-state').textContent = '正在读取调用日志…';
    $('calls-list').setAttribute('aria-busy', 'true');
    try {
      const data = await request(`/admin/api/calls?${query}`, { group: 'calls' });
      if (callPage !== page) return;
      if (!Array.isArray(data.items) || (data.next_cursor != null && typeof data.next_cursor !== 'string')) throw new Error('无效响应');
      renderCalls(data);
      page.items = data.items;
      page.next = data.next_cursor;
    } catch (error) {
      if (callPage !== page) return;
      let message = error.status ? `调用日志读取失败（HTTP ${error.status}）。` : '调用日志读取失败，请检查连接后重试。';
      if (error.status === 400) message += cursors.length ? '分页可能已过期，请刷新回到最新记录。' : '请检查命令和各项 ID 是否正确。';
      $('calls-state').textContent = message;
      $('calls-retry').hidden = false;
    } finally {
      if (callPage === page) {
        $('calls-list').setAttribute('aria-busy', 'false');
        $('calls-previous').disabled = !cursors.length;
        $('calls-next').disabled = !page.next;
      }
    }
  }
  function metricCard(label, value, hint) {
    const card = element('article', undefined, 'metric-card');
    card.append(element('h3', label), element('strong', value));
    if (hint) card.append(element('p', hint, 'hint'));
    return card;
  }
  function simpleTable(caption, headers, rows) {
    const wrap = element('div', undefined, 'table-wrap'); wrap.tabIndex = 0;
    wrap.setAttribute('role', 'region'); wrap.setAttribute('aria-label', `${caption}，可横向滚动`);
    const table = element('table'); table.append(element('caption', caption, 'sr-only'));
    const head = element('thead'); const header = element('tr');
    headers.forEach((title) => { const cell = element('th', title); cell.scope = 'col'; header.append(cell); });
    head.append(header); table.append(head);
    const body = element('tbody');
    rows.forEach((values) => { const row = element('tr'); values.forEach((value) => row.append(element('td', value))); body.append(row); });
    if (!rows.length) emptyRow(body, headers.length, '当前范围暂无观测记录。');
    table.append(body); wrap.append(table); return wrap;
  }
  function renderRuntime(data, query) {
    const root = $('runtime-content');
    const expanded = new Set([...root.querySelectorAll('details')].filter((d) => d.open).map((d) => d.dataset.section));
    root.replaceChildren();
    const storage = data.storage || {}; const metrics = data.metrics || {};
    function fold(title) {
      const section = element('details', undefined, 'runtime-fold');
      section.dataset.section = title; section.open = expanded.has(title);
      section.append(element('summary', title)); root.append(section); return section;
    }
    const primary = element('div', undefined, 'metric-grid overview-calls');
    const filters = Object.fromEntries(new URLSearchParams(query));
    for (const [label, value, outcome, action] of [
      ['观测调用', metrics.observed_calls, '', '查看调用'],
      ['失败调用', metrics.failures, 'failure', '查看失败'],
      ['幂等重放', metrics.retries, 'retry', '查看重放'],
    ]) {
      const card = metricCard(label, number(value));
      card.append(button(action, () => selectView('calls', { ...filters, outcome }), 'text-link'));
      primary.append(card);
    }
    primary.append(metricCard('处理耗时 P90', number(metrics.handler_ms_p90, ' ms')));
    root.append(primary);
    const uptime = typeof data.uptime_seconds === 'number' ? `${number(Math.floor(data.uptime_seconds / 3600))} 小时 ${Math.floor(data.uptime_seconds % 3600 / 60)} 分钟` : '未观测';
    const summary = element('div', undefined, 'runtime-meta');
    summary.append(element('span', `服务版本 ${data.version ?? '未知'}`), element('span', `已运行 ${uptime}`), element('span', `净收益：${data.net_benefit || '尚未测量'}`));
    root.append(summary);
    if (metrics.observed_calls === 0) root.append(element('p', '当前范围暂无采集数据；历史调用不会从旧日志补算。', 'hint'));
    const resources = element('div', undefined, 'metric-grid');
    const bytes = (value) => typeof value !== 'number' ? '未观测' :
      value < 1024 ? number(value, ' B') : value < 1048576 ? number(value / 1024, ' KiB') : number(value / 1048576, ' MiB');
    [
      ['文档数量', number(storage.documents), `上限 ${number(storage.document_limit)} 篇`],
      ['文档体积', bytes(storage.document_bytes), `上限 ${bytes(storage.document_bytes_limit)}`],
      ['幂等回执', number(storage.receipts)],
    ].forEach((args) => resources.append(metricCard(...args)));
    root.append(element('h2', '内存存储（全局）'), resources);
    let content = fold('调用成本与统计口径');
    const scope = element('div', undefined, 'info-box');
    scope.append(element('strong', `净收益：${data.net_benefit || '尚未测量'}`), element('p', '调用量、耗时与字符量用于观察资源成本；字符数不等于 token，统计不代表收益或货币成本。'));
    scope.append(element('p', typeof data.metrics_scope === 'string' ? data.metrics_scope : JSON.stringify(data.metrics_scope ?? '采集边界尚未返回。'), 'scope-note'));
    const coverage = data.coverage || {};
    scope.append(element('p', `采集起点：${dateLabel(data.observed_since)}；全局采集健康：损坏事件 ${number(coverage.malformed_events)}，不可读文件 ${number(coverage.unreadable_files)}，本进程丢弃事件 ${number(coverage.dropped_events_this_process)}。`, 'scope-note'));
    content.append(scope);
    content.append(element('h2','按调用用途观察'));
    content.append(element('p',data.purpose_scope || '服务尚未返回用途数据，不从历史猜测。','hint'));
    content.append(simpleTable('用途成本',['用途','调用','失败','处理总耗时','处理 P50','返回字符'],Object.entries(data.purpose_metrics || {}).map(([p,m])=>[purposeNames[p] || p,number(m.observed_calls),number(m.failures),number(m.handler_ms_total,' ms'),number(m.handler_ms_p50,' ms'),number(m.returned_characters)])));
    const calls = element('div', undefined, 'metric-grid');
    [
      ['分组调用', number(metrics.grouped_calls)], ['执行组', number(metrics.execution_groups)],
      ['处理总耗时', number(metrics.handler_ms_total, ' ms')], ['处理耗时 P50', number(metrics.handler_ms_p50, ' ms')],
      ['返回字符', number(metrics.returned_characters), `字符观测覆盖 ${number(metrics.returned_character_observed_calls)} 次调用`],
      ['交接字符', number(metrics.handoff_characters), '返回的交接字符合计，含幂等重放；不代表新增写入量'],
    ].forEach((args) => calls.append(metricCard(...args)));
    content.append(calls, element('p', `当前修订：${storage.revision ?? '未观测'}。${data.storage_scope || '存储容量为全局，空间筛选仅影响调用统计'}。存储不随统计窗口变化。`, 'hint revision-note'));
    content = fold('命令、错误与路由分布');
    const breakdowns = element('div', undefined, 'runtime-breakdowns');
    for (const [label, key, name] of [['命令分布', 'commands', '命令'], ['错误分布', 'error_codes', '错误码'], ['校验失败分类', 'validation_reasons', '固定类别'], ['路由返回结果', 'route_results', '结果']]) {
      const section = element('section'); section.append(element('h2', label));
      const values = metrics[key] && typeof metrics[key] === 'object' ? Object.entries(metrics[key]) : [];
      section.append(simpleTable(label, [name, '次数'], values.sort((a, b) => (b[1] || 0) - (a[1] || 0)).map(([key, value]) => [diagnosticLabels[key] || key, number(value)])));
      breakdowns.append(section);
    }
    content.append(breakdowns);
    content.append(element('p', '分类只覆盖已采集的业务处理器错误；历史缺失字段不追溯猜测。路由分布只计 route/start，选中或返回候选不代表选对；get 返回字符从支持本字段的版本开始观测，字符不代表实际阅读量。', 'hint'));
    content = fold('各命令耗时、协议与构建版本');
    const build = data.build || {};
    content.append(element('p', `构建提交 ${build.commit ?? '未知'} · 工作区 ${typeof build.dirty === 'boolean' ? (build.dirty ? '含未提交修改' : '干净') : '未知'} · 构建时间 ${dateLabel(build.built_at)} · 目标 ${build.target ?? '未知'}`, 'hint revision-note'));
    const commands = metrics.command_metrics || data.command_metrics || {};
    const pair = (values, key) => {
      const count = key === 'handler_ms' ? values?.observed_calls : values?.[`${key.replace(/_ms$/, '')}_observed_calls`];
      return `P50 ${number(values?.[`${key}_p50`], ' ms')} / P90 ${number(values?.[`${key}_p90`], ' ms')}（样本 ${number(count)}）`;
    };
    content.append(simpleTable('各命令耗时', ['命令', '调用', '处理 P50 / P90', '锁等待 P50 / P90', '操作 P50 / P90', '提交 P50 / P90'], Object.entries(commands).map(([command, values]) => [
      command, number(values?.observed_calls), pair(values, 'handler_ms'), pair(values, 'lock_wait_ms'), pair(values, 'operation_ms'), pair(values, 'commit_ms'),
    ])));
    content.append(element('p', '阶段分位数各自计算，不能相加。操作耗时含逻辑和事务准备，提交耗时仅覆盖实际提交尝试；幂等重放不产生提交样本。执行组不是完整用户任务数。', 'hint'));
    const versions = element('div', undefined, 'runtime-breakdowns');
    for (const [label, key] of [['协议摘要', 'protocols'], ['服务版本摘要', 'service_versions']]) {
      const section = element('section'); section.append(element('h2', label));
      const entries = Object.entries(metrics[key] || data[key] || {}).sort((a, b) => (b[1] || 0) - (a[1] || 0));
      section.append(simpleTable(label, ['标识', '调用'], entries.slice(0, 8).map(([name, value]) => [name, number(value)])));
      if (entries.length > 8) section.append(element('p', `另有 ${entries.length - 8} 项未展开`, 'hint'));
      versions.append(section);
    }
    content.append(versions);
    content = fold('各空间观测');
    content.append(simpleTable('各空间观测', ['空间', '调用', '失败', '重试', '处理总耗时', '返回字符'], list(data.namespaces).map((space) => {
      const m = space.metrics || {};
      return [`${space.name || space.id} · ${space.id}`, number(m.observed_calls), number(m.failures), number(m.retries), number(m.handler_ms_total, ' ms'), number(m.returned_characters)];
    })));
  }
  function sampleLabel(report) {
    const cache = report?.cache_hit;
    return `实际采样时间 ${dateLabel(report?.sample_at ?? report?.sampled_at)} · 缓存命中 ${typeof cache === 'boolean' ? (cache ? '是' : '否') : '未提供'} · 缓存年龄 ${number(report?.cache_age_seconds ?? report?.age_seconds, ' 秒')}`;
  }
  async function loadRuntime() {
    if (!state.authenticated || state.view !== 'runtime') return;
    clearRuntime();
    const epoch = state.epoch; const sequence = state.runtimeSequence;
    const query = new URLSearchParams({ days: $('runtime-days').value });
    const namespace = $('runtime-namespace').value;
    if (namespace) query.set('namespace', namespace);
    const purpose = $('runtime-purpose').value;
    if (purpose) query.set('purpose',purpose);
    const key = query.toString(); const cached = state.runtimeCache.get(key);
    const scope = `${namespace || '全部空间'} · ${$('runtime-days').value} 天${purpose ? ` · 用途 ${purpose}` : ''}`;
    const retained = cached ? { key, data: cached, scope } : state.runtimeDisplayed;
    if (retained) renderRuntime(retained.data, retained.key); else $('runtime-content').replaceChildren();
    renderRoutingCached(namespace);
    $('runtime-state').textContent = `正在读取运行快照…${retained ? ` 当前展示上次快照（${retained.scope}）：${sampleLabel(retained.data)}` : ''}`;
    $('runtime-content').setAttribute('aria-busy', 'true');
    try {
      const data = await request(`/admin/api/runtime?${query}`, { group: 'runtime' });
      if (epoch !== state.epoch || sequence !== state.runtimeSequence) return;
      if (!data.metrics || !data.storage) throw new Error('无效响应');
      state.runtimeCache.set(key, data); state.runtimeDisplayed = { key, data, scope }; renderRuntime(data, key);
      $('runtime-state').textContent = `当前展示范围 ${scope} · ${sampleLabel(data)} · 仅手动刷新`;
      connection('已连接', 'online');
      if (Object.prototype.hasOwnProperty.call(data, 'routing_evaluation')) {
        showRouting(namespace, data.routing_evaluation);
      } else await loadRouting(namespace, epoch, sequence);
    } catch (error) {
      if (epoch !== state.epoch || sequence !== state.runtimeSequence) return;
      $('runtime-state').textContent = `${errorText(error)}${retained ? ` 保留上次快照（${retained.scope}），可能过期：${sampleLabel(retained.data)}` : ' 尚无成功快照。'}`;
      $('routing-state').textContent = state.routingCache.has(namespace) ? '运行快照读取失败，保留上次评测结果，可能过期。' : '运行快照读取失败，尚未取得评测结果。';
      if (!error.status) connection('连接异常', 'offline');
    } finally {
      if (epoch === state.epoch && sequence === state.runtimeSequence) $('runtime-content').setAttribute('aria-busy', 'false');
    }
  }
  function renderStorage(report) {
    const storage = report.storage || report;
    const content = $('storage-content'); content.replaceChildren();
    const resources = element('div', undefined, 'metric-grid');
    resources.append(metricCard('磁盘用量', number(typeof storage.disk_bytes === 'number' ? storage.disk_bytes / 1024 / 1024 : null, ' MiB')), metricCard('保留修订', number(storage.revisions)));
    content.append(resources, element('p', `${sampleLabel({ ...storage, ...report })}。${storage.disk_scope || ''}`, 'hint'));
  }
  async function loadStorage() {
    if (!state.authenticated || state.view !== 'runtime' || $('read-storage').disabled) return;
    const epoch = state.epoch; const sequence = ++state.storageSequence;
    const cached = state.storageReport;
    $('read-storage').disabled = true; $('storage-content').setAttribute('aria-busy', 'true');
    $('storage-state').textContent = '正在读取磁盘容量…';
    try {
      const data = await request(`/admin/api/storage${cached ? '?fresh=true' : ''}`, { group: 'storage' });
      if (epoch !== state.epoch || sequence !== state.storageSequence) return;
      const storage = data.storage || data;
      if (!Object.prototype.hasOwnProperty.call(storage, 'disk_bytes') && !Object.prototype.hasOwnProperty.call(storage, 'revisions')) throw new Error('无效响应');
      state.storageReport = data; renderStorage(data);
      $('storage-state').textContent = sampleLabel({ ...storage, ...data });
      $('read-storage').textContent = '刷新磁盘容量';
    } catch (error) {
      if (epoch !== state.epoch || sequence !== state.storageSequence) return;
      $('storage-state').textContent = `${errorText(error)}${cached ? ` 保留上次容量，可能过期：${sampleLabel({ ...(cached.storage || {}), ...cached })}` : ''}`;
    } finally {
      if (epoch === state.epoch && sequence === state.storageSequence) {
        $('read-storage').disabled = false; $('storage-content').setAttribute('aria-busy', 'false');
      }
    }
  }
  function renderRoutingCached(namespace) {
    $('routing-content').replaceChildren();
    const cached = state.routingCache.get(namespace);
    $('routing-state').textContent = cached === undefined ? '等待读取最近评测结果…' : '保留上次读取的评测结果，等待刷新。';
    if (cached !== undefined) renderRouting(cached);
  }
  function showRouting(namespace, response) {
    // Runtime may embed the endpoint envelope or its latest report directly.
    const latest = response && Object.prototype.hasOwnProperty.call(response, 'latest') ? response.latest : response;
    state.routingCache.set(namespace, latest ?? null); renderRouting(latest);
    $('routing-state').textContent = '只读最近结果；不会触发评测或保存。';
  }
  function renderRouting(report) {
    const content = $('routing-content'); content.replaceChildren();
    if (!report) { content.append(element('p', '暂无评测', 'hint')); return; }
    if (report.status === 'unavailable') {
      const reasons = { report_corrupt: '报告文件损坏', report_unreadable: '报告文件不可读' };
      content.append(element('p', `评测结果不可读取：${reasons[report.reason] || report.reason || '原因未提供'}`, 'error-text'));
      return;
    }
    const summary = report.summary || {};
    content.append(detailFields([
      ['评测时间', dateLabel(report.evaluated_at)], ['套件版本', report.suite_version],
      ['引擎版本', report.engine_version], ['报告空间', report.namespace], ['读取空间', report.read_namespaces],
      ['套件指纹', report.suite_fingerprint],
      ['快照指纹', report.snapshot_fingerprint], ['评测范围', report.scope],
    ]));
    content.append(simpleTable('最近路由评测结果', ['指标', '结果'], [
      ['正例正确 / 已评测', `${number(summary.positive_correct)} / ${number(summary.positive_evaluated)}`],
      ['正例准确率', number(typeof summary.positive_accuracy === 'number' ? summary.positive_accuracy * 100 : null, '%')],
      ['漏选', number(summary.missed)], ['反例已评测', number(summary.negative_evaluated)],
      ['误选', number(summary.false_selections)], ['不可用', number(summary.unavailable)], ['总数', number(summary.total)],
    ]));
  }
  async function loadRouting(namespace, epoch, sequence) {
    $('routing-content').setAttribute('aria-busy', 'true');
    try {
      const query = new URLSearchParams(); if (namespace) query.set('namespace', namespace);
      const data = await request(`/admin/api/routing-evaluation${namespace ? `?${query}` : ''}`, { group: 'routing' });
      if (epoch !== state.epoch || sequence !== state.runtimeSequence) return;
      if (!Object.prototype.hasOwnProperty.call(data, 'latest')) throw new Error('无效响应');
      showRouting(namespace, data);
    } catch (error) {
      if (epoch !== state.epoch || sequence !== state.runtimeSequence) return;
      $('routing-state').textContent = `${errorText(error)}${state.routingCache.has(namespace) ? ' 保留上次结果，可能过期。' : ' 暂无可用评测快照。'}`;
    } finally {
      if (epoch === state.epoch && sequence === state.runtimeSequence) $('routing-content').setAttribute('aria-busy', 'false');
    }
  }
  async function loadBrowse() {
    if (!state.authenticated || !['handoffs', 'executions'].includes(state.view)) return;
    clearBrowse(); clearPreview();
    const filter = state.browseFilters; const execution = state.view === 'executions';
    if (!filter?.namespace) {
      $('browse-state').textContent = '暂无可浏览的空间。创建空间后可在这里查看任务。'; return;
    }
    const epoch = state.epoch; const sequence = state.browseSequence;
    state.browseBusy = true; $('browse-body').setAttribute('aria-busy', 'true');
    $('browse-state').textContent = '正在加载…';
    const query = new URLSearchParams({ namespace: filter.namespace, limit: '20', offset: String(state.browseOffset) });
    for (const key of ['project', 'q', 'status']) if (filter[key]) query.set(key, filter[key]);
    if (!execution) { query.set('kind', filter.kind); query.set('sort', 'updated_desc'); }
    try {
      const data = await request(`/admin/api/${execution ? 'executions' : 'documents'}?${query}`, { group: 'browse' });
      if (epoch !== state.epoch || sequence !== state.browseSequence) return;
      const source = execution ? data.tasks : data.documents ?? data.items;
      if (!Array.isArray(source)) throw new Error('无效响应');
      const rows = source.slice(0, 20); const offset = state.browseOffset;
      const total = Number.isFinite(data.total) ? Math.max(0, data.total) : rows.length;
      state.browseRemaining = Number.isFinite(data.remaining) ? Math.max(0, data.remaining) : Math.max(0, total - offset - rows.length);
      rows.forEach((item) => {
        const field = (key) => item[key] ?? item.metadata?.[key] ?? '';
        const id = execution ? item.task_id : item.path;
        const identity = element('td');
        identity.append(button(field('title') || id, () => preview(id, filter.namespace, execution), 'text-link'), element('span', id, 'hint mono'));
        if (execution && item.goal) identity.append(element('span', item.goal, 'hint task-goal'));
        const owner = element('td'); owner.append(element('span', field('project') || field('project_id') || '—'), element('span', statusLabel(field('status')), 'hint'));
        const row = element('tr');
        row.append(identity, element('td', execution ? statusLabel(item.reply_status ?? item.delivery_status) : kinds[field('kind')] || kinds[filter.kind]), owner, timeCell(field('updated_at')));
        $('browse-body').append(row);
      });
      if (!rows.length) emptyRow($('browse-body'), 4, offset ? '本页已无记录，请返回上一页。' : '暂无匹配记录，可切换空间或清除筛选后查询。');
      $('browse-page-label').textContent = rows.length ? `${offset + 1}–${offset + rows.length} / ${total} 条` : `共 ${total} 条`;
      $('browse-previous').disabled = offset === 0; $('browse-next').disabled = !state.browseRemaining || !rows.length;
      $('browse-state').textContent = `最近更新优先 · 每页最多 20 条 · ${execution ? '点击标题查看任务进展与尝试时间线' : '点击标题查看交接原文'}`;
      connection('已连接', 'online');
    } catch (error) {
      if (epoch !== state.epoch || sequence !== state.browseSequence) return;
      $('browse-body').replaceChildren(); emptyRow($('browse-body'), 4, '加载失败，请重新查询或刷新。');
      $('browse-state').textContent = errorText(error); $('browse-previous').disabled = state.browseOffset === 0;
      if (!error.status) connection('连接异常', 'offline');
    } finally {
      if (epoch === state.epoch && sequence === state.browseSequence) { state.browseBusy = false; $('browse-body').setAttribute('aria-busy', 'false'); }
    }
  }
  function budgetText(budget) {
    if (!budget) return '';
    return `预算 ${number(budget.used)} / ${number(budget.limit)} ${budget.unit === 'UTF-8 bytes' ? 'UTF-8 字节' : '正文字符'}${typeof budget.index_characters === 'number' ? `；专题索引 ${budget.index_characters} 字符` : ''}`;
  }
  async function loadKnowledge() {
    if (!state.authenticated || state.view !== 'documents') return;
    const epoch = state.epoch; const sequence = ++state.knowledgeSequence;
    state.knowledgeBusy = true;
    const query = new URLSearchParams({ kind:$('knowledge-kind').value || 'knowledge', limit:'20', offset:String(state.knowledgeOffset), sort:$('knowledge-sort').value });
    for (const key of ['namespace','project','status']) if ($(`knowledge-${key}`).value.trim()) query.set(key,$(`knowledge-${key}`).value.trim());
    if ($('knowledge-query').value.trim()) query.set('q',$('knowledge-query').value.trim());
    $('knowledge-body').replaceChildren(); $('knowledge-state').textContent = '正在读取有界文档摘要…';
    $('knowledge-previous').disabled = true; $('knowledge-next').disabled = true;
    try {
      const data = await request(`/admin/api/documents?${query}`,{group:'knowledge'});
      if (epoch !== state.epoch || sequence !== state.knowledgeSequence) return;
      const rows = list(data.documents);
      state.knowledgeRemaining = data.remaining || 0;
      for (const item of rows) {
        const row = element('tr'); const identity = element('td');
        identity.append(button(item.title || item.path,()=>preview(item.path,item.namespace),'text-link'),element('span',item.path,'hint mono'));
        row.append(identity,element('td',`${names([item.namespace])} · ${item.namespace}`),element('td',`${kinds[item.kind] || item.kind} · ${statusLabel(item.status)}`),timeCell(item.updated_at));
        $('knowledge-body').append(row);
      }
      if (!rows.length) emptyRow($('knowledge-body'),4,'暂无匹配知识文档；模板没有项目和状态字段。');
      $('knowledge-page').textContent = `${state.knowledgeOffset + (rows.length ? 1 : 0)}–${state.knowledgeOffset + rows.length} / ${data.total || 0}`;
      $('knowledge-state').textContent = '每页最多 20 份摘要；来源空间明确，点击查看或编辑。';
      $('knowledge-previous').disabled = state.knowledgeOffset === 0; $('knowledge-next').disabled = !state.knowledgeRemaining;
    } catch (error) {
      if (epoch !== state.epoch || sequence !== state.knowledgeSequence) return;
      $('knowledge-state').textContent = errorText(error);
      $('knowledge-previous').disabled = state.knowledgeOffset === 0;
    } finally { if (epoch === state.epoch && sequence === state.knowledgeSequence) state.knowledgeBusy = false; }
  }
  function openDocument(source, action) {
    if (!state.fresh || state.pending || state.mutationBusy || !closeEditor()) return;
    clearPreview();
    state.editor = {type:'document', source, action, sha256:source.sha256, validated:null, conflict:false, latest:null, busy:false};
    $('document-title').textContent = action === 'edit' ? '编辑原空间文档' : action === 'archive' ? '归档文档' : '恢复文档';
    $('document-source').textContent = `${source.namespace} · ${source.path} · SHA-256 ${source.sha256}`;
    $('document-budget').textContent = `${budgetText(source.budget)}；核验日期 ${source.verified_at || '未声明（模板无核验字段）'}`;
    $('document-content').value = source.content || ''; $('document-content').readOnly = action !== 'edit';
    $('document-error').textContent = action === 'archive' ? '归档会退出默认检索；若为项目入口，也会影响该项目下专题的召回。内容和原路径保留。' : action === 'restore' ? '恢复后参与默认检索；项目入口必须可用，专题才能被召回。' : '';
    dirty(action !== 'edit'); updateControls();
    $('document-dialog').showModal(); $('document-content').focus();
  }
  function documentPayload() {
    const editor = state.editor;
    if (editor?.type !== 'document') return null;
    const payload = { namespace:editor.source.namespace,path:editor.source.path,action:editor.action,expected_sha256:editor.sha256 };
    if (editor.action === 'edit') payload.content = $('document-content').value;
    return payload;
  }
  function renderDiff(change) {
    const section = element('section');
    section.append(element('h3',`${change.namespace} · ${change.path}`),element('p',budgetText(change.budget),'hint'));
    appendDiff(section, change.before || '', change.after || '');
    return section;
  }
  function appendDiff(section, original, updated) {
    const before = original.split('\n'); const after = updated.split('\n');
    let prefix = 0; let suffix = 0;
    while (prefix < before.length && prefix < after.length && before[prefix] === after[prefix]) prefix++;
    while (suffix < before.length - prefix && suffix < after.length - prefix && before[before.length - 1 - suffix] === after[after.length - 1 - suffix]) suffix++;
    section.append(element('p',`保留相同开头 ${prefix} 行和结尾 ${suffix} 行；以下完整展示替换区间。`,'hint'));
    section.append(element('h4','原版本中的替换区间'),element('pre',before.slice(prefix,before.length-suffix).join('\n') || '（空）','diff-before'));
    section.append(element('h4','保存后的替换区间'),element('pre',after.slice(prefix,after.length-suffix).join('\n') || '（空）','diff-after'));
  }
  async function validateDocument() {
    const editor = state.editor; const payload = documentPayload();
    if (!payload || editor.busy || state.pending || editor.conflict) return;
    const epoch = state.epoch; const sequence = ++state.documentSequenceEdit;
    editor.busy = true; editor.validated = null; updateControls();
    $('document-error').textContent = '正在验证当前 SHA、重建索引和全库关联；此操作不保存。'; $('document-diff').replaceChildren();
    try {
      const data = await request('/admin/api/document/preview',{method:'POST',body:JSON.stringify(payload),readBody:true,group:'document-validation'});
      if (epoch !== state.epoch || sequence !== state.documentSequenceEdit || state.editor !== editor) return;
      if (!data.validated || data.written !== false) throw new Error('无效预览响应');
      if (JSON.stringify(payload) !== JSON.stringify(documentPayload())) return;
      editor.validated = JSON.stringify(payload);
      $('document-diff').replaceChildren(...list(data.changes).map(renderDiff));
      $('document-error').textContent = '校验通过。请检查原文和自动索引差异，再确认保存。保存时仍会重新检查版本。';
    } catch (error) {
      if (epoch !== state.epoch || sequence !== state.documentSequenceEdit || state.editor !== editor) return;
      if (error.status === 409) { editor.conflict = true; $('document-conflict').hidden = false; }
      $('document-error').textContent = error.status === 409 ? '版本已变化，草稿保留。请读取最新原文并手动合并。' : errorText(error);
    } finally {
      if (state.editor === editor) { editor.busy = false; updateControls(); }
    }
  }
  async function readLatestDocument() {
    const editor = state.editor;
    if (editor?.type !== 'document' || editor.busy || state.pending || state.mutationBusy) return;
    const epoch = state.epoch; editor.busy = true; updateControls();
    try {
      const data = await request(`/admin/api/document?${new URLSearchParams({namespace:editor.source.namespace,path:editor.source.path})}`,{group:'document-latest'});
      if (epoch !== state.epoch || state.editor !== editor) return;
      editor.latest = data;
      $('document-latest').textContent = `最新 SHA-256 ${data.sha256}\n\n${data.content}`;
      $('document-error').textContent = '上方仍是你的草稿。手动合并后，点击“使用最新 SHA”更新基线；不会自动覆盖草稿。';
    } catch (error) { if (state.editor === editor && epoch === state.epoch) $('document-error').textContent = errorText(error); }
    finally { if (state.editor === editor) { editor.busy = false; updateControls(); } }
  }
  async function diagnose() {
    const spaces = [...$('diagnosis-spaces').options].filter((o)=>o.selected).map((o)=>o.value);
    if (!spaces.length || spaces.length > 8) { $('diagnosis-state').textContent = '请选择 1–8 个读取空间。'; return; }
    const epoch = state.epoch; const sequence = ++state.diagnosisSequence;
    $('diagnosis-submit').disabled = true; $('diagnosis-state').textContent = '正在按所选空间诊断…'; $('diagnosis-result').replaceChildren();
    try {
      const data = await request('/admin/api/route',{method:'POST',readBody:true,group:'diagnosis',body:JSON.stringify({read_namespaces:spaces,project:$('diagnosis-project').value.trim(),scenario:$('diagnosis-scenario').value})});
      if (epoch !== state.epoch || sequence !== state.diagnosisSequence) return;
      const explanation = data.explanation || {};
      $('diagnosis-state').textContent = data.mode === 'SKIP' ? 'daily 完全跳过。' : `结果 ${data.route_outcome}；候选 ${data.topic_count}；明确背景条目忽略 ${explanation.ignored_background_clauses || 0}；本次未保存问题。`;
      $('diagnosis-result').append(element('p',`读取空间：${names(data.read_namespaces || spaces)}`,'hint'));
      $('diagnosis-result').append(simpleTable('候选排序依据',['专题 / 空间','得分 / 符号亲和','是否加载','命中字段'],list(explanation.candidates).map((c)=>[`${c.topic_id} · ${c.namespace}`,`${c.score} / ${c.symbol_affinity}`,c.selected?'是':'否',list(c.matches).map((m)=>`${m.field}: ${m.term} (+${m.weight})`).join('；')])));
      $('diagnosis-result').append(element('p',`最多展示 ${explanation.candidate_limit || 20} 个候选及每项 16 个命中依据；完整候选数 ${explanation.candidate_total ?? 0}。`,'hint'));
      $('diagnosis-result').append(simpleTable('计划加载正文',['空间 / 路径','请求正文时返回字符数'],list(explanation.loaded).map((m)=>[`${m.namespace} · ${m.path}`,number(m.returned_characters_if_content)])));
    } catch (error) { if (epoch === state.epoch && sequence === state.diagnosisSequence) $('diagnosis-state').textContent = errorText(error); }
    finally { if (epoch === state.epoch && sequence === state.diagnosisSequence) $('diagnosis-submit').disabled = false; }
  }
  function openTemplate(source) {
    clearPreview(); state.template = source; state.templateSequence++; $('template-result').textContent = ''; $('template-document').value = '';
    $('template-state').textContent = ''; $('template-source').textContent = `${source.namespace} · ${source.path}`;
    $('template-check').disabled = false; $('template-dialog').showModal();
  }
  function closeTemplate() {
    cancelRead('template-check'); state.templateSequence++; state.template = null;
    $('template-dialog').close(); $('template-document').value = ''; $('template-result').textContent = ''; $('template-state').textContent = '';
  }
  async function checkTemplate() {
    if (!state.template || $('template-check').disabled) return;
    const epoch = state.epoch; const sequence = ++state.templateSequence;
    $('template-check').disabled = true; $('template-state').textContent = '正在检查结构，不保存输入文档…';
    try {
      const data = await request('/admin/api/check-template',{method:'POST',readBody:true,group:'template-check',body:JSON.stringify({namespace:state.template.namespace,path:state.template.path,document:$('template-document').value})});
      if (epoch !== state.epoch || sequence !== state.templateSequence) return;
      $('template-state').textContent = data.passed ? '结构检查通过；内容正确性仍需判断。' : '结构检查未通过，请查看缺失项。';
      $('template-result').textContent = JSON.stringify(data,null,2);
    } catch (error) { if (epoch === state.epoch && sequence === state.templateSequence) $('template-state').textContent = errorText(error); }
    finally { if (epoch === state.epoch && sequence === state.templateSequence) $('template-check').disabled = false; }
  }
  function openNamespace(create) {
    if (!state.fresh || state.pending || state.mutationBusy || !closeEditor()) return;
    const namespace = create ? null : currentNamespace();
    if (!create && !namespace) return;
    state.editor = { type: 'namespace', id: namespace?.id ?? null, sha256: namespace?.sha256 };
    $('namespace-dialog-title').textContent = create ? '新建空间' : '编辑空间';
    $('namespace-form-note').textContent = create ? '填写名称与描述，空间 ID 由服务自动生成。' : `空间 ID：${namespace.id}`;
    $('namespace-name').value = namespace?.name ?? '';
    $('namespace-description-input').value = namespace?.description ?? '';
    $('namespace-status-field').hidden = create;
    $('namespace-status-input').value = namespace?.status ?? 'ACTIVE';
    $('namespace-status-input').dataset.locked = String(namespace?.id === 'shared');
    $('namespace-save').textContent = create ? '创建空间' : '保存修改';
    updateControls(); $('namespace-dialog').showModal(); $('namespace-name').focus();
  }
  function openAgent(id, target) {
    if (!state.fresh || state.pending || state.mutationBusy || !closeEditor()) return;
    const agent = agents().find((a) => a.id === id);
    if (!canEditAgent(agent)) return;
    state.editor = { type: 'agent', id, sha256: agent.sha256 };
    $('agent-dialog-title').textContent = '编辑 Agent 权限';
    $('agent-identity').textContent = `${agent.id} · ${agent.credential_configured ? '已绑定凭据' : '尚未确认凭据绑定'}`;
    $('agent-name').value = agent.name || agent.id;
    const grants = $('agent-grants'); grants.replaceChildren();
    const referenced = [...list(agent.read_namespaces), ...list(agent.write_namespaces), ...list(agent.default_read_namespaces), ...(agent.default_write_namespace ? [agent.default_write_namespace] : [])];
    const spaces = [...namespaces()];
    const preset = $('grant-target'); preset.replaceChildren();
    appendOption(preset, '', '选择工作空间');
    spaces.filter((space) => space.status === 'ACTIVE').forEach((space) => appendOption(preset, space.id, spaceLabel(space)));
    preset.value = target || '';
    $('grant-shared').checked = false; $('grant-shared-option').hidden = preset.value === 'shared';
    $('grant-note').textContent = '为选中空间增加读写及默认读取，设为默认写入。不移除其他授权，保存后生效。';
    new Set(referenced).forEach((namespaceId) => {
      if (namespaceId !== '*' && !spaces.some((n) => n.id === namespaceId)) spaces.push({ id: namespaceId, name: `${namespaceId}（未返回的空间）` });
    });
    for (const namespace of spaces) {
      if (namespace.id === '*') continue;
      const row = element('tr'); row.dataset.namespace = namespace.id;
      const identity = element('td'); identity.append(element('span', namespace.name), element('span', `${namespace.id}${namespace.status === 'ARCHIVED' ? ' · 已归档' : ''}`, 'hint mono'));
      row.append(identity);
      for (const [role, label, ids] of [['read', '读取', agent.read_namespaces], ['write', '写入', agent.write_namespaces], ['defaultRead', '默认读取', agent.default_read_namespaces]]) {
        const cell = element('td'); const control = element('input');
        control.type = 'checkbox'; control.dataset.role = role; control.checked = list(ids).includes(namespace.id);
        if (role === 'write' && namespace.status === 'ARCHIVED' && !control.checked) control.dataset.locked = 'true';
        control.setAttribute('aria-label', `${namespace.name}：${label}`);
        const labelNode = element('label'); labelNode.append(control); cell.append(labelNode); row.append(cell);
        control.addEventListener('change', () => {
          if (role === 'read' && !control.checked) { row.querySelector('[data-role="defaultRead"]').checked = false; row.querySelector('[data-role="write"]').checked = false; rebuildDefaultWrite(); }
          if (role === 'defaultRead' && control.checked) row.querySelector('[data-role="read"]').checked = true;
          if (role === 'write') { if (control.checked) row.querySelector('[data-role="read"]').checked = true; rebuildDefaultWrite(); }
        });
      }
      grants.append(row);
    }
    rebuildDefaultWrite(agent.default_write_namespace);
    updateControls(); $('agent-dialog').showModal(); $('agent-name').focus();
  }
  function applyPreset() {
    const target = $('grant-target').value;
    const rows = [...$('agent-grants').querySelectorAll('tr')];
    const ids = new Set([target]);
    if ($('grant-shared').checked) ids.add('shared');
    if (!namespaces().some((s) => s.id === target && s.status === 'ACTIVE') ||
        [...ids].some((id) => !rows.some((row) => row.dataset.namespace === id))) return;
    for (const [role, max] of [['defaultRead', 8], ['read', 16]]) {
      if (rows.filter((row) => ids.has(row.dataset.namespace) || row.querySelector(`[data-role="${role}"]`).checked).length > max) {
        $('grant-note').textContent = `未应用：将超过${role === 'read' ? '读取授权' : '默认读取'}上限 ${max}，请先调整已有选择。`;
        return;
      }
    }
    for (const row of rows) {
      if (!ids.has(row.dataset.namespace)) continue;
      row.querySelector('[data-role="read"]').checked = true;
      row.querySelector('[data-role="defaultRead"]').checked = true;
      if (row.dataset.namespace === target) row.querySelector('[data-role="write"]').checked = true;
    }
    rebuildDefaultWrite(target); dirty();
    $('grant-note').textContent = `已填入，尚未保存。默认写入：${names([target])}。${target === 'shared' ? '将允许写入共享空间。' : ''}请核对下方权限表。`;
  }
  function rebuildDefaultWrite(initial) {
    const select = $('agent-default-write'); const previous = initial === undefined ? select.value : initial;
    select.replaceChildren();
    const none = element('option', '未设置'); none.value = ''; select.append(none);
    $('agent-grants').querySelectorAll('tr').forEach((row) => {
      if (!row.querySelector('[data-role="write"]').checked) return;
      const id = row.dataset.namespace;
      const space = namespaces().find((n) => n.id === id);
      if (space?.status === 'ARCHIVED' && id !== previous) return;
      appendOption(select, id, space ? spaceLabel(space) : id);
    });
    select.value = [...select.options].some((option) => option.value === previous) ? previous : '';
  }
  async function submitMutation(method, path, payload, label) {
    if (!state.authenticated || state.pending || state.mutationBusy || !state.fresh) return;
    const pairing = path.startsWith(pairingsPath);
    if (typeof crypto.randomUUID !== 'function') {
      if (pairing) {
        const message = '浏览器不支持安全 UUID，请使用 HTTPS 或 localhost 上的现代浏览器。';
        if (state.pairing) $('pairing-error').textContent = message; else notice(message, true);
        return;
      }
      const target = state.editor?.type === 'document' ? $('document-error') : state.editor?.type === 'agent' ? $('agent-form-error') : $('namespace-form-error');
      target.textContent = '浏览器不支持安全 UUID，请使用 HTTPS 或 localhost 上的现代浏览器。';
      return;
    }
    const setupFor = state.view === 'agents' && !$('access-detail').hidden && path === '/admin/api/namespaces' &&
      agents().some((a) => a.id === state.accessId && a.credential_configured === true) ? state.accessId : null;
    state.pending = { method, path, body: JSON.stringify(payload), key: crypto.randomUUID(), label, setupFor, pairing, readBody: pairing || !!setupFor };
    await sendPending();
  }
  async function performMutation(operation) {
    const creating = operation.path === pairingsPath;
    if (creating) {
      state.pairing ||= {};
      $('pairing-form').hidden = true; $('pairing-wait').hidden = false;
      if (!$('pairing-dialog').open) $('pairing-dialog').showModal();
    }
    const pairing = state.pairing;
    const result = await request(operation.path, operation);
    if (creating) {
      if (!slug(result?.id) || !result.sha256 || typeof result.name !== 'string' ||
          typeof result.code !== 'string' || !/^[a-f0-9]{64}$/.test(result.code) ||
          typeof result.expires_at !== 'string' || !Number.isFinite(Date.parse(result.expires_at))) throw new Error('接入码响应无效');
      if (pairing === state.pairing) state.pairingTarget = result.id;
      showPairing(pairing, result);
    } else if (operation.pairing && (result?.revoked !== true || operation.path !== `${pairingsPath}/${result.id}/revoke`)) {
      throw new Error('撤销响应无效');
    }
    return result?.namespace?.id;
  }
  async function sendPending() {
    if (!state.authenticated || !state.pending || state.mutationBusy) return;
    const operation = state.pending; const epoch = state.epoch;
    if (operation.pairing && (!pairingEnabled() || !pairingOriginAllowed())) return notice('当前服务未启用配对或地址不安全，请核对后重试。', true);
    if (agents().some((agent) => agent.device_status === 'revoked' && operation.path === `/admin/api/agents/${encodeURIComponent(agent.id)}`)) {
      return notice('设备已撤销，无法再次提交权限修改。请放弃重试并刷新。', true);
    }
    state.mutationBusy = true; notice('正在提交…'); updateControls();
    const formError = state.editor?.type === 'document' ? $('document-error') : state.editor?.type === 'agent' ? $('agent-form-error') : $('namespace-form-error');
    formError.textContent = '';
    try {
      const namespaceId = await performMutation(operation);
      if (epoch !== state.epoch || !state.authenticated || operation !== state.pending) return;
      state.pending = null; state.fresh = false;
      closeEditor(true); notice('已保存，正在刷新最新数据…');
      if (operation.path === pairingsPath) {
        clearViewReads(); state.view = 'agents'; $('agent-search').value = '';
        renderNavigation(); renderNamespace();
      }
      const refreshed = await loadOverview();
      if (epoch !== state.epoch || !state.authenticated) return;
      const completed = operation.path === pairingsPath ? '请刷新查看配对状态。接入码关闭或到期后无法找回。' : `${operation.label}已完成。`;
      notice(refreshed ? completed : '写入已成功，但最新数据读取失败。请刷新后再编辑；无需重复提交。', !refreshed);
      if (refreshed) await loadCurrentView();
      if (refreshed && epoch === state.epoch && state.view === 'agents' && operation.setupFor &&
          operation.setupFor === state.accessId && !$('access-detail').hidden &&
          namespaces().some((s) => s.id === namespaceId && s.status === 'ACTIVE')) {
        state.mutationBusy = false;
        openAgent(operation.setupFor, namespaceId);
      }
    } catch (error) {
      if (epoch !== state.epoch) return;
      if (operation.path === pairingsPath) {
        if (state.pairing && $('pairing-spaces').children.length && error.status >= 400 && error.status < 500 && error.status !== 409) {
          $('pairing-wait').hidden = true; $('pairing-form').hidden = false;
          $('pairing-error').textContent = errorText(error);
        } else closePairing();
      }
      if (error.status === 409) {
        state.pending = null;
        if (state.editor?.type === 'document') {
          state.editor.conflict = true; state.editor.validated = null; state.editor.latest = null;
          $('document-conflict').hidden = false;
          formError.textContent = '版本冲突，草稿保留。读取最新原文并手动合并后重新预览。';
          notice('文档保存未成功，草稿仍保留在编辑器中。',true);
          return;
        }
        state.fresh = false;
        closeEditor(true); clearViewReads();
        await loadOverview();
        if (epoch !== state.epoch) return;
        notice(state.fresh ? '版本冲突：已加载最新数据，旧表单已关闭。请重新打开编辑，审阅后再保存。' : '版本冲突：旧表单已关闭，最新数据尚未加载。请刷新后重新审阅并编辑。', true);
        if (state.fresh) await loadCurrentView();
      } else if (error.status === 401) {
        state.fresh = false;
        formError.textContent = errorText(error);
      } else if (error.status && error.status < 500) {
        state.pending = null;
        formError.textContent = errorText(error); notice(errorText(error), true);
      } else {
        state.fresh = false; connection('结果未确认', 'offline');
        if (state.editor?.type !== 'document') closeEditor(true);
        notice('请求结果未知，原始请求与幂等键已保留。请显式重试确认结果。', true);
      }
    } finally {
      if (epoch === state.epoch) { state.mutationBusy = false; updateControls(); }
    }
  }
  async function refresh() {
    if (state.mutationBusy || !closeEditor()) return;
    closePairing();
    notice('');
    if (state.view === 'calls') return loadCalls();
    rememberBrowse(); clearViewReads();
    const refreshed = await loadOverview();
    if (refreshed) await loadCurrentView();
  }
  function resetLocal(preserveBrowse = false) {
    closePairing();
    $('pairing-list').replaceChildren(); $('pending-pairings').hidden = true;
    if (!preserveBrowse) {
      try { window.sessionStorage.removeItem(browseSessionKey()); } catch { /* Storage may be disabled. */ }
    }
    state.epoch++;
    controllers.forEach((controller) => controller.abort()); controllers.clear();
    readControllers.clear();
    state.authenticated = false; state.reauth = false; state.resumeDialog = null; state.overview = null; state.namespace = null; state.pending = null;
    state.accessId = null; state.accessReads = []; state.pairingTarget = null;
    $('access-builder').hidden = true; $('access-issue').hidden = true; $('agent-search').value = ''; $('access-project').value = '';
    ['access-name','access-id','access-issue','access-summary','access-reads','access-write','access-scope-note','access-read-count','access-grant-values'].forEach((id) => $(id).replaceChildren());
    state.fresh = false; state.mutationBusy = false; state.view = 'runtime'; state.tab = 'content';
    state.offset = 0; state.kind = ''; state.project = ''; state.query = ''; state.status = ''; state.sort = 'path'; state.total = 0; state.remaining = 0;
    state.browseOffset = 0; state.browseFilters = null; state.browsePages = {};
    state.runtimeCache.clear(); state.runtimeDisplayed = null; state.routingCache.clear(); state.storageReport = null;
    state.knowledgeOffset = 0; state.knowledgeRemaining = 0;
    $('knowledge-body').replaceChildren(); $('knowledge-state').textContent = ''; $('knowledge-page').textContent = '';
    $('knowledge-filters').reset(); $('diagnosis-form').reset(); $('diagnosis-result').replaceChildren(); $('diagnosis-state').textContent = '';
    closeTemplate();
    ['runtime-content', 'storage-content', 'routing-content'].forEach((id) => $(id).replaceChildren());
    ['runtime-state', 'storage-state', 'routing-state'].forEach((id) => { $(id).textContent = ''; });
    $('read-storage').textContent = '读取磁盘容量';
    closeEditor(true); clearViewReads(); notice('');
    ['namespace-list', 'agents-list', 'member-agent', 'members-body', 'audit-table', 'counts'].forEach((id) => $(id).replaceChildren());
    ['namespace-title', 'namespace-description', 'namespace-id', 'namespace-status', 'limits-text', 'agent-count', 'pending-description', 'namespace-form-note', 'login-error'].forEach((id) => { $(id).textContent = ''; });
    $('namespace-search').value = ''; $('filters').reset(); $('login-form').reset();
    $('runtime-filters').reset(); $('browse-filters').reset(); setCallFilters(); setCallMode(false); populateSpaces();
    renderNavigation(); renderNamespace();
    $('workspace').hidden = true; $('login-view').hidden = false;
    $('refresh').hidden = true; $('logout').hidden = true;
    $('active-tenant').hidden = true; $('active-tenant').textContent = '';
    $('admin-tenant').value = state.tenant; $('login-state').textContent = '';
    authControls(false);
    connection('未连接'); updateControls();
  }

  function authControls(busy) {
    const token = $('token-mode').checked;
    $('login-submit').disabled = busy;
    $('logout').disabled = busy;
    $('admin-tenant').disabled = busy || state.reauth;
    $('token-mode').disabled = busy;
    $('remember-login').disabled = busy;
    $('password-fields').hidden = token;
    $('token-fields').hidden = !token;
    for (const id of ['admin-username', 'admin-password']) { $(id).disabled = busy || token; $(id).required = !token; }
    $('admin-token').disabled = busy || !token; $('admin-token').required = !!token;
  }
  function requireLogin() {
    state.authenticated = false; state.reauth = true; state.fresh = false;
    clearCalls();
    closePairing();
    controllers.forEach((controller) => controller.abort());
    if (state.editor?.type === 'document') state.editor.validated = null;
    for (const id of ['namespace-dialog', 'agent-dialog', 'document-dialog', 'template-dialog', 'preview-dialog']) {
      if ($(id).open) { state.resumeDialog = id; $(id).close(); }
    }
    $('workspace').hidden = true; $('login-view').hidden = false;
    $('refresh').hidden = true;
    $('login-error').textContent = '会话已过期，请重新登录。草稿与待确认请求保留在此页面；请勿刷新。';
    authControls(false); updateControls(); connection('需要登录'); $('admin-password').focus();
  }
  async function enterWorkspace() {
    const epoch = state.epoch;
    state.authenticated = true;
    const success = await loadOverview();
    if (epoch !== state.epoch) return;
    if (!success || !state.authenticated) {
      state.authenticated = false;
      $('login-error').textContent = $('notice').textContent || '登录后读取失败，请重试连接。';
      return;
    }
    $('login-view').hidden = true; $('workspace').hidden = false;
    $('refresh').hidden = false; $('logout').hidden = false;
    $('active-tenant').textContent = state.tenant ? `租户 ${state.tenant}` : '单租户';
    $('active-tenant').title = $('active-tenant').textContent;
    $('active-tenant').hidden = false;
    $('login-error').textContent = ''; $('login-state').textContent = '';
    if (state.reauth) {
      state.reauth = false;
      if (state.editor?.type === 'agent' && !canEditAgent(agents().find((agent) => agent.id === state.editor.id))) {
        state.resumeDialog = null; closeEditor(true);
      }
      if (state.resumeDialog) $(state.resumeDialog).showModal();
      state.resumeDialog = null; updateControls();
      notice(state.pending ? '已重新登录。请重试原请求以确认结果。' : '已重新登录，草稿已保留。保存前请重新校验。');
      if (state.view === 'calls') await loadCalls();
    } else {
      $('main').focus(); await loadCurrentView();
    }
  }
  async function resumeSession() {
    const epoch = state.epoch;
    let hint = '';
    authControls(true); $('login-state').textContent = '正在检查登录状态…';
    try {
      const session = await request('/admin/api/session', { group: 'session' });
      if (epoch !== state.epoch) return;
      if (session.authenticated !== true) throw new Error('无效会话');
      await enterWorkspace();
    } catch (error) {
      if (epoch !== state.epoch) return;
      if (error.status === 404) {
        if (state.tenant) $('login-error').textContent = '未找到该租户，请核对租户 ID 与服务地址。';
        else hint = '多租户服务请先填写租户 ID，独立服务可留空。';
      } else if (error.status !== 401) $('login-error').textContent = errorText(error);
    } finally {
      if (epoch === state.epoch) { $('login-state').textContent = hint; authControls(false); }
    }
  }
  function rememberTenant(tenant) {
    state.tenant = tenant;
    try { window.localStorage.setItem('harness.console.tenant', tenant); } catch { /* Optional preference only. */ }
  }
  $('login-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    if ($('login-submit').disabled) return;
    const tenant = $('admin-tenant').value.trim();
    if (tenant && !/^[a-z0-9][a-z0-9-]{0,127}$/.test(tenant)) { $('login-error').textContent = '租户 ID 格式无效。'; return; }
    if (state.reauth && tenant !== state.tenant) { $('login-error').textContent = '请先在原租户完成草稿或待确认请求。'; return; }
    rememberTenant(tenant);
    const tokenMode = $('token-mode').checked;
    const bearer = tokenMode ? $('admin-token').value.trim() : '';
    const password = tokenMode ? '' : $('admin-password').value;
    const username = $('admin-username').value.trim();
    $('admin-token').value = ''; $('admin-password').value = '';
    if (tokenMode ? !bearer : !username || !password) { $('login-error').textContent = tokenMode ? '请输入管理员令牌。' : '请输入用户名和密码。'; return; }
    const epoch = state.epoch;
    authControls(true); $('login-error').textContent = ''; $('login-state').textContent = '正在登录…';
    try {
      const session = await request('/admin/api/login', { method: 'POST', bearer, readBody: true, body: JSON.stringify({ ...(tokenMode ? {} : { username, password }), remember: !!$('remember-login').checked }) });
      if (epoch !== state.epoch) return;
      if (session.authenticated !== true) throw new Error('无效会话');
      await enterWorkspace();
    } catch (error) {
      if (epoch === state.epoch) $('login-error').textContent = error.status === 401 ? '用户名、密码或管理员令牌无效。' : errorText(error);
    } finally {
      if (epoch === state.epoch) { $('login-state').textContent = ''; authControls(false); }
    }
  });
  $('token-mode').addEventListener('change', () => { $('admin-password').value = ''; $('admin-token').value = ''; authControls(false); });
  $('admin-tenant').addEventListener('change', () => {
    if (state.reauth) { $('admin-tenant').value = state.tenant; return; }
    const tenant = $('admin-tenant').value.trim();
    if (tenant && !/^[a-z0-9][a-z0-9-]{0,127}$/.test(tenant)) return;
    resetLocal(true); rememberTenant(tenant); $('admin-tenant').value = tenant; restoreBrowse(); resumeSession();
  });
  $('logout').addEventListener('click', async () => {
    if ((state.dirty || state.pending || state.mutationBusy) && !window.confirm('退出将清除未保存表单和待重试请求。已发送的写入仍可能完成，确定退出？')) return;
    if ($('logout').disabled) return;
    $('logout').disabled = true;
    closePairing();
    if (!$('call-history').hidden) clearPreview();
    try {
      await request('/admin/api/logout', { method: 'POST', body: '{}' });
      resetLocal(); $('admin-username').focus();
    } catch (error) {
      notice('退出尚未确认，请恢复连接后重试。服务器会话可能仍有效。', true);
      if (!state.authenticated) $('login-error').textContent = '退出尚未确认，请恢复连接后重试。';
    } finally { $('logout').disabled = false; }
  });
  $('refresh').addEventListener('click', refresh);
  function toggleSpaces(visible) {
    $('space-browser').hidden = !visible;
    $('space-toggle').setAttribute('aria-expanded', String(visible));
  }
  const mobile = window.matchMedia?.('(max-width:620px)');
  toggleSpaces(!mobile?.matches);
  mobile?.addEventListener('change', () => toggleSpaces(!mobile.matches));
  $('space-toggle').addEventListener('click', () => toggleSpaces($('space-browser').hidden));
  $('namespace-search').addEventListener('input', renderNavigation);
  $('create-namespace').addEventListener('click', () => openNamespace(true));
  $('edit-namespace').addEventListener('click', () => openNamespace(false));
  $('global-agents').addEventListener('click', () => selectView('agents'));
  $('runtime-access').addEventListener('click', () => selectView('agents'));
  $('runtime-pair').addEventListener('click', openPairing);
  $('access-pair').addEventListener('click', openPairing);
  $('access-revoke').addEventListener('click', () => revokePairing(agents().find((agent) => agent.id === state.accessId), false));
  $('pairing-default-write').addEventListener('change', pairingGrants);
  $('pairing-form').addEventListener('submit', createPairing);
  $('pairing-copy').addEventListener('click', copyPairing);
  for (const id of ['pairing-close', 'pairing-cancel']) $(id).addEventListener('click', closePairing);
  $('pairing-done').addEventListener('click', refresh);
  $('pairing-dialog').addEventListener('cancel', (event) => { event.preventDefault(); closePairing(); });
  $('pairing-dialog').addEventListener('close', () => { if (!$('pairing-dialog').open) closePairing(); });
  window.addEventListener('pagehide', closePairing);
  window.addEventListener('pagehide', () => { if (!$('call-history').hidden) clearPreview(); });
  window.addEventListener('focus', checkPairing);
  document.addEventListener('visibilitychange', checkPairing);
  $('access-create').addEventListener('click', () => openNamespace(true));
  $('agent-search').addEventListener('input', () => { renderRoster(); updateAccessCommand(); });
  $('member-agent').addEventListener('change', updateControls);
  $('member-grant').addEventListener('click', () => openAgent($('member-agent').value, state.namespace));
  $('access-edit').addEventListener('click', () => openAgent(state.accessId));
  $('access-write').addEventListener('change', updateAccessCommand);
  $('access-project').addEventListener('input', updateAccessCommand);
  $('copy-setup').addEventListener('click', () => copyAccess(false));
  $('copy-guide').addEventListener('click', () => copyAccess(true));
  $('grant-target').addEventListener('change', () => {
    $('grant-shared-option').hidden = $('grant-target').value === 'shared';
    if ($('grant-shared-option').hidden) $('grant-shared').checked = false;
    $('grant-apply').disabled = !$('grant-target').value || state.mutationBusy || !state.fresh || !!state.pending;
    $('grant-note').textContent = $('grant-target').value === 'shared' ? '注意：选择 shared 将授予共享空间写权限，并默认将交接写入 shared。' : '填入后请核对下方权限。只有点击保存才会更改授权。';
  });
  $('grant-apply').addEventListener('click', applyPreset);
  for (const view of ['runtime', 'calls', 'documents', 'diagnosis', 'handoffs', 'executions']) $(`nav-${view}`).addEventListener('click', () => selectView(view));
  $('read-storage').addEventListener('click', loadStorage);
  $('runtime-filters').addEventListener('submit', (event) => { event.preventDefault(); loadRuntime(); });
  ['runtime-namespace', 'runtime-days', 'runtime-purpose'].forEach((id) => $(id).addEventListener('change', () => $('runtime-filters').requestSubmit()));
  $('calls-more').addEventListener('click', () => showCallFilters($('calls-extra').hidden));
  for (const id of ['calls-requests', 'calls-groups']) {
    $(id).addEventListener('click', () => {
      const grouped = id === 'calls-groups';
      if (grouped === callsGrouped) return;
      if (!$('call-history').hidden) clearPreview();
      setCallMode(grouped);
      if (callPage?.items) renderCallRows(callPage.items);
    });
  }
  $('calls-filters').addEventListener('submit', (event) => { event.preventDefault(); loadCalls(); });
  $('calls-reset').addEventListener('click', () => { setCallFilters(); loadCalls(); });
  $('calls-retry').addEventListener('click', () => {
    if (callPage && !$('calls-retry').hidden) loadCalls(callPage.filters, callPage.cursors);
  });
  for (const id of ['calls-previous', 'calls-next']) {
    $(id).addEventListener('click', () => {
      if (!callPage || $(id).disabled) return;
      const { filters, cursors, next } = callPage;
      loadCalls(filters, id === 'calls-next' ? [...cursors, next] : cursors.slice(0, -1));
      $('calls-state').scrollIntoView?.();
    });
  }
  $('knowledge-filters').addEventListener('submit',(event)=>{event.preventDefault();state.knowledgeOffset=0;loadKnowledge();});
  $('knowledge-previous').addEventListener('click',()=>{if (!state.knowledgeBusy && state.knowledgeOffset) {state.knowledgeOffset=Math.max(0,state.knowledgeOffset-20);loadKnowledge();}});
  $('knowledge-next').addEventListener('click',()=>{if (!state.knowledgeBusy && state.knowledgeRemaining) {state.knowledgeOffset+=20;loadKnowledge();}});
  $('diagnosis-form').addEventListener('submit',(event)=>{event.preventDefault();diagnose();});
  $('document-content').addEventListener('input',()=>{
    if (state.editor?.type !== 'document') return;
    dirty(); state.editor.validated = null; $('document-diff').replaceChildren(); updateControls();
  });
  $('document-preview').addEventListener('click',validateDocument);
  $('document-read-latest').addEventListener('click',readLatestDocument);
  $('document-use-latest').addEventListener('click',()=>{
    const editor=state.editor;
    if (editor?.type !== 'document' || !editor.latest || state.pending || state.mutationBusy) return;
    editor.sha256=editor.latest.sha256; editor.source=editor.latest; editor.latest=null; editor.conflict=false; editor.validated=null;
    $('document-conflict').hidden=true; $('document-latest').textContent='';
    $('document-source').textContent=`${editor.source.namespace} · ${editor.source.path} · SHA-256 ${editor.sha256}`;
    $('document-error').textContent='已更新基线。请重新校验并预览合并后的差异。'; updateControls();
  });
  $('document-save').addEventListener('click',async()=>{
    const payload=documentPayload();
    if (!payload || state.editor?.validated !== JSON.stringify(payload) || state.editor.conflict) return;
    await submitMutation('PUT','/admin/api/document',payload,'文档更新');
  });
  $('template-check').addEventListener('click',checkTemplate);
  $('template-document').addEventListener('input',()=>{
    cancelRead('template-check'); state.templateSequence++; $('template-check').disabled=false;
    $('template-result').textContent=''; $('template-state').textContent='文档已修改，需重新检查结构。';
  });
  $('diagnosis-form').addEventListener('input',()=>{
    cancelRead('diagnosis'); state.diagnosisSequence++; $('diagnosis-submit').disabled=false;
    $('diagnosis-result').replaceChildren(); $('diagnosis-state').textContent='条件已修改，请重新诊断。';
  });
  $('browse-filters').addEventListener('submit', (event) => {
    event.preventDefault(); captureBrowseFilters(); state.browseOffset = 0; persistBrowse(); loadBrowse();
  });
  ['browse-namespace', 'browse-kind', 'browse-status'].forEach((id) => $(id).addEventListener('change', () => $('browse-filters').requestSubmit()));
  $('browse-previous').addEventListener('click', () => {
    if (state.browseBusy || !state.browseOffset) return;
    state.browseOffset = Math.max(0, state.browseOffset - 20); persistBrowse(); loadBrowse();
  });
  $('browse-next').addEventListener('click', () => {
    if (state.browseBusy || !state.browseRemaining) return;
    state.browseOffset += 20; persistBrowse(); loadBrowse();
  });
  document.querySelectorAll('[data-tab]').forEach((node) => {
    const activate = () => {
      state.tab = node.dataset.tab; setTabVisibility();
      clearDocuments();
      if (state.tab === 'content') loadDocuments();
    };
    node.addEventListener('click', activate);
    node.addEventListener('keydown', (event) => {
      const tabs = [...document.querySelectorAll('[data-tab]')]; const index = tabs.indexOf(node);
      let next;
      if (event.key === 'ArrowRight') next = (index + 1) % tabs.length;
      if (event.key === 'ArrowLeft') next = (index + tabs.length - 1) % tabs.length;
      if (event.key === 'Home') next = 0;
      if (event.key === 'End') next = tabs.length - 1;
      if (next !== undefined) { event.preventDefault(); tabs[next].focus(); tabs[next].click(); }
    });
  });
  $('filters').addEventListener('submit', (event) => {
    event.preventDefault(); state.kind = $('kind-filter').value; state.project = $('project-filter').value.trim(); state.offset = 0;
    state.query = $('query-filter').value.trim(); state.status = $('status-filter').value; state.sort = $('sort-filter').value;
    clearPreview(); loadDocuments();
  });
  $('previous-page').addEventListener('click', () => {
    if (state.documentsBusy || !state.offset) return;
    state.offset = Math.max(0, state.offset - 20); clearPreview(); loadDocuments();
  });
  $('next-page').addEventListener('click', () => {
    if (state.documentsBusy || !state.remaining) return;
    state.offset += 20; clearPreview(); loadDocuments();
  });
  ['namespace-form', 'agent-form'].forEach((id) => {
    $(id).addEventListener('input', () => dirty());
    $(id).addEventListener('change', () => dirty());
  });
  $('namespace-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    if (state.editor?.type !== 'namespace') return;
    const name = $('namespace-name').value.trim();
    if (!name) { $('namespace-form-error').textContent = '空间名称不能为空。'; return; }
    const payload = { name, description: $('namespace-description-input').value.trim() };
    const id = state.editor.id;
    if (id) {
      if (!state.editor.sha256) { $('namespace-form-error').textContent = '缺少版本信息，请刷新后重新编辑。'; return; }
      payload.status = id === 'shared' ? 'ACTIVE' : $('namespace-status-input').value;
      payload.expected_sha256 = state.editor.sha256;
    }
    await submitMutation(id ? 'PUT' : 'POST', id ? `/admin/api/namespaces/${encodeURIComponent(id)}` : '/admin/api/namespaces', payload, id ? '空间更新' : '空间创建');
  });
  $('agent-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    if (state.editor?.type !== 'agent') return;
    const name = $('agent-name').value.trim();
    if (!name) { $('agent-form-error').textContent = 'Agent 名称不能为空。'; return; }
    if (!state.editor.sha256) { $('agent-form-error').textContent = '缺少版本信息，请刷新后重新编辑。'; return; }
    // Preserve existing read priority when a display name or one grant changes.
    const original = agents().find((a) => a.id === state.editor.id);
    if (!canEditAgent(original)) { $('agent-form-error').textContent = '身份不存在或已撤销，请关闭后刷新。'; return; }
    const selected = (role, previous) => {
      const ids = [...$('agent-grants').querySelectorAll('tr')].filter((row) => row.querySelector(`[data-role="${role}"]`).checked).map((row) => row.dataset.namespace);
      // Match registry initialization: new shared background follows device defaults.
      if (role === 'defaultRead') ids.sort((a, b) => Number(a === 'shared') - Number(b === 'shared'));
      return [...new Set([...list(previous).filter((id) => ids.includes(id)), ...ids])];
    };
    const payload = { name, read_namespaces: selected('read', original?.read_namespaces), write_namespaces: selected('write', original?.write_namespaces), default_read_namespaces: selected('defaultRead', original?.default_read_namespaces), default_write_namespace: $('agent-default-write').value || null, expected_sha256: state.editor.sha256 };
    if (payload.write_namespaces.some((id) => !payload.read_namespaces.includes(id)) || (payload.read_namespaces.length && !payload.default_read_namespaces.length) || payload.read_namespaces.length > 16 || payload.default_read_namespaces.length > 8) { $('agent-form-error').textContent = '写入必须同时授权读取；有读取权限时至少选一个默认读取，最多授权 16 个空间、默认读取 8 个。'; return; }
    if (payload.default_read_namespaces.some((id) => !payload.read_namespaces.includes(id)) || (payload.default_write_namespace && !payload.write_namespaces.includes(payload.default_write_namespace))) {
      $('agent-form-error').textContent = '默认空间必须属于对应的授权范围。'; return;
    }
    await submitMutation('PUT', `/admin/api/agents/${encodeURIComponent(state.editor.id)}`, payload, 'Agent 权限更新');
  });
  document.querySelectorAll('[data-close]').forEach((node) => node.addEventListener('click', () => {
    if (node.dataset.close === 'preview-dialog') clearPreview(); else if (node.dataset.close === 'template-dialog') closeTemplate(); else closeEditor();
  }));
  ['namespace-dialog', 'agent-dialog', 'document-dialog'].forEach((id) => $(id).addEventListener('cancel', (event) => { event.preventDefault(); closeEditor(); }));
  $('template-dialog').addEventListener('cancel',(event)=>{event.preventDefault();closeTemplate();});
  $('preview-dialog').addEventListener('cancel', (event) => { event.preventDefault(); clearPreview(); });
  $('retry-mutation').addEventListener('click', sendPending);
  $('abandon-mutation').addEventListener('click', async () => {
    if (state.mutationBusy || !state.pending) return;
    if (!window.confirm('原请求可能已完成。放弃会清除重试信息，请先核对刷新后的数据，避免重复操作。确定放弃重试？')) return;
    state.pending = null; closeEditor(true); updateControls(); await refresh();
  });
  window.addEventListener('beforeunload', (event) => {
    closePairing();
    rememberBrowse();
    if (state.dirty || state.pending || state.mutationBusy) { event.preventDefault(); event.returnValue = ''; }
  });
  window.addEventListener('offline', () => { if (state.authenticated) { state.accessStale = true; updateControls(); connection('网络已断开', 'offline'); notice('网络已断开。当前数据可能过期，恢复连接后请手动刷新。', true); } });
  window.addEventListener('online', () => { if (state.authenticated) { connection('网络已恢复，待刷新'); notice('网络已恢复，请点击刷新获取最新数据。'); } });
  setStatuses($('status-filter'), documentStatuses);
  try { const tenant = window.localStorage.getItem('harness.console.tenant') || ''; if (/^[a-z0-9][a-z0-9-]{0,127}$/.test(tenant)) state.tenant = tenant; } catch { /* Storage may be disabled. */ }
  resetLocal(true);
  restoreBrowse();
  resumeSession();
})();
