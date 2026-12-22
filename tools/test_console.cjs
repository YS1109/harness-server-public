/* No server or third-party packages required. These are DOM/request contract tests;
 * visual layout and native browser focus/validation still need browser verification. */
'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const vm = require('node:vm');
const { randomUUID } = require('node:crypto');
const root = resolve(__dirname, '..');
const html = readFileSync(resolve(root, 'src/console.html'), 'utf8');
const script = readFileSync(resolve(root, 'src/console.js'), 'utf8');
const tick = () => new Promise((done) => setImmediate(done));
const fixturePassword = randomUUID();

class Node {
  constructor(tag) {
    this.tag = tag; this.children = []; this.attrs = {}; this.dataset = {}; this.listeners = {};
    this._text = ''; this._value = undefined; this.hidden = false; this.disabled = false;
    this.classList = { toggle: (name, active) => {
      const names = new Set((this.className || '').split(' ').filter(Boolean));
      if (active) names.add(name); else names.delete(name);
      this.className = [...names].join(' ');
    } };
  }
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this._text = ''; this.children = children; this._value = undefined; }
  set textContent(value) { this._text = String(value ?? ''); this.children = []; }
  get textContent() { return this._text + this.children.map((child) => child.textContent).join(''); }
  set value(value) { this._value = String(value); }
  get value() { return this._value ?? (this.tag === 'select' ? (this.options.find((o) => o.attrs.selected !== undefined) || this.options[0])?.value || '' : this.attrs.value || ''); }
  get options() { return this.querySelectorAll('option'); }
  setAttribute(name, value) {
    this.attrs[name] = String(value);
    if (name === 'id') this.id = value;
    if (name.startsWith('data-')) this.dataset[name.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = value;
    if (name === 'hidden') this.hidden = true;
    if (name === 'disabled') this.disabled = true;
    if (name === 'checked') this.checked = true;
  }
  removeAttribute(name) { delete this.attrs[name]; }
  matches(selector) {
    const attr = selector.match(/^\[([^=\]]+)(?:="([^"]*)")?\]$/);
    if (!attr) return this.tag === selector;
    const key = attr[1].slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    const value = attr[1].startsWith('data-') ? this.dataset[key] : this.attrs[attr[1]];
    return value !== undefined && (attr[2] === undefined || value === attr[2]);
  }
  querySelectorAll(selector) {
    const selectors = selector.split(',').map((s) => s.trim()); const found = [];
    const visit = (parent) => parent.children.forEach((child) => {
      if (selectors.some((s) => child.matches(s))) found.push(child);
      visit(child);
    });
    visit(this); return found;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  addEventListener(type, listener) { (this.listeners[type] ||= []).push(listener); }
  dispatch(type, fields = {}) {
    const event = { preventDefault() {}, ...fields };
    return Promise.all((this.listeners[type] || []).map((listener) => listener(event)));
  }
  click() { return this.disabled ? Promise.resolve() : this.dispatch('click'); }
  requestSubmit() { return this.dispatch('submit'); }
  reset() { this.querySelectorAll('input, textarea, select').forEach((control) => { control._value = undefined; control.checked = control.attrs.checked !== undefined; }); }
  focus() { this.focused = true; }
  select() { this.selectedText = true; }
  showModal() { this.open = true; }
  close() { this.open = false; }
}
function setup(session = new Map(), preferences = new Map(), options = {}) {
  const doc = new Node('document'); const stack = [doc]; const ids = new Map();
  const voids = new Set(['meta', 'link', 'input', 'br']);
  for (const token of html.matchAll(/<[^>]+>|[^<]+/g)) {
    const text = token[0];
    if (text.startsWith('</')) { stack.pop(); continue; }
    if (text.startsWith('<!')) continue;
    if (!text.startsWith('<')) { stack.at(-1)._text += text; continue; }
    const tag = text.match(/^<([a-z0-9-]+)/i)?.[1]; if (!tag) continue;
    const node = new Node(tag);
    for (const attr of text.slice(tag.length + 1, -1).matchAll(/([^\s=]+)(?:="([^"]*)")?/g)) node.setAttribute(attr[1], attr[2] ?? '');
    if (node.id) { assert(!ids.has(node.id), `duplicate ID: ${node.id}`); ids.set(node.id, node); }
    stack.at(-1).append(node); if (!voids.has(tag)) stack.push(node);
  }
  doc.getElementById = (id) => { assert(ids.has(id), `missing HTML element: ${id}`); return ids.get(id); };
  doc.createElement = (tag) => new Node(tag);
  const calls = []; const window = new Node('window'); window.confirm = () => true;
  window.location = { origin: 'https://harness.example:8443' };
  window.navigator = { clipboard: { writeText: async (value) => { window.copied = value; } } };
  window.sessionStorage = { getItem: (key) => session.get(key) ?? null, setItem: (key, value) => session.set(key, value), removeItem: (key) => session.delete(key) };
  window.localStorage = { getItem: (key) => preferences.get(key) ?? null, setItem: (key, value) => preferences.set(key, value), removeItem: (key) => preferences.delete(key) };
  const fetch = (path, options) => new Promise((resolveRequest, reject) => {
    // Deliberately allow replies after abort: epoch/sequence checks must protect UI too.
    calls.push({ path, options, reject, reply: (data, status = 200) => resolveRequest({ ok: status < 400, status, json: typeof data === 'function' ? data : async () => data }) });
    const call = calls.at(-1);
    if (path === '/admin/api/session' && !fixtureOptions.manualResume) queueMicrotask(() => call.reply({ error: 'no session' }, 401));
    if (path === '/admin/api/logout' && !fixtureOptions.manualLogout) queueMicrotask(() => call.reply({ authenticated: false }));
  });
  const fixtureOptions = options;
  const clock = options.clock || { setTimeout: (callback, delay) => setTimeout(callback, delay).unref() };
  const context = vm.createContext({ document: doc, window, fetch, AbortController, URLSearchParams, clearTimeout, crypto: { randomUUID }, ...clock });
  vm.runInContext(script, context);
  return { $: doc.getElementById, calls, window, preferences, session, async fire(id, type = 'click', fields) { const result = doc.getElementById(id).dispatch(type, fields); await tick(); return result; } };
}
const overview = {
  namespaces: [{ id: 'shared', name: '公共', status: 'ACTIVE', sha256: 'namespace-sha' }, { id: 'device', name: '设备', status: 'ACTIVE' }],
  agents: [{ id: 'agent', name: 'Agent', credential_configured: true, sha256: 'agent-sha', read_namespaces: ['shared'], write_namespaces: ['shared'], default_read_namespaces: ['shared'], default_write_namespace: 'shared' }],
};
const runtime = { routing_evaluation: { latest: null }, sample_at: '2026-10-15T01:00:00Z', cache_age_seconds: 4, cache_hit: true, version: 'test', uptime_seconds: 42, window_days: 30, storage: { documents: 0, document_limit: 4096, disk_bytes: null }, metrics: { observed_calls: 0, handler_ms_p50: null, returned_characters: null }, metrics_scope: '仅业务处理器', net_benefit: '尚未测量', namespaces: [] };
const editableDocument = { namespace:'shared',path:'memory/project/demo.md',kind:'project',editable:true,status:'ACTIVE',verified_at:'unknown',content:'# Before',sha256:'old-sha',budget:{used:8,limit:2000,unit:'Unicode characters'} };
async function openEditable(ui, source=editableDocument) {
  const pending=ui.fire('nav-documents'); await tick();
  last(ui,'kind=knowledge').reply({documents:[{...source,title:'Demo'}],total:1,remaining:0});
  await pending;
  const reading=ui.$('knowledge-body').querySelector('button').click(); await tick();
  last(ui,'/document?namespace=shared').reply(source); await reading;
  await ui.$('preview-actions').querySelector('button').click();
}
async function login(ui, { token = false, remember = false, reauth = false, catalog = overview } = {}) {
  await tick();
  ui.$('token-mode').checked = token; await ui.fire('token-mode', 'change');
  ui.$('remember-login').checked = remember;
  if (token) ui.$('admin-token').value = 'test-admin-token';
  else { ui.$('admin-username').value = 'administrator'; ui.$('admin-password').value = fixturePassword; }
  const pending = ui.fire('login-form', 'submit');
  await tick(); last(ui, '/admin/api/login').reply({ authenticated: true }); await tick();
  last(ui, '/admin/api/overview').reply(catalog); await tick();
  if (reauth) { await pending; return; }
  assert.equal(ui.calls.at(-1).path, '/admin/api/runtime?days=30');
  ui.calls.at(-1).reply(runtime); await pending;
}
function last(ui, fragment) { const call = ui.calls.at(-1); assert(call.path.includes(fragment), call.path); return call; }

const pairingCatalog = { ...overview, pairing_enabled: true, pending_pairings: [] };
const deviceGrants = { name: '工作电脑', read_namespaces: ['device'], write_namespaces: ['device'], default_read_namespaces: ['device'], default_write_namespace: 'device' };
const device = { ...deviceGrants, id: `device-${randomUUID()}`, sha256: 'pending-sha' };
const activeDevice = { ...device, device_status: 'active', credential_configured: true, sha256: 'active-sha' };
const revokedDevice = { ...activeDevice, device_status: 'revoked', credential_configured: false, sha256: 'revoked-sha' };
function receipt() {
  const { name, id, sha256 } = device;
  return { name, id, sha256, code: 'ab'.repeat(32), expires_at: new Date(Date.now() + 600000).toISOString() };
}
async function chooseSpace(ui, id, role, checked = true) {
  const input = ui.$('pairing-spaces').querySelector(`[data-namespace="${id}"]`).querySelector(`[data-role="${role}"]`);
  assert(!input.disabled);
  input.checked = checked; await input.dispatch('change');
}
async function fillDevice(ui, entry = 'access-pair') {
  await ui.fire(entry);
  assert(ui.$('pairing-dialog').open);
  ui.$('pairing-name').value = ` ${device.name} `;
  await chooseSpace(ui, 'device', 'write');
}
async function finishPairing(ui, submitting, result, grants = device) {
  last(ui, '/admin/api/pairings').reply(result); await tick();
  last(ui, '/overview').reply({ ...pairingCatalog, pending_pairings: [{ ...grants, expires_at: result.expires_at }] });
  await submitting;
}

test('pairing: explicit feature and secure origin required, active spaces only, one write click and bounded reads', async () => {
  const legacy = setup(); await login(legacy);
  assert(legacy.$('runtime-pair').hidden && legacy.$('access-pair').hidden);
  await legacy.fire('runtime-pair'); assert(!legacy.$('pairing-dialog').open);
  const ui = setup(); const catalog = structuredClone(pairingCatalog);
  catalog.namespaces.push({ id: 'old', name: '归档', status: 'ARCHIVED' });
  for (let index = 0; index < 7; index++) catalog.namespaces.push({ id: `extra-${index}`, name: `Extra ${index}`, status: 'ACTIVE' });
  await login(ui, { catalog });
  assert(!ui.$('runtime-pair').hidden && !ui.$('access-pair').hidden);
  const before = ui.calls.length;
  for (const origin of ['http://lan.example', 'http://localhost.example', 'http://127.0.0.1.example', 'https://x.example?tenant=other']) {
    ui.window.location.origin = origin; await ui.fire('runtime-pair');
    assert(!ui.$('pairing-dialog').open); assert.match(ui.$('notice').textContent, /HTTPS/);
  }
  ui.window.location.origin = 'http://127.0.0.1:8080';
  await ui.fire('runtime-pair');
  assert(!ui.$('pairing-spaces').querySelector('[data-namespace="old"]'));
  assert(ui.$('pairing-spaces').querySelectorAll('input').every((input) => !input.checked));
  assert(ui.$('pairing-submit').disabled);
  ui.$('pairing-name').value = device.name;
  await chooseSpace(ui, 'shared', 'read');
  await ui.fire('pairing-form', 'submit'); assert.match(ui.$('pairing-error').textContent, /可写/);
  await chooseSpace(ui, 'device', 'write');
  assert.equal(ui.$('pairing-default-write').value, 'device');
  assert(ui.$('pairing-default-field').hidden);
  for (let index = 0; index < 7; index++) await chooseSpace(ui, `extra-${index}`, 'read');
  assert(ui.$('pairing-submit').disabled); await ui.fire('pairing-form', 'submit');
  assert.match(ui.$('pairing-error').textContent, /8/);
  assert.equal(ui.calls.length, before);
  await chooseSpace(ui, 'extra-6', 'read', false);
  await chooseSpace(ui, 'extra-0', 'write');
  assert(!ui.$('pairing-default-field').hidden);
  ui.$('pairing-default-write').value = 'extra-0'; await ui.fire('pairing-default-write', 'change');
  const saving = ui.fire('pairing-form', 'submit'); await tick();
  const post = last(ui, '/pairings'); const payload = JSON.parse(post.options.body);
  assert.deepEqual(payload.write_namespaces, ['device', 'extra-0']);
  assert.equal(payload.default_write_namespace, 'extra-0');
  assert.deepEqual(payload.default_read_namespaces, payload.read_namespaces);
  assert.equal(payload.default_read_namespaces.length, 8);
  assert.equal(payload.default_read_namespaces[0], 'extra-0');
  post.reply({ error: receipt().code }, 400); await saving;
  assert.match(ui.$('pairing-error').textContent, /400/);
  assert(!ui.$('workspace').textContent.includes(receipt().code));
  assert(!ui.$('pairing-dialog').textContent.includes(receipt().code));
  await ui.fire('pairing-cancel'); assert(!ui.$('pairing-dialog').open);
});

test('pairing: scoped POST from home, only copy the full code, manual fallback and dismissal leave no secret', async () => {
  const ui = setup(new Map(), new Map([['harness.console.tenant', 'team-one']]));
  await login(ui, { catalog: pairingCatalog }); await fillDevice(ui, 'runtime-pair');
  const submitting = ui.fire('pairing-form', 'submit'); await tick();
  const post = last(ui, '/admin/api/pairings');
  assert.equal(post.path, '/admin/api/pairings'); assert.equal(post.options.method, 'POST');
  assert.equal(post.options.headers['X-Harness-Tenant'], 'team-one');
  assert(post.options.headers['Idempotency-Key']); assert.equal(post.options.cache, 'no-store');
  assert.deepEqual(JSON.parse(post.options.body), deviceGrants);
  await ui.fire('pairing-form', 'submit'); assert.equal(ui.calls.at(-1), post);
  const result = receipt(); await finishPairing(ui, submitting, result);
  assert(!ui.$('agents-view').hidden); assert(!ui.$('pending-pairings').hidden);
  assert.match(ui.$('pairing-list').textContent, /工作电脑.*到期.*取消配对/);
  assert.match(ui.$('pairing-result').textContent, /一次.*10 分钟/s);
  assert.equal(ui.$('pairing-result').querySelector('code').textContent, 'harness pair');
  assert.match(ui.$('pairing-result').textContent, /隐藏.*AI.*命令历史/s);
  assert.equal(ui.$('pairing-code').value, ''); assert.equal(ui.window.copied, undefined);
  const expected = `hp1.${result.code}.team-one.https://harness.example:8443`;
  await ui.fire('pairing-copy'); assert.equal(ui.window.copied, expected);
  ui.window.navigator.clipboard.writeText = async () => { throw new Error('blocked'); };
  await ui.fire('pairing-copy'); assert.equal(ui.$('pairing-code').value, expected);
  assert(ui.$('pairing-code').selectedText);
  await ui.fire('pairing-dialog', 'cancel');
  assert.equal(ui.$('pairing-code').value, ''); assert(!ui.$('pairing-dialog').open);
  await ui.fire('pairing-copy'); assert.equal(ui.$('pairing-code').value, '');
  await ui.window.dispatch('beforeunload');
  assert(!JSON.stringify([...ui.session, ...ui.preferences, ...ui.calls]).includes(result.code));
  assert(!ui.$('workspace').textContent.includes(result.code));
  assert(!ui.$('pairing-dialog').textContent.includes(result.code));
});

test('pairing: lost and malformed replies preserve the same key and body; single tenant and loopback are explicit', async () => {
  const ui = setup(); ui.window.location.origin = 'http://[::1]:8080';
  await login(ui, { catalog: pairingCatalog }); await ui.fire('global-agents'); await fillDevice(ui);
  let saving = ui.fire('pairing-form', 'submit'); await tick();
  const first = last(ui, '/pairings'); first.reject(new Error('lost')); await saving;
  assert(!ui.$('pending-banner').hidden && !ui.$('pairing-dialog').open);
  assert(ui.$('access-pair').disabled);
  saving = ui.fire('retry-mutation'); await tick();
  last(ui, '/pairings').reply({ ...receipt(), code: 'A'.repeat(64) }); await saving;
  assert(!ui.$('pending-banner').hidden); assert(!ui.$('pairing-dialog').open);
  saving = ui.fire('retry-mutation'); await tick();
  for (const retry of ui.calls.slice(-2)) {
    assert.equal(retry.options.body, first.options.body);
    assert.equal(retry.options.headers['Idempotency-Key'], first.options.headers['Idempotency-Key']);
  }
  const result = receipt(); await finishPairing(ui, saving, result);
  await ui.fire('pairing-copy');
  assert.equal(ui.window.copied, `hp1.${result.code}..http://[::1]:8080`);
  assert(ui.$('pending-banner').hidden); assert(!ui.$('pairing-loopback').hidden);
  const refreshing = ui.fire('pairing-done'); await tick();
  assert(!ui.$('pairing-dialog').open);
  last(ui, '/overview').reply({ ...pairingCatalog, agents: [...overview.agents, activeDevice] }); await refreshing;
  assert.equal(ui.$('access-id').textContent, device.id);
  assert(ui.$('pending-pairings').hidden); assert.match(ui.$('access-issue').textContent, /已配对/);
  assert.equal(ui.$('access-command').textContent, '');
});

test('pairing: successful cancellation removes the pending row without revoking a static identity', async () => {
  const ui = setup();
  const pending = { ...device, expires_at: receipt().expires_at };
  await login(ui, { catalog: { ...pairingCatalog, pending_pairings: [pending] } });
  await ui.fire('global-agents');
  const cancel = ui.$('pairing-list').querySelector('button');
  const cancelling = cancel.click(); await tick();
  assert(cancel.disabled);
  last(ui, `/pairings/${device.id}/revoke`).reply({ id: device.id, revoked: true }); await tick();
  last(ui, '/overview').reply(pairingCatalog); await cancelling;
  assert(ui.$('pending-pairings').hidden); assert.equal(ui.$('pairing-list').children.length, 0);
  assert.match(ui.$('notice').textContent, /取消配对.*已完成/);
  const count = ui.calls.length; await ui.fire('access-revoke'); assert.equal(ui.calls.length, count);
});

test('pairing: after a 401 only explicit retry in the same tenant can issue a code', async () => {
  const ui = setup(new Map(), new Map([['harness.console.tenant', 'team-one']]));
  await login(ui, { catalog: pairingCatalog }); await fillDevice(ui, 'runtime-pair');
  const creating = ui.fire('pairing-form', 'submit'); await tick();
  const first = last(ui, '/pairings'); first.reply({}, 401); await creating;
  assert(!ui.$('pairing-dialog').open); assert(ui.$('admin-tenant').disabled);
  ui.$('admin-tenant').value = 'other'; await ui.fire('admin-tenant', 'change');
  assert.equal(ui.$('admin-tenant').value, 'team-one');
  await login(ui, { catalog: pairingCatalog, reauth: true });
  assert(!ui.$('pairing-dialog').open); assert(!ui.$('pending-banner').hidden);
  const retrying = ui.fire('retry-mutation'); await tick();
  const retry = last(ui, '/pairings');
  assert.equal(retry.options.headers['X-Harness-Tenant'], 'team-one');
  assert.equal(retry.options.headers['Idempotency-Key'], first.options.headers['Idempotency-Key']);
  assert.equal(retry.options.body, first.options.body);
  await finishPairing(ui, retrying, receipt());
  await ui.fire('pairing-copy'); assert.match(ui.window.copied, /\.team-one\.https:/);
  await ui.fire('pairing-close');
});

test('pairing: cancel uses pending SHA, confirmation, replay and conflict refresh; active and revoked are never static', async () => {
  const ui = setup();
  const pending = { ...device, expires_at: receipt().expires_at };
  await login(ui, { catalog: { ...pairingCatalog, pending_pairings: [pending] } });
  await ui.fire('global-agents');
  const cancel = ui.$('pairing-list').querySelector(`[data-cancel-pairing="${device.id}"]`);
  const before = ui.calls.length;
  ui.window.confirm = () => false; await cancel.click(); assert.equal(ui.calls.length, before);
  ui.window.confirm = (message) => message.includes(device.id);
  let saving = cancel.click(); await tick();
  const first = last(ui, `/pairings/${device.id}/revoke`);
  assert.equal(first.options.method, 'POST'); assert.deepEqual(JSON.parse(first.options.body), { expected_sha256: device.sha256 });
  assert(first.options.headers['Idempotency-Key']); first.reply({}, 502); await saving;
  saving = ui.fire('retry-mutation'); await tick();
  const retry = last(ui, '/revoke');
  assert.equal(retry.options.body, first.options.body);
  assert.equal(retry.options.headers['Idempotency-Key'], first.options.headers['Idempotency-Key']);
  retry.reply({}, 409); await tick();
  const paired = { ...pairingCatalog, agents: [...overview.agents, activeDevice] };
  last(ui, '/overview').reply(paired); await saving;
  assert(ui.$('pending-pairings').hidden); assert.match(ui.$('notice').textContent, /版本冲突/);
  const count = ui.calls.length; await cancel.dispatch('click'); assert.equal(ui.calls.length, count);
  assert.match(ui.$('access-command').textContent, /HARNESS_TOKEN/);
  assert(ui.$('access-revoke').hidden);
  await ui.$('agents-list').children[1].click();
  assert.match(ui.$('access-issue').textContent, /已配对/);
  assert(ui.$('access-builder').hidden && ui.$('access-token-help').hidden);
  assert.equal(ui.$('access-command').textContent, '');
  await ui.fire('copy-guide'); assert.equal(ui.window.copied, undefined);
  await ui.fire('access-edit'); assert(ui.$('agent-dialog').open);
  saving = ui.fire('agent-form', 'submit'); await tick();
  const edit = last(ui, `/agents/${device.id}`);
  assert.equal(JSON.parse(edit.options.body).expected_sha256, activeDevice.sha256);
  edit.reply({}); await tick(); last(ui, '/overview').reply(paired); await saving;
  assert(!ui.$('access-revoke').hidden && !ui.$('access-revoke').disabled);
  ui.window.confirm = () => false; const noRevoke = ui.calls.length;
  await ui.fire('access-revoke'); assert.equal(ui.calls.length, noRevoke);
  ui.window.confirm = () => true;
  saving = ui.fire('access-revoke'); await tick();
  const revoke = last(ui, `/pairings/${device.id}/revoke`);
  assert.notEqual(revoke.options.headers['Idempotency-Key'], first.options.headers['Idempotency-Key']);
  assert.deepEqual(JSON.parse(revoke.options.body), { expected_sha256: activeDevice.sha256 });
  revoke.reply({ id: device.id, revoked: true }); await tick();
  const spaces = structuredClone(overview.namespaces);
  spaces[1].members = [{ id: device.id, name: device.name, read: true, write: true }];
  last(ui, '/overview').reply({ ...paired, namespaces: spaces, agents: [...overview.agents, revokedDevice] }); await saving;
  assert.match(ui.$('access-issue').textContent, /已撤销/);
  assert(ui.$('access-revoke').hidden && ui.$('access-edit').hidden);
  await ui.fire('access-edit'); assert(!ui.$('agent-dialog').open);
  assert.equal(ui.$('access-command').textContent, '');
  const opening = ui.$('namespace-list').children[1].click(); await tick();
  last(ui, '/documents?').reply({ documents: [] }); await opening;
  assert(!ui.$('members-body').querySelector('button')); assert.match(ui.$('members-body').textContent, /已撤销/);
  assert(!ui.$('member-agent').options.some((option) => option.value === device.id));
});

test('pairing: expiry timer clears manual text and a late clipboard rejection cannot restore it', async () => {
  let now = Date.now(); let expire;
  const clock = {
    Date: class extends Date { static now() { return now; } },
    setTimeout(callback, delay) {
      if (delay === 20000) return setTimeout(callback, delay);
      assert.equal(delay, 60000); expire = callback;
    },
  };
  const ui = setup(new Map(), new Map(), { clock });
  await login(ui, { catalog: pairingCatalog }); await fillDevice(ui, 'runtime-pair');
  const saving = ui.fire('pairing-form', 'submit'); await tick();
  await finishPairing(ui, saving, { ...receipt(), expires_at: new Date(now + 60000).toISOString() });
  ui.window.navigator.clipboard.writeText = async () => { throw new Error('clipboard'); };
  await ui.fire('pairing-copy'); assert.match(ui.$('pairing-code').value, /^hp1\./);
  let rejectCopy;
  ui.window.navigator.clipboard.writeText = () => new Promise((resolveCopy, reject) => { rejectCopy = reject; });
  const copying = ui.fire('pairing-copy'); await tick();
  now += 60000; expire(); rejectCopy(new Error('denied')); await copying;
  assert.equal(ui.$('pairing-code').value, ''); assert(!ui.$('pairing-dialog').open);
  assert.match(ui.$('notice').textContent, /已失效/);
});

test('pairing: page hide, session expiry and unconfirmed logout erase the code before any later callbacks', async () => {
  for (const action of ['pagehide', 'expiry', 'logout']) {
    const ui = setup(new Map(), new Map(), { manualLogout: true });
    await login(ui, { catalog: pairingCatalog }); await fillDevice(ui, 'runtime-pair');
    const saving = ui.fire('pairing-form', 'submit'); await tick();
    const result = receipt(); last(ui, '/pairings').reply(result); await tick();
    const refresh = last(ui, '/overview');
    ui.window.navigator.clipboard.writeText = async () => { throw new Error('denied'); };
    await ui.fire('pairing-copy'); assert(ui.$('pairing-code').value.includes(result.code));
    if (action === 'expiry') refresh.reply({}, 401);
    else {
      if (action === 'logout') {
        const leaving = ui.fire('logout'); await tick();
        assert.equal(ui.$('pairing-code').value, '');
        last(ui, '/logout').reject(new Error('offline')); await leaving;
      } else await ui.window.dispatch('pagehide');
      refresh.reply({ ...pairingCatalog, pending_pairings: [device] });
    }
    await saving; await ui.fire('pairing-copy');
    assert.equal(ui.$('pairing-code').value, ''); assert(!ui.$('pairing-dialog').open);
    if (action === 'expiry') {
      await login(ui, { reauth: true, catalog: pairingCatalog });
      assert(!ui.$('pairing-dialog').open); assert.equal(ui.$('pairing-code').value, '');
    }
  }
});

test('pairing: a late create response cannot reopen a dismissed dialog or cross a login boundary', async () => {
  for (const action of ['close', 'logout']) {
    const ui = setup(); await login(ui, { catalog: pairingCatalog }); await fillDevice(ui, 'runtime-pair');
    const saving = ui.fire('pairing-form', 'submit'); await tick();
    let decode; last(ui, '/pairings').reply(() => new Promise((done) => { decode = done; })); await tick();
    if (action === 'logout') { await ui.fire('logout'); await login(ui, { catalog: pairingCatalog }); }
    else await ui.fire('pairing-close');
    decode(receipt()); await tick();
    if (action === 'close') last(ui, '/overview').reply({ ...pairingCatalog, pending_pairings: [device] });
    await saving; await ui.fire('pairing-copy');
    assert.equal(ui.window.copied, undefined); assert(!ui.$('pairing-dialog').open);
    assert.equal(ui.$('pairing-code').value, '');
  }
});

test('access: scoped setup and AI instructions are local, bounded, credential-free and fail closed on stale data', async () => {
  const ui = setup(new Map(), new Map([['harness.console.tenant', 'team-one']]));
  const catalog = structuredClone(overview);
  const agent = catalog.agents[0];
  agent.name = 'Do not copy this display name'; agent.read_namespaces.push('device');
  agent.write_namespaces.push('device'); agent.default_write_namespace = 'device';
  agent.default_read_namespaces = ['device', 'shared'];
  await login(ui, { token:true, catalog });
  const calls = ui.calls.length;
  await ui.fire('runtime-access');
  ui.$('access-project').value = 'demo-01'; await ui.fire('access-project', 'input');
  await ui.fire('copy-setup');
  const cmd = 'harness --url https://harness.example:8443 --tenant team-one --agent-id agent --namespace device --read-namespaces device,shared setup --token-env HARNESS_TOKEN --project demo-01 --project-root .';
  assert.equal(ui.window.copied, cmd);
  await ui.fire('copy-guide');
  assert(ui.window.copied.includes(cmd)); assert.match(ui.window.copied, /harness doctor/);
  assert.doesNotMatch(ui.window.copied, /test-admin-token|Do not copy|agent-sha/);
  assert(![...ui.session.values(), ...ui.preferences.values()].join('').includes('demo-01'));
  const [shared, device] = ui.$('access-reads').querySelectorAll('input');
  shared.checked = false; await shared.dispatch('change');
  assert.match(ui.$('access-command').textContent, /--read-namespaces device setup/);
  device.checked = false; await device.dispatch('change');
  assert.equal(ui.$('access-command').textContent, '');
  assert.match(ui.$('access-error').textContent, /1 至 8/);
  shared.checked = true; await shared.dispatch('change');
  assert.match(ui.$('access-scope-note').textContent, /未包含写入空间/);
  ui.$('agent-search').value = 'no-results'; await ui.fire('agent-search', 'input');
  assert(ui.$('access-detail').hidden); assert.equal(ui.$('access-command').textContent, '');
  ui.$('agent-search').value = '设备'; await ui.fire('agent-search', 'input');
  assert(!ui.$('access-detail').hidden);
  ui.window.navigator.clipboard.writeText = async () => { throw new Error('blocked'); };
  await ui.fire('copy-guide'); assert(ui.$('copy-manual').selectedText);
  assert.match(ui.$('copy-manual').value, /harness --url/);
  await ui.window.dispatch('offline'); await ui.window.dispatch('online');
  assert.equal(ui.$('copy-manual').value, ''); assert.equal(ui.$('access-command').textContent, '');
  assert.equal(ui.calls.length, calls, 'no registration, data write or background probe');
  await ui.fire('logout'); assert.equal(ui.$('access-project').value, '');
  assert.equal(ui.$('access-name').textContent, ''); assert.equal(ui.$('access-reads').children.length, 0);
});

test('access: reject unsafe command inputs, archived writes and ambiguous defaults; never silently choose shared', async () => {
  const ui = setup(); const catalog = structuredClone(overview);
  const agent = catalog.agents[0];
  catalog.namespaces.push({ id:'past', name:'归档', status:'ARCHIVED' });
  agent.read_namespaces = ['shared','device','past']; agent.write_namespaces = ['shared','device','past'];
  agent.default_write_namespace = 'past';
  await login(ui, { catalog }); await ui.fire('global-agents');
  assert.deepEqual(ui.$('access-write').options.map((o) => o.value), ['', 'shared', 'device']);
  assert.equal(ui.$('access-command').textContent, '');
  assert.match(ui.$('access-issue').textContent, /归档/);
  ui.$('access-write').value = 'device'; await ui.fire('access-write', 'change');
  assert.match(ui.$('access-command').textContent, /--namespace device /);
  const attempts = ['daily','foo; echo', '$(whoami)', '--help','a'.repeat(129)];
  for (const candidate of attempts) {
    ui.$('access-project').value = candidate; await ui.fire('access-project','input'); await ui.fire('copy-setup');
    assert.equal(ui.$('access-command').textContent,''); assert.equal(ui.window.copied,undefined);
  }
  ui.$('access-project').value = '';
  for (const origin of ['http://remote.example', 'https://example.test;echo','https://x.example?foo','https://a@b.example','https://a$(cmd)']) {
    ui.window.location.origin = origin; await ui.fire('copy-setup');
    assert.equal(ui.window.copied, undefined); assert.equal(ui.$('access-command').textContent,'');
  }
  ui.window.location.origin = 'http://[::1]:8080'; await ui.fire('copy-setup');
  assert.match(ui.window.copied, /--url "http:\/\/\[::1\]:8080"/);
  await ui.fire('access-edit');
  assert(!ui.$('grant-target').options.some((o) => o.value === 'past'));
  await ui.fire('agent-dialog','cancel');
});

test('access: credentials, read-only roles, eight-read budget and explicit legacy mode', async () => {
  const ui = setup(); const catalog = structuredClone(overview);
  const agent = catalog.agents[0];
  for (let i = 0; i < 8; i++) {
    catalog.namespaces.push({id:`extra-${i}`,name:`Extra ${i}`,status:'ACTIVE'});
    agent.read_namespaces.push(`extra-${i}`);
  }
  agent.default_read_namespaces = agent.read_namespaces.slice(0,8);
  catalog.agents.push({...agent,id:'removed',credential_configured:false}, {...agent,id:'reader',write_namespaces:[]});
  await login(ui,{catalog}); await ui.fire('global-agents');
  const ninth = ui.$('access-reads').querySelectorAll('input')[8];
  ninth.checked = true; await ninth.dispatch('change'); assert.equal(ui.$('access-command').textContent,'');
  await ui.$('agents-list').children[1].click(); assert.match(ui.$('access-issue').textContent,/凭据/);
  assert.equal(ui.$('access-command').textContent,'');
  await ui.$('agents-list').children[2].click(); assert.match(ui.$('access-issue').textContent,/只读/);
  assert.equal(ui.$('access-command').textContent,'');
  const empty = setup(); await login(empty, { catalog:{...overview,agents:[]} }); await empty.fire('global-agents');
  assert(empty.$('access-builder').hidden); assert.equal(empty.$('access-command').textContent,'');
  const legacy = setup(); await login(legacy,{catalog:{...overview,agents:[],legacy_shared:true}});
  await legacy.fire('global-agents'); await legacy.fire('copy-setup');
  assert.match(legacy.window.copied,/--namespace shared --read-namespaces shared setup/);
  assert.doesNotMatch(legacy.window.copied,/--agent-id|--tenant/); assert(legacy.$('access-edit').hidden);
});

test('access: create a space, propose least privilege, save with CAS and refresh before exposing setup', async () => {
  const ui = setup(); const catalog = structuredClone(overview);
  const agent = catalog.agents[0];
  agent.read_namespaces = []; agent.write_namespaces = []; agent.default_read_namespaces = []; agent.default_write_namespace = null;
  await login(ui, { catalog }); await ui.fire('global-agents');
  assert(ui.$('access-builder').hidden);
  await ui.fire('access-create'); ui.$('namespace-name').value = '云端';
  const saving = ui.fire('namespace-form', 'submit'); await tick();
  const created = { id:'ns-new',name:'云端',status:'ACTIVE' };
  last(ui,'/namespaces').reply({namespace:created}); await tick();
  catalog.namespaces.push(created); last(ui,'/overview').reply(catalog); await saving;
  assert(ui.$('agent-dialog').open); assert.equal(ui.$('grant-target').value,'ns-new');
  const count = ui.calls.length;
  ui.$('grant-shared').checked = true; await ui.fire('grant-apply');
  assert.equal(ui.calls.length,count); assert.equal(ui.$('agent-default-write').value,'ns-new');
  const submitted = ui.fire('agent-form','submit'); await tick();
  const update = last(ui, '/agents/agent'); const payload = JSON.parse(update.options.body);
  assert.deepEqual(payload.write_namespaces,['ns-new']); assert.deepEqual(payload.default_read_namespaces,['ns-new','shared']);
  assert.equal(payload.expected_sha256,'agent-sha'); assert.equal(payload.default_write_namespace,'ns-new');
  assert(update.options.headers['Idempotency-Key']);
  update.reply({}); await tick(); assert.equal(ui.$('access-command').textContent,'');
  last(ui,'/overview').reply({...catalog, agents:[{...agent,...payload,sha256:'new-sha'}]}); await submitted;
  assert.match(ui.$('access-command').textContent,/--namespace ns-new --read-namespaces ns-new,shared /);
  const refresh = ui.fire('refresh'); await tick(); last(ui,'/overview').reply({},503); await refresh;
  assert.equal(ui.$('access-command').textContent,'');
});

test('access: member shortcut only preselects its space and does not remove or reorder previous grants', async () => {
  const ui = setup(); const catalog = structuredClone(overview);
  catalog.namespaces.push({id:'other',name:'Other',status:'ACTIVE'});
  const agent = catalog.agents[0];
  agent.read_namespaces = ['other', 'shared']; agent.default_read_namespaces = ['other','shared'];
  await login(ui,{catalog});
  const pending = ui.$('namespace-list').children[1].click(); await tick();
  last(ui,'/documents?').reply({documents:[],total:0,remaining:0}); await pending;
  await ui.fire('tab-members'); ui.$('member-agent').value = 'agent'; await ui.fire('member-agent','change');
  const before = ui.calls.length; await ui.fire('member-grant');
  assert.equal(ui.$('grant-target').value,'device');
  assert.equal(ui.$('agent-default-write').value,'shared');
  await ui.fire('grant-apply'); assert.equal(ui.calls.length,before);
  const submitted = ui.fire('agent-form','submit'); await tick();
  const op = last(ui,'/agents/agent'); const payload = JSON.parse(op.options.body);
  assert.deepEqual(payload.default_read_namespaces,['other','shared','device']);
  assert.deepEqual(payload.write_namespaces,['shared','device']); assert.equal(payload.default_write_namespace,'device');
  op.reply({}); await tick(); last(ui,'/overview').reply(catalog); await submitted;
});

// Async event callbacks that intentionally do not return their read promise are flushed with tick.
test('console: scoped reads, stale/failed filters, readonly detail and auth lifecycle', async () => {
  const ui = setup(); await login(ui);
  assert.equal(ui.$('admin-token').value, ''); assert.equal(ui.$('runtime-view').hidden, false);
  assert.match(ui.$('runtime-content').textContent, /未观测/); assert.match(ui.$('runtime-content').textContent, /尚未测量/);
  assert.match(ui.$('runtime-content').textContent, /仅业务处理器/); assert.match(ui.$('runtime-content').textContent, /观测调用0/);
  const before = ui.calls.length; await tick(); assert.equal(ui.calls.length, before, 'no polling');
  ui.$('runtime-days').value = '7'; ui.$('runtime-namespace').value = 'device';
  await ui.fire('runtime-filters', 'submit'); const old = last(ui, 'days=7&namespace=device');
  assert.match(ui.$('runtime-content').textContent, /观测调用0/, 'retain the prior scope while querying a new scope');
  assert.match(ui.$('runtime-state').textContent, /当前展示上次快照（全部空间 · 30 天）/);
  ui.$('runtime-days').value = '90'; await ui.fire('runtime-filters', 'submit'); const current = last(ui, 'days=90');
  assert(old.options.signal.aborted); current.reply({ ...runtime, version: 'newest' }); await tick();
  old.reply({ ...runtime, version: 'obsolete' }); await tick();
  assert.match(ui.$('runtime-content').textContent, /newest/); assert.doesNotMatch(ui.$('runtime-content').textContent, /obsolete/);
  await ui.fire('runtime-filters', 'submit'); last(ui, '/runtime').reply({ error: 'unavailable' }, 503); await tick();
  assert.match(ui.$('runtime-content').textContent, /newest/); assert.match(ui.$('runtime-state').textContent, /503.*保留上次快照/);
  const handoffs = ui.fire('nav-handoffs'); await tick(); const handoff = last(ui, 'kind=workstream&sort=updated_desc');
  handoff.reply({ documents: [{ path: 'workstreams/one.md', title: '<img src=x>', kind: 'workstream', status: 'ACTIVE' }], total: 21, remaining: 1, offset: 0 }); await handoffs;
  assert.match(ui.$('browse-body').textContent, /<img src=x>/); assert.equal(ui.$('browse-next').disabled, false);
  await ui.fire('browse-next'); const nextPage = last(ui, 'offset=20');
  await ui.fire('browse-previous'); assert.equal(ui.calls.at(-1), nextPage, 'busy page does not duplicate request');
  nextPage.reply({ documents: [], total: 21, remaining: 0, offset: 20 }); await tick(); assert.equal(ui.$('browse-previous').disabled, false);
  ui.$('browse-namespace').value = 'device'; ui.$('browse-kind').value = 'session'; ui.$('browse-query').value = 'hello & 世界'; ui.$('browse-status').value = 'COMPLETED';
  await ui.fire('browse-filters', 'submit'); const filtered = last(ui, 'namespace=device'); const params = new URLSearchParams(filtered.path.split('?')[1]);
  assert.equal(params.get('offset'), '0'); assert.equal(params.get('q'), 'hello & 世界'); assert.equal(params.get('status'), 'COMPLETED'); assert.equal(params.get('kind'), 'session');
  filtered.reply({ error: 'bad filter' }, 400); await tick(); assert.doesNotMatch(ui.$('browse-body').textContent, /<img/);
  const executions = ui.fire('nav-executions'); await tick(); const exec = last(ui, '/executions?namespace=device');
  exec.reply({ tasks: [{ task_id: 'task-one', title: '执行', status: 'RUNNING', reply_status: 'PENDING' }], total: 1, remaining: 0 }); await executions;
  const taskButton = ui.$('browse-body').querySelector('button'); const detailPending = taskButton.click(); await tick();
  const detail = last(ui, '/execution?namespace=device&task_id=task-one');
  detail.reply({ task: { title: '</pre><script>bad()</script>' }, attempts: { attempts: [] } }); await detailPending;
  assert.equal(ui.$('preview-dialog').open, true); assert.match(ui.$('preview-content').textContent, /<script>/);
  const oldDetailPending = taskButton.click(); await tick(); const oldDetail = ui.calls.at(-1);
  const switched = ui.fire('nav-runtime'); await tick(); assert(oldDetail.options.signal.aborted);
  last(ui, '/runtime?').reply(runtime); await switched; oldDetail.reply({ task: { title: 'late detail' } }); await oldDetailPending;
  assert.equal(ui.$('preview-dialog').open, false); assert.equal(ui.$('preview-content').textContent, '');
  const namespace = ui.$('namespace-list').querySelector('button'); const content = namespace.click(); await tick();
  const documents = last(ui, '/documents?namespace=shared'); assert.equal(new URLSearchParams(documents.path.split('?')[1]).get('sort'), 'path');
  documents.reply({ documents: [], total: 0, remaining: 0 }); await content;
  ui.$('query-filter').value = '目标'; ui.$('status-filter').value = 'IDLE'; ui.$('sort-filter').value = 'updated_desc'; ui.$('project-filter').value = 'demo';
  await ui.fire('filters', 'submit'); const contentParams = new URLSearchParams(last(ui, '/documents?').path.split('?')[1]);
  assert.equal(contentParams.get('q'), '目标'); assert.equal(contentParams.get('project'), 'demo'); assert.equal(contentParams.get('sort'), 'updated_desc'); assert.equal(contentParams.get('status'), 'IDLE');
  const contentRead = ui.calls.at(-1); await ui.fire('logout'); assert(contentRead.options.signal.aborted);
  contentRead.reply({ documents: [{ path: 'late', title: 'late content' }], total: 1 }); await tick();
  assert.equal(ui.$('documents-body').textContent, ''); assert.equal(ui.$('workspace').hidden, true); assert.equal(ui.$('runtime-content').textContent, '');
  for (const call of ui.calls) {
    assert.equal(call.options.mode, 'same-origin'); assert.equal(call.options.redirect, 'error'); assert.equal(call.options.credentials, 'same-origin');
    assert.equal(call.options.headers.Authorization, undefined); assert(!call.path.includes('test-admin-token'));
    assert.equal(call.options.headers['X-Harness-Admin-Request'], '1');
  }
  assert(!/innerHTML|setInterval|state\.token/.test(script));
});

test('console: pending mutation retains exact body/key; CAS conflict closes editor', async () => {
  const ui = setup(); await login(ui);
  const namespacePending = ui.$('namespace-list').querySelector('button').click(); await tick();
  last(ui, '/documents?').reply({ documents: [], total: 0, remaining: 0 }); await namespacePending;
  await ui.fire('edit-namespace'); ui.$('namespace-name').value = '更新名称';
  const saving = ui.fire('namespace-form', 'submit'); await tick(); const write = last(ui, '/namespaces/shared');
  assert.equal(JSON.parse(write.options.body).expected_sha256, 'namespace-sha');
  write.reject(new Error('lost response')); await saving;
  assert.equal(ui.$('pending-banner').hidden, false); assert.equal(ui.$('create-namespace').disabled, true);
  const retrying = ui.fire('retry-mutation'); await tick(); const retry = last(ui, '/namespaces/shared');
  assert.equal(retry.options.body, write.options.body); assert.equal(retry.options.headers['Idempotency-Key'], write.options.headers['Idempotency-Key']);
  retry.reply({ error: 'conflict' }, 409); await tick(); last(ui, '/overview').reply(overview); await tick();
  last(ui, '/documents?').reply({ documents: [], total: 0, remaining: 0 }); await retrying;
  assert.equal(ui.$('pending-banner').hidden, true); assert.equal(ui.$('namespace-dialog').open, false); assert.match(ui.$('notice').textContent, /版本冲突/);
  await ui.fire('global-agents'); await ui.fire('access-edit');
  const agentSaving = ui.fire('agent-form', 'submit'); await tick(); const agentWrite = last(ui, '/agents/agent');
  assert.equal(JSON.parse(agentWrite.options.body).expected_sha256, 'agent-sha');
  agentWrite.reply({}, 200); await tick(); last(ui, '/overview').reply(overview); await agentSaving;
  assert.equal(ui.$('agent-dialog').open, false); assert.equal(ui.$('pending-banner').hidden, true);
});

test('console: abort during JSON decoding, reconnect, offline and keyboard navigation', async () => {
  const ui = setup(); await login(ui);
  for (const id of ['project-filter', 'browse-project']) {
    // HTML pattern uses Unicode Sets mode in current browsers; a bare hyphen is invalid.
    const pattern = new RegExp(`^(?:${ui.$(id).attrs.pattern})$`, 'v');
    assert(pattern.test('demo-01')); assert(!pattern.test('../demo')); assert(!pattern.test('Demo'));
  }
  await ui.fire('runtime-filters', 'submit'); const decoding = last(ui, '/runtime?');
  let finishDecode; decoding.reply(() => new Promise((done) => { finishDecode = done; })); await tick();
  await ui.fire('logout'); assert(decoding.options.signal.aborted);
  await login(ui); finishDecode({ ...runtime, version: 'previous-login' }); await tick();
  assert.doesNotMatch(ui.$('runtime-content').textContent, /previous-login/);
  const callsBeforeOffline = ui.calls.length;
  await ui.window.dispatch('offline'); assert.match(ui.$('notice').textContent, /网络已断开/);
  await ui.window.dispatch('online'); assert.match(ui.$('notice').textContent, /手动刷新|点击刷新/);
  assert.equal(ui.calls.length, callsBeforeOffline, 'network recovery does not poll');
  const content = ui.$('namespace-list').querySelector('button').click(); await tick();
  const contentRead = last(ui, '/documents?');
  await ui.fire('tab-content', 'keydown', { key: 'ArrowRight' });
  assert.equal(ui.$('tab-members').focused, true); assert.equal(ui.$('panel-members').hidden, false);
  assert(contentRead.options.signal.aborted); contentRead.reply({ documents: [{ title: 'stale tab', path: 'stale.md' }], total: 1 }); await content;
  assert.equal(ui.$('documents-body').textContent, '');
  const opening = ui.fire('nav-runtime'); await tick();
  last(ui, '/runtime?').reply({ error: 'test-admin-token rejected' }, 401); await opening;
  assert.match(ui.$('runtime-state').textContent, /重新登录/); assert(!ui.$('runtime-state').textContent.includes('test-admin-token'));
  assert.equal(ui.$('login-view').hidden, false);
  await ui.fire('logout');
});

test('console: independent browse filters and offsets survive navigation and overview refresh', async () => {
  const ui = setup(); await login(ui);
  let opening = ui.fire('nav-handoffs'); await tick();
  last(ui, 'namespace=shared').reply({ documents: [], total: 0 }); await opening;
  ui.$('browse-namespace').value = 'device'; ui.$('browse-kind').value = 'session';
  ui.$('browse-query').value = '交接'; ui.$('browse-project').value = 'project-a'; ui.$('browse-status').value = 'COMPLETED';
  await ui.fire('browse-filters', 'submit'); last(ui, 'namespace=device').reply({ documents: [{ path: 'session.md' }], total: 41, remaining: 40 }); await tick();
  await ui.fire('browse-next'); last(ui, 'offset=20').reply({ documents: [{ path: 'next.md' }], total: 41, remaining: 20 }); await tick();
  opening = ui.fire('nav-executions'); await tick();
  let params = new URLSearchParams(last(ui, '/executions?').path.split('?')[1]);
  assert.equal(params.get('namespace'), 'device', 'first entry inherits the current selection');
  assert.equal(params.get('q'), null); assert.equal(params.get('offset'), '0');
  ui.calls.at(-1).reply({ tasks: [], total: 0 }); await opening;
  ui.$('browse-namespace').value = 'shared'; ui.$('browse-query').value = '执行';
  ui.$('browse-project').value = 'project-b'; ui.$('browse-status').value = 'RUNNING';
  await ui.fire('browse-filters', 'submit'); ui.calls.at(-1).reply({ tasks: [{ task_id: 'one' }], total: 61, remaining: 60 }); await tick();
  await ui.fire('browse-next'); ui.calls.at(-1).reply({ tasks: [{ task_id: 'two' }], total: 61, remaining: 40 }); await tick();
  await ui.fire('browse-next'); ui.calls.at(-1).reply({ tasks: [{ task_id: 'three' }], total: 61, remaining: 20 }); await tick();
  for (const [view, namespace, q, project, status, offset, kind] of [
    ['handoffs', 'device', '交接', 'project-a', 'COMPLETED', '20', 'session'],
    ['executions', 'shared', '执行', 'project-b', 'RUNNING', '40', null],
  ]) {
    opening = ui.fire(`nav-${view}`); await tick();
    params = new URLSearchParams(ui.calls.at(-1).path.split('?')[1]);
    for (const [key, value] of Object.entries({ namespace, q, project, status, offset, kind })) assert.equal(params.get(key), value, `${view} ${key}`);
    assert.equal(ui.$('browse-namespace').value, namespace); assert.equal(ui.$('browse-project').value, project);
    ui.calls.at(-1).reply(view === 'handoffs' ? { documents: [], total: 41 } : { tasks: [], total: 61 }); await opening;
    const refreshing = ui.fire('refresh'); await tick(); last(ui, '/overview').reply(overview); await tick();
    assert.equal(new URLSearchParams(ui.calls.at(-1).path.split('?')[1]).get('offset'), offset);
    assert.equal(ui.$('browse-namespace').value, namespace);
    ui.calls.at(-1).reply(view === 'handoffs' ? { documents: [], total: 41 } : { tasks: [], total: 61 }); await refreshing;
  }
  // Unsubmitted search text is retained too, with its page reset when the query changes.
  ui.$('browse-query').value = '未提交搜索';
  opening = ui.fire('nav-runtime'); await tick(); ui.calls.at(-1).reply(runtime); await opening;
  opening = ui.fire('nav-executions'); await tick(); params = new URLSearchParams(ui.calls.at(-1).path.split('?')[1]);
  assert.equal(params.get('q'), '未提交搜索'); assert.equal(params.get('offset'), '0');
  ui.calls.at(-1).reply({ tasks: [], total: 0 }); await opening;
  await ui.fire('logout'); await login(ui);
  opening = ui.fire('nav-executions'); await tick();
  params = new URLSearchParams(ui.calls.at(-1).path.split('?')[1]);
  assert.equal(params.get('namespace'), 'shared'); assert.equal(params.get('q'), null);
  ui.calls.at(-1).reply({ tasks: [], total: 0 }); await opening; await ui.fire('logout');
});

test('console: readable execution checkpoints, bounded attempts and collapsed readonly JSON', async () => {
  const ui = setup(); await login(ui);
  const opening = ui.fire('nav-executions'); await tick();
  ui.calls.at(-1).reply({ tasks: [{ task_id: 'task' }], total: 1 }); await opening;
  const detail = ui.$('browse-body').querySelector('button').click(); await tick();
  const attempts = Array.from({ length: 22 }, (_, index) => ({
    attempt_id: `attempt-${index}`, sequence: 22 - index, status: index ? 'FAILED' : 'RUNNING',
    agent: 'pi', native_session_id: `native-${index}`, created_at: '2026-10-15T01:00:00Z',
    started_at: '2026-10-15T01:01:00Z', updated_at: '2026-10-15T01:02:00Z',
    checkpoint: { current: index ? '历史进度' : '正在验证 <script>literal</script>', completed_steps: ['已定位'], next_steps: ['执行测试'], blockers: ['待服务确认'], verification: ['模拟通过'], artifacts: ['branch:demo'] },
  }));
  ui.calls.at(-1).reply({ task: { task: { task_id: 'task', title: '修复', goal: '完成交付', acceptance: '回归通过', status: 'RUNNING', current_attempt_id: 'attempt-0' } }, attempts: { attempts, remaining: 15 } }); await detail;
  const content = ui.$('execution-detail');
  for (const text of ['运行中', '完成交付', '回归通过', '正在验证 <script>literal</script>', '已定位', '执行测试', '待服务确认', '模拟通过', 'branch:demo', 'native-0', '剩余 15 次']) assert(content.textContent.includes(text), text);
  assert.equal(content.querySelector('ol').children.length, 20);
  assert.equal(ui.$('preview-raw').open, false); assert.match(ui.$('preview-content').textContent, /"checkpoint"/);
  assert.equal(content.querySelectorAll('input, textarea, button').length, 0, 'execution detail has no write controls');
  const before = ui.calls.length;
  await ui.fire('preview-dialog', 'cancel'); assert.equal(ui.calls.length, before);
  assert.equal(content.textContent, ''); assert.equal(ui.$('preview-content').textContent, '');
  const docOpening = ui.fire('nav-handoffs'); await tick(); ui.calls.at(-1).reply({ documents: [{ path: 'one.md' }] }); await docOpening;
  const doc = ui.$('browse-body').querySelector('button').click(); await tick(); ui.calls.at(-1).reply({ content: '# Markdown', sha256: 'abc' }); await doc;
  assert.equal(ui.$('preview-raw').open, true); assert.equal(content.hidden, true); assert.equal(ui.$('preview-content').textContent, '# Markdown');
  await ui.fire('logout');
});

const callEvent = {
  timestamp: '2026-10-15T00:59:42.300Z', command: 'start', namespace: 'device', project: 'demo',
  agent_id: activeDevice.id, success: true, retry: false, handler_ms: 15.25, lock_wait_ms: 0,
  operation_ms: 12, commit_ms: 2.5, returned_characters: 108, handoff_characters: 0,
  execution_group_id: 'group-one', event_id: 'event-one', protocol: 'v1', service_version: '0.7.0',
  purpose: 'task', route_result: 'candidates',
};
function callResults(items = [callEvent], next_cursor = null) {
  return {
    items, next_cursor, window_days: 1, sample_at: runtime.sample_at, window_start: '2026-10-14T01:00:00Z',
    coverage: { malformed_events: 0, unreadable_files: 0, dropped_events_this_process: 0 },
  };
}
function callRequest(ui, filters = {}) {
  const request = last(ui, '/admin/api/calls?');
  const params = new URLSearchParams(request.path.split('?')[1]);
  assert.deepEqual(Object.fromEntries(params), { days: '1', limit: '25', ...filters });
  assert.equal(request.options.method, 'GET');
  assert.equal(request.options.credentials, 'same-origin');
  assert.equal(request.options.headers['X-Harness-Admin-Request'], '1');
  return request;
}

const topicItem = { kind: 'project_topic', namespace: 'shared', parent: 'demo', id: 'retry', preview: true };
const historyEvent = {
  ...callEvent, timestamp: '2026-10-14T23:58:32Z', event_id: 'event&one', purpose_auto: true,
  detail: {
    route_outcome: 'ambiguous', topic_count: 7, session_action: 'continued', omitted: 2,
    items: [
      { kind: 'session', namespace: 'device', action: 'update', id: 's1', before_characters: 10, characters: 14, preview: true },
      { ...topicItem, action: 'candidate', characters: 8 },
      { kind: 'log', namespace: 'device', action: 'append', characters: 5, preview: true },
      { kind: 'project', namespace: 'shared', action: 'content', id: 'demo', characters: 0, preview: true },
      { kind: 'process', namespace: 'old-space', action: 'reference', id: 'steps', preview: false },
      { kind: 'workstream', namespace: 'device', action: 'summary' },
    ],
  },
};
async function openCalls(ui, items = [historyEvent], cursor = null) {
  const opening = ui.fire('nav-calls'); await tick();
  callRequest(ui).reply(callResults(items, cursor)); await opening;
}
function historyButton(ui, label) {
  const control = ui.$('calls-list').querySelectorAll('button').find((node) => node.textContent === label);
  assert(control, label);
  return control;
}

test('calls: retrieval filters and separate purpose, routing, response and change summaries', async () => {
  const ui = setup(); await login(ui);
  for (const id of ['runtime-purpose', 'calls-purpose']) {
    assert(ui.$(id).options.some((option) => option.value === 'retrieval' && option.textContent === '记忆检索'));
  }
  ui.$('runtime-purpose').value = 'retrieval';
  await ui.fire('runtime-filters', 'submit');
  last(ui, 'purpose=retrieval').reply({ ...runtime, purpose_metrics: { retrieval: { observed_calls: 1 } } }); await tick();
  assert.match(ui.$('runtime-content').textContent, /记忆检索/);
  await openCalls(ui, []);
  ui.$('calls-purpose').value = 'retrieval'; await ui.fire('calls-filters', 'submit');
  callRequest(ui, { purpose: 'retrieval' }).reply(callResults([{ ...historyEvent, purpose: 'retrieval' }]));
  await tick();
  const row = ui.$('calls-list').querySelector('details');
  const summary = row.querySelector('summary').textContent;
  assert.match(summary, /记忆检索（自动判定）.*续接会话.*并列.*候选摘要 1.*项目正文 1.*引用 1.*摘要 1.*写入 交接 1、日志 1.*省略 2/);
  assert.match(row.textContent, /专题总数7/);
  const [returns, writes] = row.querySelectorAll('ul');
  assert.match(returns.textContent, /候选摘要公共专题demo \/ retry8 字符.*正文公共项目demo0 字符/);
  assert.match(returns.textContent, /引用old-space流程steps字符数未知.*摘要设备工作流ID 未记录/);
  assert.match(writes.textContent, /交接 · 更新设备会话s110 字符 → 14 字符.*日志 · 追加.*新增 5 字符/);
  assert.equal(row.querySelectorAll('button').length, 5, 'only four previewable items and the group shortcut');
  row.open = true; await row.dispatch('toggle');
  assert(!ui.calls.some((request) => request.path.includes('preview')));
});

test('calls: activity is an exact server filter and shortcuts clear the previous selection', async () => {
  const ui = setup(); await login(ui);
  await openCalls(ui, [{ ...callEvent, route_result: 'none' }]);
  assert.match(ui.$('calls-list').textContent, /未选中专题，也无专题候选/);
  const menu = ui.$('calls-activity');
  assert.deepEqual(menu.options.map((option) => [option.value, option.textContent]), [
    ['', '全部'], ['memory_read', '返回知识正文'], ['candidates', '仅候选专题'],
    ['missing_project', '无项目入口'], ['no_topics', '暂无启用专题'],
    ['knowledge_write', '写入长期知识'], ['no_knowledge', '收尾未更新知识'],
  ]);
  await ui.fire('calls-more');
  for (const option of menu.options.slice(1)) {
    menu.value = option.value;
    await ui.fire('calls-filters', 'submit');
    callRequest(ui, { activity: option.value }).reply(callResults([])); await tick();
    assert(ui.$('calls-state').textContent.includes(option.textContent));
    assert.match(ui.$('calls-state').textContent, /仅含有读写明细/);
  }
  await ui.fire('calls-more');
  assert.match(ui.$('calls-more').textContent, /1/);
  await ui.fire('calls-filters', 'submit');
  const finish = { ...callEvent, command: 'finish', detail: { memory_updates: 0, omitted: 0, items: [] } };
  callRequest(ui, { activity: 'no_knowledge' }).reply(callResults([finish], 'next')); await tick();
  assert.match(ui.$('calls-list').textContent, /未更新长期知识.*专题 \/ 流程更新0 项/);
  menu.value = 'candidates';
  await ui.fire('calls-next');
  callRequest(ui, { activity: 'no_knowledge', cursor: 'next' }).reply(callResults([finish])); await tick();
  assert.match(ui.$('calls-state').textContent, /收尾未更新知识/);
  await historyButton(ui, '查看同组').click();
  callRequest(ui, { execution_group_id: 'group-one' }).reply(callResults()); await tick();
  assert.equal(menu.value, '');
  menu.value = 'knowledge_write';
  await ui.fire('calls-reset');
  callRequest(ui).reply(callResults()); await tick();
  assert.equal(menu.value, '');
  assert(ui.$('calls-extra').hidden);
  assert.doesNotMatch(ui.$('calls-state').textContent, /仅含有读写明细/);
});

test('calls: page-local groups count replayed reads, separate knowledge from indexes and keep cursors', async () => {
  const ui = setup(); await login(ui);
  const finish = {
    ...callEvent, command: 'finish', purpose_auto: false, handler_ms: 2,
    detail: { memory_updates: 1, omitted: 0, items: [
      { ...topicItem, action: 'create' },
      { action: 'index', kind: 'project', namespace: 'shared', id: 'demo' },
      { action: 'delete', kind: 'workstream', namespace: 'device', id: 'ws', before_characters: 25 },
    ] },
  };
  const replay = { ...historyEvent, retry: true, handler_ms: 3, detail: {
    ...historyEvent.detail, items: historyEvent.detail.items.map((item) => ({ ...item, preview: false })),
  } };
  const legacy = { ...callEvent, purpose: null, purpose_auto: false, handler_ms: null };
  const failed = { ...finish, success: false, handler_ms: 0 };
  const single = { ...callEvent, execution_group_id: null, command: 'list' };
  await openCalls(ui, [finish, single, replay, failed, single, legacy], 'page-two');
  const rows = ui.$('calls-list').querySelectorAll('details');
  assert.match(rows[0].textContent, /日常任务（显式指定）.*长期知识 · 新建.*索引 · 更新.*交接 · 删除.*25 字符 → 已删除.*专题 \/ 流程更新1 项/);
  assert.match(rows[2].textContent, /幂等重放.*正文 1.*未重复写入.*返回清单.*demo \/ retry/);
  assert.doesNotMatch(rows[2].textContent, /写入清单|续接会话|查看历史|查看候选摘要/);
  assert.doesNotMatch(rows[3].textContent, /写入清单|知识更新/);
  assert.match(rows[5].textContent, /未标注.*读写明细未知/);
  for (const index of [1, 5]) assert.doesNotMatch(rows[index].textContent, /显式指定|自动判定/);
  const count = ui.calls.length;
  await ui.fire('calls-groups');
  assert.equal(ui.$('calls-groups').attrs['aria-pressed'], 'true');
  assert.match(ui.$('calls-group-note').textContent, /本页.*跨页/);
  const [group, a, b] = ui.$('calls-list').children;
  assert.match(a.textContent, /未分组/); assert.match(b.textContent, /未分组/);
  assert.equal(group.querySelectorAll('details').length, 4);
  const summary = group.querySelector('summary').textContent;
  assert.match(summary, /^demo · finish、start.*本页 4 次请求.*处理合计 5 ms（仅 3 次）/);
  assert.match(summary, /正文 1.*写入 长期知识 1、索引 1、交接 1.*省略 2.*失败 1.*重放 1.*读写未知 1/);
  assert.doesNotMatch(summary, /group-one|日志 1/);
  await ui.fire('calls-requests'); await ui.fire('calls-groups');
  assert.equal(ui.calls.length, count);
  ui.$('calls-project').value = 'draft';
  await ui.fire('calls-next');
  callRequest(ui, { cursor: 'page-two' }).reply(callResults([finish])); await tick();
  assert.match(ui.$('calls-list').textContent, /本页 1 次请求/);
  assert.equal(ui.$('calls-project').value, 'draft');
  await ui.fire('calls-previous');
  callRequest(ui).reply(callResults([finish, replay], 'page-two')); await tick();
  await ui.$('calls-list').querySelector('button').click();
  callRequest(ui, { execution_group_id: 'group-one' }).reply(callResults([finish, replay])); await tick();
  assert.equal(ui.$('calls-requests').attrs['aria-pressed'], 'true');
  assert.equal(ui.$('calls-list').querySelectorAll('details').length, 2);
});

test('calls: only explicit history clicks send the UTC date and original index, previews remain plain text', async () => {
  const ui = setup(new Map(), new Map([['harness.console.tenant', 'team-a']]));
  await login(ui); await openCalls(ui); await ui.fire('calls-groups');
  const initial = ui.calls.length;
  const history = ui.$('call-history');
  async function show(label, index, data, status = 200) {
    const opening = historyButton(ui, label).click();
    const request = last(ui, '/admin/api/calls/preview?');
    assert.deepEqual(Object.fromEntries(new URLSearchParams(request.path.split('?')[1])),
      { date: '2026-10-14', event_id: 'event&one', index: String(index) });
    assert.equal(request.options.headers['X-Harness-Tenant'], 'team-a');
    assert.equal(request.options.method, 'GET');
    assert.equal(request.options.cache, 'no-store');
    assert.equal(request.options.credentials, 'same-origin');
    assert.equal(history.textContent, '');
    request.reply(data, status); await opening;
  }
  const raw = '<img src=x onerror=alert(1)>private';
  await show('查看候选摘要', 1, { content: raw });
  assert.match(ui.$('preview-path').textContent, /公共.*专题.*demo \/ retry/);
  assert.match(ui.$('preview-title').textContent, /标题与摘要/);
  assert.equal(history.textContent, raw);
  assert.equal(history.querySelector('img'), null);
  await ui.fire('preview-dialog', 'cancel');
  assert.equal(history.textContent, '');
  await show('查看历史变更', 0, { before: 'same\nold\nend', content: 'same\nnew\nend' });
  assert.deepEqual(history.querySelectorAll('pre').map((node) => node.textContent), ['old', 'new', 'same\nold\nend', 'same\nnew\nend']);
  await show('查看新增片段', 2, { before: 'hidden', content: 'delta' });
  assert.match(history.textContent, /新增片段delta/); assert.doesNotMatch(history.textContent, /hidden/);
  await show('查看历史正文', 3, { content: raw });
  assert.equal(history.textContent, raw);
  await ui.window.dispatch('pagehide');
  assert.equal(history.textContent, ''); assert(!ui.$('preview-dialog').open);
  await show('查看历史正文', 3, { error: 'private-error' }, 404);
  assert.match(ui.$('preview-state').textContent, /404/);
  assert.doesNotMatch(ui.$('preview-dialog').textContent, /private/);
  assert.equal(ui.calls.length, initial + 5, 'no current-document fallback');
  assert.doesNotMatch([...ui.session.values(), ...ui.preferences.values()].join(''), /private|event&one|retry|delta/);
});

test('calls: previews abort on replacement, view changes, page changes, expiry and tenant exit', async () => {
  const ui = setup(new Map(), new Map([['harness.console.tenant', 'team-a']]));
  await login(ui); await openCalls(ui, [historyEvent], 'two');
  const history = ui.$('call-history');
  const stale = historyButton(ui, '查看历史正文').click();
  const original = last(ui, '/calls/preview?');
  let finish;
  original.reply(() => new Promise((resolve) => { finish = resolve; })); await tick();
  const current = historyButton(ui, '查看候选摘要').click();
  assert(original.options.signal.aborted);
  last(ui, '/calls/preview?').reply({ content: 'current' }); await current;
  finish({ content: 'stale' }); await stale;
  assert.equal(history.textContent, 'current');
  await ui.fire('calls-groups');
  assert.equal(history.textContent, ''); assert(!ui.$('preview-dialog').open);
  const previous = historyButton(ui, '查看历史正文').click();
  const oldPage = last(ui, '/calls/preview?');
  await ui.fire('calls-next');
  assert(oldPage.options.signal.aborted);
  callRequest(ui, { cursor: 'two' }).reply(callResults([historyEvent])); await tick();
  oldPage.reply({}, 401); await previous;
  assert(!ui.$('workspace').hidden);
  const expired = historyButton(ui, '查看候选摘要').click();
  last(ui, '/calls/preview?').reply({}, 401); await expired;
  assert(ui.$('workspace').hidden && !ui.$('preview-dialog').open);
  assert.equal(ui.$('calls-list').textContent, '');
  ui.$('admin-password').value = fixturePassword;
  const returning = ui.fire('login-form', 'submit'); await tick();
  last(ui, '/login').reply({ authenticated: true }); await tick();
  last(ui, '/overview').reply(overview); await tick();
  callRequest(ui).reply(callResults([historyEvent])); await returning;
  assert(!ui.$('preview-dialog').open);
  const oldButton = historyButton(ui, '查看历史正文');
  const leaving = oldButton.click();
  const oldTenant = last(ui, '/calls/preview?');
  await ui.fire('logout'); assert(oldTenant.options.signal.aborted);
  ui.$('admin-tenant').value = 'team-b'; await ui.fire('admin-tenant', 'change');
  await login(ui); await openCalls(ui, []);
  oldTenant.reply({ content: 'tenant-a-content' }); await leaving;
  const count = ui.calls.length; await oldButton.click(); assert.equal(ui.calls.length, count);
  assert.equal(history.textContent, ''); assert(!ui.$('preview-dialog').open);
});

test('calls: on-demand tenant metadata, local time, replay, historic and admin identities, group shortcut', async () => {
  const ui = setup(new Map(), new Map([['harness.console.tenant', 'team-a']]));
  await login(ui, { token: true, catalog: { ...overview, agents: [activeDevice] } });
  await ui.fire('global-agents'); await ui.fire('nav-diagnosis');
  assert(!ui.calls.some((request) => request.path.includes('/calls')));
  const before = ui.calls.length;
  const opening = ui.fire('nav-calls'); await tick();
  const request = callRequest(ui);
  assert.equal(request.options.headers['X-Harness-Tenant'], 'team-a');
  assert.equal(request.options.headers.Authorization, undefined);
  assert.equal(ui.$('nav-calls').attrs['aria-current'], 'page');
  assert(!ui.$('calls-view').hidden && ui.$('runtime-view').hidden && ui.$('diagnosis-view').hidden);
  assert(ui.$('calls-extra').hidden);
  assert(ui.$('calls-agents').options.some((option) => option.value === activeDevice.id));
  const legacy = { command: 'put', timestamp: '2026-10-15T00:58:10Z', namespace: 'device', success: false, error_code: 'validation', validation_reason: 'body_budget' };
  const admin = { ...legacy, command: 'admin-document-put', timestamp: '2026-10-15T00:56:00Z', protocol: 'admin', agent_id: null, success: true, retry: true, error_code: null, validation_reason: null };
  const results = callResults([{ ...callEvent, content: 'private-body', scenario: 'private-input' }, legacy, admin]);
  results.coverage = { malformed_events: 2, unreadable_files: 1, dropped_events_this_process: 3 };
  request.reply(results); await opening;
  const list = ui.$('calls-list');
  const rows = list.querySelectorAll('details');
  assert.equal(rows.length, 3);
  const [first, second, third] = rows.map((row) => row.querySelector('summary').textContent);
  assert(first.includes(new Date(callEvent.timestamp).toLocaleString('zh-CN', { hour12: false })));
  assert.match(first, /start工作电脑demo设备成功15.25 ms/);
  assert.match(second, /put未知.*失败未观测/);
  assert.match(third, /admin-document-put管理后台.*幂等重放/);
  assert.match(rows[0].textContent, /锁等待0 ms操作12 ms提交2.5 ms返回字符108交接字符0.*仅候选摘要.*日常任务.*v1.*0.7.0.*event-one.*group-one/);
  assert.match(rows[1].textContent, /validation.*正文预算.*未观测.*未标注/);
  assert.match(ui.$('calls-state').textContent, /损坏事件 2.*不可读文件 1.*本进程丢弃事件 3/);
  assert.doesNotMatch(list.textContent, /private-body|private-input/);
  assert.equal(list.querySelectorAll('button').length, 1);
  rows[0].open = true; await rows[0].dispatch('toggle');
  assert.equal(ui.calls.length, before + 1);
  await rows[0].querySelector('button').click();
  callRequest(ui, { execution_group_id: 'group-one' }).reply(callResults()); await tick();
  assert(!ui.$('calls-extra').hidden);
  assert.equal(ui.$('calls-group').value, 'group-one');
  assert(![...ui.session.values(), ...ui.preferences.values()].join('').includes('group-one'));
});

test('calls: overview links use the visible snapshot even after a failed scope change', async () => {
  const ui = setup(); await login(ui);
  const filters = { days: '7', namespace: 'device', purpose: 'maintenance' };
  ui.$('runtime-days').value = filters.days;
  ui.$('runtime-namespace').value = filters.namespace;
  ui.$('runtime-purpose').value = filters.purpose;
  await ui.fire('runtime-filters', 'submit');
  last(ui, '/runtime?').reply({ ...runtime, window_days: 7 }); await tick();
  ui.$('runtime-days').value = '90'; await ui.fire('runtime-filters', 'submit');
  last(ui, '/runtime?').reply({}, 503); await tick();
  assert(!ui.calls.some((request) => request.path.includes('/calls')));
  for (const [label, outcome] of [['查看失败', 'failure'], ['查看调用', ''], ['查看重放', 'retry']]) {
    const link = ui.$('runtime-content').querySelectorAll('button').find((node) => node.textContent === label);
    const opening = link.click(); await tick();
    callRequest(ui, outcome ? { ...filters, outcome } : filters).reply(callResults());
    await opening;
    assert.equal(ui.$('calls-outcome').value, outcome);
    assert(!ui.$('calls-extra').hidden);
    assert.equal(ui.$('calls-namespace').value, filters.namespace);
    await ui.$('calls-list').querySelector('button').click();
    callRequest(ui, { days: '7', execution_group_id: 'group-one' }).reply(callResults()); await tick();
    ui.$('runtime-days').value = '7';
    const returning = ui.fire('nav-runtime'); await tick();
    last(ui, '/runtime?').reply({ ...runtime, window_days: 7 }); await returning;
  }
});

test('calls: exact filters, opaque cursor history, empty and failed retries, manual refresh and reset', async () => {
  const ui = setup(); await login(ui);
  const opening = ui.fire('nav-calls'); await tick();
  callRequest(ui).reply(callResults([])); await opening;
  assert.match(ui.$('calls-state').textContent, /暂无调用/);
  assert(!ui.$('calls-retry').hidden && ui.$('calls-next').disabled && ui.$('calls-previous').disabled);
  await ui.fire('calls-retry');
  callRequest(ui).reply(callResults()); await tick();
  const filters = { days: '90', namespace: 'shared', purpose: 'unlabelled', agent_id: 'old-agent', project: 'demo', command: 'put', outcome: 'success', execution_group_id: 'test-group' };
  const before = ui.calls.length;
  await ui.fire('calls-more');
  for (const [name, value] of Object.entries(filters)) {
    const id = 'calls-' + ({ agent_id: 'agent', execution_group_id: 'group' }[name] || name);
    ui.$(id).value = name === 'command' ? ' put ' : value;
    await ui.fire(id, 'change');
  }
  await ui.fire('calls-more');
  assert.match(ui.$('calls-more').textContent, /5/);
  assert.equal(ui.calls.length, before);
  await ui.fire('calls-filters', 'submit');
  const second = { ...filters, cursor: 'opaque+/=&1' };
  callRequest(ui, filters).reply(callResults([callEvent], second.cursor)); await tick();
  assert.match(ui.$('calls-page').textContent, /第 1 页.*本页 1 条/);
  assert(ui.$('calls-previous').disabled && !ui.$('calls-next').disabled);
  ui.$('calls-project').value = 'draft';
  await ui.fire('calls-next');
  assert(ui.$('calls-previous').disabled && ui.$('calls-next').disabled);
  callRequest(ui, second).reply({ error: 'private-failure' }, 503); await tick();
  assert.match(ui.$('calls-state').textContent, /503/);
  assert.doesNotMatch(ui.$('calls-state').textContent, /private-failure/);
  assert(!ui.$('calls-retry').hidden && !ui.$('calls-previous').disabled);
  await ui.fire('calls-retry');
  callRequest(ui, second).reply(callResults([callEvent], 'next-2')); await tick();
  await ui.fire('calls-next');
  callRequest(ui, { ...filters, cursor: 'next-2' }).reply(callResults()); await tick();
  assert.match(ui.$('calls-page').textContent, /第 3 页/);
  assert(ui.$('calls-next').disabled);
  await ui.fire('calls-previous');
  callRequest(ui, second).reply(callResults([callEvent], 'next-2')); await tick();
  await ui.fire('calls-previous');
  callRequest(ui, filters).reply(callResults([callEvent], second.cursor)); await tick();
  await ui.fire('calls-next');
  callRequest(ui, second).reply({}, 400); await tick();
  assert.match(ui.$('calls-state').textContent, /刷新/);
  const refresh = ui.fire('refresh'); await tick();
  callRequest(ui, { ...filters, project: 'draft' }).reply(callResults()); await refresh;
  assert(ui.$('calls-previous').disabled);
  await ui.fire('calls-reset');
  callRequest(ui).reply(callResults()); await tick();
  assert(ui.$('calls-extra').hidden && ui.$('calls-retry').hidden);
});

test('calls: late results cannot replace a query or survive navigation, logout or tenant change', async () => {
  const ui = setup(new Map(), new Map([['harness.console.tenant', 'team-a']]));
  await login(ui);
  const opening = ui.fire('nav-calls'); await tick();
  const old = callRequest(ui);
  let finish;
  old.reply(() => new Promise((resolve) => { finish = resolve; })); await tick();
  ui.$('calls-command').value = 'finish'; await ui.fire('calls-filters', 'submit');
  assert(old.options.signal.aborted);
  callRequest(ui, { command: 'finish' }).reply(callResults([{ ...callEvent, command: 'finish' }])); await tick();
  finish(callResults([], 'stale-cursor')); await opening;
  assert.match(ui.$('calls-list').textContent, /finish/);
  assert(ui.$('calls-next').disabled);
  await ui.fire('calls-filters', 'submit');
  const leaving = last(ui, '/calls?');
  await ui.fire('nav-diagnosis');
  assert(leaving.options.signal.aborted);
  leaving.reply({}, 401); await tick();
  assert.equal(ui.$('calls-list').textContent, '');
  assert(!ui.$('workspace').hidden);
  const again = ui.fire('nav-calls'); await tick();
  callRequest(ui).reply(callResults([callEvent], 'private-cursor')); await again;
  await ui.fire('calls-more'); ui.$('calls-project').value = 'private-project';
  await ui.fire('calls-next'); const previousTenant = last(ui, 'private-cursor');
  await ui.fire('logout');
  assert(previousTenant.options.signal.aborted);
  assert.equal(ui.$('calls-project').value, '');
  assert.equal(ui.$('calls-agents').textContent, '');
  assert.equal(ui.$('calls-state').textContent, '');
  assert.equal(ui.$('calls-page').textContent, '');
  assert(ui.$('calls-extra').hidden && ui.$('calls-previous').disabled && ui.$('calls-next').disabled);
  ui.$('admin-tenant').value = 'team-b'; await ui.fire('admin-tenant', 'change');
  await login(ui);
  const next = ui.fire('nav-calls'); await tick();
  const current = callRequest(ui);
  assert.equal(current.options.headers['X-Harness-Tenant'], 'team-b');
  current.reply(callResults([])); await next;
  previousTenant.reply(callResults()); await tick();
  assert.equal(ui.$('calls-list').textContent, '');
  assert.match(ui.$('calls-state').textContent, /暂无调用/);
});

test('calls: an expired session clears the page and same-tenant login starts at the newest results', async () => {
  const ui = setup(); await login(ui);
  const opening = ui.fire('nav-calls'); await tick();
  callRequest(ui).reply(callResults()); await opening;
  ui.$('calls-outcome').value = 'retry';
  await ui.fire('calls-filters', 'submit');
  callRequest(ui, { outcome: 'retry' }).reply(callResults([{ ...callEvent, retry: true }], 'old-page')); await tick();
  await ui.fire('calls-next');
  callRequest(ui, { outcome: 'retry', cursor: 'old-page' }).reply({}, 401); await tick();
  assert(ui.$('workspace').hidden && ui.$('admin-tenant').disabled);
  assert.equal(ui.$('calls-list').textContent, '');
  assert.equal(ui.$('calls-state').textContent, '');
  ui.$('admin-password').value = fixturePassword;
  const returning = ui.fire('login-form', 'submit'); await tick();
  last(ui, '/login').reply({ authenticated: true }); await tick();
  last(ui, '/overview').reply(overview); await tick();
  callRequest(ui, { outcome: 'retry' }).reply(callResults([])); await returning;
  assert(!ui.$('calls-view').hidden && !ui.$('workspace').hidden);
  assert(ui.$('calls-previous').disabled && ui.$('calls-next').disabled);
  assert.match(ui.$('calls-state').textContent, /暂无调用/);
});

test('console: runtime command summaries, actual samples and opt-in cached disk capacity', async () => {
  const ui = setup(); await login(ui);
  assert(!ui.calls.some((call) => call.path.includes('/storage')), 'runtime never requests a disk scan');
  assert.match(ui.$('routing-content').textContent, /暂无评测/);
  await ui.fire('runtime-filters', 'submit');
  ui.calls.at(-1).reply({ ...runtime, metrics: { observed_calls: 17, grouped_calls: 9, execution_groups: 3, command_metrics: {
    route: { observed_calls: 12, handler_ms_p50: 1.25, handler_ms_p90: 8, lock_wait_ms_p50: 0, lock_wait_ms_p90: null, operation_ms_p50: 2, operation_ms_p90: 3, commit_ms_p50: null, commit_ms_p90: null },
    finish: { observed_calls: 5, handler_ms_p90: 19 },
  }, protocols: { v1: 10, single_request: 7 }, service_versions: { '0.4.0': 17 } } }); await tick();
  assert.match(ui.$('runtime-content').textContent, /分组调用9.*执行组3/);
  const tables = ui.$('runtime-content').querySelectorAll('table');
  const commands = tables.find((table) => table.textContent.startsWith('各命令耗时'));
  assert(commands); assert.match(commands.textContent, /route12P50 1.25 ms \/ P90 8 ms/);
  assert.match(commands.textContent, /P50 0 ms \/ P90 未观测/); assert.match(commands.textContent, /finish5P50 未观测 \/ P90 19 ms/);
  assert.match(ui.$('runtime-content').textContent, /single_request7/); assert.match(ui.$('runtime-content').textContent, /0.4.017/);
  assert.match(ui.$('runtime-state').textContent, /缓存命中 是.*缓存年龄 4 秒/);
  const formattedSample = new Date(runtime.sample_at).toLocaleString('zh-CN', { hour12: false });
  assert(ui.$('runtime-state').textContent.includes(formattedSample));
  const costs = ui.$('runtime-content').textContent;
  const storage = ui.fire('read-storage'); await tick(); last(ui, '/admin/api/storage').reply({ storage: { disk_bytes: 1048576, revisions: 3 }, sample_at: '2026-10-15T01:03:00Z', cache_hit: true, cache_age_seconds: 12 }); await storage;
  assert.match(ui.$('storage-content').textContent, /1 MiB.*保留修订3/); assert.match(ui.$('storage-state').textContent, /缓存年龄 12 秒/);
  let refreshing = ui.fire('read-storage'); await tick(); last(ui, '/storage?fresh=true').reply({ error: 'unavailable' }, 503); await refreshing;
  assert.match(ui.$('storage-state').textContent, /503.*保留上次容量/); assert.match(ui.$('storage-content').textContent, /1 MiB/);
  assert.equal(ui.$('runtime-content').textContent, costs);
  await ui.fire('runtime-filters', 'submit'); last(ui, '/runtime?').reject(new Error('offline')); await tick();
  assert.equal(ui.$('runtime-content').textContent, costs); assert.match(ui.$('runtime-state').textContent, /保留上次快照/);
  ui.$('runtime-namespace').value = 'device'; await ui.fire('runtime-filters', 'submit');
  last(ui, 'namespace=device').reply({ error: 'failed scope' }, 503); await tick();
  assert.equal(ui.$('runtime-content').textContent, costs); assert.match(ui.$('runtime-state').textContent, /保留上次快照（全部空间 · 30 天）/);
  refreshing = ui.fire('read-storage'); await tick(); const stale = last(ui, '/storage?fresh=true');
  const switching = ui.fire('nav-handoffs'); await tick(); assert(stale.options.signal.aborted);
  ui.calls.at(-1).reply({ documents: [] }); await switching;
  stale.reply({ disk_bytes: 999, revisions: 999 }); await refreshing;
  assert.doesNotMatch(ui.$('storage-content').textContent, /999/);
  assert.equal(ui.$('read-storage').disabled, false);
  await ui.fire('logout'); assert.equal(ui.$('storage-content').textContent, '');
});

test('console: routing evaluation uses embedded reports or scoped GET; stale replies cannot cross scopes', async () => {
  const ui = setup(); await login(ui);
  const report = { evaluated_at: '2026-10-15T02:00:00Z', suite_version: 'routing-v2', engine_version: '0.4.0', namespace: 'device', read_namespaces: ['device', 'shared'], suite_fingerprint: 'suite-hash', snapshot_fingerprint: 'fingerprint', scope: { namespace: 'device' }, summary: { positive_correct: 7, positive_evaluated: 8, positive_accuracy: 0.875, missed: 1, negative_evaluated: 2, false_selections: 0, unavailable: 3, total: 13 } };
  ui.$('runtime-namespace').value = 'device'; await ui.fire('runtime-filters', 'submit');
  const before = ui.calls.length; ui.calls.at(-1).reply({ ...runtime, routing_evaluation: { latest: report } }); await tick();
  assert.equal(ui.calls.length, before, 'embedded report avoids a second HTTP request');
  assert.match(ui.$('routing-content').textContent, /routing-v2.*0.4.0.*device.*shared.*suite-hash.*fingerprint/);
  assert.match(ui.$('routing-content').textContent, /7 \/ 8.*87.5%.*误选0.*不可用3.*总数13/);
  const withoutEmbedded = { ...runtime }; delete withoutEmbedded.routing_evaluation;
  await ui.fire('runtime-filters', 'submit'); ui.calls.at(-1).reply(withoutEmbedded); await tick();
  const old = last(ui, '/routing-evaluation?namespace=device');
  ui.$('runtime-namespace').value = ''; await ui.fire('runtime-filters', 'submit'); assert(old.options.signal.aborted);
  ui.calls.at(-1).reply(withoutEmbedded); await tick(); last(ui, '/routing-evaluation').reply({ latest: null }); await tick();
  old.reply({ latest: report }); await tick(); assert.equal(ui.$('routing-content').textContent, '暂无评测');
  await ui.fire('runtime-filters', 'submit'); ui.calls.at(-1).reply(withoutEmbedded); await tick();
  last(ui, '/routing-evaluation').reply({ error: 'offline' }, 503); await tick();
  assert.match(ui.$('routing-state').textContent, /503.*保留上次结果/); assert.match(ui.$('runtime-content').textContent, /观测调用0/);
  assert(ui.calls.filter((call) => call.path !== '/admin/api/login').every((call) => (call.options.method || 'GET') === 'GET'));
  await ui.fire('logout');
});

test('console: browser reload restores tenant-scoped filters and probes the HttpOnly session', async () => {
  const session = new Map(); const first = setup(session); await login(first);
  const opening = first.fire('nav-handoffs'); await tick(); first.calls.at(-1).reply({ documents: [] }); await opening;
  first.$('browse-namespace').value = 'device'; first.$('browse-kind').value = 'session';
  first.$('browse-query').value = '需恢复'; first.$('browse-project').value = 'demo'; first.$('browse-status').value = 'ACTIVE';
  await first.fire('browse-filters', 'submit'); first.calls.at(-1).reply({ documents: [{ path: 'one' }], total: 40, remaining: 39 }); await tick();
  await first.fire('browse-next'); first.calls.at(-1).reply({ documents: [{ path: 'two' }], total: 40, remaining: 19 }); await tick();
  await first.window.dispatch('beforeunload');
  assert.equal(session.size, 1); assert(![...session.values()].join('').includes('test-admin-token'));
  const reloaded = setup(session);
  assert.equal(reloaded.calls.length, 1, 'reloading verifies the server session');
  assert.equal(reloaded.calls[0].path, '/admin/api/session');
  assert.equal(reloaded.$('workspace').hidden, true); assert.equal(reloaded.$('admin-token').value, '');
  await login(reloaded);
  const restored = reloaded.fire('nav-handoffs'); await tick();
  const params = new URLSearchParams(reloaded.calls.at(-1).path.split('?')[1]);
  for (const [key, value] of Object.entries({ namespace: 'device', kind: 'session', q: '需恢复', project: 'demo', status: 'ACTIVE', offset: '20' })) assert.equal(params.get(key), value, key);
  assert.equal(reloaded.$('browse-namespace').value, 'device');
  reloaded.calls.at(-1).reply({ documents: [] }); await restored;
  await reloaded.fire('logout'); assert.equal(session.size, 0, 'explicit logout clears session filters');
  await first.fire('logout');
  // A storage-restricted browser keeps the in-memory behavior and can still authenticate.
  const restricted = setup(); restricted.window.sessionStorage = { getItem() { throw new Error('disabled'); }, setItem() { throw new Error('disabled'); }, removeItem() { throw new Error('disabled'); } };
  await login(restricted);
  const memoryOnly = restricted.fire('nav-executions'); await tick(); restricted.calls.at(-1).reply({ tasks: [] }); await memoryOnly;
  const switchBack = restricted.fire('nav-handoffs'); await tick(); restricted.calls.at(-1).reply({ documents: [] }); await switchBack;
  await restricted.fire('logout');
});

test('console: corrupt and unreadable evaluation reports are distinct from absent reports', async () => {
  const ui = setup(); await login(ui);
  for (const [reason, label] of [['report_corrupt', '报告文件损坏'], ['report_unreadable', '报告文件不可读']]) {
    await ui.fire('runtime-filters', 'submit'); const count = ui.calls.length;
    ui.calls.at(-1).reply({ ...runtime, routing_evaluation: { status: 'unavailable', reason } }); await tick();
    assert.equal(ui.calls.length, count, 'an unavailable embedded report does not trigger another request');
    assert.match(ui.$('routing-content').textContent, /评测结果不可读取/);
    assert(ui.$('routing-content').textContent.includes(label)); assert.doesNotMatch(ui.$('routing-content').textContent, /暂无评测/);
    assert.match(ui.$('runtime-content').textContent, /观测调用0/);
  }
  await ui.fire('runtime-filters', 'submit'); ui.calls.at(-1).reply({ ...runtime, routing_evaluation: null }); await tick();
  assert.equal(ui.$('routing-content').textContent, '暂无评测'); await ui.fire('logout');
});

test('console: knowledge editor validates exact drafts and retains conflicts for manual merge',async()=>{
  const ui=setup();await login(ui);await openEditable(ui);
  assert.equal(ui.$('document-dialog').open,true);assert.equal(ui.$('document-save').disabled,true);
  ui.$('document-content').value='# Draft';await ui.fire('document-content','input');
  const validating=ui.fire('document-preview');await tick();
  const preview=last(ui,'/document/preview');
  assert.equal(preview.options.headers['Idempotency-Key'],undefined,'preview is a readonly POST');
  assert.equal(JSON.parse(preview.options.body).expected_sha256,'old-sha');
  preview.reply({validated:true,written:false,changes:[{namespace:'shared',path:editableDocument.path,before:'# Before',after:'# Draft',budget:editableDocument.budget}]});await validating;
  assert.equal(ui.$('document-save').disabled,false);assert.match(ui.$('document-diff').textContent,/# Draft/);
  const saving=ui.fire('document-save');await tick();const write=last(ui,'/admin/api/document');
  write.reply({error:{message:'changed'}},409);await saving;
  assert.equal(ui.$('document-content').value,'# Draft');assert.equal(ui.$('document-dialog').open,true);
  assert.equal(ui.$('document-conflict').hidden,false);assert.equal(ui.$('document-save').disabled,true);
  const loading=ui.fire('document-read-latest');await tick();
  last(ui,'/document?').reply({...editableDocument,sha256:'new-sha',content:'# Latest'});await loading;
  assert.equal(ui.$('document-content').value,'# Draft');
  await ui.fire('document-use-latest');
  assert.equal(ui.$('document-content').value,'# Draft');assert.equal(ui.$('document-save').disabled,true);
  const again=ui.fire('document-preview');await tick();
  const merged=last(ui,'/document/preview');assert.equal(JSON.parse(merged.options.body).expected_sha256,'new-sha');
  merged.reply({validated:true,written:false,changes:[]});await again;
  assert.equal(ui.$('document-save').disabled,false);
  ui.$('document-content').value='# Modified after preview';await ui.fire('document-content','input');
  assert.equal(ui.$('document-save').disabled,true);
});

test('console: unknown document writes preserve draft and exact idempotent retry',async()=>{
  const ui=setup();await login(ui);await openEditable(ui);
  ui.$('document-content').value='# Draft';await ui.fire('document-content','input');
  const validating=ui.fire('document-preview');await tick();
  last(ui,'/document/preview').reply({validated:true,written:false,changes:[]});await validating;
  const saving=ui.fire('document-save');await tick();const first=last(ui,'/admin/api/document');
  first.reject(new Error('network'));await saving;
  assert.equal(ui.$('document-content').value,'# Draft');assert.equal(ui.$('document-dialog').open,true);
  assert.equal(ui.$('document-content').disabled,true);assert.equal(ui.$('pending-banner').hidden,false);
  const retrying=ui.fire('retry-mutation');await tick();const retry=last(ui,'/admin/api/document');
  assert.equal(retry.options.body,first.options.body);assert.equal(retry.options.headers['Idempotency-Key'],first.options.headers['Idempotency-Key']);
  retry.reply({});await tick();last(ui,'/overview').reply(overview);await tick();
  last(ui,'/documents?').reply({documents:[],total:0,remaining:0});await retrying;
  assert.equal(ui.$('document-dialog').open,false);assert.equal(ui.$('pending-banner').hidden,true);
});

test('console: diagnosis and template checks are explicit readonly POSTs and reject stale results',async()=>{
  const ui=setup();await login(ui);await ui.fire('nav-diagnosis');
  [...ui.$('diagnosis-spaces').options].forEach((o)=>{o.selected=o.value==='shared';});
  ui.$('diagnosis-project').value='demo';ui.$('diagnosis-scenario').value='客户端规则';
  const checking=ui.fire('diagnosis-form','submit');await tick();const first=last(ui,'/admin/api/route');
  assert.equal(first.options.headers['Idempotency-Key'],undefined);
  await ui.fire('diagnosis-form','input');first.reply({topic_count:999,explanation:{candidates:[]}});await checking;
  assert.doesNotMatch(ui.$('diagnosis-state').textContent,/999/);
  const source={...editableDocument,kind:'template',path:'memory/templates/release.md',content:'# Release',verified_at:null};
  const opening=ui.fire('nav-documents');await tick();last(ui,'kind=knowledge').reply({documents:[{...source,title:'Release'}],total:1,remaining:0});await opening;
  const reading=ui.$('knowledge-body').querySelector('button').click();await tick();last(ui,'/document?').reply(source);await reading;
  const actions=ui.$('preview-actions').querySelectorAll('button');assert.equal(actions.length,2,'template has edit and check, no archive');
  await actions[1].click();ui.$('template-document').value='# Release';
  const verifying=ui.fire('template-check');await tick();const template=last(ui,'/admin/api/check-template');
  assert.equal(template.options.headers['Idempotency-Key'],undefined);
  template.reply({passed:true,missing:[],structural_only:true});await verifying;
  assert.match(ui.$('template-state').textContent,/结构检查通过/);
  await ui.fire('template-document','input');assert.equal(ui.$('template-result').textContent,'');
});

test('console: purpose filters preserve totals and clearly partition labelled costs',async()=>{
  const ui=setup();await login(ui);
  ui.$('runtime-purpose').value='maintenance';
  const pending=ui.fire('runtime-filters','submit');await tick();
  last(ui,'purpose=maintenance').reply({...runtime,purpose_scope:'未标注不推断',purpose_metrics:{maintenance:{observed_calls:3,failures:1,handler_ms_total:42,handler_ms_p50:12,returned_characters:null}}});
  await pending;await tick();assert.match(ui.$('runtime-content').textContent,/按调用用途观察/);assert.match(ui.$('runtime-content').textContent,/维护/);assert.match(ui.$('runtime-state').textContent,/maintenance/);
});

test('console: password-manager login and remember choice never enter browser storage', async () => {
  const ui = setup();
  assert.equal(ui.$('admin-username').attrs.autocomplete, 'username');
  assert.equal(ui.$('admin-password').attrs.autocomplete, 'current-password');
  assert.equal(ui.$('admin-token').disabled, true);
  await login(ui, { remember: true });
  assert.equal(ui.$('active-tenant').textContent, '单租户');
  assert.equal(ui.$('active-tenant').hidden, false);
  const exchange = ui.calls.find((call) => call.path === '/admin/api/login');
  assert.deepEqual(JSON.parse(exchange.options.body), { username: 'administrator', password: fixturePassword, remember: true });
  assert.equal(exchange.options.headers.Authorization, undefined);
  assert.equal(ui.$('admin-password').value, '');
  assert.equal(ui.$('admin-token').value, '');
  await ui.window.dispatch('beforeunload');
  for (const store of [ui.preferences, ui.session]) {
    assert(![...store.values()].join('').includes(fixturePassword));
    assert(![...store.values()].join('').includes('test-admin-token'));
  }
  assert.deepEqual([...ui.preferences.keys()], ['harness.console.tenant']);
  await ui.fire('logout');
  assert.equal(ui.$('active-tenant').hidden, true);
});

test('console: advanced token is exchanged once and every selected tenant request is scoped', async () => {
  const prefs = new Map([['harness.console.tenant', 'team-a']]);
  const ui = setup(new Map(), prefs);
  await login(ui, { token: true });
  assert.equal(ui.$('active-tenant').textContent, '租户 team-a');
  assert.equal(ui.$('active-tenant').title, '租户 team-a');
  await ui.fire('global-agents');
  assert.equal(ui.$('active-tenant').textContent, '租户 team-a');
  for (const call of ui.calls) {
    assert.equal(call.options.headers['X-Harness-Tenant'], 'team-a');
    assert.equal(call.options.headers.Authorization, call.path === '/admin/api/login' ? 'Bearer test-admin-token' : undefined);
  }
  const body = JSON.parse(ui.calls.find((call) => call.path === '/admin/api/login').options.body);
  assert.deepEqual(body, { remember: false });
  assert.equal(ui.$('admin-token').value, '');
  await ui.fire('logout');
  assert.equal(ui.calls.at(-1).options.headers['X-Harness-Tenant'], 'team-a');
  assert.equal(ui.$('admin-tenant').value, 'team-a');
  assert.equal(prefs.get('harness.console.tenant'), 'team-a');
});

test('console: reload automatically resumes a verified cookie without a login exchange', async () => {
  const prefs = new Map([['harness.console.tenant', 'team-b']]);
  const ui = setup(new Map(), prefs, { manualResume: true });
  const probe = last(ui, '/admin/api/session');
  assert.equal(probe.options.credentials, 'same-origin');
  assert.equal(probe.options.headers['X-Harness-Tenant'], 'team-b');
  assert.equal(ui.$('login-submit').disabled, true);
  probe.reply({ authenticated: true }); await tick();
  last(ui, '/overview').reply(overview); await tick();
  last(ui, '/runtime?').reply(runtime); await tick();
  assert.equal(ui.$('workspace').hidden, false);
  assert.equal(ui.$('active-tenant').textContent, '租户 team-b');
  assert(!ui.calls.some((call) => call.path === '/admin/api/login'));
  await ui.fire('logout');
});

test('console: a stale session response cannot authenticate another selected tenant', async () => {
  const ui = setup(new Map(), new Map([['harness.console.tenant', 'team-a']]), { manualResume: true });
  const first = last(ui, '/session');
  // The selector is disabled during the initial check in real browsers.
  ui.$('admin-tenant').value = 'team-b'; await ui.fire('admin-tenant', 'change');
  const second = last(ui, '/session');
  assert(first.options.signal.aborted);
  assert.equal(second.options.headers['X-Harness-Tenant'], 'team-b');
  second.reply({}, 401); await tick();
  first.reply({ authenticated: true }); await tick();
  assert.equal(ui.$('workspace').hidden, true);
  assert(!ui.calls.some((call) => call.path.endsWith('/overview')));
  assert.equal(ui.preferences.get('harness.console.tenant'), 'team-b');
});

test('console: a blank tenant 404 is a neutral hint and a selected missing tenant is actionable', async () => {
  const first = setup(new Map(), new Map(), { manualResume: true });
  last(first, '/session').reply({}, 404); await tick();
  assert.equal(first.$('login-error').textContent, '');
  assert.match(first.$('login-state').textContent, /多租户服务请先填写租户 ID，独立服务可留空/);
  assert.equal(first.$('login-submit').disabled, false);
  const selected = setup(new Map(), new Map([['harness.console.tenant', 'missing']]), { manualResume: true });
  last(selected, '/session').reply({}, 404); await tick();
  assert.match(selected.$('login-error').textContent, /未找到该租户.*核对租户 ID 与服务地址/);
  assert.equal(selected.$('login-state').textContent, '');
});

test('console: a failed server logout stays unconfirmed until a successful retry', async () => {
  const ui = setup(new Map(), new Map(), { manualLogout: true }); await login(ui);
  let leaving = ui.fire('logout'); await tick();
  last(ui, '/logout').reject(new Error('offline')); await leaving;
  assert.equal(ui.$('workspace').hidden, false);
  assert.match(ui.$('notice').textContent, /退出尚未确认/);
  leaving = ui.fire('logout'); await tick();
  last(ui, '/logout').reply({ authenticated: false }); await leaving;
  assert.equal(ui.$('workspace').hidden, true);
  assert.equal(ui.$('login-view').hidden, false);
});

test('console: expiry preserves an unknown document write and reauthentication retries its exact key', async () => {
  const ui = setup(); await login(ui); await openEditable(ui);
  ui.$('document-content').value = '# Retained'; await ui.fire('document-content', 'input');
  let pending = ui.fire('document-preview'); await tick();
  last(ui, '/document/preview').reply({ validated: true, written: false, changes: [] }); await pending;
  pending = ui.fire('document-save'); await tick();
  const first = last(ui, '/admin/api/document');
  first.reject(new Error('response lost')); await pending;
  pending = ui.fire('retry-mutation'); await tick();
  last(ui, '/admin/api/document').reply({}, 401); await pending;
  assert.equal(ui.$('workspace').hidden, true);
  assert.equal(ui.$('document-dialog').open, false);
  assert.equal(ui.$('document-content').value, '# Retained');
  assert.equal(ui.$('pending-banner').hidden, false);
  assert.equal(ui.$('admin-tenant').disabled, true, 'retained writes cannot move to another tenant');
  await login(ui, { reauth: true });
  assert.equal(ui.$('document-dialog').open, true);
  assert.equal(ui.$('document-content').value, '# Retained');
  pending = ui.fire('retry-mutation'); await tick();
  const retried = last(ui, '/admin/api/document');
  assert.equal(retried.options.body, first.options.body);
  assert.equal(retried.options.headers['Idempotency-Key'], first.options.headers['Idempotency-Key']);
  retried.reply({}); await tick();
  last(ui, '/overview').reply(overview); await tick();
  last(ui, '/documents?').reply({ documents: [], remaining: 0, total: 0 }); await pending;
  assert.equal(ui.$('document-dialog').open, false);
  assert.equal(ui.$('pending-banner').hidden, true);
  await ui.fire('logout');
});
