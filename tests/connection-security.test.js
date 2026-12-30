'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const app = fs.readFileSync('assets/js/app.js', 'utf8');
const boot = app.indexOf('// ---------- 启动 ----------');
const source = app.slice(app.indexOf("'use strict';"), boot);
const startup = app.slice(boot, app.lastIndexOf('})();'));
const storeKey = 'webssh.conns.v1';
const fingerprint = 'SHA256:' + 'A'.repeat(43);
const changed = 'SHA256:' + 'E'.repeat(43);
const base = { id: 'test', name: 'node', host: 'node.test', port: 22, user: 'dev', authType: 'key', savePass: false };
const material = { privateKey: 'sample-pem', passphrase: 'sample-phrase', keyName: 'sample-preview' };
const tick = () => new Promise(resolve => setImmediate(resolve));

// Execute the app's actual storage initialization and connection logic. Two
// sandboxes can operate against one localStorage, just like independent tabs.
function page(store = new Map()) {
  const requests = [], opened = [], windows = [], alerts = [], prompts = [], writes = [];
  const nodes = { app: {} };
  const sb = {
    AbortController, setTimeout, clearTimeout,
    localStorage: {
      getItem(k) { return store.get(k) ?? null; },
      setItem(k, v) { writes.push([k, String(v)]); store.set(k, String(v)); },
      removeItem(k) { store.delete(k); }
    },
    window: Object.assign(new EventTarget(), { open: url => { windows.push(url); return {}; }, history: { replaceState() {} } }),
    document: Object.assign(new EventTarget(), { getElementById: id => nodes[id] }),
    location: { origin: 'https://gateway.test', pathname: '/', search: '', hash: '' },
    URL, URLSearchParams, atob, btoa, alert: m => alerts.push(m), confirm: m => { prompts.push(m); return true; },
    fetch: async (url, opts) => {
      const body = JSON.parse(opts.body);
      requests.push({ url, body });
      const result = sb.reply(url, body);
      return { ok: result.status === 200, status: result.status, text: async () => JSON.stringify(result.data) };
    },
    reply: (_, body) => body.fingerprint ?
      { status: 200, data: { token: 'connected', fingerprint } } : { status: 428, data: { fingerprint } }
  };
  vm.createContext(sb);
  vm.runInContext(source, sb);
  sb.openTerminal = (spec, conn, session) => opened.push({ spec, conn, session });
  sb.renderHome = () => {};
  return { sb, nodes, store, writes, requests, opened, windows, alerts, prompts,
    startHash(obj) { sb.location.hash = '#conn=' + encodeURIComponent(JSON.stringify(obj)); vm.runInContext(startup, sb); }
  };
}

function seed(...records) { return new Map([[storeKey, JSON.stringify(records)]]); }

function editFields(nodes, savePass) {
  for (const [id, value] of Object.entries({ name: base.name, host: base.host, port: '22', user: 'other',
    auth: base.authType, pass: '', key: material.privateKey, passphrase: material.passphrase, cmd: '' })) nodes['f-' + id] = { value };
  nodes['editor-err'] = { style: {} };
  nodes['f-protocol-ttyd'] = { checked: false };
  nodes['f-savepass'] = { checked: savePass };
  nodes['editor-screen'] = { remove() {} };
}

test('快速连接切到 ttyd 后只提交网页目标和 Basic 认证，不发送隐藏的 SSH 凭据或初始命令', async () => {
  const { sb, nodes, requests, opened, store } = page();
  const host = 'https://terminal.example.com/console';
  Object.assign(nodes, {
    'home-err': { style: {} }, 'h-protocol-ttyd': { checked: true }, 'h-name': { value: '' },
    'h-ttyd-url': { value: host + '/' }, 'h-ttyd-user': { value: 'web' },
    'h-ttyd-pass': { value: 'sample-basic' }, 'h-ttyd-save': { checked: false },
    'h-pass': { value: 'sample-ssh' }, 'h-key': { value: 'sample-key' }, 'h-cmd': { value: 'sample-command' }
  });
  sb.reply = () => ({ status: 200, data: { transport: 'ttyd', host, user: 'web', token: 'test-session' } });
  sb.quickConnect();
  await tick();
  assert.deepEqual(requests, [{ url: '/api/session', body: { authType: 'ttyd', host, user: 'web', password: 'sample-basic' } }]);
  assert.equal(opened[0].conn.authType, 'ttyd');
  assert.doesNotMatch(JSON.stringify([...store]), /sample-/);
});

test('历史误存的私钥、口令、摘要和旧密码在启动时清理，不能再从备份恢复', () => {
  const store = seed({ ...base, ...material, password: 'sample-obsolete' });
  store.set('webssh.pass.test', 'sample-obsolete');
  const { sb } = page(store);
  assert.equal(sb.LS_KEY, storeKey);
  assert.doesNotMatch(JSON.stringify([...store]), /sample-|privateKey|passphrase|keyName/);
  assert.equal(sb.getSessionKey(base.id), null);
  let backup;
  sb.downloadTextFile = (_, data) => { backup = data; };
  sb.exportLocalData();
  assert.doesNotMatch(backup, /sample-|privateKey|passphrase|keyName/);
});

test('取消保存后只在本页取回密钥；改用户名沿用已验证主机，旧窗口不得恢复凭据', () => {
  const store = seed({ ...base, ...material, fingerprint, savePass: true });
  const current = page(store), stale = page(store);
  editFields(current.nodes, false);
  current.sb.submitEditor(current.sb.state.conns[0]);
  assert.equal(current.nodes['editor-err'].style.display, 'none');
  assert.doesNotMatch(JSON.stringify([...store]), /sample-|privateKey|passphrase|keyName/);
  current.sb.openConnNewTab(base.id);
  assert.deepEqual(current.windows, []);
  assert.equal(current.opened[0].spec.user, 'other');
  assert.equal(current.opened[0].spec.fingerprint, fingerprint);
  assert.equal(current.opened[0].spec.privateKey, material.privateKey);
  assert.equal(current.opened[0].spec.passphrase, material.passphrase);
  assert.equal(page(store).sb.getSessionKey(base.id), null);
  const another = page(store);
  const oldWindow = page(seed({ ...base, ...material, savePass: true }));
  oldWindow.store.set(storeKey, store.get(storeKey));
  assert.throws(() => oldWindow.sb.persistConns(), /其他窗口/);
  assert.doesNotMatch(oldWindow.store.get(storeKey), /sample-/);
  assert.equal(another.sb.state.conns[0].savePass, false);
  editFields(stale.nodes, true);
  stale.sb.submitEditor(stale.sb.state.conns[0]);
  assert.match(stale.nodes['editor-err'].textContent, /其他窗口/);
  stale.sb.saveConnection({ ...base, id: 'other', host: 'other.test' }, { ...material, host: 'other.test' });
  assert.equal(JSON.parse(store.get(storeKey)).length, 2);
  assert.doesNotMatch(JSON.stringify([...store]), /sample-|privateKey|passphrase|keyName/);
});

test('导入未保存的私钥不会短暂写入任何存储键；已保存连接只在 URL 传 id', () => {
  const p = page();
  const records = [{ ...base, ...material }, { ...base, ...material, host: 'two.test', id: 'two', savePass: true }];
  const parsed = p.sb.parseImportPayload(JSON.stringify({ app: 'web-ssh', conns: records }));
  p.sb.applyImportedConns([parsed.conns[0]]);
  p.sb.persistConns();
  assert.doesNotMatch(JSON.stringify(p.writes), /sample-|privateKey|passphrase|keyName/);
  p.sb.applyImportedConns([parsed.conns[1]]);
  p.sb.persistConns();
  p.sb.openConnNewTab('two');
  const payload = JSON.parse(decodeURIComponent(p.windows[0].split('#conn=')[1]));
  assert.deepEqual(payload, { connId: 'two' });
  const next = page(p.store);
  next.startHash(payload);
  assert.equal(next.opened[0].spec.privateKey, material.privateKey);
  assert.equal(next.opened[0].spec.passphrase, material.passphrase);
});

test('首次连接只有确认后才提交凭据，拒绝、错误格式和首次探测期间关闭均不登录', async () => {
  const p = page();
  p.sb.confirm = msg => { assert.ok(msg.includes(fingerprint)); return false; };
  await assert.rejects(p.sb.requestSession({ ...base, ...material }, () => true), /取消/);
  assert.equal(p.requests.length, 1);
  assert.doesNotMatch(JSON.stringify(p.requests), /sample-|privateKey|passphrase/);
  assert.equal(p.store.size, 0);
  p.sb.reply = () => ({ status: 428, data: { fingerprint: fingerprint.slice(0, -1) } });
  await assert.rejects(p.sb.requestSession({ ...base, ...material }, () => true), /格式/);
  assert.equal(p.requests.length, 2);
  assert.equal(await p.sb.requestSession({ ...base }, () => false), null);
  assert.equal(p.store.size, 0);
});

test('同一 host:port 不因账号、端口默认值、大小写、末尾点或快捷链接而丢失指纹', async () => {
  const p = page(seed({ ...base, fingerprint }));
  const spec = { host: 'NODE.Test.', user: 'other', authType: 'password', password: '' };
  await p.sb.requestSession(spec, () => true);
  assert.equal(p.requests.length, 1);
  assert.equal(p.requests[0].body.fingerprint, fingerprint);
  assert.equal(p.prompts.length, 0);
  assert.equal(p.sb.knownFingerprint({ ...spec, port: 2222 }), '');
  p.sb.location.search = '?' + new URLSearchParams({ host: base.host, user: 'other', pass: '', fp: changed });
  p.sb.connectFromUrl();
  await assert.rejects(p.sb.requestSession(p.opened[0].spec, () => true), /冲突/);
  for (const invalid of [' ', 'SHA256:short', fingerprint + '=', fingerprint + '\n', fingerprint.slice(0, -1) + 'B', null, changed]) {
    await assert.rejects(p.sb.requestSession({ ...spec, fingerprint: invalid }, () => true), /指纹/);
  }
  assert.equal(p.requests.length, 1);
  const conflicts = page(seed({ ...base, fingerprint }, { ...base, id: 'other', fingerprint: changed }));
  await assert.rejects(conflicts.sb.requestSession(spec, () => true), /冲突/);
  assert.equal(conflicts.requests.length, 0);
});

test('本机连接的 hash 不能替换指纹、初始命令或主机', () => {
  const p = page(seed({ ...base, fingerprint, ...material, savePass: true, command: 'local' }));
  p.startHash({ connId: base.id, fingerprint: changed, command: 'untrusted' });
  assert.equal(p.opened.length, 0);
  assert.match(p.alerts[0], /指纹冲突/);
  p.startHash({ connId: base.id, fingerprint, command: 'untrusted', host: 'wrong.test' });
  assert.equal(p.opened[0].spec.command, 'local');
  assert.equal(p.opened[0].spec.host, base.host);
  assert.equal(p.opened[0].spec.fingerprint, fingerprint);
});

test('迟到或冲突的终端响应必须释放会话，不能改变旧指纹', async () => {
  const p = page(seed({ ...base, fingerprint }));
  p.sb.reply = () => ({ status: 200, data: { fingerprint: changed, token: 'late' } });
  const spec = { ...base, fingerprint };
  await assert.rejects(p.sb.requestSession(spec, () => true), /指纹冲突/);
  await tick();
  assert.equal(p.requests[1].url, '/api/session/close');
  assert.equal(spec.fingerprint, fingerprint);
  assert.equal(p.sb.knownFingerprint(base), fingerprint);
});
