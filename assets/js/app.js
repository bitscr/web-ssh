/* Web SSH 前端 — 原生 JS,无构建。 */
(function () {
  'use strict';

  // ---------- 存储 ----------
  // 必须在初始化 state 前赋值，否则 loadConns() 首次执行时 LS_KEY 为 undefined。
  //
  // 凭据存储模型(全部只存在浏览器 localStorage,不上服务端):
  //   webssh.conns.v1   连接列表。密码认证时不含密码;私钥认证时含 privateKey/passphrase。
  //   webssh.pass.<id>  密码认证的密码,单独键存,受"记住密码"开关控制。
  // 注意:私钥/私钥口令不做单独键,直接随 conns 持久化,所以"导出"能带出完整信息;
  // 也意味着任何能打开本浏览器开发者工具的人都能看到私钥明文。这是有意的取舍。
  var LS_KEY = 'webssh.conns.v1';
  var LS_PASS_PREFIX = 'webssh.pass.';
  var LS_PASS_SAVE = 'webssh.savePass';

  // ---------- 状态 ----------
  var state = {
    view: 'home',          // home | term
    conns: loadConns(),    // [{id,name,host,port,user,authType,hasPass,savePass,keyName,privateKey,passphrase,command}]
    active: null,          // 当前工作台标签的 {spec, token, fingerprint}
    term: null,
    ws: null,
    fit: null,
    tabs: [],              // {id,name,spec,conn,sess,term,fit,ws,search,monitorTimer}
    ftp: null              // {token, cwd, entries, selected:Set(p), clip:{mode:'copy'|'cut', paths:[]}, dragDepth}
  };

  function parseApiResponse(res) {
    return res.text().then(function (text) {
      var j;
      try {
        j = JSON.parse(text);
      } catch (e) {
        var detail = text.trim().replace(/\s+/g, ' ').slice(0, 160);
        throw new Error('服务器响应异常（HTTP ' + res.status + '）' + (detail ? '：' + detail : ''));
      }
      return { ok: res.ok, j: j };
    });
  }

  function loadConns() {
    try {
      var raw = localStorage.getItem(LS_KEY);
      return raw ? JSON.parse(raw) : [];
    } catch (e) { return []; }
  }
  function persistConns() {
    localStorage.setItem(LS_KEY, JSON.stringify(state.conns));
  }
  function savePassToLS(id, pass) {
    // 单独键存密码,配套 savePass 开关;关闭时清除
    localStorage.setItem(LS_PASS_PREFIX + id, pass);
  }
  function getSavedPass(id) {
    return localStorage.getItem(LS_PASS_PREFIX + id) || '';
  }
  function clearSavedPass(id) {
    localStorage.removeItem(LS_PASS_PREFIX + id);
  }

  // ---------- 工具 ----------
  function el(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function uid() {
    return 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  }
  function fmtSize(n) {
    if (n == null) return '-';
    if (n < 1024) return n + ' B';
    var units = ['KB', 'MB', 'GB', 'TB'];
    var i = -1;
    do { n /= 1024; i++; } while (n >= 1024 && i < units.length - 1);
    return n.toFixed(1) + ' ' + units[i];
  }
  function fmtTime(ts) {
    if (!ts) return '-';
    var d = new Date(ts * 1000);
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0') + ' ' +
      String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  }

  // ---------- 渲染 ----------
  var app = el('app');

  function renderHome() {
    state.view = 'home';
    closeAllTabs(); // 关闭全部终端标签(含 WS/term 释放)
    closeFtp(); // 回到首页时关闭文件管理器

    app.innerHTML =
      '<div class="topbar"><span class="logo">Web<b>SSH</b></span>' +
      '<span class="spacer"></span>' +
      '<button class="btn" id="btn-import" title="从导出的 JSON 备份恢复连接（纯本地解析，不经过服务端）">⬆ 导入</button>' +
      '<button class="btn" id="btn-export" title="导出本浏览器保存的全部连接信息（含密码/私钥，纯本地生成，不经过服务端）">⬇ 导出</button>' +
      '<button class="btn primary" id="btn-new">+ 新建连接</button></div>' +
      '<div class="split">' +
      '<div class="sidebar">' +
      '<div class="field"><label>已保存连接(' + state.conns.length + ')</label>' +
      '<div class="conn-list" id="conn-list">' + connListHtml() + '</div>' +
      '</div></div>' +
      '<div class="main home-main">' +
      homeFormHtml() +
      '</div>';

    // 事件
    el('btn-new').addEventListener('click', openEditor);
    el('btn-import').addEventListener('click', importLocalData);
    el('btn-export').addEventListener('click', exportLocalData);
    bindConnList();
    bindHomeForm();
    enhancePasswordFields(app);
  }

  // 已保存连接列表 HTML
  function connListHtml() {
    if (!state.conns.length) return '<div class="muted">还没有保存的连接。</div>';
    return state.conns.map(function (c) {
      return '<div class="conn-card" data-id="' + esc(c.id) + '">' +
        '<div class="actions">' +
        '<button class="btn sm act-link" data-act="link" title="生成快捷链接">🔗</button>' +
        '<button class="btn sm act-edit" data-act="edit" title="编辑">✎</button>' +
        '<button class="btn sm danger act-del" data-act="del" title="删除">✕</button>' +
        '</div>' +
        '<div class="row1"><span class="name">' + esc(c.name || c.host) + '</span>' +
        (c.authType === 'key' ? '<span class="badge badge-key">密钥</span>' : '<span class="badge">密码</span>') +
        (c.command ? '<span class="badge badge-cmd">命令</span>' : '') +
        '</div>' +
        '<div class="host">' + esc(c.user) + '@' + esc(c.host) + ':' + esc(c.port || 22) + '</div>' +
        '</div>';
    }).join('');
  }

  // 主区平铺表单(透明背景,输入框不遮)
  function homeFormHtml() {
    return '<div class="home-form">' +
      '<div class="home-form-head"><h2>快速连接</h2>' +
      '<div class="muted" style="font-size:12px">填写连接信息,点击"连接"自动保存并新开标签页</div></div>' +
      '<div class="err-banner" id="home-err" style="display:none"></div>' +
      '<div class="field"><label>名称(可留空,默认用主机名)</label>' +
      '<input type="text" id="h-name" placeholder="例如:我的 VPS" autocomplete="off"></div>' +
      '<div class="home-form-grid">' +
      '<div class="field"><label>主机地址</label>' +
      '<input type="text" id="h-host" placeholder="example.com 或 1.2.3.4" autocomplete="off"></div>' +
      '<div class="field"><label>用户名</label>' +
      '<input type="text" id="h-user" value="root" autocomplete="off"></div>' +
      '<div class="field"><label>端口</label>' +
      '<input type="number" id="h-port" min="1" max="65535" value="22"></div>' +
      '</div>' +
      '<div class="field"><label>密码</label>' +
      '<input type="password" id="h-pass" autocomplete="new-password" placeholder="SSH 密码或私钥口令">' +
      '<div class="hint">凭据仅存于本浏览器 localStorage</div></div>' +
      '<div class="field"><label>认证方式</label>' +
      '<select id="h-auth"><option value="password">密码</option><option value="key">私钥</option></select></div>' +
      '<div id="h-keywrap" class="field" style="display:none"><label>私钥(PEM/OPENSSH)</label>' +
      '<input type="file" id="h-keyfile" accept=".pem,.key,.ppk,.id_rsa,.id_ed25519">' +
      '<textarea id="h-key" rows="5" placeholder="-----BEGIN OPENSSH PRIVATE KEY-----" style="margin-top:6px"></textarea>' +
      '<div class="field" style="margin-top:6px"><label>私钥口令(可选)</label>' +
      '<input type="password" id="h-passphrase" autocomplete="new-password"></div></div>' +
      '<div class="field"><label>初始命令(可选)</label>' +
      '<input type="text" id="h-cmd" placeholder="例如:cd /var/www && ls" autocomplete="off"></div>' +
      '<label class="checkline"><input type="checkbox" id="h-savepass" checked> 记住密码</label>' +
      '<div class="home-form-actions">' +
      '<button class="btn primary btn-lg" id="h-connect">连接并在新标签页打开</button>' +
      '</div></div>';
  }

  function bindHomeForm() {
    el('h-auth').addEventListener('change', function () {
      var key = el('h-auth').value === 'key';
      el('h-keywrap').style.display = key ? '' : 'none';
    });
    var kf = el('h-keyfile');
    if (kf) kf.addEventListener('change', function (e) {
      var file = e.target.files && e.target.files[0];
      if (!file) return;
      var reader = new FileReader();
      reader.onload = function () { el('h-key').value = reader.result; };
      reader.readAsText(file);
    });
    el('h-connect').addEventListener('click', quickConnect);
    // 回车提交
    ['h-name', 'h-host', 'h-user', 'h-port', 'h-pass', 'h-cmd', 'h-passphrase'].forEach(function (id) {
      el(id).addEventListener('keydown', function (e) { if (e.key === 'Enter') quickConnect(); });
    });
  }

  // 主区快速连接:保存(成功连上后)→ 新标签页打开 → 表单文字保留
  function quickConnect() {
    var errBox = el('home-err');
    errBox.style.display = 'none';
    var name = el('h-name').value.trim();
    var host = el('h-host').value.trim();
    var user = el('h-user').value.trim() || 'root';
    var port = parseInt(el('h-port').value, 10) || 22;
    var authType = el('h-auth').value;
    var password = el('h-pass').value;
    var privateKey = el('h-key').value;
    var passphrase = el('h-passphrase').value;
    var command = el('h-cmd').value.trim();
    var savePass = el('h-savepass').checked;

    if (!host) { showErr(errBox, '主机地址不能为空'); return; }
    if (authType === 'password' && !password) { showErr(errBox, '密码不能为空'); return; }
    if (authType === 'key' && !privateKey.trim()) { showErr(errBox, '私钥不能为空'); return; }

    // 先建会话验证凭据(成功才保存)
    var spec = {
      name: name || host, host: host, port: port, user: user,
      authType: authType, command: command
    };
    if (authType === 'key') {
      spec.privateKey = privateKey; spec.passphrase = passphrase || '';
    } else {
      spec.password = password;
    }

    fetch('/api/session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(spec)
    }).then(parseApiResponse)
      .then(function (r) {
        if (!r.ok) throw new Error(r.j.error || '连接失败');

        // 保存连接到左侧列表
        var conn = {
          id: uid(), name: name || host, host: host, port: port, user: user,
          authType: authType, command: command,
          savePass: savePass
        };
        if (authType === 'password') {
          conn.hasPass = !!password;
          if (savePass && password) savePassToLS(conn.id, password);
          if (!savePass) clearSavedPass(conn.id);
        } else {
          conn.hasPass = false;
          conn.privateKey = privateKey; // 随 conns 落 localStorage,见顶部存储模型
          conn.passphrase = passphrase;
        }
        state.conns.push(conn);
        persistConns();

        // 刷新左侧列表,表单文字保留
        var list = el('conn-list');
        if (list) { list.innerHTML = connListHtml(); bindConnList(); }

        // 新标签页打开终端(带 spec,但凭据已含)
        var proto = location.protocol === 'https:' ? 'wss' : 'ws';
        var url = location.origin + location.pathname + '#conn=' + encodeURIComponent(JSON.stringify({
          name: name || host, host: host, port: port, user: user, authType: authType,
          password: password, privateKey: privateKey, passphrase: passphrase, command: command
        }));
        var w = window.open(url, '_blank');
        if (!w) { alert('浏览器阻止了新窗口打开,请允许弹窗'); return; }
      })
      .catch(function (err) {
        showErr(errBox, '连接失败: ' + err.message);
      });
  }

  function openEditor(id) {
    var existing = id ? state.conns.find(function (c) { return c.id === id; }) : null;
    var f = existing || { host: '', port: 22, user: 'root', authType: 'password', savePass: true, command: '' };
    var savedPass = existing && existing.savePass ? getSavedPass(existing.id) : '';

    var html =
      '<div class="screen open" id="editor-screen"><div class="card">' +
      '<h3>' + (existing ? '编辑连接' : '新建连接') + '</h3>' +
      '<div class="err-banner" id="editor-err" style="display:none"></div>' +
      '<div class="field"><label>名称(可留空,默认用主机名)</label>' +
      '<input type="text" id="f-name" placeholder="例如:我的 VPS" value="' + esc(f.name || '') + '"></div>' +
      '<div class="field"><label>主机地址</label>' +
      '<input type="text" id="f-host" placeholder="example.com 或 1.2.3.4" value="' + esc(f.host) + '"></div>' +
      '<div class="field" style="display:flex;gap:10px"><div style="flex:1"><label>用户名</label>' +
      '<input type="text" id="f-user" value="' + esc(f.user || 'root') + '"></div>' +
      '<div style="width:110px"><label>端口</label><input type="number" id="f-port" min="1" max="65535" value="' + esc(f.port || 22) + '"></div></div>' +
      '<div class="field"><label>认证方式</label>' +
      '<select id="f-auth"><option value="password"' + (f.authType !== 'key' ? ' selected' : '') + '>密码</option>' +
      '<option value="key"' + (f.authType === 'key' ? ' selected' : '') + '>私钥</option></select></div>' +
      '<div id="auth-pass" class="field"><label>密码</label>' +
      '<input type="password" id="f-pass" autocomplete="new-password" value="' + esc(savedPass) + '">' +
      '<div class="hint">密码仅存于本浏览器 localStorage,点击连接时才会发送到本服务</div></div>' +
      '<div id="auth-key" class="field" style="display:' + (f.authType === 'key' ? '' : 'none') + '"><label>私钥(PEM/OPENSSH)</label>' +
      '<div class="hint">粘贴私钥内容,或选择本机私钥文件自动填入</div>' +
      '<input type="file" id="f-keyfile" accept=".pem,.key,.ppk,.id_rsa,.id_ed25519" style="margin-bottom:6px">' +
      '<textarea id="f-key" rows="6" placeholder="-----BEGIN OPENSSH PRIVATE KEY-----">' + esc(f.privateKey || '') + '</textarea>' +
      '<div class="field" style="margin-top:8px;display:flex;gap:8px"><div style="flex:1"><label>私钥口令(可选)</label>' +
      '<input type="password" id="f-passphrase" value="' + esc(f.passphrase || '') + '"></div>' +
      '<div style="width:130px;align-self:flex-end"><label>&nbsp;</label>' +
      '<button type="button" class="btn sm" id="f-key-clear" style="width:100%">清空</button></div></div></div>' +
      '<div class="field"><label>登录后自动执行命令(可选)</label>' +
      '<input type="text" id="f-cmd" placeholder="例如:cd /var/www && ls" value="' + esc(f.command || '') + '"></div>' +
      '<label class="checkline"><input type="checkbox" id="f-savepass"' + (f.savePass ? ' checked' : '') + '> 保存凭据到本浏览器</label>' +
      '<div class="footer">' +
      '<button class="btn" id="f-cancel">取消</button>' +
      '<button class="btn primary" id="f-conn">' + (existing ? '保存' : '连接') + '</button>' +
      '</div></div></div>';

    // 插入屏幕层
    var old = el('editor-screen'); if (old) old.remove();
    var div = document.createElement('div');
    div.innerHTML = html;
    app.appendChild(div.firstChild);
    enhancePasswordFields(el('editor-screen'));

    el('f-auth').addEventListener('change', function () {
      var key = el('f-auth').value === 'key';
      el('auth-pass').style.display = key ? 'none' : '';
      el('auth-key').style.display = key ? '' : 'none';
    });
    el('f-cancel').addEventListener('click', function () { el('editor-screen').remove(); });
    el('f-conn').addEventListener('click', function () { submitEditor(existing); });

    // 选择本地私钥文件 → 自动读入 textarea
    var kf = el('f-keyfile');
    if (kf) {
      kf.addEventListener('change', function (e) {
        var file = e.target.files && e.target.files[0];
        if (!file) return;
        var reader = new FileReader();
        reader.onload = function () { el('f-key').value = reader.result; };
        reader.readAsText(file);
      });
    }
    // 清空私钥与口令
    var kc = el('f-key-clear');
    if (kc) {
      kc.addEventListener('click', function () {
        el('f-key').value = '';
        el('f-passphrase').value = '';
      });
    }
  }

  function submitEditor(existing) {
    var errBox = el('editor-err');
    errBox.style.display = 'none';
    var host = el('f-host').value.trim();
    var user = el('f-user').value.trim();
    var port = parseInt(el('f-port').value, 10) || 22;
    var authType = el('f-auth').value;
    var password = el('f-pass').value;
    var privateKey = el('f-key').value;
    var passphrase = el('f-passphrase').value;
    var command = el('f-cmd').value.trim();
    var name = el('f-name').value.trim() || host;
    var savePass = el('f-savepass').checked;

    if (!host) { showErr(errBox, '主机地址不能为空'); return; }
    if (!user) { showErr(errBox, '用户名不能为空'); return; }
    if (authType === 'password' && !password) { showErr(errBox, '密码不能为空'); return; }
    if (authType === 'key' && !privateKey.trim()) { showErr(errBox, '私钥不能为空'); return; }

    var conn = {
      id: existing ? existing.id : uid(),
      name: name, host: host, port: port, user: user,
      authType: authType,
      command: command,
      savePass: savePass
    };
    if (authType === 'password') {
      conn.hasPass = !!password;
      if (savePass && password) savePassToLS(conn.id, password);
      if (!savePass) clearSavedPass(conn.id);
      // password 不进 conns 记录(不落 localStorage),会话时再取
    } else {
      conn.hasPass = false;
      conn.keyName = privateKey.trim().slice(0, 40) + '...';
      conn.privateKey = privateKey;           // 随 conns 落 localStorage,见顶部存储模型
      conn.passphrase = passphrase;
    }

    if (existing) {
      var i = state.conns.findIndex(function (c) { return c.id === existing.id; });
      if (i >= 0) state.conns[i] = conn; else state.conns.push(conn);
    } else {
      state.conns.push(conn);
    }
    persistConns();
    el('editor-screen').remove();

    // 保存后立即连接(新建时);编辑时留在列表
    if (!existing) { connect(conn.id); }
    else { renderHome(); }
  }

  function showErr(box, msg) { box.textContent = msg; box.style.display = 'block'; }

  function enhancePasswordFields(root) {
    if (window.PasswordVisibility) window.PasswordVisibility.enhancePasswordFields(root);
  }

  function removeConn(id) {
    if (!confirm('删除该连接?')) return;
    clearSavedPass(id);
    state.conns = state.conns.filter(function (c) { return c.id !== id; });
    persistConns();
    renderHome();
  }

  function bindConnList() {
    app.querySelectorAll('.conn-card').forEach(function (card) {
      card.addEventListener('click', function (e) {
        if (e.target.closest('.actions')) return; // 点按钮不触发连接
        openConnNewTab(card.dataset.id);
      });
      card.querySelectorAll('.actions .btn').forEach(function (b) {
        b.addEventListener('click', function (e) {
          e.stopPropagation();
          var act = b.dataset.act;
          if (act === 'link') genLink(card.dataset.id);
          if (act === 'edit') openEditor(card.dataset.id);
          if (act === 'del') removeConn(card.dataset.id);
        });
      });
    });
  }

  // 新标签页打开已保存连接
  function openConnNewTab(id) {
    var conn = state.conns.find(function (c) { return c.id === id; });
    if (!conn) return;
    var spec = { host: conn.host, port: conn.port, user: conn.user, authType: conn.authType, command: conn.command || '' };
    if (conn.authType === 'key') {
      spec.privateKey = conn.privateKey || ''; spec.passphrase = conn.passphrase || '';
    } else {
      spec.password = conn.savePass ? getSavedPass(id) : '';
    }
    var url = location.origin + location.pathname + '#conn=' + encodeURIComponent(JSON.stringify(spec));
    var w = window.open(url, '_blank');
    if (!w) alert('浏览器阻止了新窗口打开,请允许弹窗');
  }

  // ---------- 快捷链接 ----------
  // 生成形如 ?host=&user=&port=&pass=<b64>&cmd= 的链接;打开即自动连接。
  // 密钥方式不支持(与 eooce/webssh 一致):私钥 DLL 后太长且不便共享。
  function genLink(id) {
    var conn = state.conns.find(function (c) { return c.id === id; });
    if (!conn) return;
    if (conn.authType === 'key') {
      alert('密钥方式登录不支持生成快捷链接,请改用密码方式登录');
      return;
    }
    var pass = conn.savePass ? getSavedPass(id) : '';
    if (!pass) {
      pass = prompt('输入 ' + conn.host + ' 的密码(将包含在链接中):');
      if (!pass) return;
    }
    var params = new URLSearchParams();
    params.set('host', conn.host);
    if (conn.name) params.set('name', conn.name);
    params.set('user', conn.user);
    params.set('port', conn.port || 22);
    params.set('pass', btoa(unescape(encodeURIComponent(pass)))); // UTF-8 安全 btoa
    if (conn.command) params.set('cmd', conn.command);

    var url = location.origin + location.pathname + '?' + params.toString();
    showLinkDialog(url);
  }

  function showLinkDialog(url) {
    var html =
      '<div class="screen open" id="link-screen"><div class="card">' +
      '<h3>🔗 快捷链接</h3>' +
      '<div class="err-banner" id="link-err" style="display:none"></div>' +
      '<div class="field"><label>复制此链接,任何人在浏览器打开即可直接连接:</label>' +
      '<input type="text" id="link-url" readonly value="' + esc(url) + '" style="font-family:monospace;font-size:12px">' +
      '<div class="hint">⚠️ 链接含明文密码(base64 编码),请勿在不可信渠道传播</div></div>' +
      '<div class="footer">' +
      '<button class="btn" id="link-cancel">关闭</button>' +
      '<button class="btn primary" id="link-copy">复制链接</button>' +
      '</div></div></div>';

    var old = el('link-screen'); if (old) old.remove();
    var div = document.createElement('div');
    div.innerHTML = html;
    app.appendChild(div.firstChild);

    el('link-cancel').addEventListener('click', function () { el('link-screen').remove(); });
    el('link-copy').addEventListener('click', function () {
      var input = el('link-url');
      input.select();
      try {
        navigator.clipboard.writeText(url).then(function () {
          var b = el('link-err');
          b.textContent = '已复制!'; b.style.display = 'block'; b.style.background = '#14331c'; b.style.color = '#7ee2a8'; b.style.borderColor = '#2e5a3b';
        }).catch(function () {
          document.execCommand('copy');
        });
      } catch (e) {
        document.execCommand('copy');
      }
    });
  }

  // 启动时解析 URL query 自动连接:?host=&user=&port=&pass=[b64]&cmd=
  function connectFromUrl() {
    var q = new URLSearchParams(location.search);
    var host = q.get('host'), user = q.get('user'), pass = q.get('pass');
    if (!host || !user || !pass) return;
    var port = parseInt(q.get('port'), 10) || 22;
    try {
      pass = decodeURIComponent(escape(atob(pass))); // base64 → UTF-8
    } catch (e) { /* pass 原样 */ }
    var spec = {
      name: q.get('name') || host,
      host: host, port: port, user: user,
      authType: 'password', password: pass,
      command: q.get('cmd') || ''
    };
    openTerminal(spec, { id: 'url', authType: 'password', savePass: false });
  }

  // ---------- 导出本地连接信息 ----------
  // 纯前端:数据直接来自 localStorage,用 Blob + a[download] 触发浏览器下载,
  // 全程不发起任何网络请求,服务端拿不到也存不下这些内容。
  function tsStamp() {
    var d = new Date();
    function p(n) { return String(n).padStart(2, '0'); }
    return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' +
      p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
  }

  function downloadTextFile(filename, text, mime) {
    var blob = new Blob([text], { type: (mime || 'application/json') + ';charset=utf-8' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.rel = 'noopener';
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    a.remove();
    // 立即 revoke 在部分浏览器会打断下载,延后回收
    setTimeout(function () { URL.revokeObjectURL(url); }, 10000);
  }

  function exportLocalData() {
    if (!state.conns.length) {
      alert('还没有保存的连接,没有可导出的内容。');
      return;
    }
    // 连接记录整份拷贝(含 authType/command/hasPass/keyName/privateKey/passphrase 等),
    // 密码单独存在 webssh.pass.<id>,导出时并回记录里,保证"全部信息"完整。
    var conns = state.conns.map(function (c) {
      var item = {};
      Object.keys(c).forEach(function (k) { item[k] = c[k]; });
      item.password = getSavedPass(c.id) || '';
      return item;
    });
    var payload = {
      app: 'web-ssh',
      schema: 1,
      exportedAt: new Date().toISOString(),
      origin: location.origin,
      count: conns.length,
      conns: conns
    };
    downloadTextFile('webssh-conns-' + tsStamp() + '.json', JSON.stringify(payload, null, 2));
  }

  // ---------- 导入本地连接信息 ----------
  // 与导出对称:文件在浏览器里读、在浏览器里解析,只写 localStorage,
  // 全程不发起任何网络请求,内容不会离开这台机器。
  var MAX_IMPORT_CONNS = 500;

  // 判定"同一条连接"的依据;命中即视为重复,导入时跳过而不是再堆一条
  function connSignature(c) {
    return [c.host, c.port, c.user, c.authType, c.name].join('|');
  }

  function readFileText(file, onOk, onErr) {
    var fr = new FileReader();
    fr.onload = function () { onOk(String(fr.result == null ? '' : fr.result)); };
    fr.onerror = function () { onErr('读取文件失败。'); };
    fr.readAsText(file);
  }

  // 校验并规范化备份内容,返回 {ok:true, conns:[...]} 或 {ok:false, reason:'...'}
  function parseImportPayload(text) {
    var obj;
    try { obj = JSON.parse(text); }
    catch (e) { return { ok: false, reason: '不是合法的 JSON 文件。' }; }
    if (!obj || typeof obj !== 'object') return { ok: false, reason: '文件内容不是对象。' };
    if (obj.app !== 'web-ssh') return { ok: false, reason: '这不是 Web SSH 导出的备份文件。' };
    if (!Array.isArray(obj.conns)) return { ok: false, reason: '备份里没有连接列表。' };
    if (obj.conns.length > MAX_IMPORT_CONNS) {
      return { ok: false, reason: '备份含 ' + obj.conns.length + ' 条连接,超过 ' + MAX_IMPORT_CONNS + ' 条上限。' };
    }
    var conns = [];
    obj.conns.forEach(function (src) {
      if (!src || typeof src !== 'object') return;
      var host = String(src.host == null ? '' : src.host).trim();
      if (!host) return;                        // 没有主机地址的记录直接丢弃
      var item = {};
      Object.keys(src).forEach(function (k) { if (k !== 'password') item[k] = src[k]; });
      item.host = host;
      item.port = parseInt(item.port, 10) || 22;
      item.user = String(item.user == null ? '' : item.user);
      item.authType = item.authType === 'key' ? 'key' : 'password';
      item.name = (item.name == null || item.name === '') ? host : String(item.name);
      item.command = String(item.command == null ? '' : item.command);
      item.password = typeof src.password === 'string' ? src.password : '';
      conns.push(item);
    });
    if (!conns.length) return { ok: false, reason: '备份里没有可用的连接记录。' };
    return { ok: true, conns: conns };
  }

  // 写进 state.conns 与 localStorage。密码按存储模型拆到独立键,不进 conns 记录。
  function applyImportedConns(items) {
    var seen = {};
    var takenIds = {};
    state.conns.forEach(function (c) {
      seen[connSignature(c)] = true;
      takenIds[c.id] = true;
    });
    var added = 0, skipped = 0;
    items.forEach(function (item) {
      if (seen[connSignature(item)]) { skipped++; return; }
      var rec = {};
      Object.keys(item).forEach(function (k) { if (k !== 'password') rec[k] = item[k]; });
      if (!rec.id || takenIds[rec.id]) rec.id = uid();   // id 冲突就换新的,绝不覆盖已有记录
      takenIds[rec.id] = true;
      if (rec.authType === 'password') {
        rec.hasPass = !!item.password;
        rec.savePass = item.savePass !== false && !!item.password;
        if (item.password) savePassToLS(rec.id, item.password); else clearSavedPass(rec.id);
      } else {
        rec.hasPass = false;                              // 与新建密钥连接时保持一致
      }
      state.conns.push(rec);
      seen[connSignature(rec)] = true;
      added++;
    });
    return { added: added, skipped: skipped };
  }

  function importLocalData() {
    var input = document.createElement('input');
    input.type = 'file';
    input.accept = '.json,application/json';
    input.style.display = 'none';
    document.body.appendChild(input);
    input.addEventListener('change', function () {
      var file = input.files && input.files[0];
      input.remove();
      if (!file) return;
      readFileText(file, function (text) {
        var parsed = parseImportPayload(text);
        if (!parsed.ok) { alert('导入失败:' + parsed.reason); return; }
        // 先算清楚会跳过多少条,让用户确认后再动本地数据
        var sig = {};
        state.conns.forEach(function (c) { sig[connSignature(c)] = true; });
        var dup = parsed.conns.filter(function (c) { return sig[connSignature(c)]; }).length;
        var fresh = parsed.conns.length - dup;
        if (!fresh) {
          alert('备份里的 ' + parsed.conns.length + ' 条连接都已存在,没有需要导入的内容。');
          return;
        }
        if (!confirm('将导入 ' + fresh + ' 条连接' + (dup ? '(跳过 ' + dup + ' 条已存在的)' : '') + '。继续?')) return;
        var r = applyImportedConns(parsed.conns);
        persistConns();
        renderHome();
        alert('导入完成:新增 ' + r.added + ' 条' + (r.skipped ? ',跳过 ' + r.skipped + ' 条已存在的' : '') + '。');
      }, function (reason) { alert('导入失败:' + reason); });
    });
    input.click();
  }

  // ---------- 连接 ----------
  function connect(id) {
    var conn = state.conns.find(function (c) { return c.id === id; });
    if (!conn) return;

    // 组装连接规范
    var spec = {
      name: conn.name,
      host: conn.host,
      port: conn.port,
      user: conn.user
    };
    if (conn.authType === 'key') {
      spec.authType = 'key';
      spec.privateKey = conn.privateKey;   // 内存
      spec.passphrase = conn.passphrase || '';
    } else {
      spec.authType = 'password';
      spec.password = conn.savePass ? getSavedPass(id) : sessionPwd(id);
      if (!spec.password) { alert('没有该连接的密码(未保存凭据)。请编辑连接并输入密码。'); openEditor(id); return; }
    }

    // 进入连接中界面
    openTerminal(spec, conn);
  }

  // 临时输入的密码(未勾选保存时,每次连接弹窗输入)
  var sessionPwdMap = {};
  function sessionPwd(id) {
    if (sessionPwdMap[id] !== undefined) return sessionPwdMap[id];
    var p = prompt('输入 ' + id + ' 的 SSH 密码:');
    sessionPwdMap[id] = p || '';
    return sessionPwdMap[id];
  }

  function openTerminal(spec, conn) {
    state.view = 'term';
    if (!el('wb-tabbar')) renderWorkbenchShell();
    addTab(spec, conn || null);
  }

  // ---------- 工作台外壳 ----------
  function renderWorkbenchShell() {
    var desktop = window.innerWidth >= 900;
    var filesBtn = desktop ? '' :
      '<button class="btn" id="btn-files" title="SFTP 文件管理">📁 文件</button>';

    app.innerHTML =
      '<div class="topbar">' +
      '<button class="btn" id="btn-back">‹ 返回</button>' +
      '<span class="spacer"></span>' +
      '<button class="btn" id="btn-search" title="搜索回滚缓冲 (Ctrl+F)">🔍 搜索</button>' +
      '<button class="btn" id="btn-newtab" title="新建终端标签">＋ 终端</button>' +
      filesBtn +
      '<button class="btn" id="btn-monitor" title="显示/隐藏资源条">📊 资源</button>' +
      '<span id="status" class="muted" style="font-size:12px"></span>' +
      '</div>' +
      '<div class="wb-search" id="wb-search" style="display:none">' +
      '<input type="text" id="wb-search-input" placeholder="在回滚缓冲中搜索..." autocomplete="off" spellcheck="false">' +
      '<button class="btn sm" id="wb-search-prev">上一个</button>' +
      '<button class="btn sm" id="wb-search-next">下一个</button>' +
      '<button class="btn sm" id="wb-search-close">✕</button>' +
      '</div>' +
      '<div class="wb-tabbar" id="wb-tabbar"></div>' +
      '<div class="wb-resbar" id="wb-resbar" style="display:none"></div>' +
      '<div class="main term-main">' +
      '<div class="term-col">' +
      '<div class="term-hosts" id="term-hosts"></div>' +
      '<div class="term-statusbar"><span class="dot" id="dot"></span><span id="sbar">正在建立 SSH 会话...</span></div>' +
      '</div>' +
      (desktop ? '<div class="sftp-pane" id="sftp-pane"><div class="ftp-embed" id="ftp-embed"></div></div>' : '') +
      '</div>';

    el('btn-back').addEventListener('click', renderHome);
    el('btn-newtab').addEventListener('click', function () {
      var t = activeTab();
      if (t) addTab(t.spec, t.conn);
    });
    el('btn-search').addEventListener('click', toggleSearch);
    el('btn-monitor').addEventListener('click', toggleMonitor);
    if (!desktop) el('btn-files').addEventListener('click', function () {
      var t = activeTab(); if (t) openFileManager(t.spec, false);
    });
    bindSearch();
  }

  var tabSeq = 0;

  function activeTab() {
    return state.tabs.find(function (t) { return t.id === state.activeTabId; }) || null;
  }

  function addTab(spec, conn) {
    var id = 'tab' + (++tabSeq);
    var tab = {
      id: id,
      name: (conn && conn.name) || spec.name || spec.host,
      spec: spec, conn: conn || null,
      term: null, fit: null, ws: null, search: null, sess: null,
      monitorTimer: null, status: 'connecting'
    };
    state.tabs.push(tab);
    var host = document.createElement('div');
    host.className = 'term-host';
    host.id = 'host-' + id;
    host.style.display = 'none';
    el('term-hosts').appendChild(host);
    renderTabbar();
    activateTab(id);
    createSession(tab);
    return tab;
  }

  function createSession(tab) {
    fetch('/api/session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(tab.spec)
    }).then(parseApiResponse)
      .then(function (r) {
        if (!r.ok) throw new Error(r.j.error || '会话创建失败');
        tab.sess = r.j;
        tab.fingerprint = r.j.fingerprint;
        tab.status = 'open';
        startTerminal(tab);
      })
      .catch(function (err) {
        tab.status = 'error';
        if (tab.id === state.activeTabId) setStatus('连接失败: ' + err.message, true);
        renderTabbar();
      });
  }

  function activateTab(id) {
    var tab = state.tabs.find(function (t) { return t.id === id; });
    if (!tab) return;
    state.activeTabId = id;
    state.active = tab.sess
      ? { spec: tab.spec, token: tab.sess.token, fingerprint: tab.fingerprint }
      : { spec: tab.spec };
    // 兼容旧引用:state.term/fit/ws 指向当前活动标签
    state.term = tab.term; state.fit = tab.fit; state.ws = tab.ws;

    state.tabs.forEach(function (t) {
      var h = el('host-' + t.id);
      if (h) h.style.display = (t.id === id) ? '' : 'none';
    });
    renderTabbar();
    if (tab.status === 'error') setStatus('连接失败', true);
    else if (tab.status === 'open') setStatus('已连接 ' + (tab.spec.host || ''), false);

    if (tab.term) {
      try { tab.fit.fit(); } catch (e) {}
      tab.term.focus();
      if (tab.ws && tab.ws.readyState === WebSocket.OPEN) {
        tab.ws.send('r:' + tab.term.rows + ':' + tab.term.cols);
      }
    }
    // 桌面端每次切标签都校准右侧面板:同一目标复用会话,换了目标自动重连
    if (window.innerWidth >= 900) openFileManager(tab.spec, true);
    refreshMonitor();
  }

  function renameTab(id) {
    var tab = state.tabs.find(function (t) { return t.id === id; });
    if (!tab) return;
    var name = prompt('重命名标签:', tab.name);
    if (name == null) return;
    name = name.trim();
    if (!name) return;
    tab.name = name;
    renderTabbar();
  }

  function closeTab(id) {
    var idx = state.tabs.findIndex(function (t) { return t.id === id; });
    if (idx < 0) return;
    var tab = state.tabs[idx];
    if (tab.monitorTimer) clearInterval(tab.monitorTimer);
    if (tab.ws) { try { tab.ws.close(); } catch (e) {} }
    if (tab.term) { try { tab.term.dispose(); } catch (e) {} }
    state.tabs.splice(idx, 1);
    var h = el('host-' + id); if (h) h.remove();

    if (state.activeTabId === id) {
      var next = state.tabs[idx] || state.tabs[idx - 1] || null;
      if (next) { activateTab(next.id); return; }
      renderHome();
      return;
    }
    renderTabbar();
  }

  function closeAllTabs() {
    state.tabs.slice().forEach(function (t) {
      if (t.monitorTimer) clearInterval(t.monitorTimer);
      if (t.ws) { try { t.ws.close(); } catch (e) {} }
      if (t.term) { try { t.term.dispose(); } catch (e) {} }
    });
    state.tabs = [];
    state.activeTabId = null;
    state.term = null; state.fit = null; state.ws = null;
  }

  function renderTabbar() {
    var bar = el('wb-tabbar'); if (!bar) return;
    bar.innerHTML = state.tabs.map(function (t) {
      var cls = 'wb-tab' + (t.id === state.activeTabId ? ' active' : '') + (t.status === 'error' ? ' err' : '');
      return '<div class="' + cls + '" data-id="' + t.id + '" draggable="true" title="双击重命名,可拖拽排序">' +
        '<span class="wb-tab-dot"></span>' +
        '<span class="wb-tab-name">' + esc(t.name) + '</span>' +
        '<button class="wb-tab-close" data-id="' + t.id + '" title="关闭">✕</button>' +
        '</div>';
    }).join('');
    bar.querySelectorAll('.wb-tab').forEach(function (node) {
      node.addEventListener('click', function (e) {
        if (e.target.closest('.wb-tab-close')) return;
        activateTab(node.dataset.id);
      });
      node.addEventListener('dblclick', function (e) {
        if (e.target.closest('.wb-tab-close')) return;
        renameTab(node.dataset.id);
      });
      // 拖拽排序
      node.addEventListener('dragstart', function (e) {
        dragTabId = node.dataset.id;
        if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move';
      });
      node.addEventListener('dragover', function (e) {
        e.preventDefault();
        if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
      });
      node.addEventListener('drop', function (e) {
        e.preventDefault();
        reorderTab(dragTabId, node.dataset.id);
      });
    });
    bar.querySelectorAll('.wb-tab-close').forEach(function (b) {
      b.addEventListener('click', function (e) { e.stopPropagation(); closeTab(b.dataset.id); });
    });
  }

  var dragTabId = null;

  function reorderTab(fromId, toId) {
    if (!fromId || !toId || fromId === toId) return;
    var from = state.tabs.findIndex(function (t) { return t.id === fromId; });
    var to = state.tabs.findIndex(function (t) { return t.id === toId; });
    if (from < 0 || to < 0) return;
    var moved = state.tabs.splice(from, 1)[0];
    state.tabs.splice(to, 0, moved);
    renderTabbar();
  }

  function startTerminal(tab) {
    var host = el('host-' + tab.id);
    if (!host) return;

    var term = new Terminal({
      cursorBlink: true,
      cursorStyle: 'bar',
      fontSize: 16,
      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, "DejaVu Sans Mono", monospace',
      theme: {
        background: '#182431', foreground: '#edf3f8',
        cursor: '#72a7ff', selection: 'rgba(114,167,255,.35)',
        black: '#2a3948', red: '#ff7b7b', green: '#55c96a', yellow: '#e2ad3b',
        blue: '#72a7ff', magenta: '#dd96ff', cyan: '#55d5dd', white: '#edf3f8'
      },
      scrollback: 8000
    });
    var fit = new FitAddon.FitAddon();
    term.loadAddon(fit);
    // 搜索附件:回滚缓冲里查关键字
    if (window.SearchAddon && window.SearchAddon.SearchAddon) {
      var sa = new window.SearchAddon.SearchAddon();
      term.loadAddon(sa);
      tab.search = sa;
    }
    term.open(host);
    tab.term = term; tab.fit = fit;
    if (tab.id === state.activeTabId) { try { fit.fit(); } catch (e) {} term.focus(); }

    // WS 地址
    var proto = location.protocol === 'https:' ? 'wss' : 'ws';
    var ws = new WebSocket(proto + '://' + location.host + '/ws/term?token=' + encodeURIComponent(tab.sess.token));
    tab.ws = ws;

    // 应用层心跳:每 20s 发一个文本帧,防止后台标签页/反向代理吞掉 WS 控制帧误判断线。
    var hbTimer = setInterval(function () {
      if (ws.readyState === WebSocket.OPEN) ws.send('ping');
    }, 20000);
    ws.addEventListener('close', function () { clearInterval(hbTimer); });

    ws.onopen = function () {
      tab.status = 'open';
      if (tab.id === state.activeTabId) setStatus('已连接 ' + tab.sess.host, false);
      ws.send('r:' + term.rows + ':' + term.cols);
      if (tab.spec.command) {
        setTimeout(function () { if (ws.readyState === WebSocket.OPEN) ws.send(tab.spec.command + '\r'); }, 800);
      }
    };
    ws.onmessage = function (ev) {
      if (typeof ev.data === 'string' || ev.data instanceof Blob) {
        var data = ev.data;
        if (data instanceof Blob) {
          data.arrayBuffer().then(function (ab) { term.write(new Uint8Array(ab)); });
        } else {
          term.write(data);
        }
      }
    };
    ws.onclose = function () {
      tab.status = 'closed';
      if (tab.id === state.activeTabId) setStatus('连接已断开', true);
      renderTabbar();
    };
    ws.onerror = function () {
      if (tab.id === state.activeTabId) setStatus('WebSocket 错误', true);
    };

    attachClipboardHandlers(tab);
    // 右键:有选中→复制,无选中→粘贴
    host.addEventListener('contextmenu', function (ev) {
      ev.preventDefault();
      if (term.hasSelection()) copySelection(tab); else pasteClipboard(tab);
    });

    // 输入 → WS
    term.onData(function (data) {
      if (ws.readyState === WebSocket.OPEN) ws.send(data);
    });

    // 尺寸同步(仅当前标签)
    tab.fitHandler = function () {
      if (tab.id !== state.activeTabId) return;
      try { fit.fit(); } catch (e) {}
      if (ws.readyState === WebSocket.OPEN) ws.send('r:' + term.rows + ':' + term.cols);
    };
    window.addEventListener('resize', tab.fitHandler);
    tab.fitHandler();
  }

  // ---------- 终端剪贴板 ----------
  // Ctrl+C:有选中→复制(不发 SIGINT);无选中→交给 xterm 发中断。Ctrl+Alt+C 强制复制。
  // Ctrl+V / Ctrl+Shift+V / Ctrl+Alt+V:粘贴。右键:同上,按有无选中分流。
  function copySelection(tab) {
    var sel = tab.term && tab.term.getSelection();
    if (!sel) return false;
    var done = function () {
      // 复制后清选区并回焦,避免选区残留把下一次 Ctrl+C 继续当复制
      try { tab.term.clearSelection(); tab.term.focus(); } catch (e) {}
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(sel).then(done).catch(function () { legacyCopy(sel); done(); });
    } else {
      legacyCopy(sel);
      done();
    }
    return true;
  }

  function legacyCopy(text) {
    try {
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
      return true;
    } catch (e) { return false; }
  }

  // 写入终端。粘贴内容按 komari 的做法归一化成 CR:xterm 里 LF 不会回车,
  // 多行粘贴会变成阶梯状;浏览器剪贴板里通常是 \n 或 \r\n。
  function sendPaste(tab, text) {
    if (!text) return;
    var norm = text.replace(/\r?\n/g, '\r');
    if (tab.ws && tab.ws.readyState === WebSocket.OPEN) tab.ws.send(norm);
  }

  function pasteClipboard(tab) {
    if (!navigator.clipboard || !navigator.clipboard.readText) {
      showPasteHint(tab);
      return;
    }
    navigator.clipboard.readText().then(function (text) {
      try { tab.term.clearSelection(); tab.term.focus(); } catch (e) {}
      sendPaste(tab, text);
    }).catch(function () {
      // 非 HTTPS / 未授权:readText 会被直接拒绝。给出可操作的提示,不做静默失败。
      showPasteHint(tab);
    });
  }

  // 剪贴板读不到时的提示:告诉用户窗口内 Ctrl+Shift+V 也不行,需在终端里
  // 用鼠标右键或直接在本地粘贴。提示挂在状态栏,3 秒后恢复。
  function showPasteHint(tab) {
    if (tab.id !== state.activeTabId) return;
    setStatus('浏览器拒绝了剪贴板读取(需 HTTPS 或授权),可改用右键菜单或本地粘贴', true);
    setTimeout(function () {
      if (tab.id === state.activeTabId) setStatus('已连接', false);
    }, 3000);
  }

  function attachClipboardHandlers(tab) {
    tab.term.attachCustomKeyEventHandler(function (ev) {
      if (ev.type !== 'keydown') return true;
      // 保留浏览器刷新快捷键,避免 xterm 将 F5 转成终端输入。
      if (ev.key === 'F5') return false;
      var mod = ev.ctrlKey || ev.metaKey;
      if (mod && (ev.key === 'c' || ev.key === 'C')) {
        // komari 语义:Ctrl+C 有选中复制,无选中发 SIGINT;Ctrl+Alt+C 强制复制当前选区。
        if (tab.term.hasSelection() || ev.altKey) { copySelection(tab); return false; }
        return true; // 无选中且非强制复制:让 xterm 发 Ctrl+C/SIGINT
      }
      if (mod && (ev.key === 'v' || ev.key === 'V')) {
        // Ctrl+V/Ctrl+Shift+V/ Ctrl+Alt+V 都走统一粘贴,避免浏览器默认事件重复注入。
        pasteClipboard(tab); return false;
      }
      if (mod && (ev.key === 'f' || ev.key === 'F')) { toggleSearch(); return false; }
      return true;
    });
  }

  // ---------- 终端搜索 ----------
  function toggleSearch() {
    var box = el('wb-search'); if (!box) return;
    var show = box.style.display === 'none';
    box.style.display = show ? 'flex' : 'none';
    if (show) {
      var i = el('wb-search-input'); if (i) { i.focus(); i.select(); }
    } else {
      var t = activeTab(); if (t && t.term) t.term.focus();
    }
  }

  function bindSearch() {
    var input = el('wb-search-input'); if (!input) return;
    function find(prev) {
      var t = activeTab(); if (!t || !t.search) return;
      var q = input.value; if (!q) return;
      if (prev) t.search.findPrevious(q); else t.search.findNext(q);
    }
    input.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') { e.preventDefault(); find(e.shiftKey); }
      else if (e.key === 'Escape') toggleSearch();
    });
    el('wb-search-next').addEventListener('click', function () { find(false); });
    el('wb-search-prev').addEventListener('click', function () { find(true); });
    el('wb-search-close').addEventListener('click', toggleSearch);
  }

  // ---------- 远端资源条 ----------
  function toggleMonitor() {
    var bar = el('wb-resbar'); if (!bar) return;
    var show = bar.style.display === 'none';
    bar.style.display = show ? '' : 'none';
    if (show) refreshMonitor(); else stopMonitor();
  }

  function stopMonitor() {
    var t = activeTab();
    if (t && t.monitorTimer) { clearInterval(t.monitorTimer); t.monitorTimer = null; }
  }

  // 只给当前活动标签挂轮询,切标签时由 activateTab 重挂。
  function refreshMonitor() {
    stopMonitor();
    var bar = el('wb-resbar'); if (!bar || bar.style.display === 'none') return;
    var t = activeTab(); if (!t) return;
    if (!state.ftp || !state.ftp.token) {
      bar.innerHTML = '<span class="muted">资源监控需要右侧 SFTP 面板连接</span>';
      return;
    }
    sampleMonitor(bar);
    t.monitorTimer = setInterval(function () { sampleMonitor(bar); }, 2000);
  }

  function sampleMonitor(bar) {
    var t = activeTab();
    if (!t || !state.ftp || !state.ftp.token) return;
    fetch('/api/sftp/monitor?token=' + encodeURIComponent(state.ftp.token))
      .then(function (res) {
        return res.text().then(function (tx) {
          try { return JSON.parse(tx); } catch (e) { return { error: '监控返回异常' }; }
        });
      })
      .then(function (j) {
        if (!j || j.error) { bar.innerHTML = '<span class="muted">' + esc((j && j.error) || '监控不可用') + '</span>'; return; }
        bar.innerHTML = resBarHtml(j);
      })
      .catch(function () { /* 网络抖动忽略,下个周期重试 */ });
  }

  function resBarHtml(j) {
    function meter(label, pct, extra) {
      var p = Math.max(0, Math.min(100, Number(pct) || 0));
      var cls = p >= 90 ? ' hi' : (p >= 70 ? ' mid' : '');
      return '<span class="res-item"><span class="res-label">' + label + '</span>' +
        '<span class="res-track"><span class="res-fill' + cls + '" style="width:' + p.toFixed(0) + '%"></span></span>' +
        '<span class="res-val">' + p.toFixed(0) + '%' + (extra ? ' (' + extra + ')' : '') + '</span></span>';
    }
    return meter('CPU', j.cpuPercent, (j.cpuCount || 0) + ' 核') +
      meter('内存', j.memPercent, fmtSize(j.memUsed) + '/' + fmtSize(j.memTotal)) +
      meter('磁盘', j.diskPercent, fmtSize(j.diskUsed) + '/' + fmtSize(j.diskTotal)) +
      '<span class="res-item"><span class="res-label">负载</span><span class="res-val">' +
      (Number(j.load1) || 0).toFixed(2) + ' ' + (Number(j.load5) || 0).toFixed(2) + ' ' + (Number(j.load15) || 0).toFixed(2) +
      '</span></span>' +
      '<span class="res-item"><span class="res-label">网络</span><span class="res-val">↓' +
      fmtSize(j.rxPerSec) + '/s ↑' + fmtSize(j.txPerSec) + '/s</span></span>' +
      '<span class="res-item"><span class="res-label">运行</span><span class="res-val">' + fmtUptime(j.uptimeSec) + '</span></span>';
  }

  function fmtUptime(sec) {
    var s = Math.floor(Number(sec) || 0);
    if (s <= 0) return '-';
    var d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
    if (d > 0) return d + '天' + h + '小时';
    if (h > 0) return h + '小时' + m + '分';
    return m + '分';
  }

  function connFor(spec) {
    return state.conns.find(function (c) {
      return c.host === spec.host && c.user === spec.user && c.port === spec.port;
    });
  }

  function setStatus(msg, isErr) {
    var s = el('status'); if (s) s.textContent = msg;
    var dot = el('dot'); if (dot) dot.className = 'dot' + (isErr ? ' err' : '');
    var sbar = el('sbar'); if (sbar) sbar.textContent = msg;
  }

  // ---------- SFTP 文件管理器 ----------
  // embedded=true:渲染进右侧面板(桌面);false:全屏弹窗(移动端)。
  // 同一目标(user@host:port)复用已有 SFTP 会话;换了目标就重连,
  // 旧会话不在前端强杀,由服务端空闲回收器(30 分钟无操作)兜底关闭。
  function openFileManager(spec, embedded) {
    embedded = embedded || false;
    var key = ftpSpecKey(spec);
    if (state.ftp && state.ftp.token && state.ftp.specKey === key && el('ftp-body')) {
      // 面板已打开且连的就是这个目标:无需重建
      return;
    }
    if (!state.ftp || state.ftp.specKey !== key) {
      // 目标不同(或首次):丢弃旧引用,下面走重连
      state.ftp = null;
    }

    // 渲染容器:桌面右侧面板 / 移动弹窗
    var container;
    if (embedded) {
      container = el('ftp-embed');
      if (!container) return;
      container.innerHTML =
        '<div class="ftp-embed-head"><h3>📁 SFTP</h3>' +
        '<span class="muted" style="font-size:11px">' + (spec.user || '') + '@' + (spec.host || '') + '</span>' +
        '<span class="spacer"></span>' +
        '<button class="btn sm" id="ftp-refresh">⟳</button></div>' +
        '<div class="err-banner" id="ftp-err" style="display:none"></div>' +
        '<div class="ftp-toolbar">' +
        '<button class="btn sm" id="ftp-up">返回上一级</button>' +
        '<button class="btn sm" id="ftp-newdir">+ 目录</button>' +
        '<button class="btn sm" id="ftp-mkfile">+ 文件</button>' +
        '<button class="btn sm" id="ftp-paste">📋 粘贴</button>' +
        '<button class="btn sm primary" id="ftp-upload">⬆ 上传</button>' +
        '<span class="spacer"></span>' +
        '<input type="file" id="ftp-fileinput" style="display:none" multiple>' +
        '</div>' +
        '<div class="ftp-toolbar" id="ftp-dropzone"><span class="muted ftp-drop-hint">拖拽文件到此处上传</span></div>' +
        '<div id="ftp-uploads" class="ftp-uploads"></div>' +
        '<div class="ftp-pathrow"><span class="muted">路径</span>' +
        '<input type="text" id="ftp-path" class="ftp-path-input" spellcheck="false" autocomplete="off" placeholder="/">' +
        '</div>' +
        '<div class="ftp-body" id="ftp-body"><div class="muted" style="padding:16px">连接中...</div></div>';
    } else {
      var html =
        '<div class="screen open" id="ftp-screen"><div class="card ftp-card">' +
        '<div class="ftp-head"><h3>📁 SFTP 文件管理</h3>' +
        '<span class="muted" style="font-size:12px">' + (spec.user || '') + '@' + (spec.host || '') + '</span>' +
        '<span class="spacer"></span>' +
        '<button class="btn sm" id="ftp-close">✕</button></div>' +
        '<div class="err-banner" id="ftp-err" style="display:none"></div>' +
        '<div class="ftp-toolbar">' +
        '<button class="btn sm" id="ftp-up">返回上一级</button>' +
        '<button class="btn sm" id="ftp-refresh">⟳ 刷新</button>' +
        '<button class="btn sm" id="ftp-newdir">+ 新建目录</button>' +
        '<button class="btn sm" id="ftp-mkfile">+ 文件</button>' +
        '<button class="btn sm" id="ftp-paste">📋 粘贴</button>' +
        '<button class="btn sm primary" id="ftp-upload">⬆ 上传</button>' +
        '<span class="spacer"></span>' +
        '<input type="file" id="ftp-fileinput" style="display:none" multiple>' +
        '</div>' +
        '<div class="ftp-toolbar" id="ftp-dropzone"><span class="muted ftp-drop-hint">拖拽文件到此处上传</span></div>' +
        '<div id="ftp-uploads" class="ftp-uploads"></div>' +
        '<div class="ftp-pathrow"><span class="muted">路径</span>' +
        '<input type="text" id="ftp-path" class="ftp-path-input" spellcheck="false" autocomplete="off" placeholder="/">' +
        '</div>' +
        '<div class="ftp-body" id="ftp-body"><div class="muted" style="padding:20px">连接中...</div></div>' +
        '</div></div>';
      var old = el('ftp-screen'); if (old) old.remove();
      var div = document.createElement('div');
      div.innerHTML = html;
      app.appendChild(div.firstChild);
    }

    // 事件绑定(两模式共用选择器)
    var refreshBtn = el('ftp-refresh'), upBtn = el('ftp-up'), newdirBtn = el('ftp-newdir'),
      mkfileBtn = el('ftp-mkfile'), pasteBtn = el('ftp-paste'),
      uploadBtn = el('ftp-upload'), fileInput = el('ftp-fileinput'), closeBtn = el('ftp-close'),
      pathInput = el('ftp-path');
    if (refreshBtn) refreshBtn.addEventListener('click', function () { ftpList(state.ftp && state.ftp.cwd); });
    if (upBtn) upBtn.addEventListener('click', function () {
      var p = (state.ftp && state.ftp.cwd) || '/';
      var up = p.replace(/\/+$/, '');
      var idx = up.lastIndexOf('/');
      ftpList(idx > 0 ? up.slice(0, idx) : '/');
    });
    if (newdirBtn) newdirBtn.addEventListener('click', function () {
      var name = prompt('新目录名:');
      if (!name) return;
      var target = ((state.ftp && state.ftp.cwd) || '/') + '/' + name;
      ftpApi('POST', '/api/sftp/mkdir', { path: target, token: state.ftp.token })
        .then(function () { ftpList(state.ftp.cwd); })
        .catch(function (err) { showFtpErr(err.message); });
    });
    if (mkfileBtn) mkfileBtn.addEventListener('click', function () { ftpMkfile(); });
    if (pasteBtn) pasteBtn.addEventListener('click', function () { ftpPaste(); });
    bindFtpDropzone(el('ftp-dropzone'));
    if (uploadBtn) uploadBtn.addEventListener('click', function () { fileInput.click(); });
    if (fileInput) fileInput.addEventListener('change', function (e) {
      var files = e.target.files;
      if (!files || !files.length) return;
      ftpUploadFiles(files);
      e.target.value = '';
    });
    if (closeBtn) closeBtn.addEventListener('click', function () { closeFtp(true); });
    // 路径输入框:回车直达
    if (pathInput) pathInput.addEventListener('keydown', function (e) {
      if (e.key !== 'Enter') return;
      var v = pathInput.value.trim();
      if (!v) return;
      ftpList(v);
    });

    // 建立 SFTP 会话(复用当前连接凭据)
    if (!state.ftp || !state.ftp.token) {
      fetch('/api/sftp/connect', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(spec)
      }).then(parseApiResponse)
        .then(function (r) {
          if (!r.ok) throw new Error(r.j.error || 'SFTP 连接失败');
          state.ftp = { token: r.j.token, cwd: '/', entries: [], selected: {}, clip: null, embedded: embedded, specKey: key };
          ftpList('/');
        })
        .catch(function (err) { showFtpErr(err.message); });
    }
  }

  // SFTP 会话的身份:同一目标复用同一会话。端口缺省按 22 处理。
  function ftpSpecKey(spec) {
    return (spec.user || '') + '@' + (spec.host || '') + ':' + (spec.port || 22);
  }

  // keepState=true 时只拆 UI,保留 SFTP 会话——移动端关掉文件弹窗后,
  // 顶部资源条仍在轮询,不能顺手把会话一起丢掉。
  function closeFtp(keepState) {
    var scr = el('ftp-screen'); if (scr) scr.remove();
    if (keepState && state.ftp && state.ftp.token) return;
    var emb = el('ftp-embed'); if (emb) emb.innerHTML = '';
    state.ftp = null;
    state.ftpEmbed = false;
  }

  // 判断是否已连接 SFTP
  function ftpReady() {
    return !!(state.ftp && state.ftp.token);
  }

  function renderFtp() {
    var body = el('ftp-body');
    if (!body) return;
    var ftp = state.ftp || { cwd: '/', entries: [], selected: {} };
    if (!ftp.selected) ftp.selected = {};
    var pathInput = el('ftp-path');
    if (pathInput) pathInput.value = ftp.cwd || '/';

    var q = (ftp.filter || '').trim().toLowerCase();
    var entries = q
      ? ftp.entries.filter(function (e) { return e.name.toLowerCase().indexOf(q) >= 0; })
      : ftp.entries;
    var nSel = selectedFtpPaths().length;

    // 结构对齐 komari:面包屑路径 → 图标工具栏 → 搜索行 → 两行式列表
    body.innerHTML =
      '<div class="ftp-iconbar">' + ftpIconbarHtml(nSel) + '</div>' +
      '<div class="ftp-searchrow">' +
        '<input id="ftp-filter" type="search" placeholder="筛选文件名…" value="' + esc(ftp.filter || '') + '" aria-label="筛选文件名">' +
        (nSel ? '<span class="muted" style="font-size:11px">已选 ' + nSel + '</span>' : '') +
      '</div>' +
      '<div class="ftp-list">' +
      (entries.length
        ? entries.map(function (e) { return ftpItemHtml(e, ftp); }).join('')
        : '<div class="ftp-empty">' + (q ? '没有匹配的文件' : '空目录') + '</div>') +
      '</div>';

    var filter = el('ftp-filter');
    if (filter) filter.addEventListener('input', function () {
      state.ftp.filter = filter.value;
      var sel = filter.selectionStart;
      renderFtp();
      var nf = el('ftp-filter');
      if (nf) { nf.focus(); nf.setSelectionRange(sel, sel); }
    });

    // 列表空白处右键 → 空白区菜单(与文件上右键分开)
    body.addEventListener('contextmenu', function (e) {
      if (e.target.closest('.ftp-item')) return;
      e.preventDefault();
      showFtpContext(e.clientX, e.clientY, true);
    });
    // 空白处左键 → 取消选择
    body.addEventListener('click', function (e) {
      if (e.target.closest('.ftp-item') || e.target.closest('.ftp-iconbar')) return;
      if (Object.keys(ftp.selected).length) { ftp.selected = {}; renderFtp(); }
    });

    // 工具栏动作(依赖当前选中项,与 komari 的按钮禁用态一致)
    body.querySelectorAll('.ftp-iconbar [data-act]').forEach(function (b) {
      b.addEventListener('click', function (e) { e.stopPropagation(); runFtpAct(b.dataset.act, b.dataset.path); });
    });

    var lastPath = null;
    body.querySelectorAll('.ftp-item').forEach(function (row) {
      var p = row.dataset.path, isDir = row.dataset.dir === 'true';
      var cb = row.querySelector('.ftp-select');
      var syncCb = function () { if (cb) cb.checked = !!ftp.selected[p]; };
      syncCb();
      var onClick = function (e) {
        if (e.target.closest('.ftp-item-more') || e.target.closest('.ftp-select')) return;
        if (e.ctrlKey || e.metaKey) { toggleFtpSelect(p); return; }
        if (e.shiftKey && lastPath) { selectFtpRange(lastPath, p); return; }
        if (isDir) ftpList(p); else toggleFtpSelect(p);
        lastPath = p;
      };
      row.addEventListener('click', onClick);
      if (cb) cb.addEventListener('change', function () { toggleFtpSelect(p, cb.checked); lastPath = p; });
      row.addEventListener('dblclick', function (e) {
        if (e.target.closest('.ftp-item-more') || e.target.closest('.ftp-select')) return;
        if (!isDir) ftpEdit(p, Number(row.dataset.size || 0));
      });
      row.addEventListener('contextmenu', function (e) {
        e.preventDefault();
        e.stopPropagation();
        if (!ftp.selected[p]) { ftp.selected = {}; ftp.selected[p] = true; renderFtp(); }
        showFtpContext(e.clientX, e.clientY, false);
      });
      row.querySelectorAll('.ftp-item-more [data-act]').forEach(function (b) {
        b.addEventListener('click', function (e) { e.stopPropagation(); runFtpAct(b.dataset.act, p); });
      });
    });
  }

  // 两行式文件行:图标 + (名称 / 元信息) + 悬停才出现的操作区
  function ftpItemHtml(e, ftp) {
    var sel = ftp.selected[e.path] ? ' selected' : '';
    var meta = e.isDir
      ? '<span class="ftp-item-meta"><span>目录</span><span>' + fmtTime(e.modTime) + '</span></span>'
      : '<span class="ftp-item-meta"><span>' + fmtSize(e.size) + '</span><span>' + fmtTime(e.modTime) + '</span></span>';
    var editBtn = (!e.isDir && e.size <= 1048576)
      ? '<button class="btn" data-act="edit" title="编辑">✎</button>' : '';
    var editBlocked = (!e.isDir && e.size > 1048576)
      ? '<button class="btn" data-act="edit" title="超过 1 MiB，不可在线编辑" disabled>✎</button>' : '';
    return '<div class="ftp-item' + (e.isDir ? ' dir' : '') + sel + '" data-path="' + esc(e.path) + '" data-dir="' + e.isDir + '" data-size="' + (e.size || 0) + '">' +
      '<input class="ftp-select" type="checkbox" aria-label="选择 ' + esc(e.name) + '">' +
      '<span class="ftp-item-icon">' + (e.isDir ? '📁' : '📄') + '</span>' +
      '<span class="ftp-item-main">' +
        '<span class="ftp-item-name" title="' + esc(e.path) + '">' + esc(e.name) + '</span>' + meta +
      '</span>' +
      '<span class="ftp-item-more">' +
        '<button class="btn" data-act="download" title="下载">' + (e.isDir ? '📦' : '⬇') + '</button>' + editBtn + editBlocked +
        '<button class="btn" data-act="rename" title="重命名">✎</button>' +
        '<button class="btn" data-act="del" title="删除">🗑</button>' +
      '</span></div>';
  }

  // 图标工具栏(komari 同一组动作,靠分隔线分组)
  function ftpIconbarHtml(nSel) {
    var one = nSel === 1;
    function d(p) { return one ? ' data-path="' + esc(selectedFtpPaths()[0]) + '"' : ''; }
    return '<button class="btn" data-act="mkfile" title="新建文件">📄</button>' +
      '<button class="btn" data-act="newdir" title="新建文件夹">📁</button>' +
      '<span class="sep"></span>' +
      '<button class="btn" data-act="upload" title="上传文件">⬆</button>' +
      '<button class="btn" data-act="download"' + d() + ' title="下载"' + (one ? '' : ' disabled') + '>⬇</button>' +
      '<span class="sep"></span>' +
      '<button class="btn" data-act="rename"' + d() + ' title="重命名"' + (one ? '' : ' disabled') + '>✎</button>' +
      '<button class="btn" data-act="del"' + d() + ' title="删除"' + (nSel ? '' : ' disabled') + '>🗑</button>' +
      '<span class="spacer"></span>' +
      '<button class="btn" data-act="refresh" title="刷新">⟳</button>';
  }

  // 右键菜单:空白区(komari)——新建文件/新建文件夹/上传/粘贴/刷新
  function ftpContextBlankItems() {
    var hasClip = !!(state.ftp && state.ftp.clip && state.ftp.clip.paths.length);
    return [
      { act: 'mkfile', label: '新建文件' },
      { act: 'newdir', label: '新建文件夹' },
      { act: 'upload', label: '上传文件' },
      { act: 'paste', label: '粘贴到当前目录', disabled: !hasClip },
      { act: 'refresh', label: '刷新' },
    ];
  }

  // 右键菜单:文件上(komari)——下载/编辑/复制/复制路径/剪切/粘贴/重命名/删除
  function ftpContextFileItems() {
    var n = selectedFtpPaths().length;
    var hasClip = !!(state.ftp && state.ftp.clip && state.ftp.clip.paths.length);
    return [
      { act: 'download', label: (n > 1 ? '下载选中项' : '下载'), disabled: !n },
      { act: 'edit', label: '编辑', disabled: n !== 1 },
      { sep: true },
      { act: 'copy', label: '复制' + (n ? ' (' + n + ')' : ''), disabled: !n },
      { act: 'path', label: '复制路径', disabled: !n },
      { act: 'cut', label: '剪切' + (n ? ' (' + n + ')' : ''), disabled: !n },
      { sep: true },
      { act: 'paste', label: '粘贴到当前目录', disabled: !hasClip },
      { act: 'rename', label: '重命名', disabled: n !== 1 },
      { act: 'del', label: (n > 1 ? '删除 ' + n + ' 项' : '删除'), danger: true, disabled: !n },
    ];
  }

  function showFtpContext(x, y, isBlank) {
    var old = el('ftp-context'); if (old) old.remove();
    var items = isBlank ? ftpContextBlankItems() : ftpContextFileItems();
    var menu = document.createElement('div');
    menu.id = 'ftp-context';
    menu.className = 'ftp-context';
    menu.innerHTML = items.map(function (it) {
      if (it.sep) return '<div class="sep"></div>';
      return '<button data-act="' + it.act + '"' + (it.disabled ? ' disabled' : '') +
        (it.danger ? ' class="danger"' : '') + '>' + esc(it.label) + '</button>';
    }).join('');
    document.body.appendChild(menu);
    // 先挂载再定位,按实际尺寸收敛到视口内,避免贴边被裁掉
    var w = menu.offsetWidth, h = menu.offsetHeight;
    menu.style.left = Math.max(4, Math.min(x, window.innerWidth - w - 8)) + 'px';
    menu.style.top = Math.max(4, Math.min(y, window.innerHeight - h - 8)) + 'px';
    menu.querySelectorAll('button').forEach(function (b) {
      b.addEventListener('click', function () {
        var act = b.dataset.act;
        menu.remove();
        runFtpAct(act, b.dataset.path);
      });
    });
    setTimeout(function () {
      function close(e) { if (!menu.contains(e.target)) { menu.remove(); document.removeEventListener('click', close); } }
      document.addEventListener('click', close);
      document.addEventListener('keydown', function esc2(e) {
        if (e.key === 'Escape') { menu.remove(); document.removeEventListener('keydown', esc2); }
      });
    }, 0);
  }

  // 动作分发:工具栏、行内按钮、右键菜单三处共用,保证语义一致
  function runFtpAct(act, path) {
    var ftp = state.ftp; if (!ftp) return;
    var sel = selectedFtpPaths();
    if (act === 'download') { if (path) ftpDownload(path); else sel.forEach(ftpDownload); }
    if (act === 'edit') { var p = path || sel[0]; if (p) { var en = ftp.entries.filter(function (e) { return e.path === p; })[0]; ftpEdit(p, en ? en.size : 0); } }
    if (act === 'rename') { var rp = path || sel[0]; if (rp) ftpRename(rp); }
    if (act === 'del') { var list = path ? [path] : sel; if (!list.length) return; if (!confirm('删除 ' + list.length + ' 项?')) return; list.forEach(ftpDelete); }
    if (act === 'copy') { if (sel.length) ftp.clip = { mode: 'copy', paths: sel }; }
    if (act === 'cut') { if (sel.length) ftp.clip = { mode: 'cut', paths: sel }; }
    if (act === 'paste') ftpPaste();
    if (act === 'path') copyText(sel.join('\n'));
    if (act === 'mkfile') ftpMkfile();
    if (act === 'newdir') ftpNewdir();
    if (act === 'upload') { var inp = el('ftp-fileinput'); if (inp) inp.click(); }
    if (act === 'refresh') ftpList(ftp.cwd);
  }

  function toggleFtpSelect(p, force) {
    if (!state.ftp) return;
    if (force === true) state.ftp.selected[p] = true;
    else if (force === false) delete state.ftp.selected[p];
    else if (state.ftp.selected[p]) delete state.ftp.selected[p]; else state.ftp.selected[p] = true;
    renderFtp();
  }

  function selectFtpRange(a, b) {
    var ftp = state.ftp; if (!ftp) return;
    var names = ftp.entries.map(function (e) { return e.path; });
    var x = names.indexOf(a), y = names.indexOf(b);
    if (x < 0 || y < 0) return;
    if (x > y) { var t = x; x = y; y = t; }
    for (var i = x; i <= y; i++) ftp.selected[names[i]] = true;
    renderFtp();
  }

  function selectedFtpPaths() {
    var ftp = state.ftp; if (!ftp) return [];
    return Object.keys(ftp.selected || {});
  }

  function showFtpContext(x, y) {
    var old = el('ftp-context'); if (old) old.remove();
    var menu = document.createElement('div');
    menu.id = 'ftp-context'; menu.className = 'ftp-context';
    menu.style.left = Math.max(4, x) + 'px'; menu.style.top = Math.max(4, y) + 'px';
    var n = selectedFtpPaths().length;
    menu.innerHTML = '<button data-act="copy">复制' + (n ? ' (' + n + ')' : '') + '</button>' +
      '<button data-act="cut">剪切' + (n ? ' (' + n + ')' : '') + '</button>' +
      '<button data-act="paste">粘贴到当前目录</button>' +
      '<button data-act="path">复制路径</button>' +
      '<button data-act="delete">删除</button>';
    document.body.appendChild(menu);
    menu.querySelectorAll('button').forEach(function (b) {
      b.addEventListener('click', function () {
        var act = b.dataset.act;
        if (act === 'copy' || act === 'cut') { state.ftp.clip = { mode: act, paths: selectedFtpPaths() }; }
        if (act === 'paste') ftpPaste();
        if (act === 'path') copyText(selectedFtpPaths().join('\n'));
        if (act === 'delete') selectedFtpPaths().forEach(ftpDelete);
        menu.remove();
      });
    });
    setTimeout(function () { document.addEventListener('click', function close(e) { if (!menu.contains(e.target)) { menu.remove(); document.removeEventListener('click', close); } }); }, 0);
  }

  function copyText(text) {
    if (!text) return;
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).catch(function () { legacyCopy(text); }); else legacyCopy(text);
  }

  function ftpPaste() {
    var ftp = state.ftp, clip = ftp && ftp.clip;
    if (!ftp || !clip || !clip.paths.length) { showFtpErr('剪贴板为空'); return; }
    var url = '/api/sftp/' + (clip.mode === 'cut' ? 'move' : 'copy') + '?token=' + encodeURIComponent(ftp.token);
    ftpApi('POST', url, { sources: clip.paths, dst: ftp.cwd }).then(function (j) {
      if (j.errors && j.errors.length) showFtpErr('部分失败: ' + j.errors.join('; '));
      if (clip.mode === 'cut') ftp.clip = null;
      ftpList(ftp.cwd);
    }).catch(function (err) { showFtpErr(err.message); });
  }

  // 目录打包下载:交给浏览器直接拉 zip 流
  function ftpArchive(path) {
    var ftp = state.ftp; if (!ftp) return;
    var url = '/api/sftp/archive?token=' + encodeURIComponent(ftp.token) + '&path=' + encodeURIComponent(path);
    window.open(url, '_blank');
  }

  // 新建空文件
  function ftpMkfile() {
    var ftp = state.ftp; if (!ftp) return;
    var name = prompt('新文件名:');
    if (!name) return;
    var target = ((ftp.cwd || '/').replace(/\/+$/, '')) + '/' + name;
    ftpApi('POST', '/api/sftp/mkfile?token=' + encodeURIComponent(ftp.token), { path: target })
      .then(function () { ftpList(ftp.cwd); })
      .catch(function (err) { showFtpErr(err.message); });
  }


  function ftpList(dir) {
    var ftp = state.ftp; if (!ftp) return;
    var body = el('ftp-body');
    if (body) body.innerHTML = '<div class="muted" style="padding:16px">加载中...</div>';
    ftpApi('GET', '/api/sftp/list?token=' + encodeURIComponent(ftp.token) + '&path=' + encodeURIComponent(dir || ''))
      .then(function (j) {
        ftp.cwd = j.path || dir || '/';
        ftp.entries = j.entries || [];
        // 换目录后旧选中项可能已不存在,先清掉,避免复制/删除打到失效路径
        ftp.selected = filterStaleSelection(ftp.entries, ftp.selected);
        if (el('ftp-body')) renderFtp();
      })
      .catch(function (err) { showFtpErr(err.message); });
  }

  function ftpApi(method, url, body) {
    var opts = { method: method };
    if (body) { opts.headers = { 'Content-Type': 'application/json' }; opts.body = JSON.stringify(body); }
    return fetch(url, opts).then(function (res) {
      return res.text().then(function (text) {
        var j;
        try {
          j = JSON.parse(text);
        } catch (e) {
          var detail = text.trim().replace(/\s+/g, ' ').slice(0, 160);
          throw new Error('服务器响应异常（HTTP ' + res.status + '）' + (detail ? '：' + detail : ''));
        }
        if (!res.ok) throw new Error(j.error || ('请求失败（HTTP ' + res.status + '）'));
        return j;
      });
    }).catch(function (err) {
      if (err instanceof TypeError) throw new Error('网络请求失败，请检查连接后重试');
      throw err;
    });
  }

  function ftpDownload(path) {
    var ftp = state.ftp; if (!ftp) return;
    // 新标签页打开下载,不覆盖当前页面
    var url = '/api/sftp/download?token=' + encodeURIComponent(ftp.token) + '&path=' + encodeURIComponent(path);
    window.open(url, '_blank');
  }

  function ftpDelete(path) {
    if (!confirm('删除 ' + path + ' ?')) return;
    ftpApi('POST', '/api/sftp/delete?token=' + encodeURIComponent(state.ftp.token), { path: path })
      .then(function () { ftpList(state.ftp.cwd); })
      .catch(function (err) { showFtpErr(err.message); });
  }

  function ftpEdit(path, size) {
    if (size > 1048576) {
      showFtpErr('文件超过 1 MiB，禁止在线编辑');
      return;
    }
    var ftp = state.ftp;
    if (!ftp) return;
    ftpApi('GET', '/api/sftp/edit?token=' + encodeURIComponent(ftp.token) + '&path=' + encodeURIComponent(path))
      .then(function (j) { openFtpEditor(j.path || path, j.content || '', Number(j.size || 0)); })
      .catch(function (err) { showFtpErr(err.message); });
  }

  function openFtpEditor(path, content, size) {
    var old = el('ftp-edit-screen');
    if (old) old.remove();
    var screen = document.createElement('div');
    screen.id = 'ftp-edit-screen';
    screen.className = 'screen open ftp-edit-screen';
    screen.innerHTML = '<div class="card ftp-edit-card">' +
      '<div class="ftp-edit-head"><h3>编辑文件</h3>' +
      '<span id="ftp-edit-dirty" class="ftp-edit-dirty" style="display:none">● 未保存</span>' +
      '<span class="spacer"></span><span class="muted">最大 1 MiB · Ctrl+S 保存</span></div>' +
      '<div class="ftp-edit-path" title="' + esc(path) + '">' + esc(path) + '</div>' +
      '<div class="ftp-edit-meta">大小：<span id="ftp-edit-size">' + fmtSize(size) + '</span>' +
      ' · 行数：<span id="ftp-edit-lines">-</span></div>' +
      '<div class="ftp-edit-wrap">' +
      '<div class="ftp-edit-gutter" id="ftp-edit-gutter" aria-hidden="true"></div>' +
      '<textarea id="ftp-edit-content" class="ftp-edit-content" spellcheck="false" wrap="off"></textarea>' +
      '</div>' +
      '<div id="ftp-edit-err" class="err-banner" style="display:none"></div>' +
      '<div class="footer"><button id="ftp-edit-cancel" class="btn">取消</button><button id="ftp-edit-save" class="btn primary">保存</button></div>' +
      '</div>';
    document.body.appendChild(screen);
    var textarea = el('ftp-edit-content');
    var gutter = el('ftp-edit-gutter');
    var save = el('ftp-edit-save');
    var dirtyFlag = el('ftp-edit-dirty');
    var savedContent = content;
    textarea.value = content;
    textarea.focus();

    // 刷新前提醒:有未保存内容时拦住页面刷新/关闭
    function guard(e) {
      if (textarea.value !== savedContent) { e.preventDefault(); e.returnValue = ''; }
    }
    window.addEventListener('beforeunload', guard);
    function dispose() {
      window.removeEventListener('beforeunload', guard);
      screen.remove();
    }

    var GUTTER_MAX = 2000; // 超大文件不渲行号槽,避免几万个 DOM 节点卡死页面
    function sync() {
      var lines = textarea.value.split('\n').length;
      el('ftp-edit-lines').textContent = lines;
      var many = lines > GUTTER_MAX;
      gutter.style.display = many ? 'none' : '';
      if (!many) {
        var w = String(lines).length, parts = new Array(lines);
        for (var i = 1; i <= lines; i++) parts[i - 1] = (' '.repeat(Math.max(0, w - String(i).length))) + i;
        gutter.textContent = parts.join('\n');
      }
      var bytes = new Blob([textarea.value]).size;
      el('ftp-edit-size').textContent = fmtSize(bytes);
      save.disabled = bytes > 1048576;
      dirtyFlag.style.display = textarea.value !== savedContent ? '' : 'none';
      if (bytes > 1048576) showFtpEditorErr('内容超过 1 MiB，无法保存');
    }
    textarea.addEventListener('input', sync);
    textarea.addEventListener('scroll', function () { gutter.scrollTop = textarea.scrollTop; });
    textarea.addEventListener('keydown', function (e) {
      if (e.key === 'Tab') {
        e.preventDefault();
        var r = applyIndent(textarea.value, textarea.selectionStart, textarea.selectionEnd, e.shiftKey);
        textarea.setRangeText(r.value, 0, textarea.value.length, 'preserve');
        textarea.selectionStart = r.start;
        textarea.selectionEnd = r.end;
        sync();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        doSave();
      }
    });

    function doSave() {
      var bytes = new Blob([textarea.value]).size;
      if (bytes > 1048576) { showFtpEditorErr('内容超过 1 MiB，无法保存'); return; }
      save.disabled = true;
      save.textContent = '保存中...';
      ftpApi('POST', '/api/sftp/edit?token=' + encodeURIComponent(state.ftp.token), { path: path, content: textarea.value })
        .then(function () {
          savedContent = textarea.value;
          dirtyFlag.style.display = 'none';
          save.textContent = '已保存';
          setTimeout(function () { dispose(); ftpList(state.ftp ? state.ftp.cwd : '/'); }, 500);
        })
        .catch(function (err) {
          showFtpEditorErr(err.message);
          save.disabled = false;
          save.textContent = '保存';
        });
    }
    el('ftp-edit-cancel').onclick = function () {
      if (textarea.value !== savedContent && !confirm('内容还没保存，关闭会丢失修改。确定关闭？')) return;
      dispose();
    };
    save.onclick = doSave;
    sync();
  }

  function showFtpEditorErr(msg) {
    var banner = el('ftp-edit-err');
    if (!banner) return;
    banner.textContent = msg;
    banner.style.display = 'block';
  }

  // 内联重命名:直接在行内换成输入框,Enter 提交 / Esc 取消 / 失焦提交。
  // komari 的语义就是这样,不再弹 prompt。
  function ftpRename(path) {
    var ftp = state.ftp; if (!ftp) return;
    var row = document.querySelector('.ftp-item[data-path="' + cssEsc(path) + '"]');
    if (!row) return;
    var nameEl = row.querySelector('.ftp-item-name');
    if (!nameEl) return;
    var oldName = path.split('/').pop();
    var input = document.createElement('input');
    input.className = 'ftp-rename-input';
    input.value = oldName;
    input.setAttribute('aria-label', '重命名 ' + oldName);
    nameEl.replaceWith(input);
    input.focus();
    var dot = oldName.lastIndexOf('.');
    input.setSelectionRange(0, dot > 0 ? dot : oldName.length);

    var done = false;
    function cancel() {
      if (done) return;
      done = true;
      renderFtp();
    }
    function commit() {
      if (done) return;
      var newName = input.value.trim();
      if (!newName || newName === oldName) { cancel(); return; }
      if (newName.indexOf('/') >= 0) { showFtpErr('名称不能含 /'); return; }
      done = true;
      var dir = path.slice(0, path.lastIndexOf('/') + 1);
      ftpApi('POST', '/api/sftp/rename?token=' + encodeURIComponent(ftp.token), { old: path, new: dir + newName })
        .then(function () { ftpList(ftp.cwd); })
        .catch(function (err) { showFtpErr(err.message); renderFtp(); });
    }
    input.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') { e.preventDefault(); commit(); }
      else if (e.key === 'Escape') { e.preventDefault(); cancel(); }
      e.stopPropagation();
    });
    input.addEventListener('blur', commit);
  }

  // CSS.escape 的兜底:文件名里可能有引号/反斜杠,直接拼选择器会炸
  function cssEsc(s) {
    if (window.CSS && CSS.escape) return CSS.escape(s);
    return String(s).replace(/[\\"\n\r]/g, '\\$&');
  }

  function ftpUploadFiles(files) {
    var ftp = state.ftp; if (!ftp) return;
    var dir = ftp.cwd || '/';
    Array.prototype.forEach.call(files, function (file) { uploadOneFile(file, dir); });
  }

  // 单文件上传,带进度条。必须用 XHR:fetch 拿不到上传(upload)进度。
  // 进度条渲染在列表上方的 #ftp-uploads 容器里,ftpList 只刷 #ftp-body,互不干扰。
  function uploadOneFile(file, dir) {
    var ftp = state.ftp; if (!ftp) return;
    var wrap = el('ftp-uploads');
    if (!wrap) return;

    var box = document.createElement('div');
    box.className = 'ftp-upload-progress';
    box.innerHTML = '<span class="ftp-upload-name"></span><progress max="100" value="0"></progress><span class="ftp-upload-status"></span>';
    box.querySelector('.ftp-upload-name').textContent = file.name;
    var bar = box.querySelector('progress');
    var st = box.querySelector('.ftp-upload-status');
    st.textContent = '0%';
    wrap.appendChild(box);

    var fd = new FormData();
    fd.append('file', file);
    fd.append('dir', dir);
    fd.append('token', ftp.token);

    var xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/sftp/upload');
    xhr.upload.addEventListener('progress', function (ev) {
      if (!ev.lengthComputable || !ev.total) { st.textContent = '上传中...'; return; }
      var pct = Math.round(ev.loaded * 100 / ev.total);
      bar.value = pct;
      st.textContent = pct + '%';
    });
    var finished = false;
    function done(msg, ok) {
      if (finished) return;
      finished = true;
      st.textContent = msg;
      if (ok) { setTimeout(function () { box.remove(); }, 1500); ftpList(ftp.cwd); }
      else { box.style.color = 'var(--err)'; bar.remove(); }
    }
    xhr.addEventListener('load', function () {
      var j = null;
      try { j = JSON.parse(xhr.responseText); } catch (e) { /* 非 JSON:走失败分支 */ }
      if (xhr.status >= 200 && xhr.status < 300 && j && j.ok) done('完成', true);
      else done('失败: ' + ((j && j.error) || ('HTTP ' + xhr.status)), false);
    });
    xhr.addEventListener('error', function () { done('网络错误', false); });
    xhr.addEventListener('abort', function () { done('已取消', false); });
    xhr.send(fd);
  }

  // 拖拽上传。只认文件拖拽,文本/链接拖进来时不拦截(不 preventDefault)。
  function bindFtpDropzone(zone) {
    if (!zone || zone.dataset.bound) return;
    zone.dataset.bound = '1';
    var depth = 0;
    zone.addEventListener('dragenter', function (e) {
      if (!hasFiles(e)) return;
      e.preventDefault();
      depth++;
      zone.classList.add('dragover');
    });
    zone.addEventListener('dragover', function (e) {
      if (!hasFiles(e)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
    });
    zone.addEventListener('dragleave', function (e) {
      if (!hasFiles(e)) return;
      depth = Math.max(0, depth - 1);
      if (!depth) zone.classList.remove('dragover');
    });
    zone.addEventListener('drop', function (e) {
      if (!hasFiles(e)) return;
      e.preventDefault();
      depth = 0;
      zone.classList.remove('dragover');
      var files = e.dataTransfer && e.dataTransfer.files;
      if (files && files.length) ftpUploadFiles(files);
    });
  }

  function hasFiles(e) {
    var dt = e && e.dataTransfer;
    return !!(dt && dt.types && Array.prototype.indexOf.call(dt.types, 'Files') !== -1);
  }

  function showFtpErr(msg) {
    var b = el('ftp-err');
    if (b) { b.textContent = msg; b.style.display = 'block'; setTimeout(function () { b.style.display = 'none'; }, 5000); }
    else alert(msg);
  }

  // ---------- 供测试切片的纯函数 ----------
  // 编辑器 Tab 缩进:无选中插两格;有选中则整段行首缩进/反缩进。
  // 只作用于选区起始行到结束行;行内已有空格不碰,反缩进每行最多去两格。
  function applyIndent(value, start, end, shift) {
    if (start === end) {
      if (shift) return { value: value, start: start, end: end };
      return { value: value.slice(0, start) + '  ' + value.slice(end), start: start + 2, end: start + 2 };
    }
    var lineStart = value.lastIndexOf('\n', start - 1) + 1;
    var sel = value.slice(lineStart, end);
    var next = shift ? sel.replace(/^ {1,2}/gm, '') : sel.replace(/^/gm, '  ');
    var delta = next.length - sel.length;
    return { value: value.slice(0, lineStart) + next + value.slice(end), start: start, end: end + delta };
  }

  // 换目录后过滤失效选中:只保留当前列表中仍存在的 path。
  function filterStaleSelection(entries, selected) {
    var live = {};
    if (entries && selected) {
      for (var i = 0; i < entries.length; i++) {
        if (selected[entries[i].path]) live[entries[i].path] = true;
      }
    }
    return live;
  }

  // ---------- 启动 ----------
  // 优先级:#conn=(新标签页传参) > ?host=(快捷链接) > 首页
  var hashConn = null;
  var m = location.hash.match(/#conn=([^&]+)/);
  if (m) {
    try { hashConn = JSON.parse(decodeURIComponent(m[1])); } catch (e) { hashConn = null; }
  }
  if (hashConn && hashConn.host && hashConn.user && (hashConn.password || hashConn.privateKey)) {
    var hspec = {
      name: hashConn.name || hashConn.host,
      host: hashConn.host, port: hashConn.port || 22, user: hashConn.user,
      authType: hashConn.authType || 'password', command: hashConn.command || ''
    };
    if (hspec.authType === 'key') { hspec.privateKey = hashConn.privateKey || ''; hspec.passphrase = hashConn.passphrase || ''; }
    else { hspec.password = hashConn.password || ''; }
    openTerminal(hspec, { id: 'hash', authType: hspec.authType, savePass: false });
  } else if (new URLSearchParams(location.search).get('host')) {
    connectFromUrl(); // 快捷链接直达
  } else {
    renderHome();
  }
})();