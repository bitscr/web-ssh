'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const app = fs.readFileSync('assets/js/app.js', 'utf8');
// 执行启动之前的真实工作台代码。请求由测试按指定顺序完成，不依赖网络或定时等待。
const source = app.slice(app.indexOf("'use strict';"), app.indexOf('// ---------- 启动 ----------'));
const fingerprint = 'SHA256:' + 'A'.repeat(43);
const a = { fingerprint, host: 'a.test', user: 'dev' };
const b = { fingerprint, host: 'b.test', user: 'dev' };

function workbench(desktop = true) {
  const requests = [], errors = [], timers = new Set(), released = [];
  const nodes = {};
  function node(id) {
    const n = Object.assign(new EventTarget(), {
      id, dataset: {}, style: {}, isConnected: true, querySelectorAll: () => [],
      appendChild(child) { nodes[child.id] = child; },
      remove() { this.isConnected = false; delete nodes[this.id]; },
      focus() {}, select() {}
    });
    if (id) nodes[id] = n;
    return n;
  }
  const document = Object.assign(new EventTarget(), {
    getElementById: id => nodes[id], body: node('body'),
    createElement() {
      const n = node();
      Object.defineProperty(n, 'firstChild', { get() {
        return Object.assign(node(), { id: n.innerHTML.match(/id="([^"]+)"/)[1], innerHTML: n.innerHTML });
      } });
      return n;
    }
  });
  node('app');
  if (desktop) node('ftp-embed');
  node('wb-resbar').style.display = 'none';
  for (const id of ['ftp-body', 'ftp-dropzone', 'ftp-path', 'ftp-fileinput']) node(id);
  const sb = {
    AbortController, setTimeout, clearTimeout,
    document, window: Object.assign(new EventTarget(), { innerWidth: desktop ? 1200 : 600 }),
    localStorage: { getItem: () => null }, Blob, confirm: () => true,
    setInterval(fn) { timers.add(fn); return fn; }, clearInterval(fn) { timers.delete(fn); },
    fetch(url, opts) {
      if (url.endsWith('/close')) { released.push(JSON.parse(opts.body).token); return Promise.resolve(); }
      return new Promise(resolve => requests.push({ url, opts, async reply(data, ok = true, status = ok ? 200 : 502) {
        if (url === '/api/sftp/connect' && ok) data = { fingerprint, ...data };
        resolve({ ok, status, text: async () => JSON.stringify(data) });
        await new Promise(done => setImmediate(done));
      } }));
    }
  };
  vm.runInNewContext(source, sb);
  sb.showFtpErr = msg => errors.push(msg);
  sb.state.tabs = [a, b].map(spec => ({ id: spec.host, spec, fingerprint, sess: { token: 'ssh', fingerprint } }));
  const activate = spec => sb.activateTab(spec.host);
  return { sb, nodes, node, requests, errors, timers, activate, released };
}

test('桌面和移动端的 SFTP 标题按文本显示用户名及主机名，不改写连接参数', () => {
  for (const desktop of [true, false]) {
    const { sb, nodes, requests } = workbench(desktop);
    const spec = { fingerprint, user: `dev<&"'`, host: 'server<1>' };
    sb.state.tabs[0].spec = spec;
    sb.state.activeTabId = a.host;
    sb.openFileManager(spec, desktop);
    const html = nodes[desktop ? 'ftp-embed' : 'ftp-screen'].innerHTML;
    assert.ok(html.includes('dev&lt;&amp;&quot;&#39;@server&lt;1&gt;'));
    assert.deepEqual(JSON.parse(requests[0].opts.body), spec);
  }
});

test('文件属性和资源条不会把远端字段作为 HTML 插入', () => {
  const { sb } = workbench();
  const value = '"<标记>&';
  const html = sb.ftpItemHtml({ path: '/name', name: 'name', isDir: value, size: value }, { selected: {} });
  assert.ok(!html.includes(value));
  assert.ok(!sb.resBarHtml({ cpuCount: value }).includes(value));
});

test('A → B → A：只接受最后一次连接，即使旧连接同名且更晚返回', async () => {
  const { sb, activate, requests, errors } = workbench();
  activate(a); activate(b); activate(a);
  await requests[2].reply({ token: 'new-a' });
  await requests[3].reply({ path: '/current', entries: [] });
  await requests[0].reply({ token: 'old-a' });
  await requests[1].reply({ error: '旧连接失败' }, false);
  assert.equal(sb.state.ftp.token, 'new-a');
  assert.equal(sb.state.ftp.cwd, '/current');
  assert.equal(requests.length, 4, '过期连接不能再请求目录');
  assert.deepEqual(errors, []);
});

test('切换后旧列表、编辑、文件操作和错误均不能刷新新面板', async () => {
  const { sb, activate, requests, errors, nodes } = workbench();
  const editors = [];
  sb.openFtpEditor = path => editors.push(path);
  activate(a);
  await requests[0].reply({ token: 'A' });
  sb.ftpEdit('/a.txt', 5);
  sb.ftpDelete('/a.txt');
  sb.ftpList('/old');
  activate(b);
  await requests[5].reply({ token: 'B' });
  await requests[6].reply({ path: '/b', entries: [] });
  nodes['ftp-path'].value = '/正在输入';
  await requests[1].reply({ path: '/a', entries: [] });
  await requests[2].reply({ content: 'old' });
  await requests[3].reply({ ok: true });
  await requests[4].reply({ error: '旧目录失败' }, false);
  assert.equal(nodes['ftp-path'].value, '/正在输入');
  assert.equal(requests.length, 7, '旧操作不能用 B 的 token 重新列目录');
  assert.deepEqual(editors, []);
  assert.deepEqual(errors, []);
});

test('退出时尚未完成的连接不能重建会话', async () => {
  const { sb, activate, requests } = workbench();
  activate(a);
  sb.closeFtp();
  await requests[0].reply({ token: 'late' });
  assert.equal(sb.state.ftp, null);
  assert.equal(requests.length, 1);
});

test('同一主机换账号或端口：选择和剪贴板重置，后续请求只发送新会话的 token', async () => {
  for (const change of [{ user: 'ops' }, { port: 2222 }]) {
    const { sb, activate, requests } = workbench();
    sb.state.tabs[1].spec = { ...a, ...change };
    activate(a);
    await requests[0].reply({ token: 'A' });
    sb.state.ftp.selected['/old'] = true;
    sb.runFtpAct('cut');
    activate(b);
    await requests[2].reply({ token: 'B/2' });
    await requests[1].reply({ path: '/previous', entries: [] });
    assert.equal(sb.state.ftp.clip, null);
    assert.equal(sb.selectedFtpPaths().length, 0);
    sb.ftpDelete('/new');
    assert.equal(requests[4].url, '/api/sftp/delete?token=B%2F2');
    assert.deepEqual(JSON.parse(requests[4].opts.body), { path: '/new' });
  }
});

test('移动端关闭文件弹窗可保留同机监控，切换服务器必须停用旧会话和迟到的监控结果', async () => {
  const { sb, activate, requests, timers, nodes } = workbench(false);
  activate(a);
  sb.openFileManager(a, false);
  await requests[0].reply({ token: 'A' });
  sb.closeFtp(true);
  sb.toggleMonitor();
  assert.match(requests[2].url, /monitor\?token=A/);
  activate(b);
  assert.equal(sb.state.ftp, null);
  assert.equal(timers.size, 0);
  await requests[2].reply({ cpuCount: 16 });
  assert.doesNotMatch(nodes['wb-resbar'].innerHTML, /16 核/);
  assert.equal(requests.length, 3);
});

test('同一目标只连一次：连接中不发目录请求，失败后可重试，旧目录结果不回退当前路径', async () => {
  const { sb, activate, requests, errors } = workbench();
  activate(a);
  sb.openFileManager({ ...a, port: 22 }, true);
  sb.ftpList('/not-ready');
  assert.equal(requests.length, 1);
  await requests[0].reply({ error: '暂时离线' }, false);
  assert.deepEqual(errors, ['暂时离线']);
  activate(a);
  await requests[1].reply({ token: 'A' });
  sb.ftpList('/next');
  await requests[3].reply({ path: '/next', entries: [] });
  await requests[2].reply({ path: '/', entries: [] });
  activate(a);
  assert.equal(requests.length, 4);
  assert.equal(sb.state.ftp.cwd, '/next');
});

test('旧编辑器的保存按钮、延迟刷新和重命名失焦事件不能操作新服务器', async () => {
  const { sb, node, nodes, activate, requests } = workbench();
  activate(a);
  await requests[0].reply({ token: 'A/1' });
  let renameInput, afterSave;
  sb.document.querySelector = () => ({ querySelector: () => ({ replaceWith(input) { renameInput = input; } }) });
  sb.document.createElement = () => Object.assign(node(), { setAttribute() {}, setSelectionRange() {} });
  sb.ftpRename('/file');
  renameInput.value = 'changed';
  for (const name of ['content', 'save', 'cancel', 'dirty', 'gutter', 'lines', 'size']) node('ftp-edit-' + name);
  sb.setTimeout = fn => { afterSave = fn; };
  sb.openFtpEditor('/file', 'old', 3);
  const save = nodes['ftp-edit-save'].onclick;
  save();
  assert.equal(requests[2].url, '/api/sftp/edit?token=A%2F1');
  await requests[2].reply({ ok: true });
  activate(b);
  await requests[3].reply({ token: 'B' });
  assert.equal(nodes['ftp-edit-screen'], undefined);
  save();
  afterSave();
  renameInput.dispatchEvent(new Event('blur'));
  assert.equal(requests.length, 5);
});

test('A 的上传完成不会用 B 的会话刷新 A 的目录', async () => {
  const { sb, node, activate, requests } = workbench();
  let xhr;
  sb.XMLHttpRequest = class extends EventTarget {
    constructor() { super(); xhr = this; this.upload = new EventTarget(); }
    open() {}
    send(data) { this.data = data; }
  };
  sb.FormData = class { append(key, value) { this[key] = value; } };
  sb.document.createElement = () => Object.assign(node(), { querySelector: () => node() });
  node('ftp-uploads');
  sb.setTimeout = () => {};
  activate(a);
  await requests[0].reply({ token: 'A' });
  await requests[1].reply({ path: '/incoming', entries: [] });
  sb.ftpUploadFiles([{ name: 'file' }]);
  assert.equal(xhr.data.token, 'A');
  assert.equal(xhr.data.dir, '/incoming');
  activate(b);
  await requests[2].reply({ token: 'B' });
  xhr.status = 200;
  xhr.responseText = '{"ok":true}';
  xhr.dispatchEvent(new Event('load'));
  assert.equal(requests.length, 4);
});

test('资源条隐藏时切换目标，再打开不能短暂显示旧数据；连接完成后自动恢复轮询', async () => {
  const { sb, activate, requests, nodes, timers } = workbench();
  activate(a);
  sb.toggleMonitor();
  await requests[0].reply({ token: 'A' });
  assert.match(requests[2].url, /monitor\?token=A/);
  await requests[2].reply({ cpuCount: 16 });
  assert.match(nodes['wb-resbar'].innerHTML, /16 核/);
  sb.toggleMonitor();
  activate(b);
  await requests[3].reply({ token: 'B' });
  sb.toggleMonitor();
  assert.doesNotMatch(nodes['wb-resbar'].innerHTML, /16 核/);
  assert.match(requests[5].url, /monitor\?token=B/);
  assert.equal(timers.size, 1);
});

test('未完成终端验证时，桌面、移动端和监控均不得提前拨号', () => {
  for (const desktop of [false, true]) {
    const { sb, activate, requests } = workbench(desktop);
    const tab = sb.state.tabs[0];
    tab.sess = null;
    tab.fingerprint = undefined;
    activate(a);
    sb.openFileManager(tab.spec, false);
    sb.toggleMonitor();
    assert.equal(requests.length, 0);
    assert.equal(sb.state.ftp, null);
  }
});

test('SFTP 缺失或冲突的指纹不得替换终端的指纹，异常和迟到的会话主动释放', async () => {
  for (const bad of [undefined, 'SHA256:short', 'SHA256:' + 'E'.repeat(43)]) {
    const { sb, activate, requests, errors, released } = workbench();
    activate(a);
    assert.equal(JSON.parse(requests[0].opts.body).fingerprint, fingerprint);
    await requests[0].reply({ token: 'wrong', fingerprint: bad });
    assert.equal(sb.state.tabs[0].spec.fingerprint, fingerprint);
    assert.equal(sb.ftpReady(), false);
    assert.match(errors[0], /指纹/);
    assert.deepEqual(released, ['wrong']);
    activate(a); activate(b);
    await requests[1].reply({ token: 'late', fingerprint: bad });
    assert.deepEqual(released, ['wrong', 'late']);
    assert.equal(sb.state.tabs[1].spec.fingerprint, fingerprint);
    assert.equal(requests.length, 3);
  }
});

test('首次启动：终端确认指纹后才发送凭据并启动同指纹 SFTP', async () => {
  const { sb, requests, activate } = workbench();
  const storage = new Map();
  sb.localStorage = { getItem: k => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, v) };
  const tab = sb.state.tabs[0];
  tab.sess = null;
  tab.spec = { host: a.host, user: a.user, authType: 'key', privateKey: 'temporary-input' };
  tab.fingerprint = undefined;
  let attached = false;
  sb.openTerminalSocket = t => { assert.equal(t.fingerprint, fingerprint); attached = true; };
  sb.confirm = msg => { assert.ok(msg.includes(fingerprint)); return true; };
  activate(a);
  const ready = sb.createSession(tab);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, '/api/session');
  assert.doesNotMatch(requests[0].opts.body, /temporary-input/);
  await requests[0].reply({ fingerprint }, false, 428);
  assert.equal(requests.length, 2);
  assert.equal(requests[1].url, '/api/session');
  assert.equal(JSON.parse(requests[1].opts.body).fingerprint, fingerprint);
  assert.equal(JSON.parse(requests[1].opts.body).privateKey, 'temporary-input');
  assert.equal(attached, false);
  await requests[1].reply({ fingerprint, token: 'authenticated' });
  await ready;
  assert.equal(attached, true);
  assert.equal(requests.length, 3);
  assert.equal(requests[2].url, '/api/sftp/connect');
  assert.equal(JSON.parse(requests[2].opts.body).fingerprint, fingerprint);
  assert.doesNotMatch(JSON.stringify([...storage]), /temporary-input/);
});

test('SFTP 解压仅面向单选的受支持压缩文件，复合后缀不区分大小写', () => {
  const { sb } = workbench();
  const ftp = sb.state.ftp = { selected: {}, entries: [] };
  function menu(name, attrs = {}) {
    const entry = { path: '/data/' + name, name, ...attrs };
    ftp.entries = [entry];
    return sb.ftpContextFileItems(entry.path).find(item => item.act === 'extract');
  }
  for (const ext of ['zip', 'TAR', 'Tar.Gz', 'tgz', 'tar.bz2', 'tbz', 'TBZ2', 'gz', 'bz2']) {
    const name = '版本.1.' + ext;
    assert.equal(menu(name).path, '/data/' + name);
    assert.equal(sb.ftpExtractName(ftp.entries[0]), '版本.1');
  }
  assert.equal(menu('a.zip.txt'), undefined);
  assert.equal(menu('a.zip', { isDir: true }), undefined);
  assert.equal(menu('a.zip', { mode: 'Lrwxrwxrwx' }), undefined);
  ftp.selected = { '/data/a.zip': true, '/data/b.zip': true };
  assert.equal(menu('a.zip'), undefined);
});

test('SFTP 解压校验名称、阻止重复提交，失败可改名重试，成功刷新原目录', async () => {
  const { sb, activate, requests, node, nodes, errors } = workbench();
  const entry = { path: '/srv/资料 & 1.TAR.GZ', name: '资料 & 1.TAR.GZ' };
  const parts = {};
  sb.document.createElement = () => Object.assign(node(), {
    querySelector(key) { return parts[key] ||= node(); }
  });
  sb.setTimeout = () => {};
  node('ftp-uploads');
  activate(a);
  await requests[0].reply({ token: 'sftp+a&b' });
  await requests[1].reply({ path: '/srv', entries: [entry] });
  sb.runFtpAct('extract', entry.path);
  assert.equal(parts.input.value, '资料 & 1');
  const submit = () => nodes['ftp-extract'].onsubmit(new Event('submit'));
  parts.input.value = '../bad';
  submit();
  assert.equal(requests.length, 2);
  assert.match(errors.pop(), /名称/);
  parts.input.value = '解压目录';
  submit(); submit();
  assert.equal(requests.length, 3);
  const url = new URL(requests[2].url, 'http://localhost');
  assert.equal(url.pathname, '/api/sftp/extract');
  assert.equal(url.searchParams.get('token'), 'sftp+a&b');
  assert.equal(requests[2].opts.method, 'POST');
  assert.deepEqual(JSON.parse(requests[2].opts.body), { path: entry.path, name: '解压目录' });
  await requests[2].reply({ error: '已存在' }, false);
  assert.equal(errors.pop(), '已存在');
  assert.equal(parts['.ftp-create-row'].style.display, '');
  parts.input.value = '副本';
  submit();
  await requests[3].reply({ ok: true, files: 2, path: '/srv/副本' });
  assert.match(parts['[role="status"]'].textContent, /副本.*2 个文件/);
  assert.equal(new URL(requests[4].url, 'http://localhost').searchParams.get('path'), '/srv');
});

test('SFTP 解压完成不打断目录跳转，也不跨会话刷新', async () => {
  for (const switchHost of [false, true]) {
    const { sb, activate, requests, node, nodes } = workbench();
    const entry = { path: '/src.zip', name: 'src.zip' };
    sb.document.createElement = () => Object.assign(node(), { querySelector: () => node() });
    sb.setTimeout = () => {};
    node('ftp-uploads');
    activate(a);
    await requests[0].reply({ token: 'sftp+a&b' });
    await requests[1].reply({ path: '/', entries: [entry] });
    sb.runFtpAct('extract', entry.path);
    nodes['ftp-extract'].onsubmit(new Event('submit'));
    if (switchHost) activate(b); else sb.ftpList('/next');
    await requests[2].reply({ ok: true, path: '/src', files: 1 });
    assert.equal(requests.length, 4);
  }
});
