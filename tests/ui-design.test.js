// 首页设计回归:直接运行真实模板和绑定代码,不引入浏览器依赖。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const APP = fs.readFileSync('assets/js/app.js', 'utf8');
const CSS = fs.readFileSync('assets/css/app.css', 'utf8');

function homeSandbox(conns) {
  const sandbox = { state: { conns } };
  vm.createContext(sandbox);
  const toolStart = APP.indexOf('function esc(s) {');
  const toolEnd = APP.indexOf('function uid()', toolStart);
  const iconStart = APP.indexOf('function uiIcon(name) {');
  const iconEnd = APP.indexOf('// ---------- 渲染 ----------', iconStart);
  const homeStart = APP.indexOf('function connListHtml(query) {');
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
