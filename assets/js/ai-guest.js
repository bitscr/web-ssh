// A guest page never loads the workbench, its connection list or its credentials.
(function () {
  'use strict';
  var form = document.getElementById('proposal');
  var command = document.getElementById('command');
  var submit = document.getElementById('submit');
  var retry = document.getElementById('retry');
  var progress = document.getElementById('progress');
  var output = document.getElementById('result');
  var pair = document.getElementById('pair');
  var code = document.getElementById('pair-code');
  // The link and short confirmation code are not a session credential.
  // Keep the client capability only in this page's closure, never in the DOM.
  var clientKey = '', paired = false;
  var receipt = '';
  var preference = 'wait=5';

  function clearPairCode() {
    if (code) { code.textContent = ''; code.hidden = true; }
  }

  async function request() {
    retry.hidden = true;
    try {
      var payload;
      if (receipt) payload = { receipt: receipt };
      else if (pair && !paired) payload = { pair: 'request' };
      else payload = { command: command.value, clientKey: clientKey || undefined };
      var response = await fetch(location.pathname, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Prefer: preference },
        referrerPolicy: 'strict-origin', redirect: 'error',
        signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(10000) : undefined,
        body: JSON.stringify(payload)
      });
      var job = await response.json();
      if (!response.ok) {
        progress.textContent = job.error || '请求失败';
        if (response.status === 410) {
          clearPairCode(); clientKey = receipt = ''; paired = false;
          form.hidden = true; if (pair) pair.hidden = true;
          return;
        }
        if (response.status === 404) { receipt = ''; clearPairCode(); }
        retry.hidden = !receipt;
      } else if (job.state === 'pending' || job.state === 'running') {
        receipt = job.receipt;
        if (job.pairing) {
          if (job.clientKey && job.pairCode) {
            clientKey = job.clientKey;
            code.textContent = '配对码：' + job.pairCode;
            code.hidden = false;
          }
          progress.textContent = '等待授权，请只把配对码告知终端所有者。';
        } else {
          progress.textContent = job.state === 'pending' ? '等待终端所有者批准…' : '已批准，正在执行…';
        }
        // The gateway waits for a change on the receipt. If a proxy strips
        // the preference, fall back to polling rather than a tight loop.
        if (response.headers.get('Preference-Applied') === preference) request();
        else setTimeout(request, 2000);
        return;
      } else if (job.state === 'paired' && pair && clientKey) {
        receipt = ''; paired = true;
        clearPairCode(); pair.hidden = true; form.hidden = false;
        progress.textContent = '已授权，命令将直接执行。请勿刷新此页。';
      } else if (job.state === 'done') {
        var result = job.result;
        progress.textContent = (result.error || '执行结束 · 退出码 ' + result.exitCode) + (result.truncated ? ' · 输出已截断' : '');
        output.textContent = result.output || '（无输出）';
        output.hidden = false;
        receipt = '';
      } else if (job.state === 'rejected') {
        progress.textContent = '终端所有者已拒绝，命令未执行。';
        receipt = clientKey = ''; clearPairCode();
      } else { throw new Error('unexpected response'); }
    } catch (err) {
      progress.textContent = receipt ? '查询失败，请重新查询。' : '未收到回执，请先与终端所有者确认，避免重复提交。';
      retry.hidden = !receipt;
    }
    submit.disabled = command.disabled = !!receipt;
    if (pair) pair.disabled = !!receipt;
  }

  if (pair) {
    pair.addEventListener('click', function () {
      if (pair.disabled || paired || receipt) return;
      pair.disabled = true;
      progress.textContent = '正在申请配对…';
      request();
    });
    if (globalThis.isSecureContext === false) {
      pair.disabled = true;
      progress.textContent = '会话授权需要 HTTPS 或本机安全环境。';
    }
  }
  retry.addEventListener('click', request);
  form.addEventListener('submit', function (e) {
    e.preventDefault();
    if (submit.disabled || (pair && !paired) || !command.value.trim()) return;
    submit.disabled = command.disabled = true;
    output.hidden = true;
    output.textContent = '';
    progress.textContent = paired ? '正在执行…' : '正在提交…';
    request();
  });
})();
