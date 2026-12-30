'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync('assets/js/app.js', 'utf8');
const guest = fs.readFileSync('assets/js/ai-guest.js', 'utf8');
const tick = () => new Promise(resolve => setImmediate(resolve));
const link = 'a'.repeat(32);
const expiry = '2026-12-29T14:00:00Z';
const fingerprint = 'SHA256:' + 'A'.repeat(43);

function nodesFrom(path) {
  const ids = [...fs.readFileSync(path, 'utf8').matchAll(/ id="([^"]+)"/g)];
  return Object.fromEntries(ids.map(([, id]) => [id, Object.assign(new EventTarget(), {
    classList: { toggle() {} }, textContent: '', value: '', open: false,
    showModal() { this.open = true; }, close() { this.open = false; this.onclose?.(); }
  })]));
}

function workbench() {
  const nodes = nodesFrom('assets/index.html');
  nodes['btn-ai'] = { classList: { toggle() {} } };
  nodes['ai-label'] = {};
  const requests = [], copied = [], timers = new Map();
  const sb = {
    window: new EventTarget(), document: Object.assign(new EventTarget(), { getElementById: id => nodes[id] }),
    location: { origin: 'https://gateway.test', search: '?pass=unrelated', hash: '#conn=unrelated' },
    navigator: { clipboard: { writeText: async text => copied.push(text) } },
    localStorage: { getItem: () => null, setItem: () => assert.fail('AI capabilities must not persist') },
    setTimeout(fn) { timers.set(fn, true); return fn; }, clearTimeout(fn) { timers.delete(fn); },
    WebSocket: { OPEN: 1 },
    async fetch(path, opts) {
      const req = JSON.parse(opts.body);
      requests.push({ path, req });
      const reply = await sb.reply(req);
      const status = reply.status || 200;
      return { ok: status === 200, status, text: () => Promise.resolve(JSON.stringify(reply)) };
    },
    reply: () => ({ link, expires: expiry })
  };
  vm.createContext(sb);
  vm.runInContext(source.slice(source.indexOf("'use strict';"), source.indexOf('// ---------- 启动 ----------')), sb);
  sb.renderTabbar = () => sb.renderAI(sb.activeTab());
  const tab = { id: 'one', spec: { host: 'test', user: 'dev', fingerprint, privateKey: 'sample-key' },
    status: 'open', ws: { readyState: 1 }, fingerprint,
    sess: { fingerprint, reviewKey: 'owner-key', token: 'old-session' } };
  sb.state.tabs = [tab]; sb.state.activeTabId = tab.id;
  return { sb, tab, nodes, requests, copied, timers };
}

test('AI 链接只由已验证终端显式生成，不带原页面的参数、主机或审批凭据', async () => {
  const { sb, tab, nodes, requests, copied } = workbench();
  tab.status = 'closed'; sb.openAI();
  assert.equal(tab.ai, undefined);
  tab.status = 'open'; tab.fingerprint = ''; sb.openAI();
  assert.equal(tab.ai, undefined);
  tab.fingerprint = fingerprint; sb.openAI();
  assert.equal(nodes['ai-access'].value, 'review');
  assert.equal(requests.length, 0);
  nodes['ai-create'].onclick(); await tick();
  assert.equal(requests[0].path, '/api/ai');
  assert.equal(requests[0].req.checks, false);
  assert.doesNotMatch(JSON.stringify(requests), /sample-key|privateKey|fingerprint|host|user/);
  await nodes['ai-copy'].onclick();
  assert.deepEqual(copied, ['https://gateway.test/ai/' + link]);
  nodes['ai-hide'].onclick();
  assert.equal(nodes['ai-url'].value, '');
  assert.equal(tab.ai.link, link);
  sb.openAI();
  assert.equal(nodes['ai-url'].value, copied[0]);
  nodes['ai-revoke'].onclick(); await tick();
  assert.equal(nodes['ai-url'].value, '');
  assert.equal(tab.ai.session, null);
});

test('复制提示词只包含一句说明和当前链接，不要求填写任务，也不带授权或终端信息', async () => {
  for (const mode of [{}, { checks: true }, { pairMode: true }, { pairMode: true, paired: true }]) {
    const { sb, tab, nodes, requests, copied } = workbench();
    assert.equal(nodes['ai-task'], undefined);
    sb.openAI();
    const copy = nodes['ai-copy-prompt'];
    await copy.onclick();
    assert.equal(copied.length, 0);
    sb.reply = () => ({ link, expires: expiry, ...mode });
    await sb.aiAction(tab, 'create');
    const expected = '这是我的 VPS 协作链接，你可以通过这个网页连接并操作 VPS：\nhttps://gateway.test/ai/' + link;
    assert.equal(nodes['ai-prompt'].value, expected);
    await copy.onclick();
    assert.deepEqual(copied, [expected]);
    assert.equal(requests.length, 1);
    nodes['ai-hide'].onclick();
    assert.equal(nodes['ai-prompt'].value, '');
    sb.openAI();
    assert.equal(nodes['ai-prompt'].value, expected);
    await sb.aiAction(tab, 'revoke');
    assert.equal(nodes['ai-prompt'].value, '');
  }
});

test('剪贴板被拒绝时自动选中完整提示词，方便手动复制', async () => {
  const { sb, tab, nodes } = workbench();
  sb.openAI();
  await sb.aiAction(tab, 'create');
  sb.navigator.clipboard.writeText = async () => { throw new Error('denied'); };
  let selected = false;
  nodes['ai-prompt'].focus = () => {};
  nodes['ai-prompt'].select = () => { selected = true; };
  await nodes['ai-copy-prompt'].onclick();
  assert.ok(selected);
  assert.equal(nodes['ai-copy-prompt'].textContent, '请手动复制');
});

test('浏览器网络恢复时仍用原审批会话；离线、重连和迟到的轮询不改变审批目标', async () => {
  const { sb, nodes, tab, requests, timers } = workbench();
  sb.openAI(); nodes['ai-access'].value = 'checks';
  await sb.aiAction(tab, 'create');
  assert.equal(requests[0].req.checks, true);
  assert.equal(timers.size, 1);
  tab.status = 'closed'; tab.sess = null;
  sb.reply = () => { throw new Error('offline'); };
  await sb.aiAction(tab, 'status');
  assert.equal(tab.ai.link, link);
  assert.equal(timers.size, 1);
  assert.match(nodes['ai-error'].textContent, /offline/);
  const job = { state: 'pending', command: 'echo <script>', receipt: 'one' };
  sb.reply = () => ({ link, expires: expiry, job });
  sb.window.dispatchEvent(new Event('online')); await tick();
  assert.equal(nodes['btn-ai'].disabled, false);
  assert.equal(nodes['ai-command'].textContent, job.command);
  assert.equal(nodes['ai-approve'].disabled, false);
  nodes['ai-hide'].onclick(); sb.openAI();
  assert.equal(nodes['ai-command'].textContent, job.command);
  const oldApprove = nodes['ai-approve'].onclick;
  job.receipt = 'two'; job.command = 'pwd';
  await sb.aiAction(tab, 'status');
  oldApprove(); await tick();
  assert.equal(requests.at(-1).req.action, 'status');
  tab.sess = { fingerprint, reviewKey: 'new-owner', token: 'replacement-session' };
  tab.status = 'open';
  let release;
  sb.reply = () => new Promise(resolve => { release = resolve; });
  const poll = sb.aiAction(tab, 'status');
  sb.reply = () => ({ link, expires: expiry, job: { ...job, state: 'running' } });
  nodes['ai-approve'].onclick(); await tick();
  const approval = requests.at(-1).req;
  assert.equal(approval.action, 'approve');
  assert.equal(approval.receipt, 'two');
  assert.equal(approval.token, 'old-session');
  assert.equal(approval.reviewKey, 'owner-key');
  assert.ok(!('command' in approval));
  release({ link, expires: expiry, job }); await poll;
  assert.equal(tab.ai.job.state, 'running');
  sb.stopAI(tab); await tick();
  assert.equal(timers.size, 0);
  assert.equal(requests.at(-1).req.action, 'approve', '关闭工作台不能自动撤销独立授权');
  assert.equal(tab.ai, null);
});

test('协作链接到期停止轮询并清除旧命令、链接和审批操作', async () => {
  const { sb, nodes, tab, timers } = workbench();
  sb.openAI(); await sb.aiAction(tab, 'create');
  sb.reply = () => ({ status: 410 });
  await sb.aiAction(tab, 'status');
  assert.equal(nodes['ai-url'].value, '');
  assert.equal(nodes['ai-prompt'].value, '');
  assert.equal(nodes['ai-command'].textContent, '');
  assert.equal(nodes['ai-approve'].onclick, null);
  assert.equal(timers.size, 0);
  assert.equal(tab.ai.session, null);
});

test('访客页仅显式提交一次，查询只用回执，输出按文本显示', async () => {
  const nodes = nodesFrom('assets/ai.html'), calls = [], timers = [];
  delete nodes.pair; // not rendered by the Go template in review mode
  const responses = [ { state: 'pending', receipt: 'r' }, { state: 'running', receipt: 'r' },
    { state: 'done', result: { exitCode: 0, output: '<script>example</script>', truncated: true } } ];
  const sb = {
    location: { pathname: '/ai/' + link }, document: { getElementById: id => nodes[id] },
    setTimeout: fn => timers.push(fn),
    fetch: async (path, opts) => {
      assert.equal(path, '/ai/' + link); assert.equal(opts.method, 'POST');
      calls.push(JSON.parse(opts.body));
      return { ok: true, json: async () => responses.shift() };
    }
  };
  vm.runInNewContext(guest, sb);
  assert.equal(calls.length, 0);
  nodes.command.value = 'uptime';
  nodes.proposal.dispatchEvent(new Event('submit')); await tick();
  nodes.proposal.dispatchEvent(new Event('submit')); await tick();
  assert.equal(calls.length, 1);
  await timers.shift()(); await timers.shift()();
  assert.deepEqual(calls, [{command: 'uptime'}, {receipt: 'r'}, {receipt: 'r'}]);
  assert.equal(nodes.result.textContent, '<script>example</script>');
  assert.match(nodes.progress.textContent, /截断/);
  assert.equal(nodes.submit.disabled, false);
});

test('完整权限必须显式选择、核对本次回执并二次确认，授权后显示权限和最近命令', async () => {
  const { sb, nodes, tab, requests } = workbench();
  sb.openAI();
  nodes['ai-access'].value = 'pair';
  nodes['ai-access'].onchange();
  assert.match(nodes['ai-access-hint'].textContent, /root/);
  const job = { pairing: true, receipt: 'pair-id', state: 'pending' };
  sb.reply = () => ({ link, expires: expiry, pairMode: true, paired: false, job });
  await sb.aiAction(tab, 'create');
  assert.equal(requests[0].req.pairMode, true);
  assert.equal(requests[0].req.checks, false);
  assert.equal(nodes['ai-approve'].hidden, true);
  assert.equal(nodes['ai-approve'].onclick, null);
  assert.equal(nodes['ai-grant'].hidden, false);
  assert.equal(nodes['ai-pair-code'].value, '');
  let warned = false;
  sb.alert = () => { warned = true; };
  nodes['ai-grant'].onclick();
  assert.ok(warned);
  nodes['ai-pair-code'].value = 'fabc1234';
  sb.confirm = () => false;
  nodes['ai-grant'].onclick();
  assert.equal(requests.length, 1);
  sb.confirm = msg => { assert.match(msg, /全部权限/); assert.ok(msg.includes(tab.ai.target)); return true; };
  sb.reply = () => ({ link, expires: expiry, pairMode: true, paired: true, job: { ...job, state: 'paired' } });
  nodes['ai-grant'].onclick(); await tick();
  assert.equal(requests.at(-1).req.action, 'grant');
  assert.equal(requests.at(-1).req.receipt, 'pair-id');
  assert.equal(requests.at(-1).req.pairCode, 'FABC1234');
  assert.equal(nodes['ai-pair-code'].value, '');
  assert.equal(nodes['ai-review'].hidden, true);
  assert.match(nodes['ai-label'].textContent, /已授权/);
  sb.reply = () => ({ link, expires: expiry, pairMode: true, paired: true, recent: ['pwd', 'echo <script>'] });
  await sb.aiAction(tab, 'status');
  assert.equal(nodes['ai-recent'].textContent, 'pwd\necho <script>');
  assert.equal(nodes['ai-history'].hidden, false);
  await sb.aiAction(tab, 'revoke');
  assert.equal(nodes['ai-recent'].textContent, '');
  assert.equal(nodes['ai-access'].value, 'review');
  assert.equal(tab.ai.paired, false);
});

test('访客配对只在初次响应获得密钥，页面只展示配对码，后续命令携带密钥但回执查询不携带', async () => {
  const nodes = nodesFrom('assets/ai.html'), calls = [], timers = [];
  const responses = [
    { state: 'pending', pairing: true, receipt: 'r1', pairCode: '0123BEEF', clientKey: 'client-only-secret' },
    { state: 'pending', pairing: true, receipt: 'r1' },
    { state: 'paired', pairing: true, receipt: 'r1' },
    { state: 'running', receipt: 'r2' },
    { state: 'done', result: { output: 'example', exitCode: 0 } }
  ];
  nodes.proposal.hidden = true;
  vm.runInNewContext(guest, {
    location: { pathname: '/ai/' + link }, document: { getElementById: id => nodes[id] },
    setTimeout: fn => timers.push(fn),
    fetch: async (path, opts) => {
      assert.equal(path, '/ai/' + link);
      calls.push(JSON.parse(opts.body));
      return { ok: true, json: async () => responses.shift() };
    }
  });
  nodes.command.value = 'pwd';
  nodes.proposal.dispatchEvent(new Event('submit'));
  assert.equal(calls.length, 0);
  nodes.pair.dispatchEvent(new Event('click')); await tick();
  await timers.shift()();
  assert.match(nodes['pair-code'].textContent, /0123BEEF/);
  for (const node of Object.values(nodes)) assert.doesNotMatch(node.textContent + node.value, /client-only-secret/);
  await timers.shift()();
  assert.equal(nodes.proposal.hidden, false);
  assert.equal(nodes['pair-code'].textContent, '');
  nodes.proposal.dispatchEvent(new Event('submit')); await tick();
  await timers.shift()();
  assert.deepEqual(calls, [ {pair:'request'}, {receipt:'r1'}, {receipt:'r1'}, {command:'pwd',clientKey:'client-only-secret'}, {receipt:'r2'} ]);
  assert.equal(nodes.result.textContent, 'example');
});

test('续期保留原到期时间精度；重开首页无需终端凭据即可管理并撤销', async () => {
  const { sb, nodes, tab, requests } = workbench();
  const end = '2026-12-29T14:00:00.123456789Z', next = '2026-12-29T14:30:00.123456789Z';
  sb.confirm = () => true;
  sb.reply = () => ({ link, expires: end, nextExpiry: next });
  sb.openAI(); await sb.aiAction(tab,'create');
  sb.reply = () => ({ link, expires: next, nextExpiry: next });
  nodes['ai-extend'].onclick(); await tick();
  assert.equal(requests.at(-1).req.expectedExpiry,end);
  assert.equal(requests.at(-1).req.action,'extend');
  assert.equal(nodes['ai-extend'].disabled,true);
  const fresh = workbench(); fresh.sb.state.tabs = [];
  fresh.nodes['ai-add-0'] = {}; fresh.nodes['ai-end-0'] = {};
  const row = {id:'row001',target:'test@example.test:22',mode:'review',expires:end,nextExpiry:next};
  fresh.sb.reply = req => ({links:req.action === 'revoke' ? [] : [row]});
  fresh.sb.openAIManager(); await tick();
  assert.equal(fresh.requests[0].path,'/api/ai/manage');
  assert.match(fresh.nodes['ai-manager-list'].innerHTML,/test@example.test/);
  fresh.sb.confirm = () => true;
  fresh.nodes['ai-add-0'].onclick(); await tick();
  assert.deepEqual(fresh.requests.at(-1).req,{id:'row001',action:'extend',expectedExpiry:end});
  fresh.nodes['ai-end-0'].onclick(); await tick();
  assert.deepEqual(fresh.requests.at(-1).req,{id:'row001',action:'revoke'});
  assert.match(fresh.nodes['ai-manager-note'].textContent,/已撤销/);
  fresh.nodes['ai-manager'].close(); assert.equal(fresh.timers.size,0);
});
