// 工作台新增逻辑的回归测试。
// 全部按现有 tests/ 的做法:从 app.js 里按标记切片真实源码,在 vm sandbox 里跑。
// 不做本地镜像实现——镜像只能测镜像自己,测不到线上代码。
'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const APP = fs.readFileSync(path.join(__dirname, '..', 'assets', 'js', 'app.js'), 'utf8');

// 切出 [start, end) 之间的源码片段,两端标记必须在文件里真实存在。
function slice(startMark, endMark) {
  const a = APP.indexOf(startMark);
  const b = APP.indexOf(endMark, a);
  assert.ok(a >= 0, '找不到起始标记: ' + startMark);
  assert.ok(b > a, '找不到结束标记: ' + endMark);
  return APP.slice(a, b);
}

function run(src, extra) {
  const sandbox = Object.assign({ console }, extra || {});
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox);
  return sandbox;
}

const fingerprint = 'SHA256:' + 'A'.repeat(43);
const trustCode = slice('function hostIdentity(', 'function saveConnection(');
const storageCode = 'var connRevision;\n' + slice('function storedConn(', 'function el(id)');
function memoryStorage() {
  const saved = new Map();
  return {
    getItem: k => saved.get(k) ?? null,
    setItem: (k, v) => saved.set(k, String(v)),
    removeItem: k => saved.delete(k)
  };
}
function verifiedFtp(spec) {
  const tab = { spec: { ...spec, fingerprint }, fingerprint };
  return { activeTab: () => tab, terminalVerified: () => true, matchFingerprint: assert.equal,
    resolveFingerprint: s => s.fingerprint, releaseSession() {} };
}

const PURES = '// ---------- 供测试切片的纯函数 ----------';
const PURE_END = '// ---------- 启动 ----------';

// ---------- applyIndent:编辑器 Tab / Shift+Tab ----------

test('app.js 导出了 applyIndent', () => {
  const sb = run(slice(PURES, PURE_END));
  assert.strictEqual(typeof sb.applyIndent, 'function');
});

test('Tab 无选中:插入两个空格,光标推到空格后', () => {
  const sb = run(slice(PURES, PURE_END));
  const r = sb.applyIndent('ab', 1, 1, false);
  assert.strictEqual(r.value, 'a  b');
  assert.strictEqual(r.start, 3);
  assert.strictEqual(r.end, 3);
});

test('Shift+Tab 无选中:内容不变', () => {
  const sb = run(slice(PURES, PURE_END));
  const r = sb.applyIndent('ab', 1, 1, true);
  assert.strictEqual(r.value, 'ab');
});

test('Tab 有选中:只缩进选区覆盖的行,行尾未跨行则不动下一行', () => {
  const sb = run(slice(PURES, PURE_END));
  // 选区 [0,3) = "  a",止于行尾(换行前),bb 行未被覆盖 → 不缩进
  const r = sb.applyIndent('  a\nbb', 0, 3, false);
  assert.strictEqual(r.value, '    a\nbb');
  // 选区跟着内容长度走
  assert.strictEqual(r.end, 5);
  // 选区跨过换行符才把第二行算进去
  const r2 = sb.applyIndent('  a\nbb', 0, 4, false);
  assert.strictEqual(r2.value, '    a\n  bb');
  assert.strictEqual(r2.end, 8);
});

test('Shift+Tab 有选中:每行最多去两格,无缩进的行不动', () => {
  const sb = run(slice(PURES, PURE_END));
  const r = sb.applyIndent('    a\nbb\n  c', 0, 11, true);
  assert.strictEqual(r.value, '  a\nbb\nc');
});

test('反缩进:选区末端按长度差回移', () => {
  const sb = run(slice(PURES, PURE_END));
  const r = sb.applyIndent('    a\nbb', 0, 8, true);
  assert.strictEqual(r.value, '  a\nbb');
  assert.strictEqual(r.end, 6);
});

test('缩进不破坏行中间:只在行首插入,不碰行内空格', () => {
  const sb = run(slice(PURES, PURE_END));
  const r = sb.applyIndent('let x =  1', 0, 10, false);
  assert.strictEqual(r.value, '  let x =  1');
});

// ---------- filterStaleSelection:换目录后剔除失效选中 ----------

test('app.js 导出了 filterStaleSelection', () => {
  const sb = run(slice(PURES, PURE_END));
  assert.strictEqual(typeof sb.filterStaleSelection, 'function');
});

test('换目录:只保留仍然存在的路径为选中', () => {
  const sb = run(slice(PURES, PURE_END));
  const out = sb.filterStaleSelection(
    [{ path: '/a/keep' }, { path: '/a/other' }],
    { '/a/keep': true, '/a/gone': true, '/b/gone': true }
  );
  assert.deepStrictEqual(Object.keys(out), ['/a/keep']);
});

test('空目录:清空全部选中', () => {
  const sb = run(slice(PURES, PURE_END));
  assert.deepStrictEqual(Object.keys(sb.filterStaleSelection([], { '/a': true })), []);
});

test('入参为空:按空处理,不抛异常', () => {
  const sb = run(slice(PURES, PURE_END));
  assert.deepStrictEqual(Object.keys(sb.filterStaleSelection(null, null)), []);
});

// ---------- resBarHtml:资源条渲染 ----------

function resSandbox() {
  // esc / fmtSize 是 app.js 顶部的工具函数,按原语义镜像(同 tests/local-data-transfer.test.js 的做法)
  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const fmtSize = (n) => {
    const b = Number(n) || 0;
    if (b < 1024) return b + ' B';
    if (b < 1048576) return (b / 1024).toFixed(1) + ' KB';
    if (b < 1073741824) return (b / 1048576).toFixed(1) + ' MB';
    return (b / 1073741824).toFixed(2) + ' GB';
  };
  return run(slice('function resBarHtml(j) {', 'function connFor(spec) {'), { esc, fmtSize });
}

test('资源条:正常快照渲染出各指标且数值正确', () => {
  const html = resSandbox().resBarHtml({
    cpuPercent: 12.4, cpuCount: 4,
    memPercent: 55, memUsed: 2 * 1024 ** 3, memTotal: 4 * 1024 ** 3,
    diskPercent: 30, diskUsed: 30 * 1024 ** 3, diskTotal: 100 * 1024 ** 3,
    load1: 0.5, load5: 0.4, load15: 0.3,
    rxPerSec: 2048, txPerSec: 1024,
    uptimeSec: 98765
  });
  assert.ok(html.includes('CPU'), '缺少 CPU');
  assert.ok(html.includes('12%'), 'CPU 百分比错误');
  assert.ok(html.includes('4 核'), '核数缺失');
  assert.ok(html.includes('55%'), '内存百分比错误');
  assert.ok(html.includes('2.00 GB/4.00 GB'), '内存用量文本错误');
  assert.ok(html.includes('0.50 0.40 0.30'), '负载文本错误');
  assert.ok(html.includes('↓2.0 KB/s ↑1.0 KB/s'), '网络速率文本错误');
  assert.ok(html.includes('1天3小时'), '运行时间格式化错误');
});

test('资源条:百分比超过 100 或为负时夹紧', () => {
  const hi = resSandbox().resBarHtml({ cpuPercent: 180, memPercent: 120, diskPercent: -5, cpuCount: 2 });
  assert.ok(hi.includes('100%'), '应夹紧到 100');
  assert.ok(!hi.includes('180%'), '不应出现原始越界值');
  assert.ok(!hi.includes('-5%'), '不应出现负百分比');
});

test('资源条:字段缺失时显示 0%,不得出现 NaN/undefined', () => {
  const bad = resSandbox().resBarHtml({});
  assert.ok(!/NaN/.test(bad), '出现 NaN: ' + bad);
  assert.ok(!/undefined/.test(bad), '出现 undefined: ' + bad);
  assert.ok(bad.includes('0%'), '应回落到 0%');
});

test('资源条:字符串数字仍能正确解析', () => {
  const html = resSandbox().resBarHtml({ cpuPercent: '40', load1: '1.25' });
  assert.ok(html.includes('40%'), '字符串数字未解析');
  assert.ok(html.includes('1.25'), '负载字符串未解析');
});

test('资源条:高负载走 hi 样式(>=90%),中负载走 mid', () => {
  const sb = resSandbox();
  assert.ok(sb.resBarHtml({ cpuPercent: 95 }).includes('res-fill hi'));
  assert.ok(sb.resBarHtml({ cpuPercent: 75 }).includes('res-fill mid'));
  assert.ok(!sb.resBarHtml({ cpuPercent: 10 }).includes('res-fill mid'));
});

test('运行时间格式化:天/小时/分三档 + 空值回落', () => {
  const sb = resSandbox();
  assert.strictEqual(sb.fmtUptime(98765), '1天3小时');
  assert.strictEqual(sb.fmtUptime(3720), '1小时2分');
  assert.strictEqual(sb.fmtUptime(120), '2分');
  assert.strictEqual(sb.fmtUptime(0), '-');
  assert.strictEqual(sb.fmtUptime(undefined), '-');
});

// ---------- 渲染标记与事件绑定的结构不变量 ----------

test('内嵌与弹窗两套形态都渲染了操作栏/路径行/拖拽提示容器', () => {
  for (const id of ['ftp-actionbar', 'ftp-path', 'ftp-dropzone', 'ftp-uploads', 'ftp-fileinput']) {
    const n = (APP.match(new RegExp('id="' + id + '"', 'g')) || []).length;
    assert.ok(n >= 2, id + ' 只出现 ' + n + ' 次,两套形态都应渲染');
  }
  // 旧的分散工具栏(图标栏)已并入常显操作栏
  assert.strictEqual(APP.indexOf('ftp-iconbar'), -1, '旧图标栏应已移除');
});

test('操作栏走事件委托进 runFtpAct,拖拽区挂在文件列表上', () => {
  const bind = slice("var refreshBtn = el('ftp-refresh')", '建立 SFTP 会话');
  assert.ok(bind.includes("el('ftp-actionbar')"), '操作栏未被引用');
  assert.ok(bind.includes('runFtpAct(b.dataset.act, b.dataset.path)'),
    '操作栏按钮应统一走 runFtpAct,与右键菜单同源');
  assert.ok(bind.includes("bindFtpDropzone(el('ftp-body'))"),
    '拖拽区应挂在文件列表上(收成一行提示后不再单独占块)');
  // 新建/粘贴/上传不再各自绑一次,统一由委托分发
  assert.strictEqual(bind.includes("el('ftp-mkfile')"), false, '旧分散按钮应已移除');
  assert.strictEqual(bind.includes("el('ftp-paste')"), false, '旧分散按钮应已移除');
});

test('操作栏含成对的 复制/剪切/粘贴,并按下文正确启停', () => {
  const bar = slice('function ftpActionBarHtml(nSel, ftp) {', '// 右键菜单:空白区');
  for (const act of ['copy', 'cut', 'paste']) {
    assert.ok(bar.includes('data-act="' + act + '"'), '操作栏缺少 ' + act);
  }
  assert.ok(/data-act="paste"' \+ dis\(hasClip\)/.test(bar), '粘贴应随剪贴板有无启停');
  assert.ok(/data-act="copy"' \+ dis\(nSel > 0\)/.test(bar), '复制应随选中数启停');
});

test('复制/剪切后会重渲染,让粘贴按钮立刻变可用', () => {
  const dispatch = slice('function runFtpAct(act, path) {', '// 粘贴到指定目录');
  assert.ok(/act === 'copy'\) \{ if \(sel.length\) \{ ftp.clip = \{ mode: 'copy', paths: sel \}; renderFtp\(\); \} \}/.test(dispatch),
    '复制后应 renderFtp,否则操作栏的粘贴不会点亮');
  assert.ok(/act === 'cut'\) \{ if \(sel.length\) \{ ftp.clip = \{ mode: 'cut', paths: sel \}; renderFtp\(\); \} \}/.test(dispatch),
    '剪切后应 renderFtp');
});

test('本地文件落在列表或提示条只上传一次到当前目录，不抢远端移动', async () => {
  const nodes = { 'ftp-embed': {} }, uploads = [], errors = [], moves = [], menus = [];
  for (const id of ['ftp-body', 'ftp-dropzone']) {
    const classes = new Set();
    nodes[id] = Object.assign(new EventTarget(), {
      dataset: {}, closest: () => null, querySelectorAll: () => [],
      classList: { add: c => classes.add(c), remove: c => classes.delete(c), contains: c => classes.has(c) }
    });
  }
  const sb = run(slice('function openFileManager(spec, embedded) {', '// 把拖拽中的路径移动到') +
    slice('function ftpUploadFiles(files) {', '// 单文件上传,带进度条') + slice('function bindFtpDropzone(zone) {', 'function showFtpErr('), {
    ...verifiedFtp({ host: 'test', user: 'test' }),
    state: { ftp: null }, el: id => nodes[id], esc: String, selectedFtpPaths: () => [], bindFtpMarquee() {},
    fetch: async () => ({ ok: true, j: { token: 'sftp', fingerprint } }), parseApiResponse: r => r, ftpList() {}, refreshMonitor() {},
    uploadOneFile: (file, dir) => uploads.push([file.name, dir]), showFtpErr: msg => errors.push(msg),
    ftpMoveTo: dir => moves.push(dir), showFtpContext: (x, y, blank) => menus.push(blank)
  });
  function drag(node, type, dataTransfer) {
    const e = Object.assign(new Event(type, { cancelable: true }), { dataTransfer });
    node.dispatchEvent(e);
    return e;
  }
  sb.openFileManager({ host: 'test', user: 'test', fingerprint }, true);
  const body = nodes['ftp-body'], hint = nodes['ftp-dropzone'];
  const files = [{ name: 'a.txt' }, { name: 'b.txt' }];
  drag(hint, 'drop', { files });
  assert.match(errors[0], /SFTP 尚未连接/);
  await new Promise(resolve => setImmediate(resolve));
  sb.state.ftp.cwd = '/incoming';
  sb.renderFtp();
  sb.renderFtp(); // 列表刷新不会解绑或叠加上传监听
  body.dispatchEvent(new Event('contextmenu', { cancelable: true }));
  assert.deepStrictEqual(menus, [true], '上传监听不应占用列表自身的绑定标记');
  for (const [node, types] of [[body, ['Files']], [hint, []]]) {
    const hover = { types, items: [{ kind: 'file' }], files: [] };
    drag(node, 'dragenter', hover);
    assert.ok(node.classList.contains('dragover'));
    assert.ok(drag(node, 'dragover', hover).defaultPrevented);
    assert.equal(hover.dropEffect, 'copy');
    drag(node, 'dragleave', {});
    assert.ok(!node.classList.contains('dragover'));
    assert.ok(drag(node, 'drop', { files }).defaultPrevented);
  }
  const expected = files.map(f => [f.name, '/incoming']);
  assert.deepStrictEqual(uploads, [...expected, ...expected]);
  const text = { types: ['text/plain'], items: [{ kind: 'string' }], files: [] };
  assert.ok(!drag(body, 'dragover', text).defaultPrevented);
  assert.ok(!drag(body, 'drop', text).defaultPrevented);
  body.dataset.dragging = '1';
  drag(body, 'dragover', text);
  drag(body, 'drop', text);
  assert.equal(text.dropEffect, 'move');
  assert.deepStrictEqual(moves, [null]);
  assert.equal(uploads.length, 4);
});

test('上传走 XHR,旧的 fetch 上传路径已移除', () => {
  const body = slice('function uploadOneFile(file, dir) {', 'function showFtpErr(');
  assert.ok(body.includes('new XMLHttpRequest()'), '上传未使用 XHR');
  assert.ok(body.includes("xhr.upload.addEventListener('progress'"), '未监听上传进度');
  assert.ok(!body.includes("fetch('/api/sftp/upload'"), '旧 fetch 上传路径仍存在');
});

test('编辑器:Tab 缩进/Ctrl+S/未保存提醒/行号槽 都接到真实 DOM 事件', () => {
  const body = slice('function openFtpEditor(path, content, size) {', 'function showFtpEditorErr(');
  assert.ok(body.includes("'keydown'"), '编辑器未监听 keydown');
  assert.ok(body.includes("e.key === 'Tab'"), '未处理 Tab');
  assert.ok(body.includes("e.key.toLowerCase() === 's'"), '未处理 Ctrl+S');
  assert.ok(body.includes('applyIndent('), '未调用 applyIndent');
  assert.ok(body.includes('beforeunload'), '未加刷新页面的未保存提醒');
  assert.ok(body.includes('ftp-edit-gutter'), '无行号槽位');
  assert.ok(body.includes("textarea.addEventListener('scroll'"), '行号槽未跟随滚动,滚动后会与正文错位');
  assert.ok(body.includes('setRangeText'), '未用 setRangeText 保持光标位置');
});

// 回退说明:曾用 CodeMirror 做语法高亮,但那份脚本 824KB(203KB gzip),
// 占首屏资源一半以上且每次开页面都要解析,故回退。护栏防止它被重新引进来。
test('未引入 CodeMirror 等重型编辑器依赖', () => {
  assert.ok(!/CodeMirror/.test(APP.replace(/\/\/[^\n]*/g, '')),
    'app.js 里仍有 CodeMirror 代码(注释除外)');
  const html = fs.readFileSync(path.join(__dirname, '..', 'assets', 'index.html'), 'utf8');
  assert.ok(!/codemirror/i.test(html), 'index.html 仍在加载 codemirror 资源');
  for (const f of ['codemirror.js', 'codemirror.css']) {
    assert.ok(!fs.existsSync(path.join(__dirname, '..', 'assets', 'vendor', f)),
      'vendor 目录里仍有 ' + f);
  }
  const css = fs.readFileSync(path.join(__dirname, '..', 'assets', 'css', 'app.css'), 'utf8');
  assert.ok(!/cmhost|cm-s-material/.test(css), 'CSS 里仍有 CodeMirror 残留样式');
});

test('ftpList 换目录会调用 filterStaleSelection 清理失效选中', () => {
  const body = slice('function ftpList(dir) {', 'function ftpApi(');
  assert.ok(body.includes('filterStaleSelection('), 'ftpList 未清理失效选中');
});

test('openFileManager 按 host 区分会话,activateTab 不再靠 !state.ftp 守卫', () => {
  const body = slice('function openFileManager(spec, embedded) {', 'function closeFtp(');
  assert.ok(body.includes('ftpSpecKey'), 'openFileManager 未按目标区分会话');
  const activate = slice('function activateTab(id) {', 'function renameTab(id) {');
  assert.ok(activate.includes('openFileManager(tab.spec, true)'), 'activateTab 未重连面板');
  assert.ok(!activate.includes('&& !state.ftp'), 'activateTab 仍有 !state.ftp 守卫');
});

test('重开文件弹窗复用 SFTP 会话并显示原目录，退出工作台才清理会话', () => {
  let mounted = true;
  const ftp = { token: 'sftp', cwd: '/incoming' }, rendered = [];
  const nodes = { 'ftp-screen': { remove() { mounted = false; } }, 'ftp-body': {}, 'ftp-dropzone': {} };
  const sb = run(slice('function openFileManager(spec, embedded) {', 'function ftpReady() {'), {
    ...verifiedFtp({ user: 'test', host: 'host' }),
    state: { ftp }, el: id => mounted && nodes[id], esc: String, document: { createElement: () => ({}) },
    app: { appendChild() { mounted = true; } }, bindFtpDropzone() {}, renderFtp: () => rendered.push(sb.state.ftp.cwd),
    fetch: () => assert.fail('不应重新建立 SFTP 会话')
  });
  ftp.specKey = sb.ftpSpecKey({ user: 'test', host: 'host', port: 22, fingerprint });
  sb.closeFtp(true);
  assert.equal(mounted, false);
  assert.strictEqual(sb.state.ftp, ftp);
  sb.openFileManager({ user: 'test', host: 'host', fingerprint }, false);
  assert.equal(mounted, true);
  assert.deepStrictEqual(rendered, ['/incoming']);
  sb.closeFtp();
  assert.strictEqual(sb.state.ftp, null);
});

async function terminalWorkbench(failSecond = false) {
  const requests = [], sockets = [], released = [], deadlines = new Map();
  const tick = () => new Promise(resolve => setImmediate(resolve));
  let label;
  class Socket {
    static CONNECTING = 0;
    static OPEN = 1;
    constructor(url) { this.url = url; this.readyState = 0; this.sent = []; sockets.push(this); }
    send(data) { this.sent.push(data); }
    open() { this.readyState = Socket.OPEN; this.onopen(); }
    close() { this.readyState = 3; this.onclose(); }
  }
  class Term {
    rows = 24; cols = 80; output = '';
    open() {} loadAddon() {} focus() {}
    onData(fn) { this.input = fn; }
    write(data) { this.output += data; }
  }
  const nodes = { 'term-hosts': { appendChild() {} }, 'wb-tabbar': { querySelectorAll: () => [] } };
  const sb = run(trustCode + storageCode + slice('var tabSeq = 0;', '// ---------- 终端剪贴板 ----------') +
    slice('function renderTabStatus(tab) {', 'function setStatus('), {
    LS_KEY: 'webssh.conns.v1', LS_HOST_PREFIX: 'webssh.hostkey.', localStorage: memoryStorage(),
    closeFtp() {}, stopMonitor() {},
    state: { tabs: [] }, el: id => nodes[id], document: { createElement: () => new EventTarget() },
    window: { innerWidth: 600 }, esc: String, attachClipboardHandlers() {}, refreshMonitor() {},
    refitActiveTerminal: () => sb.activeTab().fitHandler(), setStatus: msg => { label = msg; },
    WebSocket: Socket, Terminal: Term, FitAddon: { FitAddon: class { fit() {} } }, Blob,
    AbortController,
    setTimeout(fn, ms) { deadlines.set(fn, ms); return fn; },
    clearTimeout(fn) { deadlines.delete(fn); },
    setInterval() {}, clearInterval() {}, location: { protocol: 'http:', host: 'local.test' },
    parseApiResponse: r => r, fetch: async (url, opts) => {
      if (url === '/api/session/close') { released.push(JSON.parse(opts.body).token); return; }
      assert.equal(url, '/api/session');
      requests.push(JSON.parse(opts.body));
      return failSecond && requests.length === 2 ? { ok: false, j: { error: 'offline' } } : { ok: true, j: { token: 't' + requests.length, fingerprint } };
    }
  });
  sb.localStorage.setItem(sb.LS_HOST_PREFIX + sb.hostIdentity({ host: 'host.test' }), fingerprint);
  const spec = { fingerprint, host: 'host.test', user: 'test', password: '' };
  const tab = sb.addTab(spec), term = tab.term;
  await tick();
  const first = sockets[0];
  first.open();
  async function expire() {
    assert.equal(deadlines.size, 1, '只应有当前连接阶段的一个超时计时器');
    const [[fn, ms]] = deadlines;
    assert.equal(ms, 15000);
    deadlines.delete(fn);
    fn();
    await tick();
  }
  return { sb, tab, term, spec, first, sockets, requests, released, deadlines, tick, expire, label: () => label };
}

test('断线后回车在原终端重连：保留输出、失败可重试、输入和尺寸只发往新连接', async () => {
  const { sb, tab, term, spec, first, sockets, requests, label, tick } = await terminalWorkbench(true);
  first.onmessage({ data: '旧输出' });
  term.input('p'); term.input('\r');
  first.close();
  sb.activateTab(tab.id);
  assert.match(label(), /连接已断开.*按回车重连/);
  term.input('x'); term.input('\r'); term.input('\r');
  assert.equal(requests.length, 2);
  await tick();
  assert.match(label(), /offline.*按回车重连/);
  term.input('\r');
  await tick();
  term.input('\r'); // WebSocket 正在握手,也不能重复创建会话
  assert.deepStrictEqual(requests, [spec, spec, spec]);
  const second = sockets[1];
  assert.match(second.url, /token=t3$/);
  second.open();
  second.onmessage({ data: '新输出' });
  term.input('p'); term.input('\r'); tab.fitHandler();
  assert.strictEqual(tab.term, term);
  assert.match(term.output, /旧输出\s+新输出/);
  assert.deepStrictEqual(first.sent, ['r:24:80', 'p', '\r']);
  assert.deepStrictEqual(second.sent, ['r:24:80', 'p', '\r', 'r:24:80']);
  assert.match(label(), /已连接 host\.test/);
});

test('回车重连：已固定指纹不排队等首次确认锁，但仍拒绝冲突指纹', async () => {
  const { sb, tab, first, term, tick, sockets, requests, label } = await terminalWorkbench();
  first.close();
  sb.navigator = { locks: { request() { assert.fail('重连不应等待其他窗口的首次确认'); } } };
  term.input('\r');
  await tick();
  assert.equal(sockets.length, 2);
  sockets[1].open();
  sockets[1].close();
  sb.localStorage.setItem(sb.LS_HOST_PREFIX + sb.hostIdentity(tab.spec), 'SHA256:' + 'E'.repeat(43));
  term.input('\r');
  await tick();
  assert.match(label(), /指纹冲突.*按回车重连/);
  assert.equal(requests.length, 2);
});

test('回车重连：网关响应体卡住时中止请求，下一次回车可以连接', async () => {
  const { sb, first, term, sockets, tick, expire, label, deadlines } = await terminalWorkbench();
  first.close();
  let signal;
  const normalFetch = sb.fetch;
  sb.fetch = async (_, opts) => { signal = opts.signal; return {}; };
  sb.parseApiResponse = () => new Promise((_, reject) => {
    signal?.addEventListener('abort', () => reject(signal.reason));
  });
  term.input('\r');
  await tick();
  assert.match(label(), /正在建立 SSH 会话/);
  await expire();
  assert.equal(signal.aborted, true);
  assert.match(label(), /会话.*超时.*按回车重连/);
  sb.fetch = normalFetch;
  sb.parseApiResponse = r => r;
  term.input('\r');
  await tick();
  sockets.at(-1).open();
  assert.match(label(), /已连接/);
  assert.equal(deadlines.size, 0);
});

test('回车重连：WebSocket 握手超时释放未挂接的会话，迟到事件不能影响新连接', async () => {
  const { first, term, tab, sockets, tick, expire, label, released, deadlines } = await terminalWorkbench();
  first.close();
  term.input('\r');
  await tick();
  assert.match(label(), /WebSocket/);
  const stalled = sockets.at(-1), pendingSession = tab.sess;
  await expire();
  assert.equal(stalled.readyState, 3);
  assert.deepEqual(released, [pendingSession.token]);
  assert.match(label(), /WebSocket.*超时.*按回车重连/);
  term.input('\r');
  await tick();
  const current = sockets.at(-1);
  current.open();
  stalled.open(); stalled.onmessage({ data: '过期输出' }); stalled.onerror(); stalled.close();
  term.input('x');
  assert.doesNotMatch(term.output, /过期输出/);
  assert.deepEqual(stalled.sent, []);
  assert.deepEqual(current.sent, ['r:24:80', 'x']);
  assert.match(label(), /已连接/);
  assert.deepEqual(released, [pendingSession.token]);
  assert.equal(deadlines.size, 0);
});

test('回车重连：握手错误不等 close 事件即可重试，原有连接不被主动撤销', async () => {
  const { first, term, tab, sockets, tick, label, released, deadlines } = await terminalWorkbench();
  first.onerror();
  assert.deepEqual(released, []);
  term.input('\r');
  await tick();
  const pending = tab.sess;
  sockets[1].onerror();
  assert.match(label(), /WebSocket 握手失败.*按回车重连/);
  assert.deepEqual(released, [pending.token]);
  assert.equal(deadlines.size, 0);
  term.input('\r');
  await tick();
  sockets[2].open();
  assert.match(label(), /已连接/);
});

// ---------- 对齐 komari 的终端剪贴板语义 ----------

test('Ctrl+Alt+C 强制复制、Ctrl+Alt+V 粘贴:xterm 键盘处理器按 komari 语义分流', () => {
  const body = slice('function attachClipboardHandlers(tab) {', '// ---------- 终端搜索 ----------');
  // 有选中 或 Ctrl+Alt 都走复制
  assert.ok(/hasSelection\(\)\s*\|\|\s*ev\.altKey/.test(body), 'Ctrl+Alt+C 未强制复制');
  // 粘贴统一走 pasteClipboard(不再各自注入,避免重复)
  assert.ok(body.includes('pasteClipboard(tab)'), '未统一走 pasteClipboard');
});

test('粘贴内容归一化成 CR(komari 语义),避免多行粘贴变成阶梯', () => {
  const body = slice('function sendPaste(tab, text) {', 'function pasteClipboard(tab) {');
  assert.ok(body.includes("replace(/\\r?\\n/g, '\\r')"), '未把换行归一化成 CR: ' + body);
  assert.ok(!body.includes("replace(/\\r\\n/g, '\\n')"), '仍在把内容归一化成 LF,xterm 里会阶梯');
});

test('剪贴板读不到时给提示,不做静默失败', () => {
  const body = slice('function pasteClipboard(tab) {', 'function attachClipboardHandlers(tab) {');
  const hint = slice('function showPasteHint(tab) {', 'function attachClipboardHandlers(tab) {');
  assert.ok(body.includes('showPasteHint(tab)'), 'readText 失败路径未提示');
  assert.ok(hint.includes('setStatus('), '提示未走状态栏');
});

test('复制后清选区并回焦(避免选区残留吃掉下一次 Ctrl+C)', () => {
  const body = slice('function copySelection(tab) {', 'function legacyCopy(text) {');
  assert.ok(body.includes('clearSelection()'), '复制后未清选区');
  assert.ok(body.includes('.focus()'), '复制后未回焦');
});

// ---------- 对齐 komari 的文件管理布局 ----------

test('文件行是两行式结构:图标 + 名称/元信息堆叠 + 悬停操作', () => {
  const body = slice('function ftpItemHtml(', 'function ftpActionBarHtml(');
  assert.ok(body.includes('ftp-item-icon'), '缺少图标槽');
  assert.ok(body.includes('ftp-item-main'), '缺少名称/元信息堆叠容器');
  assert.ok(body.includes('ftp-item-name'), '缺少名称');
  assert.ok(body.includes('ftp-item-meta'), '缺少元信息行');
  assert.ok(body.includes('ftp-item-more'), '缺少悬停操作区');
});

test('行内动作是文字按钮(下载/编辑/重命名/权限/删除),不再是无标签图标', () => {
  const body = slice('function ftpItemHtml(', 'function ftpActionBarHtml(');
  for (const [act, label] of [['download', '下载'], ['edit', '编辑'], ['rename', '重命名'], ['attrs', '权限'], ['del', '删除']]) {
    const re = new RegExp('data-act="' + act + '"[^>]*>' + label + '<');
    assert.ok(re.test(body), '缺少 ' + label + ' 文字按钮');
  }
  // 不该再有纯图标按钮(编辑/重命名/权限/删除 之前的 ✎🔑🗑)
  assert.strictEqual(/data-act="(rename|attrs|del)"[^>]*>(✎|🔑|🗑)</.test(body), false,
    '行内动作应已改为文字');
  // 目录和超 1 MiB 文件禁用编辑
  assert.ok(body.includes('目录或超过 1 MiB,不可在线编辑'), '缺少编辑禁用说明');
});

test('操作栏含 komari 的那组动作,并按组分隔', () => {
  const bar = slice('function ftpActionBarHtml(nSel, ftp) {', '// 右键菜单:空白区');
  for (const act of ['mkfile', 'newdir', 'upload', 'download', 'edit', 'rename', 'attrs', 'del']) {
    assert.ok(bar.includes('data-act="' + act + '"'), '操作栏缺少 ' + act);
  }
  assert.ok(bar.includes('sep'), '操作栏缺少分组分隔线');
  // 刷新只在标题栏留一份,操作栏里不能再来一个
  assert.strictEqual(bar.includes('data-act="refresh"'), false, '刷新按钮重复了');
});

test('右键菜单分空白区与文件两级,动作集合与 komari 对齐', () => {
  const blank = slice('function ftpContextBlankItems() {', 'function ftpContextFileItems(');
  for (const act of ['mkfile', 'newdir', 'upload', 'paste', 'refresh']) {
    assert.ok(blank.includes(act), '空白区菜单缺少 ' + act);
  }
  // 文件/目录分流 + 计数标签 + 权限项 + 目录专属的粘贴到此目录
  const file = slice('function ftpContextFileItems(path) {', 'function showFtpContext(x, y, isBlank, path) {');
  for (const act of ['download', 'copy', 'path', 'cut', 'paste-into', 'rename', 'del', 'attrs', 'open', 'opendir']) {
    assert.ok(file.includes(act), '文件菜单缺少 ' + act);
  }
  assert.ok(file.includes('isDir'), '文件菜单未按目录/文件分流');
  assert.ok(/\' \+ \(n > 1 \?/.test(file), '缺少多选计数标签');
  assert.ok(file.includes('sepBefore'), '缺少分组分隔线');
  assert.ok(file.includes('danger: true'), '删除项未标为危险动作');
});

test('文件管理器支持 F2 重命名与内联重命名输入框', () => {
  const body = slice("var body = el('ftp-body')", 'function ftpItemHtml(');
  assert.ok(body.includes("'F2'"), '未处理 F2 重命名');
  const rename = slice('function ftpRename(path) {', 'function ftpUploadFiles(');
  assert.ok(rename.includes('ftp-rename-input'), '内联重命名输入框缺失');
});

test('空白区/文件两套右键入口都接上,且列表区有独立的空白右键', () => {
  const body = slice("var body = el('ftp-body')", 'function ftpItemHtml(');
  assert.ok(body.includes('showFtpContext(e.clientX, e.clientY, true)'), '未挂空白区菜单');
  // 文件右键必须把命中路径传下去,否则菜单无法按目录/文件分流
  assert.ok(body.includes('showFtpContext(e.clientX, e.clientY, false, p)'), '未挂文件菜单或未传路径');
});

// ---------- 新建文件/目录:必须真实定义且走行内输入行 ----------

test('ftpNewdir 已定义并走 mkdir 端点(带 token)', () => {
  const def = slice('function ftpNewdir(', 'function ftpList(dir) {');
  assert.ok(def.includes('/api/sftp/mkdir'), 'ftpNewdir 未调用 mkdir 端点');
  assert.ok(def.includes('encodeURIComponent'), 'token 未编码');
});

test('新建文件/目录走行内输入行(ftp-create-row),不再用 prompt 弹窗', () => {
  const r = slice('function renderFtp() {', 'function ftpItemHtml(');
  assert.ok(r.includes('ftp-create-row'), 'renderFtp 未渲染行内新建行');
  const mk = slice('function ftpMkfile() {', 'function ftpList(dir) {');
  assert.ok(!/prompt\(/.test(mk), 'mkfile/newdir 仍在用 prompt');
  assert.ok(mk.includes("ftpStartCreate('file')"), 'mkfile 未接行内新建');
  assert.ok(mk.includes("ftpStartCreate('dir')"), 'newdir 未接行内新建');
});

// 行为级:ftpStartCreate/ftpCommitCreate 走 vm sandbox 真实执行,断言端点与 payload。
// 只断言字符串出现的测试挡不住 dir/file 分支被写反,所以这里必须真的跑代码。
function createSandbox() {
  const calls = [];
  const input = { value: '' };
  const ftpRef = { token: 'tok/1', cwd: '/srv/app', createMode: null };
  const sandbox = {
    state: { get ftp() { return ftpRef; }, set ftp(v) {} },
    el: (id) => (id === 'ftp-create-input' ? input : null),
    renderFtp: () => calls.push('renderFtp'),
    ftpList: () => calls.push('ftpList'),
    showFtpErr: (m) => calls.push('err:' + m),
    ftpApi: (method, url, body) => { calls.push({ method, url, body }); return Promise.resolve({}); }
  };
  const src = [
    slice('function handleFtpResult(', 'function closeFtp('),
    slice('function ftpStartCreate(kind) {', 'function ftpMkfile() {'),
    slice('function ftpMkfile() {', 'function ftpList(dir) {')
  ].join('\n');
  const sb = run(src, sandbox);
  return { sb, calls, input, ftpRef };
}

const apiCalls = (t) => t.calls.filter((c) => c && c.method);

test('ftpMkfile 走行内新建:进入 file 模式并重渲染', () => {
  const t = createSandbox();
  t.sb.ftpMkfile();
  assert.strictEqual(t.ftpRef.createMode, 'file', 'mkfile 未进入 file 模式');
  assert.deepStrictEqual(t.calls, ['renderFtp'], '未重渲染出行内输入行');
});

test('ftpNewdir 走行内新建:进入 dir 模式并重渲染', () => {
  const t = createSandbox();
  t.sb.ftpNewdir();
  assert.strictEqual(t.ftpRef.createMode, 'dir', 'newdir 未进入 dir 模式');
  assert.deepStrictEqual(t.calls, ['renderFtp'], '未重渲染出行内输入行');
});

test('ftpNewdir 提交打到 mkdir 端点,路径拼在当前目录下', () => {
  const t = createSandbox();
  t.sb.ftpNewdir();
  t.input.value = 'logs';
  t.sb.ftpCommitCreate();
  const api = apiCalls(t);
  assert.strictEqual(api.length, 1, '应只发一次请求');
  assert.strictEqual(api[0].url, '/api/sftp/mkdir?token=tok%2F1', '端点是 ' + api[0].url);
  assert.strictEqual(api[0].body.path, '/srv/app/logs', '目标路径错误: ' + api[0].body.path);
  assert.strictEqual(t.ftpRef.createMode, null, '提交后未清 createMode');
});

test('ftpMkfile 提交打到 mkfile 端点,不带 mkdir', () => {
  const t = createSandbox();
  t.sb.ftpMkfile();
  t.input.value = 'a.txt';
  t.sb.ftpCommitCreate();
  const api = apiCalls(t);
  assert.strictEqual(api.length, 1, '应只发一次请求');
  assert.strictEqual(api[0].url, '/api/sftp/mkfile?token=tok%2F1', '端点是 ' + api[0].url);
  assert.strictEqual(api[0].body.path, '/srv/app/a.txt', '目标路径错误: ' + api[0].body.path);
});

test('新建名校验:拒绝含 / 与 .. 和空名,一律不发请求', () => {
  for (const bad of ['a/b', '..', '.', 'a\\b', '   ']) {
    const t = createSandbox();
    t.sb.ftpMkfile();
    t.input.value = bad;
    t.sb.ftpCommitCreate();
    assert.strictEqual(apiCalls(t).length, 0, bad + ' 仍发出了请求');
    assert.strictEqual(t.ftpRef.createMode, 'file', bad + ' 被拒绝后应保留输入行,不该静默关闭');
  }
});

test('取消新建:清 createMode 且不发请求', () => {
  const t = createSandbox();
  t.sb.ftpNewdir();
  t.calls.length = 0;
  t.sb.ftpCancelCreate();
  assert.strictEqual(t.ftpRef.createMode, null);
  assert.strictEqual(apiCalls(t).length, 0);
  assert.deepStrictEqual(t.calls, ['renderFtp'], '取消后应重渲染回列表');
});

test('工具栏/右键的新建动作都接到已定义函数(runFtpAct 无断链)', () => {
  const act = slice('function runFtpAct(act, path) {', 'function toggleFtpSelect(');
  for (const m of act.matchAll(/ftp([A-Za-z]+)\(/g)) {
    const name = 'ftp' + m[1];
    assert.ok(APP.includes('function ' + name + '('), name + ' 被调用但未定义');
  }
});

// ---------- 拖拽移动 / 权限对话框 / 菜单分流的行为级测试 ----------

// isInvalidMove:源等于目标、或目标在源内部 → 非法
test('isInvalidMove 识别自移与移进自身子树', () => {
  const sb = run(slice('function isInvalidMove(source, dest) {', 'function toggleFtpSelect('));
  assert.strictEqual(sb.isInvalidMove('/a/b', '/a/b'), true, '同路径应非法');
  assert.strictEqual(sb.isInvalidMove('/a/b', '/a'), true, '移回父目录 = 原地不动');
  assert.strictEqual(sb.isInvalidMove('/a', '/a/sub'), true, '移进自身子树应非法');
  assert.strictEqual(sb.isInvalidMove('/a/b', '/c'), false, '正常移动应合法');
  assert.strictEqual(sb.isInvalidMove('/a/b', '/a/c'), false, '同级改名应合法');
  assert.strictEqual(sb.isInvalidMove('/a', '/ab'), false, '前缀相近的兄弟目录不应误判');
  assert.strictEqual(sb.isInvalidMove('', '/a'), true, '空源应非法');
  assert.strictEqual(sb.isInvalidMove('/a', ''), true, '空目标应非法');
});

// symToOctal:符号权限串回填成八进制
test('symToOctal 把符号权限串转成八进制', () => {
  const sb = run(slice('function symToOctal(sym) {', '// CSS.escape 的兜底'));
  assert.strictEqual(sb.symToOctal('-rw-r--r--'), '644');
  assert.strictEqual(sb.symToOctal('drwxr-xr-x'), '755');
  assert.strictEqual(sb.symToOctal('-rwxr-xr-x'), '755');
  assert.strictEqual(sb.symToOctal('-rw-------'), '600');
  assert.strictEqual(sb.symToOctal('-rwxrwxrwx'), '777');
  assert.strictEqual(sb.symToOctal('-rwsr-xr-x'), '755', 'setuid 的 s 同时代表 x 已置位');
  assert.strictEqual(sb.symToOctal('-rwSr--r--'), '644', '大写 S 表示 x 未置位');
  assert.strictEqual(sb.symToOctal('-rwxr-xr-t'), '755', 'sticky 的 t 同时代表 x 已置位');
  assert.strictEqual(sb.symToOctal(''), '', '空串回落空');
  assert.strictEqual(sb.symToOctal('rw-r--r--'), '', '长度不足回落空');
});

// 权限对话框:字段齐全,走 chmod + chown 两个端点,前端先自校验
test('权限对话框含 mode/owner/group 三个字段并接到 chmod + chown', () => {
  const body = slice('function ftpAttrs(path) {', 'function showFtpAttrsErr(');
  assert.ok(body.includes('ftp-attrs-mode'), '缺少 mode 字段');
  assert.ok(body.includes('ftp-attrs-owner'), '缺少 owner 字段');
  assert.ok(body.includes('ftp-attrs-group'), '缺少 group 字段');
  assert.ok(body.includes('/api/sftp/chmod'), '未调用 chmod 端点');
  assert.ok(body.includes('/api/sftp/chown'), '未调用 chown 端点');
  // 前端预校验,避免明显非法值打到服务端
  assert.ok(/\^\[0-7\]\{3,4\}\$/.test(body), 'mode 未做八进制校验');
  assert.ok(body.includes('A-Za-z0-9._-'), 'owner/group 未做字符白名单校验');
});

// 拖拽移动:从空白区拖到目录用 /api/sftp/move,且过滤非法目标
test('拖拽移动走 move 端点并过滤非法目标', () => {
  const body = slice('function ftpMoveTo(dir) {', 'function bindFtpMarquee(body) {');
  assert.ok(body.includes('/api/sftp/move'), '未调用 move 端点');
  assert.ok(body.includes('isInvalidMove('), '未过滤非法移动目标');
  assert.ok(body.includes('encodeURIComponent(ftp.token)'), 'token 未编码');
});

// 框选:真正拖出距离才启动,单击语义不受影响
test('框选只在拖出 >3px 后启动,并清理事件与选区条', () => {
  const body = slice('function bindFtpMarquee(body) {', 'function ftpItemHtml(');
  assert.ok(body.includes('< 3'), '未设最小拖动阈值');
  assert.ok(body.includes("addEventListener('mousemove'"), '未监听 mousemove');
  assert.ok(body.includes("removeEventListener('mousemove'"), '未解绑 mousemove');
  assert.ok(body.includes('ftp-marquee'), '未绘制选区条');
});

// ---------- 面板开合必须触发终端重排 ----------

test('重排函数:调用活动标签的 fitHandler 并同步远端行列数', () => {
  const sent = [];
  const t = {
    id: 'tab1',
    term: {},
    fit: { fit: () => sent.push('fit.fit') },
    fitHandler: () => sent.push('fitHandler'),
    ws: { readyState: 1, send: (m) => sent.push('send:' + m) }
  };
  const sb = run(slice('function refitActiveTerminal() {', 'function toggleCmdPane() {'), {
    activeTab: () => t,
    state: { activeTabId: 'tab1' }
  });
  sb.refitActiveTerminal();
  assert.ok(sent.indexOf('fitHandler') >= 0, '应调用 fitHandler(它会 fit 并同步行列数)');
  assert.ok(sent.indexOf('fit.fit') < 0, '有 fitHandler 时不该再单独调 fit.fit');
});

test('重排函数:没有 fitHandler 时退回直接 fit', () => {
  const sent = [];
  const sb = run(slice('function refitActiveTerminal() {', 'function toggleCmdPane() {'), {
    activeTab: () => ({ fit: { fit: () => sent.push('fit.fit') } })
  });
  sb.refitActiveTerminal();
  assert.deepStrictEqual(sent, ['fit.fit']);
});

test('重排函数:没有活动标签时静默返回,不抛异常', () => {
  const sb = run(slice('function refitActiveTerminal() {', 'function toggleCmdPane() {'), {
    activeTab: () => null
  });
  assert.doesNotThrow(() => sb.refitActiveTerminal());
});

test('命令板开合会重排终端(回归:首次点开画布不缩,右侧被裁)', () => {
  // 根因:命令板展开把终端列从 896px 缩到 636px,但 xterm 画布仍是 873px,
  // 右边的 237px 被容器裁掉。必须每次开合都重排。
  assert.ok(/if \(show\) renderCmdPane\(\);\s*refitActiveTerminal\(\);/.test(APP),
    'toggleCmdPane 必须调用 refitActiveTerminal');
});

test('搜索条与资源条开合同样重排终端(同一类缺陷)', () => {
  const search = APP.match(/function toggleSearch\(\) \{([\s\S]*?)\n  \}/);
  const mon = APP.match(/function toggleMonitor\(\) \{([\s\S]*?)\n  \}/);
  assert.ok(search && /refitActiveTerminal\(\)/.test(search[1]), 'toggleSearch 应重排');
  assert.ok(mon && /refitActiveTerminal\(\)/.test(mon[1]), 'toggleMonitor 应重排');
});

test('切标签复用同一个重排函数,不再内联 fit', () => {
  assert.match(slice('function activateTab(id) {', 'function renameTab(id) {'), /refitActiveTerminal\(\);\s+tab\.term\.focus\(\);/,
    'activateTab 应复用 refitActiveTerminal');
});

// ---------- 终端选择器:＋ 终端 选别的机器 ----------

function pickerSandbox(conns, tabs) {
  const captured = { html: '' };
  const calls = [];
  const scr = { remove: () => calls.push('removeScreen'), addEventListener: () => {}, querySelectorAll: () => [] };
  const byId = { 'pick-cancel': { addEventListener() {} }, 'pick-home': { addEventListener() {} } };
  const sandbox = {
    state: { conns, tabs },
    el: (id) => (id === 'term-pick-screen' ? scr : byId[id] || null),
    app: { appendChild: () => calls.push('appendChild') },
    esc: (x) => String(x == null ? '' : x),
    document: {
      createElement: () => {
        const node = { firstChild: {} };
        Object.defineProperty(node, 'innerHTML', {
          get: () => captured.html, set: (v) => { captured.html = v; }
        });
        return node;
      }
    },
    syncConns() {},
    specFromConn: (c) => ({ host: c.host, port: c.port, user: c.user }),
    activateTab: (id) => calls.push({ activate: id }),
    addTab: (spec) => calls.push({ add: spec.host, user: spec.user }),
    renderHome: () => calls.push('renderHome')
  };
  const src = slice('function findDuplicateTab(spec) {', 'var tabSeq = 0;');
  const sb = run(src, sandbox);
  return { sb, calls, captured };
}

test('终端选择器:列出全部已保存连接,带 user@host:port', () => {
  const t = pickerSandbox([
    { id: 'a', name: '生产', host: '10.0.0.1', port: 22, user: 'root', authType: 'key' },
    { id: 'b', name: '测试', host: '10.0.0.2', port: 2222, user: 'deploy', authType: 'password' }
  ], []);
  t.sb.openTerminalPicker();
  const html = t.captured.html;
  assert.ok(html.indexOf('生产') > 0, '缺少第一台的名称');
  assert.ok(html.indexOf('测试') > 0, '缺少第二台的名称');
  assert.ok(html.indexOf('root@10.0.0.1:22') > 0, '缺少第一台的 user@host:port');
  assert.ok(html.indexOf('deploy@10.0.0.2:2222') > 0, '缺少第二台的 user@host:port');
});

test('终端选择器:没有已保存连接时给出引导文案,不是空面板', () => {
  const t = pickerSandbox([], []);
  t.sb.openTerminalPicker();
  assert.ok(t.captured.html.indexOf('还没有保存的连接') > 0, '缺引导文案');
});

test('终端选择器:名称留空时回退显示主机名', () => {
  const t = pickerSandbox([{ id: 'a', name: '', host: '10.0.0.9', port: 22, user: 'root' }], []);
  t.sb.openTerminalPicker();
  assert.ok(t.captured.html.indexOf('10.0.0.9') > 0, '应回退到主机名');
});

test('终端选择器:同一台机器已开标签则判定重复(聚焦而不重连)', () => {
  const t = pickerSandbox([], [{ id: 'tab7', spec: { host: '10.0.0.1', port: 22, user: 'root' } }]);
  const dup = t.sb.findDuplicateTab({ host: '10.0.0.1', port: 22, user: 'root' });
  assert.ok(dup, '同机同用户应判定为重复');
  assert.strictEqual(dup.id, 'tab7');
});

test('终端选择器:端口缺省按 22 归一,未填与 :22 视为同一台', () => {
  const t = pickerSandbox([], [{ id: 't1', spec: { host: 'h', port: 22, user: 'root' } }]);
  assert.ok(t.sb.findDuplicateTab({ host: 'h', user: 'root' }), '未填端口应等同 22');
  const t2 = pickerSandbox([], [{ id: 't2', spec: { host: 'h', user: 'root' } }]);
  assert.ok(t2.sb.findDuplicateTab({ host: 'h', port: 22, user: 'root' }), '缺省应双向归一');
});

test('终端选择器:不同用户/端口/主机都不算重复', () => {
  const t = pickerSandbox([], [{ id: 't1', spec: { host: 'h', port: 22, user: 'root' } }]);
  assert.strictEqual(t.sb.findDuplicateTab({ host: 'h', port: 22, user: 'deploy' }), null, '不同用户不应判重');
  assert.strictEqual(t.sb.findDuplicateTab({ host: 'h', port: 2222, user: 'root' }), null, '不同端口不应判重');
  assert.strictEqual(t.sb.findDuplicateTab({ host: 'other', port: 22, user: 'root' }), null, '不同主机不应判重');
});

test('顶栏 ＋ 终端 绑定的是选择器,不是复制当前主机', () => {
  assert.ok(APP.indexOf("el('btn-newtab').addEventListener('click', openTerminalPicker)") > 0,
    '＋ 终端 应打开选择器');
  const oldCopy = APP.match(/el\('btn-newtab'\)\.addEventListener\('click', function \(\) \{\s*var t = activeTab\(\);/);
  assert.strictEqual(oldCopy, null, '不应再复制当前标签的 spec');
});

test('命令板:存储写入失败时保存报错且不关对话框', () => {
  const m = APP.match(/function saveCmdStore\(store\) \{([\s\S]*?)\n  \}/);
  assert.ok(m, '找不到 saveCmdStore');
  assert.ok(/return true/.test(m[1]) && /return false/.test(m[1]),
    'saveCmdStore 必须在成功与失败时分别回传,不能静默吞掉');
  assert.ok(APP.indexOf('if (!setCmdsFor(spec, list))') > 0,
    '保存流程必须检查 setCmdsFor 的返回值');
});


// ---------- 递归搜索:请求参数与结果渲染 ----------

function searchSandbox() {
  const calls = [];
  const ftpRef = { token: 'tok/1', cwd: '/srv/app', entries: [], selected: {},
    filter: 'nginx', searchContent: false, searchCase: false, searching: false, searchResult: null };
  const sandbox = {
    state: { get ftp() { return ftpRef; } },
    renderFtp: () => calls.push('renderFtp'),
    showFtpErr: (m) => calls.push('err:' + m),
    ftpApi: (method, url, body) => { calls.push({ method, url, body }); return Promise.resolve({ matches: [] }); },
    esc: (x) => String(x == null ? '' : x),
    encodeURIComponent,
    ftpList: () => calls.push('ftpList')
  };
  const src = slice('function handleFtpResult(', 'function closeFtp(') +
    slice('function ftpRunSearch() {', 'function toggleFtpSelect(');
  const sb = run(src, sandbox);
  return { sb, calls, ftpRef };
}

test('搜索:请求带上 token/path/q 并默认关闭内容与大小写', () => {
  const t = searchSandbox();
  t.sb.ftpRunSearch();
  const api = t.calls.filter((c) => c && c.method);
  assert.strictEqual(api.length, 1, '应发一次请求');
  assert.strictEqual(api[0].method, 'GET');
  assert.ok(api[0].url.indexOf('/api/sftp/search?token=tok%2F1') === 0, 'token 未编码: ' + api[0].url);
  assert.ok(api[0].url.indexOf('path=%2Fsrv%2Fapp') > 0, 'path 未编码: ' + api[0].url);
  assert.ok(api[0].url.indexOf('q=nginx') > 0, 'q 缺失: ' + api[0].url);
  assert.ok(api[0].url.indexOf('content=0') > 0, 'content 默认应为 0');
  assert.ok(api[0].url.indexOf('case=0') > 0, 'case 默认应为 0');
});

test('搜索:勾选内容与大小写后参数随之变化', () => {
  const t = searchSandbox();
  t.ftpRef.searchContent = true;
  t.ftpRef.searchCase = true;
  t.sb.ftpRunSearch();
  const url = t.calls.filter((c) => c && c.method)[0].url;
  assert.ok(url.indexOf('content=1') > 0, 'content 未置 1: ' + url);
  assert.ok(url.indexOf('case=1') > 0, 'case 未置 1: ' + url);
});

test('搜索:搜索词为空时不发请求,给出提示', () => {
  const t = searchSandbox();
  t.ftpRef.filter = '   ';
  t.sb.ftpRunSearch();
  assert.strictEqual(t.calls.filter((c) => c && c.method).length, 0, '空词不应发请求');
  assert.ok(t.calls.some((c) => String(c).indexOf('err:') === 0), '空词应提示');
});

test('搜索:搜索中重复触发被忽略,结果回来后才放行', () => {
  const t = searchSandbox();
  t.sb.ftpRunSearch();
  const first = t.calls.filter((c) => c && c.method).length;
  assert.strictEqual(first, 1);
  // 此时 searching=true(请求已发出未回调),再点不应重复发
  t.sb.ftpRunSearch();
  assert.strictEqual(t.calls.filter((c) => c && c.method).length, 1, '搜索中不应重复发请求');
});

test('搜索结果渲染:标注截断与超时,并输出 path:line', () => {
  const t = searchSandbox();
  const html = t.sb.ftpSearchResultHtml({
    matches: [
      { path: '/etc/nginx.conf', name: 'nginx.conf', isDir: false, size: 10, line: 0, text: '' },
      { path: '/etc/site.conf', name: 'site.conf', isDir: false, size: 20, line: 42, text: 'server_name x;' }
    ],
    limited: true, timedOut: true
  });
  assert.ok(html.indexOf('找到 2 条') > 0, '缺少计数');
  assert.ok(html.indexOf('截断') > 0, '缺少截断提示');
  assert.ok(html.indexOf('超时') > 0, '缺少超时提示');
  assert.ok(html.indexOf('/etc/site.conf:42') > 0, '缺 path:line');
});

test('搜索结果渲染:零命中显示空态而不是空白', () => {
  const t = searchSandbox();
  const html = t.sb.ftpSearchResultHtml({ matches: [], limited: false, timedOut: false });
  assert.ok(html.indexOf('找到 0 条') > 0, '缺计数');
  assert.ok(html.indexOf('没有匹配') > 0, '缺空态文案');
});

test('搜索结果渲染:入参缺失不抛异常', () => {
  const t = searchSandbox();
  for (const bad of [null, undefined, {}, { matches: null }]) {
    const html = t.sb.ftpSearchResultHtml(bad);
    assert.ok(typeof html === 'string' && html.length > 0, JSON.stringify(bad) + ' 应渲染出内容');
  }
});

test('搜索:结果按 HTML 转义,不注入标记', () => {
  const t = searchSandbox();
  const sandbox = run(slice('function ftpRunSearch() {', 'function toggleFtpSelect('), {
    state: { ftp: {} },
    esc: (x) => String(x == null ? '' : x).replace(/[&<>"']/g, (c) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
  });
  const html = sandbox.ftpSearchResultHtml({
    matches: [{ path: '/x/<img src=x onerror=alert(1)>', name: '<b>bad</b>', line: 1, text: '<script>' }],
    limited: false, timedOut: false
  });
  assert.ok(html.indexOf('<img') < 0, '未转义 img 标签');
  assert.ok(html.indexOf('<script>') < 0, '未转义 script 标签');
  assert.ok(html.indexOf('&lt;img') > 0, '应转义为实体');
});

// ---------- 命令板:localStorage 存储 + 直接执行语义 ----------

// 命令板必须追加回车,否则单行命令只填进 shell 输入行不执行。
function cmdSandbox(opts) {
  opts = opts || {};
  const sent = [];
  const ls = {};
  const ws = { readyState: 1, send: (d) => sent.push(d) };
  const tab = { id: 'tab1', spec: { host: 'h', user: 'u', port: 22 }, ws: ws,
    term: { clearSelection: () => {}, focus: () => {} } };
  const sandbox = {
    WebSocket: { OPEN: 1 },
    state: { activeTabId: 'tab1', tabs: opts.tabs || [tab] },
    localStorage: {
      getItem: (k) => (k in ls ? ls[k] : null),
      setItem: (k, v) => { ls[k] = String(v); },
      removeItem: (k) => { delete ls[k]; }
    },
    setStatus: (m) => sent.push('status:' + m),
    activeTab: () => (sandbox.state.tabs.find((t) => t.id === sandbox.state.activeTabId) || null)
  };
  const src = slice('var CMD_KEY =', 'function toggleCmdPane() {');
  const sb = run(src, sandbox);
  return { sb, sent, ls, sandbox, tab };
}

test('命令板:单行命令追加回车,直接执行', () => {
  const t = cmdSandbox();
  t.sb.sendCommand('df -h');
  assert.deepStrictEqual(t.sent, ['df -h\r'], '应发 "df -h\\r",实际 ' + JSON.stringify(t.sent));
});

test('命令板:多行命令归一化成 CR,且只补一个尾部回车', () => {
  const t = cmdSandbox();
  t.sb.sendCommand('cd /srv\nls -la\n');
  assert.deepStrictEqual(t.sent, ['cd /srv\rls -la\r'], '多行应归一化并去掉重复尾回车');
});

test('命令板:已有尾部 CR 不重复追加', () => {
  const t = cmdSandbox();
  t.sb.sendCommand('uptime\r');
  assert.deepStrictEqual(t.sent, ['uptime\r'], '不应变成 uptime\\r\\r');
});

test('命令板:空命令不发任何数据', () => {
  for (const bad of ['', '   ', null, undefined, '\n', '\r\n']) {
    const t = cmdSandbox();
    t.sb.sendCommand(bad);
    assert.strictEqual(t.sent.length, 0, JSON.stringify(bad) + ' 不该发送');
  }
});

test('命令板:无活动终端或未连接时给出状态提示,不静默', () => {
  const noTab = cmdSandbox({ tabs: [] });
  noTab.sb.sendCommand('ls');
  assert.strictEqual(noTab.sent.length, 1);
  assert.ok(String(noTab.sent[0]).startsWith('status:'), '应提示没有活动终端');

  const t = cmdSandbox();
  t.tab.ws.readyState = 3; // CLOSED
  t.sb.sendCommand('ls');
  assert.ok(String(t.sent[0]).startsWith('status:'), '应提示终端未连接');
});

test('命令板:按 host:port:user 分组存储,互不串台', () => {
  const t = cmdSandbox();
  t.sb.setCmdsFor({ host: 'a', user: 'root', port: 22 }, [{ name: 'n', text: 'cmd-a' }]);
  t.sb.setCmdsFor({ host: 'b', user: 'root', port: 22 }, [{ name: 'n', text: 'cmd-b' }]);
  assert.strictEqual(JSON.stringify(t.sb.cmdsFor({ host: 'a', user: 'root', port: 22 }).map((c) => c.text)), JSON.stringify(['cmd-a']));
  assert.strictEqual(JSON.stringify(t.sb.cmdsFor({ host: 'b', user: 'root', port: 22 }).map((c) => c.text)), JSON.stringify(['cmd-b']));
  assert.strictEqual(JSON.stringify(t.sb.cmdsFor({ host: 'c', user: 'root', port: 22 })), JSON.stringify([]), '未存过的目标应为空');
});

test('命令板:同一 host 下 user/port 不同也不串台', () => {
  const t = cmdSandbox();
  t.sb.setCmdsFor({ host: 'a', user: 'root', port: 22 }, [{ name: 'n', text: 'as-root-22' }]);
  t.sb.setCmdsFor({ host: 'a', user: 'deploy', port: 22 }, [{ name: 'n', text: 'as-deploy-22' }]);
  t.sb.setCmdsFor({ host: 'a', user: 'root', port: 2222 }, [{ name: 'n', text: 'as-root-2222' }]);
  const get = (spec) => JSON.stringify(t.sb.cmdsFor(spec).map((c) => c.text));
  assert.strictEqual(get({ host: 'a', user: 'root', port: 22 }), JSON.stringify(['as-root-22']));
  assert.strictEqual(get({ host: 'a', user: 'deploy', port: 22 }), JSON.stringify(['as-deploy-22']));
  assert.strictEqual(get({ host: 'a', user: 'root', port: 2222 }), JSON.stringify(['as-root-2222']));
});

test('命令板:端口缺省按 22 归一,同一目标不因缺省分家', () => {
  const t = cmdSandbox();
  t.sb.setCmdsFor({ host: 'a', user: 'root' }, [{ name: 'n', text: 'x' }]);
  assert.strictEqual(JSON.stringify(t.sb.cmdsFor({ host: 'a', user: 'root', port: 22 }).map((c) => c.text)), JSON.stringify(['x']));
});

test('命令板:条数上限 200,超出部分截断', () => {
  const t = cmdSandbox();
  const many = Array.from({ length: 260 }, (_, i) => ({ name: 'n' + i, text: 'c' + i }));
  t.sb.setCmdsFor({ host: 'a', user: 'root', port: 22 }, many);
  assert.strictEqual(t.sb.cmdsFor({ host: 'a', user: 'root', port: 22 }).length, 200);
});

test('命令板:存储损坏时回落空数组,不抛异常', () => {
  const t = cmdSandbox();
  t.ls['webssh.cmds.v1'] = '{not json';
  assert.strictEqual(JSON.stringify(t.sb.cmdsFor({ host: 'a', user: 'root', port: 22 })), JSON.stringify([]));
  t.ls['webssh.cmds.v1'] = '"a string"';
  assert.strictEqual(JSON.stringify(t.sb.cmdsFor({ host: 'a', user: 'root', port: 22 })), JSON.stringify([]));
});

test('命令板:纯 localStorage,不发任何网络请求', () => {
  const body = slice('var CMD_KEY =', 'function refreshMonitor() {');
  assert.ok(!/fetch\(/.test(body), '命令板不应发起网络请求');
  assert.ok(!/XMLHttpRequest/.test(body), '命令板不应使用 XHR');
});

// 通用护栏:任何"被调用却没定义"的标识符都让测试红。ftpNewdir 就是这么漏出去的。
test('app.js 没有被调用却未定义的函数(防断链回归)', () => {
  const stripped = APP
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/'(\\.|[^'\\])*'/g, "''")
    .replace(/"(\\.|[^"\\])*"/g, '""')
    .replace(/`(\\.|[^`\\])*`/g, '``')
    .replace(/\/\/[^\n]*/g, ' ');
  const defined = new Set([...APP.matchAll(/function\s+([A-Za-z_$][\w$]*)/g)].map((m) => m[1]));
  const vars = new Set([...stripped.matchAll(/(?:var|let|const)\s+([A-Za-z_$][\w$]*)/g)].map((m) => m[1]));
  const params = new Set(
    [...stripped.matchAll(/function\s*\(([^)]*)\)/g)]
      .flatMap((m) => m[1].split(',').map((s) => s.trim().replace(/=.*$/, '')))
      .filter(Boolean)
  );
  const kw = ['if','for','while','switch','catch','return','typeof','function','new','do','else','try','case',
    'throw','delete','void','in','of','instanceof'];
  const builtins = ['String','Number','Boolean','Object','Array','JSON','Math','Date','RegExp','Error','TypeError',
    'Promise','Map','Set','WeakMap','FormData','XMLHttpRequest','WebSocket','FileReader','Blob','File','URL',
    'URLSearchParams','DataTransfer','Event','CustomEvent','KeyboardEvent','MutationObserver','IntersectionObserver',
    'ResizeObserver','Uint8Array','Uint16Array','Uint32Array','ArrayBuffer','TextEncoder','TextDecoder','Proxy',
    'Reflect','Symbol','BigInt','Intl','Image','Response','Request','Headers','AbortController','DOMException',
    'alert','confirm','prompt','setTimeout','setInterval','clearTimeout','clearInterval','requestAnimationFrame',
    'fetch','encodeURIComponent','decodeURIComponent','parseInt','parseFloat','isNaN','isFinite','atob','btoa',
    'getComputedStyle','matchMedia','structuredClone','queueMicrotask','escape','unescape','Terminal','FitAddon',
    'SearchAddon','console','document','window','navigator','location','history','localStorage','sessionStorage',
    'performance','CSS','requestIdleCallback'];
  const known = new Set([...defined, ...vars, ...params, ...kw, ...builtins]);
  const called = [...stripped.matchAll(/(?<![.\w$])([A-Za-z_$][\w$]*)\s*\(/g)].map((m) => m[1]);
  const undef = [...new Set(called)].filter((n) => !known.has(n));
  assert.deepStrictEqual(undef, [], '存在被调用但未定义的函数: ' + undef.join(', '));
});

// ---------- 编辑器样式护栏 ----------
// 历史缺陷:行号槽是普通 div。CSS 少了 white-space:pre,浏览器把换行折叠成空格,
// 34 行行号渲染成 "1 2 3 4 ... 34" 一整行;少了 flex,槽是块级元素,会跑到文本框
// 上方而不是并排。这两条只在 CSS 里,JS 测试看不见,单独锁住。
const CSS = fs.readFileSync(path.join(__dirname, '..', 'assets', 'css', 'app.css'), 'utf8');

function cssRule(selector) {
  const at = CSS.lastIndexOf(selector + ' {');
  assert.ok(at >= 0, '找不到 CSS 规则: ' + selector);
  return CSS.slice(at, CSS.indexOf('}', at));
}

test('行号槽保留换行且与文本框并排,字号行高一致', () => {
  const gutter = cssRule('.ftp-edit-gutter');
  assert.match(gutter, /white-space:\s*pre\b/, '行号槽缺 white-space: pre,换行会被折叠成一行');
  assert.match(gutter, /flex:\s*0 0 auto/, '行号槽必须固定宽度,不能参与伸缩');
  assert.match(gutter, /overflow:\s*hidden/, '行号槽必须裁掉溢出');

  const wrap = cssRule('.ftp-edit-wrap');
  assert.match(wrap, /display:\s*flex/, '.ftp-edit-wrap 必须是 flex,否则行号槽会挤到文本框上方');
  assert.match(wrap, /align-items:\s*stretch/, '需要 stretch 让行号槽与文本框等高');

  // 行号与正文同行高,滚动时才不会逐渐错位
  const font = /\n\s*font:\s*([^;]+);/.exec(gutter);
  assert.ok(font, '行号槽未声明 font');
  const content = cssRule('.ftp-edit-content');
  const contentFont = /\n\s*font:\s*([^;]+);/.exec(content);
  assert.ok(contentFont, '文本框未声明 font');
  const sizeOf = (v) => v.trim().split('/')[0].trim();
  const lineOf = (v) => (v.includes('/') ? v.split('/')[1].trim().split(/\s+/)[0] : '');
  assert.strictEqual(sizeOf(font[1]), sizeOf(contentFont[1]), '行号与正文的字号必须一致');
  assert.strictEqual(lineOf(font[1]), lineOf(contentFont[1]), '行号与正文的行高必须一致');
});

for (const authType of ['password', 'key']) {
  test('快速连接复用首次会话，已保存空密码与临时私钥不进入新标签 URL: ' + authType, async () => {
    const fields = { 'home-err': { style: {} }, 'h-savepass': { checked: authType === 'password' } };
    fields['h-protocol-ttyd'] = { checked: false };
    for (const [id, value] of Object.entries({ name: '', host: 'vps.example', user: 'root', port: '22',
      auth: authType, pass: '', key: 'sample-pem', passphrase: 'sample-phrase', cmd: '' })) fields['h-' + id] = { value };
    const requests = [];
    let opened;
    const sb = run(storageCode + slice('function hostIdentity(', 'function openEditor(id) {'), {
      AbortController, setTimeout, clearTimeout,
      LS_KEY: 'webssh.conns.v1', LS_HOST_PREFIX: 'webssh.hostkey.', LS_PASS_PREFIX: 'webssh.pass.',
      localStorage: memoryStorage(), sessionPwdMap: {}, state: { conns: [] }, uid: () => 'c1',
      el: id => fields[id], showErr: (_, msg) => assert.fail(msg), confirm: () => true,
      parseApiResponse: r => r, fetch: async (url, opts) => {
        assert.equal(url, '/api/session');
        requests.push(JSON.parse(opts.body));
        return requests.length === 1 ? { ok: false, status: 428, j: { fingerprint } } :
          { ok: true, j: { token: 'already-connected', fingerprint } };
      },
      openTerminal: (spec, conn, sess) => { opened = { spec, conn, sess }; },
      window: { open: () => assert.fail('不应为已建立的会话再次开窗拨号') }
    });
    sb.quickConnect();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(requests.length, 2);
    assert.deepEqual(requests[0], { host: 'vps.example', port: 22, user: 'root', authType: 'password' });
    assert.equal(requests[1].fingerprint, fingerprint);
    assert.equal(opened.sess.token, 'already-connected');
    if (authType === 'password') {
      assert.equal(requests[1].password, '');
      assert.equal(sb.localStorage.getItem('webssh.pass.c1'), '');
      assert.equal(sb.state.conns[0].hasPass, true);
    } else {
      assert.equal(opened.spec.privateKey, fields['h-key'].value);
      assert.equal(sb.getSessionKey('c1').privateKey, fields['h-key'].value);
      assert.doesNotMatch(sb.localStorage.getItem(sb.LS_KEY), /sample-|privateKey|passphrase|keyName/);
      assert.equal(sb.state.conns[0].privateKey, undefined);
      assert.equal(sb.state.conns[0].passphrase, undefined);
    }
  });
}

test('已保存的空密码连接可继续打开终端', () => {
  let opened;
  const sb = run(slice('function specFromConn(conn) {', 'function openConnNewTab(') + slice('function connect(id) {', 'function openTerminal(spec, conn) {'), {
    state: { conns: [{ id: 'c-empty', name: 'VPS', host: 'vps.example', user: 'root', port: 22, authType: 'password', savePass: true, hasPass: true }] },
    LS_PASS_PREFIX: 'webssh.pass.',
    localStorage: { getItem: () => '' }, getSavedPass: () => '',
    openTerminal: (spec, conn) => { opened = { spec, conn }; }, alert: () => {}, openEditor: () => {}
  });
  sb.connect('c-empty');
  assert.equal(opened.spec.password, '');
});

test('新标签页启动时把空密码识别为有效的密码认证凭据', () => {
  let opened;
  const payload = encodeURIComponent(JSON.stringify({
    name: 'VPS', host: 'vps.example', user: 'root', authType: 'password', password: ''
  }));
  run(slice('var hashConn = null;', '})();'), {
    location: { hash: '#conn=' + payload, search: '' },
    openTerminal: (spec, conn) => { opened = { spec, conn }; },
    renderHome: () => assert.fail('空密码连接不应回到首页')
  });
  assert.equal(opened.spec.password, '');
});
