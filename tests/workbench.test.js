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

test('内嵌与弹窗两套形态都渲染了 mkfile/paste/dropzone/uploads 容器', () => {
  for (const id of ['ftp-mkfile', 'ftp-paste', 'ftp-dropzone', 'ftp-uploads']) {
    const n = (APP.match(new RegExp('id="' + id + '"', 'g')) || []).length;
    assert.ok(n >= 2, id + ' 只出现 ' + n + ' 次,两套形态都应渲染');
  }
});

test('mkfile/paste/dropzone 三个控件在绑定段里都接上了真函数', () => {
  const bind = slice("var refreshBtn = el('ftp-refresh')", '建立 SFTP 会话');
  assert.ok(bind.includes("el('ftp-mkfile')"), 'mkfile 按钮未被引用');
  assert.ok(bind.includes('ftpMkfile()'), 'mkfile 按钮未接 ftpMkfile');
  assert.ok(bind.includes("el('ftp-paste')"), 'paste 按钮未被引用');
  assert.ok(bind.includes('ftpPaste()'), 'paste 按钮未接 ftpPaste');
  assert.ok(bind.includes("bindFtpDropzone(el('ftp-dropzone'))"), 'dropzone 未接 bindFtpDropzone');
});

test('bindFtpDropzone 完整处理四个拖拽事件', () => {
  const body = slice('function bindFtpDropzone(zone) {', 'function hasFiles(');
  for (const ev of ['dragenter', 'dragover', 'dragleave', 'drop']) {
    assert.ok(body.includes("'" + ev + "'"), 'bindFtpDropzone 缺少 ' + ev);
  }
  // drop 接到 ftpUploadFiles(带 state.ftp 守卫 + 统一落到当前目录),
  // 它再逐个调 uploadOneFile,见下方 XHR 测试。
  assert.ok(body.includes('ftpUploadFiles(files)'), 'drop 未接上传');
  const fanout = slice('function ftpUploadFiles(files) {', '// 单文件上传,带进度条');
  assert.ok(fanout.includes('uploadOneFile(file, dir)'), 'ftpUploadFiles 未逐个接 uploadOneFile');
});

test('上传走 XHR,旧的 fetch 上传路径已移除', () => {
  const body = slice('function uploadOneFile(file, dir) {', 'function showFtpErr(');
  assert.ok(body.includes('new XMLHttpRequest()'), '上传未使用 XHR');
  assert.ok(body.includes("xhr.upload.addEventListener('progress'"), '未监听上传进度');
  assert.ok(!body.includes("fetch('/api/sftp/upload'"), '旧 fetch 上传路径仍存在');
});

test('编辑器:Tab 缩进/Ctrl+S/未保存提醒/行号 都接到了真实 DOM 事件', () => {
  const body = slice('function openFtpEditor(path, content, size) {', 'function showFtpEditorErr(');
  assert.ok(body.includes("'keydown'"), '编辑器未监听 keydown');
  assert.ok(body.includes("e.key === 'Tab'"), '未处理 Tab');
  assert.ok(body.includes("e.key.toLowerCase() === 's'"), '未处理 Ctrl+S');
  assert.ok(body.includes('applyIndent('), '未调用 applyIndent');
  assert.ok(body.includes('beforeunload'), '未加刷新页面的未保存提醒');
  assert.ok(body.includes('ftp-edit-gutter'), '无行号槽位');
  assert.ok(body.includes('setRangeText'), '未用 setRangeText 保持光标位置');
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

test('closeFtp 支持 keepState:只拆 UI 保留会话,资源条继续可用', () => {
  const body = slice('function closeFtp(', 'function ftpReady(');
  assert.ok(body.includes('keepState'), 'closeFtp 不支持 keepState');
  assert.ok(body.includes('state.ftp = null'), 'closeFtp 未清理 state');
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
  const body = slice('function ftpItemHtml(', 'function ftpIconbarHtml(');
  assert.ok(body.includes('ftp-item-icon'), '缺少图标槽');
  assert.ok(body.includes('ftp-item-main'), '缺少名称/元信息堆叠容器');
  assert.ok(body.includes('ftp-item-name'), '缺少名称');
  assert.ok(body.includes('ftp-item-meta'), '缺少元信息行');
  assert.ok(body.includes('ftp-item-more'), '缺少悬停操作区');
});

test('图标工具栏含 komari 的那组动作(新建文件/文件夹/上传/下载/重命名/删除)', () => {
  const bar = slice('function ftpIconbarHtml(nSel) {', 'function ftpContextBlankItems() {');
  for (const act of ['mkfile', 'newdir', 'upload', 'download', 'rename', 'del']) {
    assert.ok(bar.includes('data-act="' + act + '"'), '工具栏缺少 ' + act);
  }
  assert.ok(bar.includes('sep'), '工具栏缺少分组分隔线');
});

test('右键菜单分空白区与文件两级,动作集合与 komari 对齐', () => {
  const blank = slice('function ftpContextBlankItems() {', 'function ftpContextFileItems(');
  for (const act of ['mkfile', 'newdir', 'upload', 'paste', 'refresh']) {
    assert.ok(blank.includes(act), '空白区菜单缺少 ' + act);
  }
  const file = slice('function ftpContextFileItems(', 'function showFtpContext(x, y, isBlank) {');
  for (const act of ['download', 'copy', 'path', 'cut', 'paste', 'rename', 'del']) {
    assert.ok(file.includes(act), '文件菜单缺少 ' + act);
  }
});

test('文件管理器支持 F2 重命名与内联重命名输入框', () => {
  const body = slice("var body = el('ftp-body')", 'function ftpItemHtml(');
  assert.ok(body.includes("'F2'"), '未处理 F2 重命名');
  const rename = slice('function ftpRename(path) {', 'function ftpDelete(');
  assert.ok(rename.includes('ftp-rename-input'), '内联重命名输入框缺失');
});

test('空白区/文件两套右键入口都接上,且列表区有独立的空白右键', () => {
  const body = slice("var body = el('ftp-body')", 'function ftpItemHtml(');
  assert.ok(body.includes('showFtpContext(e.clientX, e.clientY, true)'), '未挂空白区菜单');
  assert.ok(body.includes('showFtpContext(e.clientX, e.clientY, false)'), '未挂文件菜单');
});
