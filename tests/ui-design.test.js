// 首页设计回归:直接运行真实模板和绑定代码,不引入浏览器依赖。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const APP = fs.readFileSync('assets/js/app.js', 'utf8');
const CSS = fs.readFileSync('assets/css/app.css', 'utf8');

function homeSandbox(conns) {
  const sandbox = { state: { conns }, app: { dataset: { version: 'v1.2.3 (2027-01-01T00:00:00Z)' } } };
  vm.createContext(sandbox);
  const toolStart = APP.indexOf('function esc(s) {');
  const toolEnd = APP.indexOf('function uid()', toolStart);
  const iconStart = APP.indexOf('function uiIcon(name) {');
  const iconEnd = APP.indexOf('// ---------- 渲染 ----------', iconStart);
  const homeStart = APP.indexOf('function renderHome() {');
  const homeEnd = APP.indexOf('function bindHomeForm() {', homeStart);
  vm.runInContext(APP.slice(toolStart, toolEnd) + APP.slice(iconStart, iconEnd) + APP.slice(homeStart, homeEnd), sandbox);
  return sandbox;
}

const CONNS = [
  { id: 'c1', name: 'Production Tokyo', host: 'prod.example.com', user: 'deploy', port: 22, authType: 'key', command: 'pwd' },
  { id: 'c2', name: '开发环境', host: 'dev.example.com', user: 'root', port: 2222, authType: 'password', command: '' },
];

test('[首页] 保留原背景图,不引入在线字体或图片依赖', () => {
  assert.match(CSS, /url\("\/assets\/img\/background\.jpg\?v=1"\)/);
  assert.doesNotMatch(CSS, /@import|url\(\s*["']?https?:\/\/|fonts\.googleapis/);
});

test('[应用版本] 显示安装包标签，悬停可看构建时间，本地构建保留 dev 标识', () => {
  const s = homeSandbox([]);
  const label = s.brandLabel();
  assert.match(label, /class="app-version"[^>]*>v1\.2\.3<\/small>/);
  assert.ok(label.includes('title="当前版本：' + s.app.dataset.version + '"'));
  s.app.dataset.version = '0.1.0 (dev)';
  assert.match(s.brandLabel(), />0\.1\.0 \(dev\)<\/small>/);
});

test('[首页] 背景与空状态插图均可由网关本地加载', () => {
  const empty = homeSandbox([]).connListHtml();
  assert.match(empty, /<img src="\/assets\/img\/[^"?]+\?v=\d+"[^>]* alt=""/);
  for (const [, file] of (CSS + empty).matchAll(/"\/(assets\/img\/[^"?]+)\?v=\d+"/g)) {
    assert.ok(fs.existsSync(file), '缺少页面资源：' + file);
  }
});

test('[首页] 连接按名称、主机、用户名搜索,忽略大小写和两端空格', () => {
  const s = homeSandbox(CONNS);
  for (const query of [' TOKYO ', 'PROD.EXAMPLE', 'Deploy']) {
    const html = s.connListHtml(query);
    assert.match(html, /data-id="c1"/);
    assert.doesNotMatch(html, /data-id="c2"/);
  }
  assert.match(s.connListHtml('root'), /data-id="c2"/);
  assert.equal((s.connListHtml('').match(/class="conn-card"/g) || []).length, 2);
  assert.deepEqual(s.state.conns, CONNS, '搜索不能修改连接数据');
});

test('[首页] 无连接与无搜索结果有明确的不同空状态', () => {
  assert.match(homeSandbox([]).connListHtml(), /下一台服务器/);
  assert.match(homeSandbox(CONNS).connListHtml('does-not-exist'), /没有匹配的连接/);
});

test('[首页] 卡片显示认证方式和目标,提供键盘入口及命名操作按钮', () => {
  const html = homeSandbox(CONNS).connListHtml();
  assert.match(html, /密钥认证/);
  assert.match(html, /密码认证/);
  assert.match(html, /deploy@prod.example.com:22/);
  assert.match(html, /root@dev.example.com:2222/);
  assert.match(html, /tabindex="0"/);
  for (const label of ['生成快捷链接', '编辑连接', '删除连接']) assert.ok(html.includes('aria-label="' + label + '"'));
  assert.doesNotMatch(html, /已在线|运行中/, '不能将保存的连接假装为实时在线状态');
});

test('[首页] 搜索和卡片继续转义外部连接名称和地址', () => {
  const s = homeSandbox([{ id: '" onclick="bad', name: '<script>alert(1)</script>', host: '<host>', user: 'root', port: 22 }]);
  const html = s.connListHtml();
  assert.doesNotMatch(html, /<script>|<host>|data-id="" onclick=/);
  assert.match(html, /&lt;script&gt;/);
  assert.match(html, /&lt;host&gt;/);
});

test('[首页] 快速连接保留现有全部字段和认证切换入口', () => {
  const html = homeSandbox([]).homeFormHtml();
  for (const id of ['home-err', 'h-name', 'h-host', 'h-user', 'h-port', 'h-auth', 'h-pass', 'h-keywrap', 'h-keyfile', 'h-key', 'h-passphrase', 'h-cmd', 'h-savepass', 'h-connect']) {
    assert.equal((html.match(new RegExp('id="' + id + '"', 'g')) || []).length, 1, id + ' 缺失或重复');
  }
  for (const id of ['h-name', 'h-host', 'h-user', 'h-port', 'h-auth', 'h-pass', 'h-key', 'h-passphrase', 'h-cmd']) assert.ok(html.includes('for="' + id + '"'));
  assert.match(html, /<details class="connection-options">/);
});

test('[首页] 两个协议入口切换快速连接并聚焦对应地址，导航入口保留当前协议', () => {
  const s = homeSandbox([]);
  const noop = () => {};
  const clicks = {};
  let focus;
  const nodes = {
    'quick-connect': { scrollIntoView: noop },
    'h-protocol-ttyd': { checked: false, click() { this.checked = true; } },
    'h-protocol-ssh': { click() { nodes['h-protocol-ttyd'].checked = false; } },
    'h-host': { focus() { focus = 'h-host'; } },
    'h-ttyd-url': { focus() { focus = 'h-ttyd-url'; } }
  };
  Object.assign(s, {
    loadConns: () => [], closeAllTabs: noop, closeFtp: noop, openAIManager: noop,
    importLocalData: noop, exportLocalData: noop, bindConnList: noop, bindHomeForm: noop, enhancePasswordFields: noop,
    el: id => nodes[id] || { addEventListener(event, fn) { if (event === 'click') clicks[id] = fn; } }
  });
  s.renderHome();
  for (const [id, address] of [['btn-ttyd', 'h-ttyd-url'], ['nav-quick', 'h-ttyd-url'], ['btn-ssh', 'h-host']]) {
    focus = null;
    clicks[id]();
    assert.equal(focus, address);
  }
});

test('[连接方式] 快速连接和编辑器并排显示 SSH 与 ttyd，并按当前协议切换字段', () => {
  const s = homeSandbox([]);
  for (const prefix of ['h', 'f']) {
    const web = prefix === 'f';
    const html = web ? s.protocolField(prefix, true) : s.homeFormHtml();
    assert.match(html, /role="radiogroup" aria-label="连接方式"/);
    assert.match(html, /<span>SSH<\/span>/);
    assert.match(html, /<span>ttyd · Web 终端<\/span>/);
    assert.match(html, new RegExp('id="' + prefix + '-protocol-' + (web ? 'ttyd' : 'ssh') + '"[^>]* checked>'));
    let change;
    const nodes = {
      [prefix + '-protocol']: { addEventListener(type, listener) { assert.equal(type, 'change'); change = listener; } },
      [prefix + '-protocol-ttyd']: { checked: web },
      [prefix + '-ttyd-fields']: {}, [prefix + '-ssh-fields']: {},
      [web ? 'editor-err' : 'home-err']: { style: {} }, 'h-security': {}, 'h-connect-label': {}
    };
    s.el = id => nodes[id];
    s.bindProtocol(prefix);
    for (const active of [web, !web, web]) {
      if (active !== nodes[prefix + '-protocol-ttyd'].checked) {
        nodes[prefix + '-protocol-ttyd'].checked = active;
        change();
      }
      assert.equal(nodes[prefix + '-ttyd-fields'].hidden, !active);
      assert.equal(nodes[prefix + '-ssh-fields'].hidden, active);
      if (prefix === 'h') {
        assert.equal(nodes['h-connect-label'].textContent, active ? '连接 ttyd' : '连接 SSH');
        assert.match(nodes['h-security'].textContent, active ? /核对目标网址/ : /勾选.*保存/);
      }
    }
  }
});

test('[首页] 连接卡片 Enter 和空格打开连接,卡片按钮不触发重复连接', () => {
  const calls = [];
  const handlers = {};
  const card = { dataset: { id: 'c1' }, addEventListener: (event, fn) => { handlers[event] = fn; }, querySelectorAll: () => [] };
  const sandbox = { app: { querySelectorAll: () => [card] }, openConnNewTab: id => calls.push(id) };
  vm.createContext(sandbox);
  const start = APP.indexOf('function bindConnList() {');
  const end = APP.indexOf('// 新标签页打开已保存连接', start);
  vm.runInContext(APP.slice(start, end), sandbox);
  sandbox.bindConnList();
  let prevented = 0;
  for (const key of ['Enter', ' ']) handlers.keydown({ key, target: card, preventDefault: () => prevented++ });
  handlers.keydown({ key: 'Escape', target: card, preventDefault() {} });
  handlers.keydown({ key: 'Enter', target: {}, preventDefault() {} });
  handlers.click({ target: { closest: () => true } });
  assert.deepEqual(calls, ['c1', 'c1']);
  assert.equal(prevented, 2);
});

test('[布局] 保留工作台主区域 flex 不变量和响应式断点', () => {
  assert.match(CSS, /\.main \{[^}]*min-height: 0;[^}]*display: flex;/);
  assert.match(CSS, /@media \(max-width: 760px\)/);
  assert.match(CSS, /@media \(max-width: 1000px\)/);
  assert.match(CSS, /prefers-reduced-motion: reduce/);
});
