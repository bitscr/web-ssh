/* Web SSH 前端 — 原生 JS,无构建。 */
(function () {
  'use strict';

  // ---------- 存储 ----------
  // 必须在初始化 state 前赋值，否则 loadConns() 首次执行时 LS_KEY 为 undefined。
  //
  // 凭据存储模型(全部只存在浏览器本地,不上服务端):
  //   webssh.conns.v1   连接列表。只有明确勾选“保存凭据”时才持久化密码/私钥。
  //   webssh.pass.<id>  密码认证的密码,单独键存,受"记住密码"开关控制。
  //   webssh.cmds.v1    命令板,按 SSH 目标的 user@host:port 分组,与网关部署机器无关。
  // 未勾选保存的私钥/口令只放在当前页面内存(sessionKeyMap),不会写入 localStorage。
  var LS_KEY='webssh.conns.v1';
  var LS_PASS_PREFIX = 'webssh.pass.';
  var LS_HOST_PREFIX = 'webssh.hostkey.';
  var connRevision;

  // ---------- 状态 ----------
  var state = {
    view: 'home',          // home | term
    conns: loadConns(),    // [{id,name,host,port,user,authType,hasPass,savePass,fingerprint,command}]
    active: null,          // 当前工作台标签的 {spec, token, fingerprint}
    term: null,
    ws: null,
    fit: null,
    tabs: [],              // {id,name,spec,conn,sess,term,fit,ws,search,monitorTimer}
    ftp: null              // 每次连接独立的对象，连接中 token 为空，换目标时整个失效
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
      return { ok: res.ok, status: res.status, j: j };
    });
  }

  // 连接记录、备份和历史数据迁移共用白名单。密码只允许写入独立键。
  function storedConn(c) {
    var item = {};
    ['id', 'name', 'host', 'port', 'user', 'authType', 'command', 'fingerprint', 'hasPass', 'savePass'].forEach(function (k) {
      if (Object.prototype.hasOwnProperty.call(c, k)) item[k] = c[k];
    });
    if (item.authType === 'key' && item.savePass === true && typeof c.privateKey === 'string' && c.privateKey) {
      item.privateKey = c.privateKey;
      item.passphrase = typeof c.passphrase === 'string' ? c.passphrase : '';
      if (typeof c.keyName === 'string') item.keyName = c.keyName;
    }
    return item;
  }

  function readConns(raw) {
    if (raw === undefined) raw = localStorage.getItem(LS_KEY);
    var list = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(list)) throw new Error('本地连接数据损坏，请检查备份');
    return list.filter(function (c) { return c && typeof c === 'object'; }).map(storedConn);
  }

  function loadConns() {
    try {
      var raw = localStorage.getItem(LS_KEY);
      var list = readConns(raw);
      var clean = JSON.stringify(list);
      if (raw && raw !== clean && raw === localStorage.getItem(LS_KEY)) {
        localStorage.setItem(LS_KEY, clean);
        raw = clean;
      }
      connRevision = raw;
      list.forEach(function (c) {
        if ((c.authType !== 'password' && c.authType !== 'ttyd') || c.savePass !== true) clearSavedPass(c.id);
      });
      return list;
    } catch (e) { return []; }
  }

  // 异步拨号、文件读取、用户确认后都重新读取，不能用旧窗口的快照回写整张表。
  function syncConns() {
    var raw = localStorage.getItem(LS_KEY);
    state.conns = readConns(raw);
    connRevision = raw;
  }
  function persistConns() {
    var updated = JSON.stringify(state.conns.map(storedConn));
    if (localStorage.getItem(LS_KEY) !== connRevision) {
      syncConns();
      throw new Error('连接已在其他窗口变更，请重试');
    }
    localStorage.setItem(LS_KEY, updated);
    connRevision = updated;
  }

  // 临时凭据只存在当前页面的 JS 内存。页面关闭后即丢失,下次需要重新输入。
  var sessionKeyMap = Object.create(null);
  function saveSessionKey(id, privateKey, passphrase) {
    sessionKeyMap[id] = { privateKey: privateKey, passphrase: passphrase || '' };
  }
  function getSessionKey(id) { return sessionKeyMap[id] || null; }
  function clearSessionKey(id) { delete sessionKeyMap[id]; }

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
    n = Number(n);
    if (!Number.isFinite(n)) return '-';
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

  // 同一套描边图标用于导航、连接卡片和工作台,不依赖外部字体或请求。
  function uiIcon(name) {
    var paths = {
      terminal: '<path d="m5 7 5 5-5 5m8 0h6"/>',
      server: '<rect x="3" y="3" width="18" height="7" rx="2"/><rect x="3" y="14" width="18" height="7" rx="2"/><path d="M7 6.5h.01M7 17.5h.01M12 6.5h5M12 17.5h5"/>',
      bolt: '<path d="M13.5 2 4 13h7l-.5 9L20 10h-7z"/>',
      globe: '<circle cx="12" cy="12" r="9"/><ellipse cx="12" cy="12" rx="4" ry="9"/><path d="M3 12h18"/>',
      spark: '<path d="M10 3c.8 6.4 2.5 8.2 9 9-6.5.8-8.2 2.6-9 9-.8-6.4-2.5-8.2-9-9 6.5-.8 8.2-2.6 9-9ZM19 2v6m-3-3h6"/>',
      grid: '<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>',
      search: '<circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 5 5"/>',
      plus: '<path d="M12 5v14M5 12h14"/>',
      arrow: '<path d="M5 12h14m-5-5 5 5-5 5"/>',
      shield: '<path d="m12 3 8 3v6c0 5-8 9-8 9s-8-4-8-9V6l8-3Z"/><path d="m8.5 12 2.5 2.5 4.5-5"/>',
      key: '<circle cx="8" cy="8" r="5"/><path d="m11.5 11.5 9 9M17 16l-2 2M20 19l-2 2"/>',
      lock: '<rect x="5" y="10" width="14" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3M12 14v3"/>',
      link: '<path d="m10 13 4-4m-6 7-2 2a4.2 4.2 0 0 1-6-6l4-4a4.2 4.2 0 0 1 6 0m4 0 2-2a4.2 4.2 0 0 1 6 6l-4 4a4.2 4.2 0 0 1-6 0" transform="translate(1 0)"/>',
      edit: '<path d="m16 3 5 5-12 12-6 1 1-6L16 3Zm-2 2 5 5"/>',
      trash: '<path d="M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7M14 10v7"/>',
      download: '<path d="M12 3v12m-5-5 5 5 5-5M4 16v5h16v-5"/>',
      upload: '<path d="M12 16V4m-5 5 5-5 5 5M4 16v5h16v-5"/>',
      folder: '<path d="M3 7V5a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z"/>',
      chart: '<path d="M3 3v18h18M7 15l4-5 4 3 5-7"/>',
      close: '<path d="m6 6 12 12M6 18 18 6"/>',
      copy: '<rect x="8" y="8" width="13" height="13" rx="2"/><path d="M16 8V3H3v13h5"/>'
    };
    return '<svg class="ui-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">' + paths[name] + '</svg>';
  }

  function brandLabel() {
    var build = app.dataset.version;
    var version = build.endsWith(' (dev)') ? build : build.split(' ')[0];
    return '<span class="brand-label">WebSSH<small class="app-version" title="当前版本：' + esc(build) + '">' + esc(version) + '</small></span>';
  }

  // ---------- 渲染 ----------
  var app = el('app');
  window.addEventListener('resize', refitActiveTerminal);
  window.addEventListener('online', function () {
    state.tabs.forEach(function (tab) {
      (tab.aiLinks || []).forEach(function (a) { if (a.link && !a.paired) aiAction(tab, 'status', a); });
    });
  });
  document.addEventListener('keydown', function (e) {
    if (state.view === 'home' && e.key === '/' && !e.target.closest('input, textarea, select, dialog, .screen')) {
      e.preventDefault();
      el('conn-search').focus();
    }
  });

  function renderHome() {
    state.conns = loadConns();
    state.view = 'home';
    closeAllTabs();
    closeFtp();
    app.className = 'home-app';
    app.innerHTML =
      '<header class="home-nav">' +
        '<div class="brand"><span class="brand-mark">' + uiIcon('terminal') + '</span>' + brandLabel() + '</div>' +
        '<nav aria-label="工作区工具">' +
          '<button class="btn" id="nav-quick" aria-label="快速连接" title="快速连接">' + uiIcon('bolt') + '<span>快速连接</span></button>' +
          '<button class="btn" id="btn-import" aria-label="导入数据" title="从 JSON 备份恢复连接和命令，不上传到服务端">' + uiIcon('upload') + '<span>导入数据</span></button>' +
          '<button class="btn" id="btn-export" aria-label="导出备份" title="导出连接和命令，包含已保存的密码和私钥">' + uiIcon('download') + '<span>导出备份</span></button>' +
        '</nav>' +
        '<button class="btn" id="nav-ai">' + uiIcon('spark') + ' AI 授权管理</button>' +
      '</header>' +
      '<main class="home-body">' +
        '<header class="page-heading">' +
          '<h1>连接你的服务器</h1>' +
          '<p>通过 SSH 或 ttyd 连接终端，用 SFTP 管理文件。</p>' +
          '<div class="connection-actions">' +
            '<button class="btn primary" id="btn-ssh">' + uiIcon('terminal') + ' 连接 SSH</button>' +
            '<button class="btn" id="btn-ttyd">' + uiIcon('globe') + ' 连接 ttyd</button>' +
          '</div>' +
        '</header>' +
        '<div class="home-columns' + (state.conns.length ? '' : ' is-empty') + '">' +
          '<section class="connection-section" aria-label="已保存连接">' +
            '<div class="connection-toolbar"><h2>' + uiIcon('grid') + ' 已保存连接 <span class="count-pill">' + state.conns.length + '</span></h2>' +
              '<span class="local-chip">' + uiIcon('lock') + ' 本地存储</span></div>' +
            '<div class="connection-search">' + uiIcon('search') + '<input id="conn-search" type="search" placeholder="搜索名称、主机或用户名" aria-label="搜索已保存连接" autocomplete="off"><kbd>/</kbd></div>' +
            '<div class="conn-list" id="conn-list" aria-live="polite">' + connListHtml() + '</div>' +
          '</section>' +
          '<section class="quick-panel" id="quick-connect" aria-label="快速连接">' + homeFormHtml() + '</section>' +
        '</div>' +
      '</main>';

    el('nav-ai').addEventListener('click', openAIManager);
    el('btn-import').addEventListener('click', importLocalData);
    el('btn-export').addEventListener('click', exportLocalData);
    function focusQuickConnect() {
      el('quick-connect').scrollIntoView({ block: 'start' });
      el(el('h-protocol-ttyd').checked ? 'h-ttyd-url' : 'h-host').focus();
    }
    ['ssh', 'ttyd'].forEach(function (protocol) {
      el('btn-' + protocol).addEventListener('click', function () {
        el('h-protocol-' + protocol).click();
        focusQuickConnect();
      });
    });
    el('nav-quick').addEventListener('click', focusQuickConnect);
    el('conn-search').addEventListener('input', function () {
      el('conn-list').innerHTML = connListHtml(this.value);
      bindConnList();
    });
    bindConnList();
    bindHomeForm();
    enhancePasswordFields(app);
  }

  function connListHtml(query) {
    query = (query || '').trim().toLowerCase();
    var conns = state.conns.filter(function (c) {
      return !query || [c.name, c.host, c.user].join(' ').toLowerCase().indexOf(query) !== -1;
    });
    if (!conns.length) {
      return '<div class="connections-empty">' +
        (query ? '<span class="empty-icon">' + uiIcon('search') + '</span><h3>没有匹配的连接</h3><p>试试其他名称、主机地址或用户名。</p>' :
          '<img src="/assets/img/servers.svg?v=1" width="176" height="112" alt=""><h3>还没有保存的连接</h3><p>连接成功后，你的下一台服务器会自动出现在这里。</p>') + '</div>';
    }
    return conns.map(function (c) {
      var web = c.authType === 'ttyd';
      var target = web ? c.host : c.user + '@' + c.host + ':' + (c.port || 22);
      return '<article class="conn-card" data-id="' + esc(c.id) + '" tabindex="0" aria-label="连接 ' + esc(c.name || c.host) + '">' +
        '<div class="conn-card-head"><span class="server-icon">' + uiIcon(web ? 'globe' : 'server') + '</span><div class="conn-identity"><div class="name">' + esc(c.name || c.host) + '</div><span class="conn-protocol">' + (web ? 'ttyd' : 'SSH') + '</span></div><span class="conn-open">' + uiIcon('arrow') + '</span></div>' +
        '<div class="host" title="' + esc(target) + '">' + esc(target) + '</div>' +
        '<div class="conn-card-footer"><div class="conn-tags"><span class="badge' + (c.authType === 'key' ? ' badge-key' : '') + '">' +
          (web ? (c.user ? 'Basic 认证' : '无 Basic 认证') : c.authType === 'key' ? '密钥认证' : '密码认证') + '</span>' +
          (c.command ? '<span class="badge badge-cmd">' + uiIcon('terminal') + ' 初始命令</span>' : '') + '</div>' +
          '<div class="actions">' + (web ? '' : '<button class="btn sm act-link" data-act="link" title="生成快捷链接" aria-label="生成快捷链接">' + uiIcon('link') + '</button>') +
          '<button class="btn sm act-edit" data-act="edit" title="编辑连接" aria-label="编辑连接">' + uiIcon('edit') + '</button>' +
          '<button class="btn sm danger act-del" data-act="del" title="删除连接" aria-label="删除连接">' + uiIcon('trash') + '</button></div></div></article>';
    }).join('');
  }

  // Separate controls prevent an SSH password, key or startup command from
  // being sent accidentally when switching to a web terminal.
  function protocolField(prefix, web) {
    var group = prefix + '-protocol';
    function option(value, text, checked) {
      return '<label><input type="radio" name="' + group + '" id="' + group + '-' + value +
        '" value="' + value + '" autocomplete="off" aria-controls="' + prefix + '-' + value + '-fields"' +
        (checked ? ' checked' : '') + '><span>' + text + '</span></label>';
    }
    return '<div class="protocol-switch" id="' + group + '" role="radiogroup" aria-label="连接方式">' +
      option('ssh', 'SSH', !web) + option('ttyd', 'ttyd · Web 终端', web) + '</div>';
  }

  function ttydFields(prefix, conn, pass) {
    var web = conn && conn.authType === 'ttyd';
    function field(id, label, value, hint) {
      var key = prefix + '-ttyd-' + id;
      return '<div class="field"><label for="' + key + '">' + label + '</label><input type="' + (id === 'pass' ? 'password' : 'text') +
        '" id="' + key + '" value="' + esc(value) + '" placeholder="' + hint + '" spellcheck="false" autocomplete="' + (id === 'pass' ? 'new-password' : 'off') + '"></div>';
    }
    return '<div id="' + prefix + '-ttyd-fields"' + (web ? '' : ' hidden') + '>' +
      field('url', 'ttyd 页面地址', web ? conn.host : '', 'https://terminal.example.com/console/') +
      field('user', 'Basic 用户名（可选）', web ? conn.user : '', '不是 VPS 登录用户名') +
      field('pass', 'Basic 密码（可选）', web ? pass : '', '未启用 Basic 认证时留空') +
      '<label class="checkline"><input type="checkbox" id="' + prefix + '-ttyd-save"' + (web && conn.savePass ? ' checked' : '') + '> 在本浏览器保存 Basic 密码</label>' +
      '<p class="ttyd-hint">填写已运行的 ttyd 页面网址，默认使用 HTTPS。无需 SSH，不支持 SFTP 或资源监控。AI 协作需要可写的独立 sh/bash 终端（-W）。</p></div>';
  }

  function homeFormHtml() {
    return '<div class="home-form">' +
      '<div class="home-form-head"><h2>' + uiIcon('bolt') + ' 快速连接</h2>' + protocolField('h', false) + '</div>' +
      '<div class="err-banner" id="home-err" role="alert" style="display:none"></div>' +
      '<div class="field"><label for="h-name">连接名称 <span class="optional">可选</span></label><input type="text" id="h-name" placeholder="例如：生产环境 · 东京" autocomplete="off"></div>' +
      ttydFields('h') + '<div id="h-ssh-fields">' +
      '<div class="home-form-grid host-row"><div class="field"><label for="h-host">主机地址</label><input type="text" id="h-host" placeholder="IP 或域名" autocomplete="off" spellcheck="false"></div>' +
        '<div class="field"><label for="h-port">端口</label><input type="number" id="h-port" min="1" max="65535" value="22"></div></div>' +
      '<div class="home-form-grid"><div class="field"><label for="h-user">用户名</label><input type="text" id="h-user" value="root" autocomplete="off" spellcheck="false"></div>' +
        '<div class="field"><label for="h-auth">认证方式</label><select id="h-auth"><option value="password">密码认证</option><option value="key">SSH 私钥</option></select></div></div>' +
      '<div class="field" id="h-password-field"><label for="h-pass">密码</label><input type="password" id="h-pass" autocomplete="new-password" placeholder="输入 SSH 密码"></div>' +
      '<div id="h-keywrap" class="field" style="display:none"><label for="h-key">SSH 私钥</label><input type="file" id="h-keyfile" aria-label="选择私钥文件" accept=".pem,.key,.ppk,.id_rsa,.id_ed25519"><textarea id="h-key" rows="5" placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"></textarea><div class="field key-passphrase"><label for="h-passphrase">私钥口令 <span class="optional">可选</span></label><input type="password" id="h-passphrase" autocomplete="new-password"></div></div>' +
      '<div class="connection-settings"><label class="checkline"><input type="checkbox" id="h-savepass" checked> 在本浏览器保存凭据</label>' +
      '<details class="connection-options"><summary>连接选项</summary><div class="field"><label for="h-cmd">连接后执行的命令</label><input type="text" id="h-cmd" placeholder="cd /var/www && ls" autocomplete="off"></div></details>' +
      '</div></div><button class="btn primary" id="h-connect"><span id="h-connect-label">连接 SSH</span>' + uiIcon('arrow') + '</button>' +
      '<div class="form-security">' + uiIcon('shield') + '<span id="h-security"></span></div></div>';
  }

  function bindProtocol(prefix) {
    function update() {
      var web = el(prefix + '-protocol-ttyd').checked;
      el(prefix + '-ssh-fields').hidden = web;
      el(prefix + '-ttyd-fields').hidden = !web;
      el(prefix === 'h' ? 'home-err' : 'editor-err').style.display = 'none';
      if (prefix === 'h') {
        el('h-connect-label').textContent = web ? '连接 ttyd' : '连接 SSH';
        el('h-security').textContent = web ? '由网关连接 ttyd · 请核对目标网址' : 'SSH 加密传输 · 仅在勾选时保存密码或私钥';
      }
    }
    el(prefix + '-protocol').addEventListener('change', update);
    update();
  }

  function bindHomeForm() {
    bindProtocol('h');
    el('h-auth').addEventListener('change', function () {
      var key = el('h-auth').value === 'key';
      el('h-keywrap').style.display = key ? '' : 'none';
      el('h-password-field').style.display = key ? 'none' : '';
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
    ['h-name', 'h-host', 'h-user', 'h-port', 'h-pass', 'h-cmd', 'h-passphrase', 'h-ttyd-url', 'h-ttyd-user', 'h-ttyd-pass'].forEach(function (id) {
      el(id).addEventListener('keydown', function (e) { if (e.key === 'Enter') quickConnect(); });
    });
  }

  // 主区快速连接:保存(成功连上后)→ 新标签页打开 → 表单文字保留
  function hostIdentity(spec) {
    if (spec.authType === 'ttyd') return 'ttyd:' + spec.host;
    return JSON.stringify([String(spec.host).trim().toLowerCase().replace(/\.$/, ''), Number(spec.port || 22)]);
  }

  function checkedFingerprint(value) {
    // 32 字节的无填充标准 Base64：最后一位的低两位必须为零。
    if (typeof value !== 'string' || value.length !== 50 || !/^SHA256:[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]$/.test(value)) {
      throw new Error('主机指纹格式无效，必须是完整、规范的 SHA256 指纹');
    }
    return value;
  }

  function matchFingerprint(expected, value) {
    checkedFingerprint(value);
    if (expected && expected !== value) throw new Error('SSH 主机指纹冲突，已拒绝连接。请通过可信渠道核实主机密钥。');
    return value;
  }

  function knownFingerprint(spec, records) {
    var target = hostIdentity(spec);
    var pin = localStorage.getItem(LS_HOST_PREFIX + target);
    pin = pin === null ? '' : checkedFingerprint(pin);
    (records || readConns()).forEach(function (c) {
      if (hostIdentity(c) === target && c.fingerprint !== undefined && c.fingerprint !== '') {
        pin = matchFingerprint(pin, c.fingerprint);
      }
    });
    return pin;
  }

  function resolveFingerprint(spec, records) {
    var pin = knownFingerprint(spec, records);
    return spec.fingerprint === undefined || spec.fingerprint === '' ? pin : matchFingerprint(pin, spec.fingerprint);
  }

  // 网关的 SSH 拨号超时不覆盖浏览器到网关的网络、响应体或 WebSocket 握手。
  // 各阶段独立计时，不把用户核对首次连接指纹的时间计入超时。
  var connectTimeoutMs = 15000;

  function postSession(spec) {
    return timedSessionStep('创建会话超时，请检查网络或网关', function (signal) {
      return fetch('/api/session', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(spec), signal: signal
      }).then(parseApiResponse);
    });
  }

  async function timedSessionStep(message, run) {
    var controller = new AbortController();
    var timer = setTimeout(function () { controller.abort(); }, connectTimeoutMs);
    try { return await run(controller.signal); }
    catch (err) {
      if (controller.signal.aborted) throw new Error(message);
      throw err;
    } finally { clearTimeout(timer); }
  }

  function releaseSession(kind, token) {
    if (!token) return;
    fetch('/api/' + kind + '/close', {
      method: 'POST', keepalive: true, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: token })
    }).catch(function () { /* 页面退出或网络中断时由网关超时回收 */ });
  }

  async function requestSession(spec, stillOpen) {
    if (spec.authType === 'ttyd') {
      var web = await postSession({ authType: 'ttyd', host: spec.host, user: spec.user, password: spec.password });
      if (!web.ok || !web.j.token) throw new Error(web.j.error || 'ttyd 连接失败');
      if (!stillOpen() || web.j.transport !== 'ttyd' || web.j.host !== spec.host || web.j.user !== spec.user) {
        releaseSession('session', web.j.token);
        if (!stillOpen()) return null;
        throw new Error('ttyd 连接目标不一致');
      }
      return web.j;
    }
    var pin = knownFingerprint(spec);
    var supplied = spec.fingerprint;
    if (supplied !== undefined && supplied !== '') matchFingerprint(pin, supplied);
    if (!pin) {
      // 未知主机只发送公开元数据。网关在密钥交换阶段主动中止，不做用户认证。
      var challenge = await postSession({ host: spec.host, port: spec.port, user: spec.user, authType: 'password' });
      if (challenge.ok) releaseSession('session', challenge.j.token);
      if (!stillOpen()) return null;
      if (challenge.status !== 428) throw new Error(challenge.j.error || '网关未返回待核对的主机指纹');
      pin = matchFingerprint(supplied, challenge.j.fingerprint);
      var current = knownFingerprint(spec);
      if (current) matchFingerprint(current, pin);
      else if (!confirm('首次连接 ' + spec.host + ':' + (spec.port || 22) + '\n\n' + pin +
        '\n\n请通过服务器控制台等可信渠道核对完整指纹。仅在一致时确认并继续登录。')) {
        throw new Error('已取消主机指纹确认，未发送登录凭据');
      }
    }
    // 先固定再认证。跨窗口首次确认串行化；第二个窗口只能接受相同的指纹。
    function remember() {
      if (!stillOpen()) return;
      matchFingerprint(knownFingerprint(spec), pin);
      localStorage.setItem(LS_HOST_PREFIX + hostIdentity(spec), pin);
    }
    // 已固定的指纹只需复核，重连不应等待其他窗口的首次确认锁。
    if (localStorage.getItem(LS_HOST_PREFIX + hostIdentity(spec)) !== pin) {
      if (typeof navigator !== 'undefined' && navigator.locks) {
        await timedSessionStep('等待主机指纹确认超时', function (signal) {
          return navigator.locks.request('webssh.hostkey', { signal: signal }, remember);
        });
      } else remember();
    }
    if (!stillOpen()) return null;
    matchFingerprint(knownFingerprint(spec), pin);
    spec.fingerprint = pin;
    var r = await postSession(spec);
    if (!r.ok || !r.j.token) throw new Error(r.j.error || '会话创建失败');
    try {
      if (!stillOpen()) { releaseSession('session', r.j.token); return null; }
      matchFingerprint(pin, r.j.fingerprint);
      matchFingerprint(knownFingerprint(spec), pin);
      return r.j;
    } catch (err) { releaseSession('session', r.j.token); throw err; }
  }

  function saveConnection(conn, spec, existing) {
    syncConns();
    var i = state.conns.findIndex(function (c) { return c.id === conn.id; });
    if (JSON.stringify(state.conns[i]) !== JSON.stringify(existing || undefined)) {
      throw new Error('连接已在其他窗口修改或删除，请重新打开编辑器');
    }
    conn.fingerprint = conn.authType === 'ttyd' ? '' : resolveFingerprint(spec, state.conns);
    conn.hasPass = conn.authType === 'password' || conn.authType === 'ttyd';
    if (conn.savePass && !conn.hasPass) {
      conn.privateKey = spec.privateKey;
      conn.passphrase = spec.passphrase || '';
    }
    if (i < 0) state.conns.push(conn); else state.conns[i] = conn;
    persistConns();
    clearSessionKey(conn.id);
    delete sessionPwdMap[conn.id];
    if (conn.hasPass && conn.savePass) savePassToLS(conn.id, spec.password);
    else clearSavedPass(conn.id);
    if (!conn.savePass) {
      if (conn.hasPass) sessionPwdMap[conn.id] = spec.password;
      else saveSessionKey(conn.id, spec.privateKey, spec.passphrase);
    }
  }

  function ttydForm(prefix, existing) {
    var host = el(prefix + '-ttyd-url').value.trim();
    var user = el(prefix + '-ttyd-user').value.trim();
    var pass = el(prefix + '-ttyd-pass').value;
    var url;
    try { url = new URL(host); } catch (_) { /* report below */ }
    if (!url || !/^https?:\/\//i.test(host) || /[?#%\\\s]/.test(host) || url.username || url.password || /\/\.{1,2}(?:\/|$)/.test(host)) {
      throw new Error('请填写完整的 ttyd 页面网址，不含账号、密码、查询参数或锚点');
    }
    if (user.includes(':') || (!user && pass)) throw new Error('请核对 Basic 用户名和密码，无认证时两项均留空');
    host = url.href.replace(/\/$/, '');
    var conn = { id: existing ? existing.id : uid(), name: el(prefix + '-name').value.trim() || host,
      host: host, user: user, port: 0, authType: 'ttyd', command: '', savePass: !!user && el(prefix + '-ttyd-save').checked };
    return { conn: conn, spec: Object.assign({}, conn, { password: pass }) };
  }

  var quickPending = false;
  function quickConnect() {
    var errBox = el('home-err');
    errBox.style.display = 'none';
    if (el('h-protocol-ttyd').checked) {
      try {
        var web = ttydForm('h');
        connectAndSave(web.spec, web.conn, errBox);
      } catch (err) { showErr(errBox, err.message); }
      return;
    }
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
    if (authType === 'key' && !privateKey.trim()) { showErr(errBox, '私钥不能为空'); return; }

    // 先核对主机并验证凭据，登录成功后才保存连接。
    var spec = {
      name: name || host, host: host, port: port, user: user,
      authType: authType, command: command
    };
    if (authType === 'key') {
      spec.privateKey = privateKey; spec.passphrase = passphrase || '';
    } else {
      spec.password = password;
    }

    connectAndSave(spec, { id: uid(), name: name || host, host: host, port: port, user: user,
      authType: authType, command: command, savePass: savePass }, errBox);
  }

  function connectAndSave(spec, conn, errBox) {
    if (quickPending) return;
    quickPending = true;
    requestSession(spec, function () { return el('home-err') === errBox; })
      .then(function (session) {
        if (!session) return;
        try {
          saveConnection(conn, spec);
          // 直接附着已认证的会话；另开窗口将再次拨号，白占一个会话名额。
          openTerminal(spec, conn, session);
        } catch (err) { releaseSession('session', session.token); throw err; }
      })
      .catch(function (err) { showErr(errBox, '连接失败: ' + err.message); })
      .finally(function () { quickPending = false; });
  }

  function openEditor(id) {
    syncConns();
    var existing = id ? state.conns.find(function (c) { return c.id === id; }) : null;
    var f = existing || { host: '', port: 22, user: 'root', authType: 'password', savePass: true, command: '' };
    if (existing && !existing.savePass) f = Object.assign({}, existing, getSessionKey(id));
    var savedPass = existing && existing.savePass ? getSavedPass(id) : (sessionPwdMap[id] || '');

    var editor = document.createElement('dialog');
    editor.id = 'editor-screen';
    editor.setAttribute('aria-labelledby', 'editor-title');
    editor.innerHTML =
      '<h3 id="editor-title">' + (existing ? '编辑连接' : '新建连接') + '</h3>' +
      protocolField('f', f.authType === 'ttyd') +
      '<div class="err-banner" id="editor-err" role="alert" style="display:none"></div>' +
      '<div class="field"><label for="f-name">连接名称 <span class="optional">留空时使用主机名</span></label>' +
      '<input type="text" id="f-name" placeholder="例如：我的 VPS" value="' + esc(f.name || '') + '"></div>' +
      ttydFields('f', f, savedPass) + '<div id="f-ssh-fields">' +
      '<div class="field"><label for="f-host">主机地址</label>' +
      '<input type="text" id="f-host" placeholder="example.com 或 1.2.3.4" value="' + esc(f.authType === 'ttyd' ? '' : f.host) + '"></div>' +
      '<div class="field" style="display:flex;gap:10px"><div style="flex:1"><label for="f-user">用户名</label>' +
      '<input type="text" id="f-user" value="' + esc(f.authType === 'ttyd' ? 'root' : f.user || 'root') + '"></div>' +
      '<div style="width:110px"><label for="f-port">端口</label><input type="number" id="f-port" min="1" max="65535" value="' + esc(f.port || 22) + '"></div></div>' +
      '<div class="field"><label for="f-auth">认证方式</label>' +
      '<select id="f-auth"><option value="password"' + (f.authType !== 'key' ? ' selected' : '') + '>密码</option>' +
      '<option value="key"' + (f.authType === 'key' ? ' selected' : '') + '>私钥</option></select></div>' +
      '<div id="auth-pass" class="field"><label for="f-pass">密码</label>' +
      '<input type="password" id="f-pass" autocomplete="new-password" value="' + esc(f.authType === 'ttyd' ? '' : savedPass) + '">' +
      '<div class="hint">只有勾选保存凭据，密码或私钥才会存入本浏览器</div></div>' +
      '<div id="auth-key" class="field" style="display:' + (f.authType === 'key' ? '' : 'none') + '"><label for="f-key">私钥（PEM / OpenSSH）</label>' +
      '<div class="hint">粘贴私钥内容，或选择本机私钥文件自动填入</div>' +
      '<input type="file" id="f-keyfile" aria-label="选择私钥文件" accept=".pem,.key,.ppk,.id_rsa,.id_ed25519" style="margin-bottom:6px">' +
      '<textarea id="f-key" rows="6" placeholder="-----BEGIN OPENSSH PRIVATE KEY-----">' + esc(f.privateKey || '') + '</textarea>' +
      '<div class="field" style="margin-top:8px;display:flex;gap:8px"><div style="flex:1"><label for="f-passphrase">私钥口令（可选）</label>' +
      '<input type="password" id="f-passphrase" value="' + esc(f.passphrase || '') + '"></div>' +
      '<div style="width:130px;align-self:flex-end"><label>&nbsp;</label>' +
      '<button type="button" class="btn sm" id="f-key-clear" style="width:100%">清空</button></div></div></div>' +
      '<div class="field"><label for="f-cmd">登录后自动执行命令（可选）</label>' +
      '<input type="text" id="f-cmd" placeholder="例如：cd /var/www && ls" value="' + esc(f.command || '') + '"></div>' +
      '<label class="checkline"><input type="checkbox" id="f-savepass"' + (f.savePass ? ' checked' : '') + '> 保存凭据到本浏览器</label></div>' +
      '<div class="footer">' +
      '<button class="btn" id="f-cancel">取消</button>' +
      '<button class="btn primary" id="f-conn">' + (existing ? '保存' : '连接') + '</button>' +
      '</div>';

    app.appendChild(editor);
    bindProtocol('f');
    if (f.authType === 'ttyd') {
      el('f-ttyd-url').addEventListener('input', function () { el('f-ttyd-pass').value = ''; });
    }
    enhancePasswordFields(editor);
    editor.addEventListener('close', function () { editor.remove(); });
    editor.showModal();

    el('f-auth').addEventListener('change', function () {
      var key = el('f-auth').value === 'key';
      el('auth-pass').style.display = key ? 'none' : '';
      el('auth-key').style.display = key ? '' : 'none';
    });
    el('f-cancel').addEventListener('click', function () { editor.close(); });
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
    if (el('f-protocol-ttyd').checked) {
      try {
        var web = ttydForm('f', existing);
        saveConnection(web.conn, web.spec, existing);
        el('editor-screen').remove();
        if (existing) renderHome(); else connect(web.conn.id);
      } catch (err) { showErr(errBox, err.message); }
      return;
    }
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
    if (authType === 'key' && !privateKey.trim()) { showErr(errBox, '私钥不能为空'); return; }

    var conn = { id: existing ? existing.id : uid(), name: name, host: host, port: port, user: user,
      authType: authType, command: command, savePass: savePass };
    try {
      saveConnection(conn, { host: host, port: port, password: password, privateKey: privateKey, passphrase: passphrase }, existing);
    } catch (err) { showErr(errBox, err.message); return; }
    el('editor-screen').remove();
    if (!existing) connect(conn.id);
    else renderHome();
  }

  function showErr(box, msg) { box.textContent = msg; box.style.display = 'block'; }

  function enhancePasswordFields(root) {
    if (window.PasswordVisibility) window.PasswordVisibility.enhancePasswordFields(root);
  }

  function removeConn(id) {
    if (!confirm('删除该连接?')) return;
    syncConns();
    delete sessionPwdMap[id];
    clearSavedPass(id);
    clearSessionKey(id);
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
      card.addEventListener('keydown', function (e) {
        if (e.target !== card || (e.key !== 'Enter' && e.key !== ' ')) return;
        e.preventDefault();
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
  // 从保存的连接还原出可用的 spec(凭据从 localStorage 取回)。
  // openConnNewTab 与终端选择器共用这一处,避免两条路径各写一份凭据还原逻辑。
  function specFromConn(conn) {
    if (!conn) return null;
    var spec = {
      name: conn.name || conn.host, host: conn.host, port: conn.port, user: conn.user,
      authType: conn.authType, command: conn.command || '', fingerprint: conn.fingerprint === undefined ? '' : conn.fingerprint
    };
    if (conn.authType === 'key') {
      var key = conn.savePass === true
        ? (conn.privateKey ? { privateKey: conn.privateKey, passphrase: conn.passphrase || '' } : null)
        : getSessionKey(conn.id);
      if (!key) {
        openEditor(conn.id);
        return null;
      }
      spec.privateKey = key.privateKey;
      spec.passphrase = key.passphrase || '';
    } else {
      if (conn.savePass === true) {
        if (localStorage.getItem(LS_PASS_PREFIX + conn.id) === null) {
          openEditor(conn.id);
          return null;
        }
        spec.password = getSavedPass(conn.id);
      } else {
        if (conn.authType === 'ttyd' && conn.user && sessionPwdMap[conn.id] === undefined) {
          openEditor(conn.id); return null;
        }
        spec.password = conn.authType === 'ttyd' && !conn.user ? '' : sessionPwd(conn.id);
      }
      if (spec.password === null) return null;
    }
    return spec;
  }

  function openConnNewTab(id) {
    syncConns();
    var conn = state.conns.find(function (c) { return c.id === id; });
    if (!conn) return;
    var spec = specFromConn(conn);
    if (!spec) return;
    if (conn.savePass !== true) { openTerminal(spec, conn); return; }
    // 仅传 id。目标、指纹、初始命令和凭据都必须从新窗口自己的本地记录读取。
    var launch = { connId: id };
    var url = location.origin + location.pathname + '#conn=' + encodeURIComponent(JSON.stringify(launch));
    var w = window.open(url, '_blank');
    if (!w) alert('浏览器阻止了新窗口打开,请允许弹窗');
  }

  // 已打开的标签里是否已有同一目标(host+port+user)。端口缺省按 22 归一,
  // 否则「:22」与留空会被当成两台机器重复连。
  function findDuplicateTab(spec) {
    var host = spec.host, port = spec.port || 22, user = spec.user;
    return state.tabs.find(function (t) {
      return t.spec.host === host && (t.spec.port || 22) === port && t.spec.user === user;
    }) || null;
  }

  // 顶栏「＋ 终端」:选一台机器在当前窗口新开标签页,而不是再复制当前主机。
  // 想要同机第二个终端,直接再选一次同一台即可。
  function openTerminalPicker() {
    syncConns();
    var old = el('term-pick-screen'); if (old) old.remove();
    var listHtml = state.conns.length
      ? state.conns.map(function (c) {
          return '<button type="button" class="pick-row" data-id="' + esc(c.id) + '">' +
            '<span class="pick-name">' + esc(c.name || c.host) + '</span>' +
            '<span class="pick-host">' + (c.authType === 'ttyd' ? 'ttyd · ' + esc(c.host) : esc(c.user) + '@' + esc(c.host) + ':' + esc(c.port || 22)) + '</span>' +
            '</button>';
        }).join('')
      : '<div class="muted" style="padding:10px">还没有保存的连接。先去首页新建一个。</div>';
    var html =
      '<div class="screen open" id="term-pick-screen"><div class="card">' +
      '<h3>选择要连接的机器</h3>' +
      '<div class="pick-list">' + listHtml + '</div>' +
      '<div class="footer"><button class="btn" id="pick-home">去首页新建连接</button>' +
      '<button class="btn" id="pick-cancel">取消</button></div>' +
      '</div></div>';
    var div = document.createElement('div');
    div.innerHTML = html;
    app.appendChild(div.firstChild);
    var scr = el('term-pick-screen');
    scr.addEventListener('click', function (e) { if (e.target === scr) scr.remove(); });
    el('pick-cancel').addEventListener('click', function () { scr.remove(); });
    el('pick-home').addEventListener('click', function () { scr.remove(); renderHome(); });
    scr.querySelectorAll('.pick-row').forEach(function (b) {
      b.addEventListener('click', function () {
        var conn = state.conns.find(function (c) { return c.id === b.dataset.id; });
        if (!conn) return;
        var spec = specFromConn(conn);
        if (!spec) return;
        scr.remove();
        // 已有同机标签则聚焦它,避免重复连同一台
        var dup = findDuplicateTab(spec);
        if (dup) { activateTab(dup.id); return; }
        addTab(spec, conn);
      });
    });
  }

  // ---------- 快捷链接 ----------
  // 生成形如 ?host=&user=&port=&pass=<b64>&cmd= 的链接;打开即自动连接。
  // 密钥方式不支持(与 eooce/webssh 一致):私钥 DLL 后太长且不便共享。
  function genLink(id) {
    syncConns();
    var conn = state.conns.find(function (c) { return c.id === id; });
    if (!conn) return;
    if (conn.authType === 'ttyd') return;
    if (conn.authType === 'key') {
      alert('密钥方式登录不支持生成快捷链接,请改用密码方式登录');
      return;
    }
    var pass = conn.savePass && localStorage.getItem(LS_PASS_PREFIX + id) !== null ? getSavedPass(id) : null;
    if (pass === null) {
      pass = prompt('输入 ' + conn.host + ' 的密码(将包含在链接中):');
      if (pass === null) return;
    }
    var params = new URLSearchParams();
    params.set('host', conn.host);
    if (conn.name) params.set('name', conn.name);
    params.set('user', conn.user);
    params.set('port', conn.port || 22);
    params.set('pass', btoa(unescape(encodeURIComponent(pass)))); // UTF-8 安全 btoa
    if (conn.command) params.set('cmd', conn.command);
    try {
      var pin = resolveFingerprint(conn);
      if (pin) params.set('fp', pin);
    } catch (err) { alert(err.message); return; }

    var url = location.origin + location.pathname + '?' + params.toString();
    showLinkDialog(url);
  }

  function showLinkDialog(url) {
    var html =
      '<div class="screen open" id="link-screen"><div class="card">' +
      '<h3>' + uiIcon('link') + ' 快捷链接</h3>' +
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
    if (!host || !user || !q.has('pass')) { renderHome(); return; }
    if (q.has('fp') && (q.getAll('fp').length !== 1 || !q.get('fp'))) {
      renderHome(); alert('快捷链接中的主机指纹为空或重复'); return;
    }
    var port = Number(q.get('port') || 22);
    if (!Number.isInteger(port) || port < 1 || port > 65535) { renderHome(); alert('端口无效'); return; }
    try {
      pass = decodeURIComponent(escape(atob(pass))); // base64 → UTF-8
    } catch (e) { /* pass 原样 */ }
    var spec = {
      name: q.get('name') || host,
      host: host, port: port, user: user,
      authType: 'password', password: pass,
      fingerprint: q.get('fp') || '', command: q.get('cmd') || ''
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
    syncConns();
    var cmds = loadCmdStore();
    if (!state.conns.length && !Object.keys(cmds).some(function (key) { return cmds[key].length; })) {
      alert('还没有保存的连接或命令,没有可导出的内容。');
      return;
    }
    // 只导出允许持久化的字段，未勾选保存的私钥、口令和摘要始终剔除。
    // 已保存的密码从 webssh.pass.<id> 合并回来。
    var conns = state.conns.map(function (c) {
      var item = storedConn(c);
      item.password = (item.authType === 'password' || item.authType === 'ttyd') && item.savePass === true ? getSavedPass(item.id) : '';
      return item;
    });
    var payload = {
      app: 'web-ssh',
      schema: 1,
      exportedAt: new Date().toISOString(),
      origin: location.origin,
      count: conns.length,
      conns: conns,
      cmds: cmds // 整份命令板,也保留未保存为连接的 SSH 目标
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

  // 在文件入口一次校验并规范化连接和命令,旧备份没有 cmds 时按空命令板处理。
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
      var item = storedConn(src);
      item.host = host;
      item.port = parseInt(item.port, 10) || 22;
      item.user = String(item.user == null ? '' : item.user);
      if (item.authType === 'ttyd') {
        item.port = 0; item.fingerprint = ''; item.command = '';
        if (!/^https?:\/\//i.test(item.host) || /[?#%@\\\s]/.test(item.host)) return;
      } else item.authType = item.authType === 'key' ? 'key' : 'password';
      item.name = (item.name == null || item.name === '') ? host : String(item.name);
      item.command = String(item.command == null ? '' : item.command);
      item.password = typeof src.password === 'string' ? src.password : '';
      conns.push(item);
    });
    var cmds = Object.create(null);
    if (obj.cmds !== undefined) {
      if (!obj.cmds || typeof obj.cmds !== 'object' || Array.isArray(obj.cmds)) {
        return { ok: false, reason: '备份里的命令板格式不正确。' };
      }
      var validCmds = Object.keys(obj.cmds).every(function (key) {
        var list = obj.cmds[key];
        if (!Array.isArray(list) || list.length > 200) return false;
        cmds[key] = [];
        return list.every(function (cmd) {
          if (!cmd || typeof cmd.text !== 'string' || !cmd.text.trim() ||
              (cmd.name != null && typeof cmd.name !== 'string')) return false;
          cmds[key].push({ name: cmd.name || '', text: cmd.text });
          return true;
        });
      });
      if (!validCmds) return { ok: false, reason: '备份里的命令格式不正确或单个目标超过 200 条命令。' };
    }
    if (!conns.length && !Object.keys(cmds).some(function (key) { return cmds[key].length; })) {
      return { ok: false, reason: '备份里没有可用的连接记录或命令。' };
    }
    return { ok: true, conns: conns, cmds: cmds };
  }

  // 写进 state.conns 与 localStorage。密码按存储模型拆到独立键,不进 conns 记录。
  function applyImportedConns(items) {
    var seen = Object.create(null);
    var takenIds = Object.create(null);
    state.conns.forEach(function (c) {
      seen[connSignature(c)] = true;
      takenIds[c.id] = true;
    });
    var added = 0, skipped = 0;
    items.forEach(function (item) {
      if (seen[connSignature(item)]) { skipped++; return; }
      var rec = storedConn(item);
      if (!rec.id || takenIds[rec.id]) rec.id = uid();   // id 冲突就换新的,绝不覆盖已有记录
      takenIds[rec.id] = true;
      if (rec.authType === 'password' || rec.authType === 'ttyd') {
        rec.hasPass = item.hasPass === true || !!item.password;
        rec.savePass = item.savePass === true && rec.hasPass;
        if (rec.savePass) savePassToLS(rec.id, item.password); else clearSavedPass(rec.id);
      } else {
        rec.hasPass = false;                              // 与新建密钥连接时保持一致
        if (rec.savePass === true && typeof rec.privateKey === 'string' && rec.privateKey) {
          rec.keyName = rec.keyName || rec.privateKey.trim().slice(0, 40) + '...';
        } else {
          // 导入旧备份时也不能把“未保存”的私钥重新落进 localStorage。
          delete rec.privateKey;
          delete rec.passphrase;
          delete rec.keyName;
          rec.savePass = false;
          clearSessionKey(rec.id);
        }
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
        syncConns();
        // 先算清楚会跳过多少条,让用户确认后再动本地数据
        var sig = {};
        state.conns.forEach(function (c) { sig[connSignature(c)] = true; });
        var dup = parsed.conns.filter(function (c) { return sig[connSignature(c)]; }).length;
        var fresh = parsed.conns.length - dup;
        // 命令按 SSH 目标合并,不依赖连接 id;已有连接也能单独补回命令。
        var cmdStore = Object.assign(Object.create(null), loadCmdStore());
        var cmdAdded = 0;
        Object.keys(parsed.cmds).forEach(function (key) {
          var list = cmdStore[key] || [];
          parsed.cmds[key].forEach(function (cmd) {
            if (list.length < 200 && !list.some(function (c) { return c.name === cmd.name && c.text === cmd.text; })) {
              list.push(cmd);
              cmdAdded++;
            }
          });
          cmdStore[key] = list;
        });
        if (!fresh && !cmdAdded) { alert('备份里的连接和命令都已存在或命令板已满,没有需要导入的新数据。'); return; }
        var msg = '将导入 ' + fresh + ' 条连接' + (dup ? '(跳过 ' + dup + ' 条已存在的)' : '') +
          (cmdAdded ? ',恢复 ' + cmdAdded + ' 条命令' : '') + '。继续?';
        if (!confirm(msg)) return;
        syncConns();
        try {
          var pins = Object.create(null);
          parsed.conns.forEach(function (c) {
            var target = hostIdentity(c);
            var pin = resolveFingerprint(c, state.conns);
            if (pin) pins[target] = matchFingerprint(pins[target], pin);
          });
        } catch (err) { alert('导入失败:' + err.message); return; }
        if (cmdAdded && !saveCmdStore(cmdStore)) {
          alert('导入失败:浏览器本地存储不可写,命令未保存。');
          return;
        }
        var r = applyImportedConns(parsed.conns);
        if (r.added) persistConns();
        renderHome();
        alert('导入完成:新增 ' + r.added + ' 条连接' + (r.skipped ? ',跳过 ' + r.skipped + ' 条已存在的' : '') +
          (cmdAdded ? ',恢复 ' + cmdAdded + ' 条命令' : '') + '。');
      }, function (reason) { alert('导入失败:' + reason); });
    });
    input.click();
  }

  // ---------- 连接 ----------
  function connect(id) {
    var conn = state.conns.find(function (c) { return c.id === id; });
    var spec = specFromConn(conn);
    if (spec) openTerminal(spec, conn);
  }

  // 未保存的密码只在本页复用。
  var sessionPwdMap = {};
  function sessionPwd(id) {
    if (sessionPwdMap[id] !== undefined) return sessionPwdMap[id];
    var p = prompt('输入 ' + id + ' 的 SSH 密码:');
    if (p === null) return null;
    sessionPwdMap[id] = p;
    return sessionPwdMap[id];
  }

  function openTerminal(spec, conn) {
    var existingSession = arguments[2];
    state.view = 'term';
    if (!el('wb-tabbar')) renderWorkbenchShell();
    addTab(spec, conn || null, existingSession);
  }

  // ---------- 工作台外壳 ----------
  function renderWorkbenchShell() {
    app.className = 'workbench-app';
    var desktop = window.innerWidth >= 900;
    var filesBtn = desktop ? '' :
      '<button class="btn" id="btn-files" title="SFTP 文件管理">' + uiIcon('folder') + ' 文件</button>';

    app.innerHTML =
      '<div class="topbar">' +
      '<button class="btn" id="btn-back">‹ 返回</button><span class="workbench-brand">' + uiIcon('terminal') + brandLabel() + '</span>' +
      '<span class="spacer"></span>' +
      '<button class="btn" id="btn-search" title="搜索回滚缓冲 (Ctrl+F)">' + uiIcon('search') + ' 搜索</button>' +
      '<button class="btn" id="btn-newtab" title="新建终端标签">' + uiIcon('plus') + ' 终端</button>' +
      filesBtn +
      '<button class="btn" id="btn-cmd" title="命令板">' + uiIcon('terminal') + ' 命令</button>' +
      '<button class="btn" id="btn-ai" title="AI 协作链接" disabled>' + uiIcon('link') + ' <span id="ai-label">AI 协作</span></button>' +
      '<button class="btn" id="btn-monitor" title="显示/隐藏资源条">' + uiIcon('chart') + ' 资源</button>' +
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
      '<div class="cmd-pane" id="cmd-pane" style="display:none">' +
      '<div class="cmd-pane-head"><h3>' + uiIcon('terminal') + ' 命令板</h3><span class="spacer"></span>' +
      '<button class="btn xs" id="cmd-new" title="新建命令" aria-label="新建命令">' + uiIcon('plus') + '</button>' +
      '<button class="btn xs" id="cmd-close" title="关闭" aria-label="关闭命令板">' + uiIcon('close') + '</button></div>' +
      '<div class="cmd-list" id="cmd-list"></div>' +
      '</div>' +
      (desktop ? '<div class="sftp-pane" id="sftp-pane"><div class="ftp-embed" id="ftp-embed"></div></div>' : '') +
      '</div>';

    el('btn-back').addEventListener('click', renderHome);
    el('btn-newtab').addEventListener('click', openTerminalPicker);
    el('btn-search').addEventListener('click', toggleSearch);
    el('btn-monitor').addEventListener('click', toggleMonitor);
    el('btn-cmd').addEventListener('click', toggleCmdPane);
    el('btn-ai').addEventListener('click', openAI);
    if (!desktop) el('btn-files').addEventListener('click', function () {
      var t = activeTab(); if (t) openFileManager(t.spec, false);
    });
    bindSearch();
  }

  var tabSeq = 0;

  function activeTab() {
    return state.tabs.find(function (t) { return t.id === state.activeTabId; }) || null;
  }

  function addTab(spec, conn, existingSession) {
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
    el('term-hosts').appendChild(host);
    initTerminal(tab, host);
    activateTab(id);
    if (existingSession && existingSession.token) attachSession(tab, existingSession);
    else createSession(tab);
    return tab;
  }

  function attachSession(tab, session) {
    if (tab.spec.authType === 'ttyd') {
      if (session.transport !== 'ttyd' || session.host !== tab.spec.host || session.user !== tab.spec.user) throw new Error('ttyd 会话目标不匹配');
      tab.sess = session;
      openTerminalSocket(tab);
      return;
    }
    var fp = checkedFingerprint(tab.spec.fingerprint);
    matchFingerprint(fp, session.fingerprint);
    if (tab.fingerprint) matchFingerprint(tab.fingerprint, fp);
    syncConns();
    matchFingerprint(knownFingerprint(tab.spec, state.conns), fp);
    // 只补全同一目标的缺失指纹。不能写回过期 tab.conn 的密钥或保存开关。
    var changed = false;
    state.conns.forEach(function (c) {
      if (!c.fingerprint && hostIdentity(c) === hostIdentity(tab.spec)) {
        c.fingerprint = fp;
        changed = true;
      }
    });
    if (changed) persistConns();
    tab.fingerprint = fp;
    tab.sess = session;
    openTerminalSocket(tab);
    if (tab.id === state.activeTabId && el('ftp-embed')) openFileManager(tab.spec, true);
  }

  async function createSession(tab) {
    tab.status = 'connecting';
    tab.sess = null;
    try {
      if (tab.id === state.activeTabId) {
        state.active = { spec: tab.spec };
        closeFtp(); stopMonitor();
      }
      renderTabbar();
      if (tab.fingerprint) matchFingerprint(tab.fingerprint, tab.spec.fingerprint);
      var session = await requestSession(tab.spec, function () { return state.tabs.includes(tab); });
      if (!session) return;
      if (!state.tabs.includes(tab)) { releaseSession('session', session.token); return; }
      try { attachSession(tab, session); }
      catch (err) { releaseSession('session', session.token); throw err; }
    } catch (err) {
      if (!state.tabs.includes(tab)) return;
      tab.status = 'error';
      tab.error = err.message;
      renderTabbar();
    }
  }

  function terminalVerified(tab) {
    return !!(tab && tab.sess && tab.sess.token && tab.fingerprint &&
      tab.sess.fingerprint === tab.fingerprint && tab.spec.fingerprint === tab.fingerprint);
  }

  function activateTab(id) {
    var tab = state.tabs.find(function (t) { return t.id === id; });
    if (!tab) return;
    state.activeTabId = id;
    var web = tab.spec.authType === 'ttyd';
    ['sftp-pane', 'btn-files', 'btn-monitor'].forEach(function (id) {
      var node = el(id); if (node) node.style.display = web ? 'none' : '';
    });
    if (web && el('wb-resbar')) el('wb-resbar').style.display = 'none';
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

    if (tab.term) {
      refitActiveTerminal();
      tab.term.focus();
    }
    // 以已挂载的工作台布局为准。移动端即使没打开文件弹窗，也不能保留其他目标的会话。
    if (!terminalVerified(tab)) closeFtp();
    else if (el('ftp-embed')) openFileManager(tab.spec, true);
    else if (state.ftp && state.ftp.specKey !== ftpSpecKey(tab.spec)) closeFtp();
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
    stopAI(tab);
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
      stopAI(t);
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
    var current = activeTab();
    if (current) renderTabStatus(current);
    renderAI(current);
    bar.innerHTML = state.tabs.map(function (t) {
      var cls = 'wb-tab' + (t.id === state.activeTabId ? ' active' : '') + (t.status === 'closed' || t.status === 'error' ? ' err' : '');
      return '<div class="' + cls + '" data-id="' + esc(t.id) + '" draggable="true" title="双击重命名,可拖拽排序">' +
        '<span class="wb-tab-dot"></span>' +
        (t.aiLinks && t.aiLinks.some(aiPending) ? '<span class="ai-pending">AI 待审</span>' : '') +
        '<span class="wb-tab-name">' + esc(t.name) + '</span>' +
        '<button class="wb-tab-close" data-id="' + esc(t.id) + '" title="关闭">✕</button>' +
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

  // 终端和回滚缓冲属于标签,不随 SSH 会话重建。
  function initTerminal(tab, host) {
    var term = new Terminal({
      cursorBlink: true,
      cursorStyle: 'bar',
      fontSize: 16,
      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, "DejaVu Sans Mono", monospace',
      theme: {
        background: '#11161b', foreground: '#edf0f3',
        cursor: '#8dbaff', selection: 'rgba(81,145,252,.32)',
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

    attachClipboardHandlers(tab);
    // 右键:有选中→复制,无选中→粘贴
    host.addEventListener('contextmenu', function (ev) {
      ev.preventDefault();
      if (term.hasSelection()) copySelection(tab); else pasteClipboard(tab);
    });

    term.onData(function (data) {
      if (tab.ws && tab.ws.readyState === WebSocket.OPEN) tab.ws.send(data);
      else if (data === '\r' && (tab.status === 'closed' || tab.status === 'error')) {
        term.write('\r\n');
        createSession(tab);
      }
    });

    // 尺寸同步(仅当前标签)
    tab.fitHandler = function () {
      try { fit.fit(); } catch (e) {}
      if (tab.ws && tab.ws.readyState === WebSocket.OPEN) tab.ws.send('r:' + term.rows + ':' + term.cols);
    };
  }

  function openTerminalSocket(tab) {
    var term = tab.term;
    // WS 地址
    var proto = location.protocol === 'https:' ? 'wss' : 'ws';
    var ws = new WebSocket(proto + '://' + location.host + '/ws/term?token=' + encodeURIComponent(tab.sess.token));
    tab.ws = ws;
    if (tab.id === state.activeTabId) {
      state.ws = ws;
      state.active = { spec: tab.spec, token: tab.sess.token, fingerprint: tab.fingerprint };
    }

    var opened = false, hbTimer;
    var handshakeTimer = setTimeout(function () {
      disconnect('WebSocket 握手超时，请检查网络或反向代理');
    }, connectTimeoutMs);
    if (tab.id === state.activeTabId) renderTabStatus(tab);

    function disconnect(error) {
      if (tab.ws !== ws) return;
      clearTimeout(handshakeTimer);
      clearInterval(hbTimer);
      tab.ws = null;
      if (tab.id === state.activeTabId) state.ws = null;
      if (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN) ws.close();
      // 仅回收从未打开的会话。正常断线交给网关处理，以保留独立的 AI 授权。
      if (!opened) {
        releaseSession('session', tab.sess.token);
        tab.sess = null;
        if (tab.id === state.activeTabId) {
          state.active = { spec: tab.spec };
          closeFtp(); stopMonitor();
        }
      }
      tab.status = error ? 'error' : 'closed';
      tab.error = error;
      renderTabbar();
    }

    ws.onopen = function () {
      if (tab.ws !== ws || !state.tabs.includes(tab)) return;
      clearTimeout(handshakeTimer);
      opened = true;
      hbTimer = setInterval(function () {
        if (ws.readyState === WebSocket.OPEN) ws.send('ping');
      }, 20000);
      tab.status = 'open';
      renderTabbar();
      ws.send('r:' + term.rows + ':' + term.cols);
      if (tab.spec.command) {
        setTimeout(function () { if (tab.ws === ws && ws.readyState === WebSocket.OPEN) ws.send(tab.spec.command + '\r'); }, 800);
      }
    };
    ws.onmessage = function (ev) {
      if (tab.ws !== ws) return;
      if (typeof ev.data === 'string' || ev.data instanceof Blob) {
        var data = ev.data;
        if (data instanceof Blob) {
          data.arrayBuffer().then(function (ab) { if (tab.ws === ws) term.write(new Uint8Array(ab)); });
        } else {
          term.write(data);
        }
      }
    };
    ws.onclose = function () {
      disconnect(opened ? '' : 'WebSocket 握手失败');
    };
    ws.onerror = function () {
      disconnect(opened ? 'WebSocket 连接中断' : 'WebSocket 握手失败');
    };
  }

  // ---------- AI 协作：原终端与同浏览器的授权管理均可审批，链接和回执不写入存储 ----------
  function aiReady(tab) {
    var web = tab && tab.spec.authType === 'ttyd' && tab.sess && tab.sess.token && tab.sess.transport === 'ttyd' &&
      tab.sess.host === tab.spec.host && tab.sess.user === tab.spec.user;
    return (web || terminalVerified(tab)) && tab.sess.reviewKey && tab.status === 'open' && tab.ws && tab.ws.readyState === WebSocket.OPEN;
  }

  function aiPending(a) {
    return !!(a.job && a.job.state === 'pending');
  }

  function stopAI(tab) {
    if (!tab.aiLinks) return;
    tab.aiLinks.forEach(function (a) { clearTimeout(a.timer); a.seq++; });
    // Only an explicit revocation ends the server lease. Closing a terminal
    // leaves expiry management available from the home page.
    tab.ai = tab.aiLinks = null;
    if (tab === activeTab()) {
      var dialog = el('ai-dialog');
      if (dialog.open) dialog.close();
      clearAIView();
    }
  }

  function clearAIShare() {
    el('ai-url').value = el('ai-prompt').value = '';
    el('ai-copy').textContent = '复制链接';
    el('ai-copy-prompt').textContent = '复制提示词';
  }

  function clearAIReview() {
    el('ai-pair-code').value = '';
    el('ai-command').textContent = el('ai-output').textContent = el('ai-status').textContent = '';
    el('ai-approve').onclick = el('ai-reject').onclick = el('ai-grant').onclick = null;
  }

  function clearAIView() {
    clearAIShare();
    clearAIReview();
    el('ai-target').textContent = '';
    el('ai-select').innerHTML = '';
    el('ai-select').onchange = el('ai-new').onclick = null;
    el('ai-create').onclick = el('ai-revoke').onclick = el('ai-extend').onclick = null;
  }

  function aiDeadline(expires) {
    return new Date(expires).toLocaleString() + ' 到期';
  }

  function aiExtensionLabel(item) {
    if (!item.nextExpiry || item.expires === item.nextExpiry) return '已到会话上限';
    return Date.parse(item.nextExpiry) - Date.parse(item.expires) < 1800000 ? '延至会话上限' : '延长 30 分钟';
  }

  function confirmAIExtension(item) {
    var id = item.managerID || item.id;
    return item.nextExpiry && item.nextExpiry !== item.expires && confirm('确认将 ' + item.target + ' 的' + (id ? '链接 ' + id.slice(-6) : '现有授权') + ' 延长至 ' +
      new Date(item.nextExpiry).toLocaleString() + '？\n原链接和权限保持不变，最长不超过原 SSH 会话期限。');
  }

  function confirmAIGrant(target, code, id) {
    code = code.trim().toUpperCase();
    if (!/^[A-F0-9]{8}$/.test(code)) { alert('请输入 AI 返回的 8 位配对码'); return; }
    if (id) target += '（链接 ' + id.slice(-6) + '）';
    if (confirm('授权此 AI 以 ' + target + ' 的全部权限执行命令？\n\n无需再次审批。它可以读取密钥、删除数据或修改系统。撤销和到期不能撤回已执行的操作。')) return code;
  }

  function openAIManager() {
    var dialog = el('ai-manager'), list = el('ai-manager-list'), note = el('ai-manager-note');
    var refresh = el('ai-manager-refresh'), busy = false, closed = false;
    var rendered = '', pairFields = new Map(), seq = 0;
    el('ai-manager-close').onclick = function () { dialog.close(); };
    dialog.onclose = function () {
      closed = true; pairFields.clear();
      rendered = list.innerHTML = ''; note.textContent = ''; refresh.onclick = null;
    };
    refresh.onclick = function () { update('list'); };
    dialog.showModal();
    update('list');

    async function update(action, item, receipt, code) {
      if (busy || closed) return;
      if (action === 'extend' && !confirmAIExtension(item)) return;
      if (action === 'revoke' && !confirm('撤销 ' + item.target + ' 的链接 ' + item.id.slice(-6) + '？\n链接将立即失效，已批准的操作不会停止。')) return;
      var request = ++seq;
      busy = action !== 'list'; refresh.disabled = true;
      note.textContent = '正在同步…';
      try {
        var r = await fetch('/api/ai/manage', {
          method: 'POST', credentials: 'same-origin', redirect: 'error',
          headers: { 'Content-Type': 'application/json', 'X-WebSSH-Manage': '1' },
          signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(10000) : undefined,
          body: JSON.stringify({ action: action, id: item && item.id, receipt: receipt, pairCode: code,
            expectedExpiry: action === 'extend' ? item.expires : undefined })
        }).then(parseApiResponse);
        if (closed || request !== seq) return;
        if (!r.ok) { note.textContent = r.j.error || '暂时无法查看授权'; return; }
        var links = r.j.links;
        if (!Array.isArray(links)) throw new Error('暂时无法查看授权');
        if (item) {
          state.tabs.forEach(function (tab) {
            var a = (tab.aiLinks || []).find(function (link) { return link.managerID === item.id; });
            if (a) aiAction(tab, 'status', a);
          });
        }
        var messages = { extend: '已延长。', revoke: '链接已撤销。', grant: '会话已授权。', approve: '已批准执行。', reject: '已拒绝。' };
        var pending = links.filter(function (row) { return row.pending; }).length;
        note.textContent = (messages[action] || '') + (links.length ? links.length + ' 个有效链接' : '此浏览器没有可管理的有效链接。') +
          (pending ? ' · ' + pending + ' 项待审批' : '');
        // 刷新后内容未变时，保留正在输入的配对码和选中的命令。
        var snapshot = JSON.stringify(links);
        if (snapshot === rendered) return;
        rendered = snapshot;
        var previous = pairFields, focused = document.activeElement;
        pairFields = new Map();
        list.innerHTML = links.map(function (row, i) {
          var job = row.pending, review = '';
          if (job) {
            review = '<section class="ai-manager-review">' + (job.pairing
              ? '<div class="field"><label for="ai-code-' + i + '">AI 返回的配对码</label>' +
                '<input id="ai-code-' + i + '" type="text" maxlength="8" autocomplete="off" spellcheck="false" placeholder="8 位字母和数字"></div>' +
                '<p>只输入可信 AI 返回的配对码。授权后，它可用上述账号执行任意命令，无需逐条审批。</p>'
              : '<b>命令待审批</b><pre>' + esc(job.command) + '</pre><p>请核对完整命令。批准后将以上述账号执行，并把结果回传给提交者。</p>') +
              '<div class="ai-row"><button class="btn" id="ai-reject-' + i + '">拒绝</button>' + (job.pairing
                ? '<button class="btn danger" id="ai-grant-' + i + '">授权本次 AI 会话</button>'
                : '<button class="btn primary" id="ai-approve-' + i + '">执行并回传结果</button>') + '</div></section>';
          }
          return '<article><strong>' + esc(row.target) + '</strong>' +
            '<div class="ai-deadline">' + esc(row.mode) + ' · 编号 ' + esc(row.id.slice(-6)) + '</div>' +
            '<div class="ai-deadline">' + esc(aiDeadline(row.expires)) + '</div>' + review +
            '<div class="ai-row"><button class="btn sm" id="ai-add-' + i + '"' +
            (row.expires === row.nextExpiry ? ' disabled' : '') + '>' + aiExtensionLabel(row) + '</button>' +
            '<button class="btn sm danger" id="ai-end-' + i + '">撤销链接</button></div></article>';
        }).join('');
        links.forEach(function (row, i) {
          el('ai-add-' + i).onclick = function () { update('extend', row); };
          el('ai-end-' + i).onclick = function () { update('revoke', row); };
          var job = row.pending;
          if (!job) return;
          el('ai-reject-' + i).onclick = function () { update('reject', row, job.receipt); };
          if (job.pairing) {
            // 其他链接变更可能导致重排，只恢复同一配对申请的输入。
            var input = el('ai-code-' + i), old = previous.get(job.receipt);
            if (old) {
              input.value = old.value;
              if (old === focused) input.focus();
            }
            pairFields.set(job.receipt, input);
            el('ai-grant-' + i).onclick = function () {
              var code = confirmAIGrant(row.target, input.value, row.id);
              if (code) update('grant', row, job.receipt, code);
            };
          } else {
            el('ai-approve-' + i).onclick = function () { update('approve', row, job.receipt); };
          }
        });
      } catch (err) {
        if (!closed && request === seq) note.textContent = '尚未确认，请联网后刷新核对：' + err.message;
      } finally {
        if (!closed && request === seq) busy = refresh.disabled = false;
      }
    }
  }

  function describeAIGrant() {
    var mode = el('ai-access').value;
    el('ai-access-hint').classList.toggle('ai-full', mode === 'pair');
    el('ai-access-hint').textContent = mode === 'pair'
      ? '核对配对码并授权一次后，该 AI 可在有效期内直接执行任意命令。若当前账号为 root，AI 也拥有 root 权限。'
      : mode === 'checks' ? '允许持有链接的人执行 uptime、free -h、df -h /，其他命令仍需逐条审批。'
      : '每条命令都需要你核对后批准。';
  }

  async function copyAIField(fieldId, buttonId) {
    var field = el(fieldId), text = field.value;
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
    } catch (e) {
      if (field.value !== text) return;
      field.focus(); field.select();
      var copied = false;
      try { copied = document.execCommand('copy'); } catch (_) { /* 保持选中，便于手动复制 */ }
      if (!copied) { el(buttonId).textContent = '请手动复制'; return; }
    }
    if (field.value === text) el(buttonId).textContent = '已复制';
  }

  function openAI() {
    var tab = activeTab();
    var links = (tab && tab.aiLinks) || [];
    if (!aiReady(tab) && !links.some(function (a) { return a.link; })) return;
    tab.aiLinks = links;
    // tab.ai is just the selected entry. Switching the view never moves a
    // pending approval, its polling timer or its original terminal credentials.
    function selectLink(a) {
      if (!a) {
        a = links.find(function (item) { return !item.link; });
        if (!a) {
          a = { slot: links.length, seq: 0 };
          links.push(a);
        }
        a.error = '';
      }
      tab.ai = a;
      clearAIReview();
      el('ai-access').value = 'review';
      describeAIGrant();
      renderAI(tab);
    }
    el('ai-select').onchange = function () { selectLink(links[this.value]); };
    el('ai-new').onclick = function () { selectLink(); };
    el('ai-ttyd-note').hidden = tab.spec.authType !== 'ttyd';
    el('ai-access').onchange = describeAIGrant;
    var dialog = el('ai-dialog');
    el('ai-hide').onclick = function () { clearAIView(); dialog.close(); };
    el('ai-manage-all').onclick = openAIManager;
    // 原生 close 事件异步触发；快速重开时不能清掉新面板里的内容。
    dialog.onclose = function () { if (!dialog.open) clearAIView(); };
    el('ai-create').onclick = function () { aiAction(tab, 'create'); };
    el('ai-revoke').onclick = function () { aiAction(tab, 'revoke'); };
    el('ai-extend').onclick = function () {
      var a = tab.ai;
      if (a && a.link && confirmAIExtension(a)) aiAction(tab, 'extend');
    };
    el('ai-copy').onclick = function () { return copyAIField('ai-url', 'ai-copy'); };
    el('ai-copy-prompt').onclick = function () { return copyAIField('ai-prompt', 'ai-copy-prompt'); };
    dialog.showModal();
    selectLink(links.find(aiPending) || tab.ai);
    links.forEach(function (a) { if (a.paired) aiAction(tab, 'status', a); });
  }

  function renderAI(tab) {
    var button = el('btn-ai'); if (!button) return;
    var a = tab && tab.ai;
    var live = ((tab && tab.aiLinks) || []).filter(function (item) { return item.link; });
    var pending = live.filter(aiPending).length, paired = live.filter(function (item) { return item.paired; }).length;
    button.disabled = !aiReady(tab) && !live.length;
    button.classList.toggle('ai-live', !!live.length);
    button.classList.toggle('ai-full', !!paired);
    el('ai-label').textContent = (pending ? 'AI 待审批' : paired ? 'AI 已授权' : live.length ? 'AI 协作中' : 'AI 协作') +
      (live.length > 1 ? ' · ' + (pending || paired || live.length) : '');
    var dialog = el('ai-dialog');
    if (!dialog.open || !a) return;
    el('ai-links').hidden = !live.length;
    if (live.length) {
      el('ai-links-label').textContent = '切换链接（' + live.length + ' / ' + tab.aiLimit + '）' + (pending ? ' · ' + pending + ' 项待审批' : '');
      var picker = el('ai-select');
      var options = tab.aiLinks.map(function (item) {
        if (!item.link && item !== a) return '';
        var mode = aiPending(item) ? '待审批' : item.paired ? '已授权' : item.pairMode ? '待配对' : item.checks ? '只读检查' : '逐条审批';
        var label = item.link ? '链接 ' + (item.slot + 1) + ' · ' + mode + ' · ' + (item.managerID || '').slice(-6) : '新链接';
        return '<option value="' + item.slot + '">' + esc(label) + '</option>';
      }).join('');
      if (picker.innerHTML !== options) picker.innerHTML = options;
      picker.value = String(a.slot);
      picker.disabled = !!a.busy;
      el('ai-new').hidden = !a.link;
      el('ai-new').disabled = !!a.busy || !aiReady(tab) || live.length >= tab.aiLimit;
    }
    el('ai-target').textContent = (a.link ? a.target : aiTarget(tab)) + (a.link && !aiReady(tab) ? ' · 终端离线，审批通过网页同步' : '');
    el('ai-error').textContent = a.error || '';
    el('ai-error').hidden = !a.error;
    el('ai-start').hidden = !!a.link;
    el('ai-live').hidden = !a.link;
    el('ai-create').disabled = !!a.busy || !aiReady(tab);
    el('ai-access').disabled = !!a.busy;
    el('ai-revoke').disabled = !!a.busy;
    if (!a.link) {
      clearAIShare();
      clearAIReview();
      return;
    }
    var url = location.origin + '/ai/' + a.link;
    el('ai-mode').classList.toggle('ai-full', !!a.pairMode);
    el('ai-mode').textContent = a.paired ? '已授权：配对客户端可按上述账号权限执行任意命令，无需逐条审批。'
      : a.pairMode ? '会话授权：请让 AI 申请配对，并通过原聊天把 8 位配对码告诉你。'
      : a.checks ? '已预批 uptime、free -h、df -h /，其他命令需逐条审批。' : '所有命令均需你逐条审批。';
    if (el('ai-url').value !== url) {
      clearAIShare();
      el('ai-url').value = url;
      el('ai-prompt').value = '这是我的 VPS 协作链接，你可以通过这个网页连接并操作 VPS：\n' + url;
    }
    el('ai-expiry').textContent = '协作链接 ' + (a.managerID || '').slice(-6) + ' · ' + aiDeadline(a.expires);
    el('ai-extend').textContent = aiExtensionLabel(a);
    el('ai-extend').disabled = !!a.busy || !a.nextExpiry || a.nextExpiry === a.expires;
    el('ai-extension-note').textContent = (a.extended ? '有效期已延长。' : '') + '撤销不会停止已批准的命令。';
    el('ai-activity').hidden = !!a.paired;
    el('ai-review').hidden = !aiPending(a);
    if (a.paired) { clearAIReview(); return; }
    var job = a.job, result = job && job.result;
    var pairing = !!(job && job.pairing && aiPending(a));
    var statuses = { pending: pairing ? '确认 AI 配对申请' : '等待你审批', running: '执行中…', rejected: '已拒绝，未执行', done: '执行结束' };
    var status = job ? statuses[job.state] : a.pairMode ? '等待 AI 申请配对…' : '等待 AI 提交命令…';
    if (result) status = (result.error || '执行结束 · 退出码 ' + result.exitCode) + (result.truncated ? ' · 输出已截断' : '');
    // Do not reinsert the command during polling: preserve selection and scroll.
    if (el('ai-status').textContent !== status) el('ai-status').textContent = status;
    if (el('ai-command').textContent !== (job ? job.command : '')) el('ai-command').textContent = job ? job.command : '';
    el('ai-command').hidden = !job || !!job.pairing;
    var output = result ? result.output || '（无输出）' : '';
    if (el('ai-output').textContent !== output) el('ai-output').textContent = output;
    el('ai-output').hidden = !result;
    el('ai-single-warning').hidden = el('ai-approve').hidden = pairing;
    el('ai-pair-review').hidden = el('ai-grant').hidden = !pairing;
    if (!pairing) el('ai-pair-code').value = '';
    el('ai-grant').disabled = el('ai-approve').disabled = el('ai-reject').disabled = !!a.busy || !!a.error;
    el('ai-approve').onclick = job && !pairing ? function () { aiAction(tab, 'approve', a, job.receipt); } : null;
    el('ai-grant').onclick = pairing ? function () {
      var code = confirmAIGrant(a.target, el('ai-pair-code').value, a.managerID);
      if (code) aiAction(tab, 'grant', a, job.receipt, code);
    } : null;
    el('ai-reject').onclick = job && function () { aiAction(tab, 'reject', a, job.receipt); };
  }

  function aiTarget(tab) {
    if (tab.spec.authType === 'ttyd') return 'ttyd · ' + tab.spec.host;
    return tab.spec.user + '@' + tab.spec.host + ':' + (tab.spec.port || 22);
  }

  function aiRequest(a, action, receipt, code) {
    return fetch('/api/ai', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, redirect: 'error', referrerPolicy: 'strict-origin',
      keepalive: action === 'revoke', signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(10000) : undefined,
      body: JSON.stringify({ token: a.session.token, reviewKey: a.session.reviewKey, action: action, slot: a.slot, link: a.link, receipt: receipt,
        checks: action === 'create' && el('ai-access').value === 'checks',
        pairMode: action === 'create' && el('ai-access').value === 'pair', pairCode: code,
        expectedExpiry: action === 'extend' ? a.expires : undefined })
    }).then(parseApiResponse);
  }

  async function aiAction(tab, action, a, receipt, code) {
    a = a || tab.ai;
    if (!a || a.busy) return;
    if (action !== 'status' && (tab !== activeTab() || tab.ai !== a)) return;
    if (action === 'create') {
      if (!aiReady(tab) || a.link) return;
      if (el('ai-access').value === 'pair' && window.isSecureContext === false) {
        alert('会话授权需要 HTTPS 或本机安全环境'); return;
      }
      // Keep the original approval capability across WebSocket reconnects.
      // Never retarget a pending request to the new terminal.
      a.session = tab.sess;
      a.target = aiTarget(tab);
    } else if (!a.link) return;
    if ((action === 'approve' || action === 'reject' || action === 'grant') && (!aiPending(a) || !receipt || receipt !== a.job.receipt)) return;
    if (action === 'grant' && (!a.pairMode || !a.job.pairing || !code)) return;
    clearTimeout(a.timer);
    var seq = ++a.seq;
    a.busy = action !== 'status';
    if (a.busy) renderAI(tab);
    var pending = aiPending(a);
    try {
      var r = await aiRequest(a, action, receipt, code);
      if (a.seq !== seq) return;
      var selected = tab === activeTab() && tab.ai === a;
      if (r.status === 410 || (r.ok && action === 'revoke')) {
        a.link = a.job = a.session = a.managerID = null; a.extended = false;
        a.paired = a.pairMode = false;
        if (selected) { el('ai-access').value = 'review'; describeAIGrant(); }
        a.error = r.ok ? '链接已撤销' : '链接已过期或失效';
      } else {
        if (!r.ok || !/^[a-f0-9]{32}$/.test(r.j.link) || (a.link && a.link !== r.j.link)) throw new Error(r.j.error || '协作链接无效');
        if (selected && a.job && a.job.receipt !== (r.j.job && r.j.job.receipt)) el('ai-pair-code').value = '';
        tab.aiLimit = r.j.maxLinks;
        a.link = r.j.link; a.expires = r.j.expires; a.checks = r.j.checks; a.job = r.j.job; a.error = '';
        a.managerID = r.j.managerID; a.nextExpiry = r.j.nextExpiry;
        if (action === 'extend') a.extended = true;
        a.pairMode = r.j.pairMode; a.paired = r.j.paired;
      }
    } catch (err) {
      if (a.seq === seq) a.error = '同步失败：' + err.message;
    } finally {
      if (a.seq === seq) {
        a.busy = false;
        if (a.link && !a.paired) a.timer = setTimeout(function () { aiAction(tab, 'status', a); }, 2000);
        if (pending !== aiPending(a)) renderTabbar();
        else if (tab === activeTab()) renderAI(tab);
      }
    }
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
      if (tab.id === state.activeTabId) renderTabStatus(tab);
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
    refitActiveTerminal();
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
    refitActiveTerminal();
  }

  function stopMonitor() {
    // activateTab 已经切到了新标签，旧定时器还在上一个标签上。
    state.tabs.forEach(function (t) {
      if (t.monitorTimer) { clearInterval(t.monitorTimer); t.monitorTimer = null; }
    });
  }

  // ---------- 命令板 ----------
  // 每个连接(host:port:user)一组命令,存 localStorage,与服务端凭据同模型:
  // 永不上传,导出/导入走已有的本地备份通道。
  // 旧版的数组是全局共享命令,读入时映射到 *;只在用户保存时写入新格式。
  var CMD_KEY = 'webssh.cmds.v1';

  function cmdStoreKey(spec) {
    var s = spec || {};
    return (s.user || '') + '@' + (s.host || '') + ':' + (s.port || 22);
  }

  function loadCmdStore() {
    try {
      var raw = localStorage.getItem(CMD_KEY);
      var j = raw ? JSON.parse(raw) : {};
      if (Array.isArray(j)) return { '*': j };
      return (j && typeof j === 'object') ? j : {};
    } catch (e) { return {}; }
  }

  // 写入失败必须让调用方知道:静默 return 会造成"对话框关了、列表还是空的",
  // 用户看起来就像点了保存没反应。配额满/隐私模式都会走到这里。
  function saveCmdStore(store) {
    try { localStorage.setItem(CMD_KEY, JSON.stringify(store)); return true; }
    catch (e) { return false; }
  }

  function cmdsFor(spec) {
    var store = loadCmdStore();
    var key = cmdStoreKey(spec);
    var list = store[key] || store['*'];
    return Array.isArray(list) ? list : [];
  }

  function setCmdsFor(spec, list) {
    var store = loadCmdStore();
    var key = cmdStoreKey(spec);
    if (!store[key] && store['*']) key = '*'; // 编辑旧版共享命令时继续对所有连接生效
    store[key] = list.slice(0, 200); // 上限 200 条,防 localStorage 撑爆
    return saveCmdStore(store);
  }

  // 命令板对当前活动标签的终端发命令。komari 语义是直接执行:内容按 CR 归一化,
  // 并确保以 CR 结尾(单行命令也回车),否则只会填在 shell 输入行里不执行。
  function sendCommand(text) {
    var t = activeTab();
    if (!t) { setStatus('没有活动终端', true); return; }
    if (!t.ws || t.ws.readyState !== WebSocket.OPEN) { setStatus('终端未连接', true); return; }
    var cmd = String(text == null ? '' : text).replace(/\r?\n/g, '\r').replace(/\r+$/, '');
    // 纯空白视为空命令:不往终端里灌一个空回车。判空用 trim,发送仍用原文
    // (命令里的前导空格/缩进是内容的一部分,不能动)。
    if (!cmd.trim()) return;
    try { t.term.clearSelection(); t.term.focus(); } catch (e) {}
    if (t.ws.readyState === WebSocket.OPEN) t.ws.send(cmd + '\r');
  }

  // 顶栏各面板(命令板/搜索条/资源条)展开收起会改变终端的可用宽高。
  // xterm 的画布不会自己跟着缩,必须重新 fit 并把新行列数同步给远端。
  // 之前只有 window.resize 和切标签会 fit,所以第一次点命令板时画布还是旧尺寸,
  // 右边一大截被裁掉,看着就像没嵌进去;开个新终端走了 activateTab 的 fit 才正常。
  function refitActiveTerminal() {
    var t = activeTab();
    if (!t) return;
    if (typeof t.fitHandler === 'function') { t.fitHandler(); return; }
    if (t.fit) { try { t.fit.fit(); } catch (e) {} }
  }

  function toggleCmdPane() {
    var pane = el('cmd-pane'); if (!pane) return;
    var show = pane.style.display === 'none';
    pane.style.display = show ? '' : 'none';
    if (show) renderCmdPane();
    refitActiveTerminal();
  }

  function renderCmdPane() {
    var list = el('cmd-list'); if (!list) return;
    var t = activeTab();
    var spec = (t && t.spec) || {};
    var cmds = cmdsFor(spec);

    if (!cmds.length) {
      list.innerHTML = '<div class="muted cmd-empty">还没有命令。点右上角 ＋ 新建。</div>';
    } else {
      list.innerHTML = cmds.map(function (c, i) {
        return '<div class="cmd-item" data-idx="' + i + '">' +
          '<div class="cmd-name" title="' + esc(c.text) + '">' + esc(c.name || c.text.split('\n')[0]) + '</div>' +
          '<div class="cmd-text">' + esc(c.text) + '</div>' +
          '<div class="cmd-acts">' +
            '<button class="btn xs primary" data-cmd-act="send" title="发送到终端" aria-label="发送到终端">' + uiIcon('arrow') + '</button>' +
            '<button class="btn xs" data-cmd-act="copy" title="复制" aria-label="复制命令">' + uiIcon('copy') + '</button>' +
            '<button class="btn xs" data-cmd-act="edit" title="编辑" aria-label="编辑命令">' + uiIcon('edit') + '</button>' +
            '<button class="btn xs" data-cmd-act="del" title="删除" aria-label="删除命令">' + uiIcon('trash') + '</button>' +
          '</div></div>';
      }).join('');
    }

    var newBtn = el('cmd-new');
    if (newBtn && !newBtn.dataset.bound) {
      newBtn.dataset.bound = '1';
      newBtn.addEventListener('click', function () { cmdEditDialog(-1); });
    }
    var closeBtn = el('cmd-close');
    if (closeBtn && !closeBtn.dataset.bound) {
      closeBtn.dataset.bound = '1';
      closeBtn.addEventListener('click', toggleCmdPane);
    }

    list.querySelectorAll('.cmd-item').forEach(function (rowEl) {
      var idx = Number(rowEl.dataset.idx);
      rowEl.querySelectorAll('[data-cmd-act]').forEach(function (b) {
        b.addEventListener('click', function (e) {
          e.stopPropagation();
          var act = b.dataset.cmdAct;
          var cur = cmdsFor(spec);
          var item = cur[idx];
          if (!item) return;
          if (act === 'send') sendCommand(item.text);
          if (act === 'copy') copyText(item.text);
          if (act === 'edit') cmdEditDialog(idx);
          if (act === 'del') {
            if (!confirm('删除命令「' + (item.name || item.text) + '」?')) return;
            cur.splice(idx, 1);
            setCmdsFor(spec, cur);
            renderCmdPane();
          }
        });
      });
      // 整行点击 = 发送(最常用动作)
      rowEl.addEventListener('click', function () {
        var cur = cmdsFor(spec);
        if (cur[idx]) sendCommand(cur[idx].text);
      });
    });
  }

  // idx = -1 表示新建
  function cmdEditDialog(idx) {
    var t = activeTab();
    var spec = (t && t.spec) || {};
    var cur = cmdsFor(spec);
    var editing = idx >= 0 ? cur[idx] : null;
    var old = el('cmd-edit-screen'); if (old) old.remove();
    var html =
      '<div class="screen open" id="cmd-edit-screen"><div class="card">' +
      '<div class="card-head"><h3>' + (editing ? '编辑命令' : '新建命令') + '</h3></div>' +
      '<div class="err-banner" id="cmd-edit-err" style="display:none"></div>' +
      '<div class="field"><label>名称(可留空,默认取命令首行)</label>' +
      '<input type="text" id="cmd-edit-name" value="' + esc(editing ? (editing.name || '') : '') + '" placeholder="例如:查看磁盘" autocomplete="off"></div>' +
      '<div class="field"><label>命令内容(可多行,发送时换行符会归一化)</label>' +
      '<textarea id="cmd-edit-text" rows="6" spellcheck="false" placeholder="df -h">' + esc(editing ? editing.text : '') + '</textarea></div>' +
      '<div class="footer"><button class="btn" id="cmd-edit-cancel">取消</button>' +
      '<button class="btn primary" id="cmd-edit-save">保存</button></div>' +
      '</div></div>';
    var div = document.createElement('div');
    div.innerHTML = html;
    app.appendChild(div.firstChild);
    var nameIn = el('cmd-edit-name'), textIn = el('cmd-edit-text');
    textIn.focus();

    el('cmd-edit-cancel').addEventListener('click', function () { el('cmd-edit-screen').remove(); });
    el('cmd-edit-save').addEventListener('click', function () {
      var text = textIn.value;
      if (!text.trim()) { showCmdEditErr('命令内容不能为空'); return; }
      var list = cmdsFor(spec);
      var rec = { name: nameIn.value.trim(), text: text };
      if (idx >= 0) list[idx] = rec; else list.push(rec);
      if (!setCmdsFor(spec, list)) {
        showCmdEditErr('保存失败:浏览器本地存储不可写(可能是隐私模式或空间已满)');
        return;
      }
      el('cmd-edit-screen').remove();
      var pane = el('cmd-pane');
      if (pane && pane.style.display === 'none') pane.style.display = '';
      renderCmdPane();
    });
  }

  function showCmdEditErr(msg) {
    var b = el('cmd-edit-err');
    if (!b) return;
    b.textContent = msg;
    b.style.display = 'block';
  }

  // 只给当前活动标签挂轮询,切标签时由 activateTab 重挂。
  function refreshMonitor() {
    stopMonitor();
    var bar = el('wb-resbar'); if (!bar || bar.style.display === 'none') return;
    var t = activeTab(); if (!t) return;
    if (!terminalVerified(t) || !state.ftp || !state.ftp.token || state.ftp.specKey !== ftpSpecKey(t.spec)) {
      bar.innerHTML = '<span class="muted">资源监控需要右侧 SFTP 面板连接</span>';
      return;
    }
    sampleMonitor(bar);
    t.monitorTimer = setInterval(function () { sampleMonitor(bar); }, 2000);
  }

  function sampleMonitor(bar) {
    var t = activeTab(), ftp = state.ftp;
    if (!terminalVerified(t) || !ftp || !ftp.token || ftp.specKey !== ftpSpecKey(t.spec)) return;
    fetch('/api/sftp/monitor?token=' + encodeURIComponent(ftp.token))
      .then(function (res) {
        return res.text().then(function (tx) {
          try { return JSON.parse(tx); } catch (e) { return { error: '监控返回异常' }; }
        });
      })
      .then(function (j) {
        if (state.ftp !== ftp || activeTab() !== t || bar.style.display === 'none') return;
        if (!j || j.error) { bar.innerHTML = '<span class="muted">' + esc((j && j.error) || '监控不可用') + '</span>'; return; }
        bar.innerHTML = resBarHtml(j);
      })
      .catch(function () { /* 网络抖动忽略,下个周期重试 */ });
  }

  function resBarHtml(j) {
    function meter(label, pct, extra) {
      var p = Math.max(0, Math.min(100, Number(pct) || 0));
      var cls = p >= 90 ? ' hi' : (p >= 70 ? ' mid' : '');
      return '<span class="res-item"><span class="res-label">' + esc(label) + '</span>' +
        '<span class="res-track"><span class="res-fill' + cls + '" style="width:' + p.toFixed(0) + '%"></span></span>' +
        '<span class="res-val">' + p.toFixed(0) + '%' + (extra ? ' (' + esc(extra) + ')' : '') + '</span></span>';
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

  function renderTabStatus(tab) {
    if (tab.status === 'open') setStatus('已连接 ' + tab.spec.host, false);
    else if (tab.status === 'connecting' && tab.ws) setStatus('正在连接终端（WebSocket）...', false);
    else if (tab.status === 'connecting') setStatus(tab.spec.authType === 'ttyd' ? '正在连接 ttyd…' : '正在建立 SSH 会话...', false);
    else setStatus((tab.status === 'closed' ? '连接已断开' : '连接失败: ' + tab.error) + '，在终端按回车重连', true);
  }

  function setStatus(msg, isErr) {
    var s = el('status'); if (s) s.textContent = msg;
    var dot = el('dot'); if (dot) dot.className = 'dot' + (isErr ? ' err' : '');
    var sbar = el('sbar'); if (sbar) sbar.textContent = msg;
  }

  // ---------- SFTP 文件管理器 ----------
  // embedded=true:渲染进右侧面板(桌面);false:全屏弹窗(移动端)。
  // 仅在终端认证后连接，复用范围包括完整指纹。切换目标即释放旧会话。
  function openFileManager(spec, embedded) {
    var tab = activeTab();
    if (spec.authType === 'ttyd') return;
    if (!terminalVerified(tab) || ftpSpecKey(spec) !== ftpSpecKey(tab.spec)) {
      if (!embedded) setStatus('请先完成终端主机指纹校验和登录', true);
      return;
    }
    try { matchFingerprint(tab.fingerprint, resolveFingerprint(spec)); }
    catch (err) { closeFtp(); setStatus(err.message, true); return; }
    var key = ftpSpecKey(spec);
    if (state.ftp && state.ftp.specKey !== key) closeFtp();
    var ftp = state.ftp;
    if (ftp && (ftp.token || ftp.connecting) && el('ftp-body')) return;
    var container = embedded && el('ftp-embed');
    if (embedded && !container) return;
    if (!ftp || !ftp.token) {
      // 先占位再发请求。即使 A → B → A，两次 A 也有不同的对象身份。
      ftp = { specKey: key, connecting: true, token: null, cwd: '/', entries: [], selected: {}, clip: null };
      state.ftp = ftp;
    }

    // 渲染容器:桌面右侧面板 / 移动弹窗
    var targetHtml = esc(spec.user || '') + '@' + esc(spec.host || '');
    if (embedded) {
      container.innerHTML =
        '<div class="ftp-embed-head"><h3>📁 SFTP</h3>' +
        '<span class="muted" style="font-size:11px">' + targetHtml + '</span>' +
        '<span class="spacer"></span>' +
        '<button class="btn sm" id="ftp-refresh" title="刷新当前目录">⟳ 刷新</button></div>' +
        '<div class="err-banner" id="ftp-err" style="display:none"></div>' +
        // 路径行提到最上:先看在哪,再动手
        '<div class="ftp-pathrow"><button class="btn sm" id="ftp-up" title="返回上一级">↑ 上级</button>' +
        '<input type="text" id="ftp-path" class="ftp-path-input" spellcheck="false" autocomplete="off" placeholder="/">' +
        '</div>' +
        // 常显操作栏,不随列表滚动
        '<div class="ftp-actionbar" id="ftp-actionbar"></div>' +
        '<div class="ftp-dropzone-line" id="ftp-dropzone"><span class="muted">拖拽文件到列表即上传</span></div>' +
        '<div id="ftp-uploads" class="ftp-uploads"></div>' +
        '<input type="file" id="ftp-fileinput" style="display:none" multiple>' +
        '<div class="ftp-body" id="ftp-body"><div class="muted" style="padding:16px">连接中...</div></div>';
    } else {
      var html =
        '<div class="screen open" id="ftp-screen"><div class="card ftp-card">' +
        '<div class="ftp-head"><h3>📁 SFTP 文件管理</h3>' +
        '<span class="muted" style="font-size:12px">' + targetHtml + '</span>' +
        '<span class="spacer"></span>' +
        '<button class="btn sm" id="ftp-close">✕</button></div>' +
        '<div class="err-banner" id="ftp-err" style="display:none"></div>' +
        '<div class="ftp-pathrow"><button class="btn sm" id="ftp-up" title="返回上一级">↑ 上级</button>' +
        '<input type="text" id="ftp-path" class="ftp-path-input" spellcheck="false" autocomplete="off" placeholder="/">' +
        '</div>' +
        '<div class="ftp-actionbar" id="ftp-actionbar"></div>' +
        '<div class="ftp-dropzone-line" id="ftp-dropzone"><span class="muted">拖拽文件到列表即上传</span></div>' +
        '<div id="ftp-uploads" class="ftp-uploads"></div>' +
        '<input type="file" id="ftp-fileinput" style="display:none" multiple>' +
        '<div class="ftp-body" id="ftp-body"><div class="muted" style="padding:20px">连接中...</div></div>' +
        '</div></div>';
      var old = el('ftp-screen'); if (old) old.remove();
      var div = document.createElement('div');
      div.innerHTML = html;
      app.appendChild(div.firstChild);
    }

    // 事件绑定(两模式共用选择器)
    var refreshBtn = el('ftp-refresh'), upBtn = el('ftp-up'),
      fileInput = el('ftp-fileinput'), closeBtn = el('ftp-close'),
      pathInput = el('ftp-path');
    if (refreshBtn) refreshBtn.addEventListener('click', function () {
      if (state.ftp !== ftp) return;
      if (ftp.token) ftpList(ftp.cwd); else openFileManager(spec, embedded);
    });
    if (upBtn) upBtn.addEventListener('click', function () {
      if (state.ftp !== ftp) return;
      var p = ftp.cwd || '/';
      var up = p.replace(/\/+$/, '');
      var idx = up.lastIndexOf('/');
      ftpList(idx > 0 ? up.slice(0, idx) : '/');
    });
    // 操作栏与列表同源:点一下就进 runFtpAct,和右键菜单完全一致
    var actionBar = el('ftp-actionbar');
    if (actionBar) actionBar.addEventListener('click', function (e) {
      var b = e.target.closest('[data-act]');
      if (!b || b.disabled || state.ftp !== ftp) return;
      runFtpAct(b.dataset.act, b.dataset.path);
    });
    bindFtpDropzone(el('ftp-body'));
    bindFtpDropzone(el('ftp-dropzone'));
    if (fileInput) fileInput.addEventListener('change', function (e) {
      if (state.ftp !== ftp) return;
      var files = e.target.files;
      if (!files || !files.length) return;
      ftpUploadFiles(files);
      e.target.value = '';
    });
    if (closeBtn) closeBtn.addEventListener('click', function () { if (state.ftp === ftp) closeFtp(true); });
    // 路径输入框:回车直达
    if (pathInput) pathInput.addEventListener('keydown', function (e) {
      if (e.key !== 'Enter' || state.ftp !== ftp) return;
      var v = pathInput.value.trim();
      if (!v) return;
      ftpList(v);
    });

    // 建立 SFTP 会话(复用当前连接凭据)
    if (!ftp.token) {
      var request = fetch('/api/sftp/connect', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(spec)
      }).then(parseApiResponse).then(function (r) {
        if (!r.ok || !r.j || !r.j.token) throw new Error((r.j && r.j.error) || 'SFTP 连接失败');
        try {
          if (state.ftp !== ftp) { releaseSession('sftp', r.j.token); return; }
          matchFingerprint(tab.fingerprint, r.j.fingerprint);
          matchFingerprint(tab.fingerprint, resolveFingerprint(spec));
          if (!terminalVerified(activeTab()) || ftpSpecKey(activeTab().spec) !== key) throw new Error('终端已切换');
          return r.j.token;
        } catch (err) { releaseSession('sftp', r.j.token); throw err; }
      });
      handleFtpResult(ftp, request, function (token) {
        ftp.connecting = false;
        ftp.token = token;
        ftpList('/');
        refreshMonitor();
      }, function (msg) {
        ftp.connecting = false;
        el('ftp-body').textContent = 'SFTP 连接失败';
        showFtpErr(msg);
      });
    } else {
      renderFtp(); // 重开文件弹窗时,把已有会话的目录渲染到新的列表节点
    }
  }

  // SFTP 会话的身份:同一目标复用同一会话。端口缺省按 22 处理。
  function ftpSpecKey(spec) {
    return JSON.stringify([spec.user || '', spec.host || '', String(spec.port || 22), spec.fingerprint]);
  }

  // 成功、失败都只交给发起请求时的会话，避免迟到的回调操作新面板。
  function handleFtpResult(ftp, request, onSuccess, onError) {
    return request.then(function (result) {
      if (state.ftp === ftp) onSuccess(result);
    }).catch(function (err) {
      if (state.ftp !== ftp) return;
      if (onError) onError(err.message); else showFtpErr(err.message);
    });
  }

  // keepState=true 时只拆 UI,保留 SFTP 会话——移动端关掉文件弹窗后,
  // 顶部资源条仍在轮询,不能顺手把会话一起丢掉。
  function closeFtp(keepState) {
    var ftp = state.ftp;
    // 先失效再拆 DOM，防止重命名输入框失焦等事件提交到另一个目标。
    if (!keepState || !ftp || !ftp.token) state.ftp = null;
    if (ftp && ftp.disposeEditor) ftp.disposeEditor();
    var menu = el('ftp-context'); if (menu) menu.remove();
    var attrs = el('ftp-attrs-screen'); if (attrs) attrs.remove();
    var scr = el('ftp-screen'); if (scr) scr.remove();
    if (state.ftp) return;
    if (ftp && ftp.token) releaseSession('sftp', ftp.token);
    // 资源条可能处于隐藏状态，不能等到下一次采样才清掉旧目标的数据。
    var bar = el('wb-resbar'); if (bar) bar.innerHTML = '';
    var emb = el('ftp-embed'); if (emb) emb.innerHTML = '';
  }

  // 判断是否已连接 SFTP
  function ftpReady() {
    return !!(state.ftp && state.ftp.token);
  }

  function renderFtp() {
    var body = el('ftp-body');
    if (!body || !ftpReady()) return;
    var ftp = state.ftp;
    if (!ftp.selected) ftp.selected = {};
    var pathInput = el('ftp-path');
    if (pathInput) pathInput.value = ftp.cwd || '/';

    var q = (ftp.filter || '').trim().toLowerCase();
    var entries = q
      ? ftp.entries.filter(function (e) { return e.name.toLowerCase().indexOf(q) >= 0; })
      : ftp.entries;
    var nSel = selectedFtpPaths().length;

    // 常显操作栏在列表外(#ftp-actionbar),这里只渲染可滚动区:
    // 搜索行 → 搜索结果 → 行内新建 → 两行式列表
    var actionBar = el('ftp-actionbar');
    if (actionBar) actionBar.innerHTML = ftpActionBarHtml(nSel, ftp);

    body.innerHTML =
      '<div class="ftp-searchrow">' +
        '<input id="ftp-filter" type="search" placeholder="筛选当前目录…" value="' + esc(ftp.filter || '') + '" aria-label="筛选当前目录">' +
        (nSel ? '<span class="muted" style="font-size:11px">已选 ' + nSel + '</span>' : '') +
        '<label class="ftp-search-opt" title="同时搜索文件内容(递归)"><input type="checkbox" id="ftp-search-content"' + (ftp.searchContent ? ' checked' : '') + '> 内容</label>' +
        '<label class="ftp-search-opt" title="区分大小写"><input type="checkbox" id="ftp-search-case"' + (ftp.searchCase ? ' checked' : '') + '> 大小写</label>' +
        '<button class="btn xs" id="ftp-search-go" title="递归搜索">🔍</button>' +
      '</div>' +
      (ftp.searching ? '<div class="ftp-search-status muted">搜索中…</div>' : '') +
      (ftp.searchResult ? ftpSearchResultHtml(ftp.searchResult) : '') +
      (ftp.createMode ? '<div class="ftp-create-row" role="group" aria-label="新建">' +
        '<span>' + (ftp.createMode === 'dir' ? '📁' : '📄') + '</span>' +
        '<input id="ftp-create-input" type="text" placeholder="名称" autocomplete="off" spellcheck="false">' +
        '<button class="btn xs primary" id="ftp-create-ok">确定</button>' +
        '<button class="btn xs" id="ftp-create-cancel">取消</button>' +
      '</div>' : '') +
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
    // 搜索行:回车或点 🔍 触发递归搜索;复选框状态记进会话,渲染后仍保留
    if (filter) filter.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') { e.preventDefault(); ftpRunSearch(); }
    });
    var sContent = el('ftp-search-content');
    if (sContent) sContent.addEventListener('change', function () { state.ftp.searchContent = sContent.checked; });
    var sCase = el('ftp-search-case');
    if (sCase) sCase.addEventListener('change', function () { state.ftp.searchCase = sCase.checked; });
    var sGo = el('ftp-search-go');
    if (sGo) sGo.addEventListener('click', function () { ftpRunSearch(); });
    // 清除结果 / 点击命中跳到其所在目录
    var sClear = el('ftp-search-clear');
    if (sClear) sClear.addEventListener('click', function () {
      state.ftp.searchResult = null;
      renderFtp();
    });
    body.querySelectorAll('.ftp-search-hit').forEach(function (b) {
      b.addEventListener('click', function () {
        var p = b.dataset.path || '';
        var dir = p.slice(0, p.lastIndexOf('/')) || '/';
        state.ftp.searchResult = null;
        state.ftp.filter = '';
        ftpList(dir);
      });
    });

    var createInput = el('ftp-create-input');
    var createOk = el('ftp-create-ok');
    var createCancel = el('ftp-create-cancel');
    if (createInput) {
      createInput.focus();
      createInput.addEventListener('keydown', function (e) {
        if (e.key === 'Enter') { e.preventDefault(); ftpCommitCreate(); }
        else if (e.key === 'Escape') { e.preventDefault(); ftpCancelCreate(); }
        e.stopPropagation();
      });
    }
    if (createOk) createOk.addEventListener('click', ftpCommitCreate);
    if (createCancel) createCancel.addEventListener('click', ftpCancelCreate);

    // 列表空白处右键 → 空白区菜单(与文件上右键分开);空白处左键取消选择;
    // F2 重命名唯一选中项(与 komari 的 onKeyDown 一致)。
    // 这三个是 body 级监听:必须只绑一次,否则每次 renderFtp 都叠一份,
    // 按一次 F2 会开出多个重命名框。监听里一律读 state.ftp,避免闭包里的
    // ftp 指向被替换掉的旧会话对象。
    if (!body.dataset.bound) {
      body.dataset.bound = '1';
      body.tabIndex = 0;
      body.addEventListener('contextmenu', function (e) {
        if (e.target.closest('.ftp-item')) return;
        e.preventDefault();
        showFtpContext(e.clientX, e.clientY, true);
      });
      body.addEventListener('click', function (e) {
        if (e.target.closest('.ftp-item') || e.target.closest('.ftp-actionbar')) return;
        var cur = state.ftp;
        if (cur && cur.selected && Object.keys(cur.selected).length) { cur.selected = {}; renderFtp(); }
      });
      body.addEventListener('keydown', function (e) {
        if (e.key !== 'F2') return;
        var sel = selectedFtpPaths();
        if (sel.length !== 1) return;
        e.preventDefault();
        ftpRename(sel[0]);
      });
    }

    // 工具栏动作已由 #ftp-actionbar 的委托统一处理(见 openFileManager),这里不再重复绑定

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
        showFtpContext(e.clientX, e.clientY, false, p);
      });
      row.querySelectorAll('.ftp-item-more [data-act]').forEach(function (b) {
        b.addEventListener('click', function (e) { e.stopPropagation(); runFtpAct(b.dataset.act, p); });
      });

      // 行内拖拽移动(komari):拖动选中项,落到目录行或空白区即移动。
      // 编辑框/复选框上不启拖,避免抢走文本选择。
      row.addEventListener('mousedown', function (e) {
        if (e.target.closest('.ftp-select') || e.target.closest('input')) return;
        row.draggable = true;
      });
      row.addEventListener('mouseup', function () { row.draggable = false; });
      row.addEventListener('dragstart', function (e) {
        var paths = ftp.selected[p] ? selectedFtpPaths() : [p];
        e.dataTransfer.setData('text/plain', JSON.stringify(paths));
        e.dataTransfer.effectAllowed = 'move';
        body.dataset.dragging = '1';
        body.dataset.dragPaths = JSON.stringify(paths);
      });
      row.addEventListener('dragend', function () {
        row.draggable = false;
        delete body.dataset.dragging;
        delete body.dataset.dragPaths;
        body.querySelectorAll('.drop-target').forEach(function (n) { n.classList.remove('drop-target'); });
      });
      // 目录行作为落点
      if (isDir) {
        row.addEventListener('dragover', function (e) {
          if (!body.dataset.dragging) return;
          e.preventDefault();
          e.dataTransfer.dropEffect = 'move';
          row.classList.add('drop-target');
        });
        row.addEventListener('dragleave', function () { row.classList.remove('drop-target'); });
        row.addEventListener('drop', function (e) {
          if (!body.dataset.dragging) return;
          e.preventDefault();
          e.stopPropagation();
          row.classList.remove('drop-target');
          ftpMoveTo(p);
        });
      }
    });

    // 空白区落点 = 移到当前目录(komari 的 blank drop)
    if (!body.dataset.dropBound) {
      body.dataset.dropBound = '1';
      body.addEventListener('dragover', function (e) {
        if (!body.dataset.dragging) return;
        if (e.target.closest('.ftp-item')) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
      });
      body.addEventListener('drop', function (e) {
        if (!body.dataset.dragging) return;
        if (e.target.closest('.ftp-item')) return;
        e.preventDefault();
        ftpMoveTo(null);
      });
    }

    // 框选(komari startMarqueeSelection):空白处左键拖出选区,命中的行全部选中
    bindFtpMarquee(body);
  }

  // 把拖拽中的路径移动到 dir(null = 当前目录)
  function ftpMoveTo(dir) {
    var ftp = state.ftp; if (!ftp) return;
    var body = el('ftp-body');
    var dragging = [];
    try { dragging = JSON.parse((body && body.dataset.dragPaths) || '[]'); } catch (e) { dragging = []; }
    var dest = dir || ftp.cwd;
    var sources = (dragging.length ? dragging : selectedFtpPaths()).filter(function (s) {
      return !isInvalidMove(s, dest);
    });
    delete body.dataset.dragPaths;
    delete body.dataset.dragging;
    body.querySelectorAll('.drop-target').forEach(function (n) { n.classList.remove('drop-target'); });
    if (!sources.length) return;
    var request = ftpApi('POST', '/api/sftp/move?token=' + encodeURIComponent(ftp.token), { sources: sources, dst: dest });
    handleFtpResult(ftp, request, function (j) {
      if (j.errors && j.errors.length) showFtpErr('部分失败: ' + j.errors.join('; '));
      ftpList(ftp.cwd);
    });
  }

  // 框选:从列表空白处按住左键拖出矩形,与矩形相交的行全部选中。
  // 只在真正划出距离(>3px)后才进入框选,否则保留普通点击语义。
  function bindFtpMarquee(body) {
    if (body.dataset.marqueeBound) return;
    body.dataset.marqueeBound = '1';
    var ftp = state.ftp;
    var startY = null, active = false, band = null;
    body.addEventListener('mousedown', function (e) {
      if (e.button !== 0) return;
      if (e.target.closest('.ftp-item') || e.target.closest('.ftp-actionbar') ||
          e.target.closest('.ftp-searchrow') || e.target.closest('.ftp-create-row')) return;
      startY = e.clientY - body.getBoundingClientRect().top + body.scrollTop;
      active = false;
      var move = function (ev) {
        if (state.ftp !== ftp) return;
        var cur = ev.clientY - body.getBoundingClientRect().top + body.scrollTop;
        if (!active && Math.abs(cur - startY) < 3) return;
        if (!active) { active = true; band = document.createElement('div'); band.className = 'ftp-marquee'; body.appendChild(band); }
        var lo = Math.min(startY, cur), hi = Math.max(startY, cur);
        band.style.top = lo + 'px';
        band.style.height = (hi - lo) + 'px';
        var next = {};
        body.querySelectorAll('.ftp-item').forEach(function (rowEl) {
          var rt = rowEl.offsetTop, rb = rt + rowEl.offsetHeight;
          if (rb >= lo && rt <= hi) next[rowEl.dataset.path] = true;
        });
        ftp.selected = next;
        // 只更新行高亮,不整体重渲染(重渲染会打断拖拽)
        body.querySelectorAll('.ftp-item').forEach(function (rowEl) {
          rowEl.classList.toggle('selected', !!next[rowEl.dataset.path]);
        });
      };
      var up = function () {
        if (active && state.ftp === ftp) { renderFtp(); } // 框选完同步复选框状态
        startY = null; active = false;
        if (band) { band.remove(); band = null; }
        window.removeEventListener('mousemove', move);
        window.removeEventListener('mouseup', up);
      };
      window.addEventListener('mousemove', move);
      window.addEventListener('mouseup', up);
    });
  }

  // 两行式文件行:图标 + (名称 / 元信息) + 悬停才出现的操作区
  function ftpItemHtml(e, ftp) {
    var sel = ftp.selected[e.path] ? ' selected' : '';
    var meta = e.isDir
      ? '<span class="ftp-item-meta"><span>目录</span><span>' + fmtTime(e.modTime) + '</span></span>'
      : '<span class="ftp-item-meta"><span>' + fmtSize(e.size) + '</span><span>' + fmtTime(e.modTime) + '</span></span>';
    // 行内动作全部用文字按钮,和顶栏同一套 runFtpAct;编辑对目录和超 1 MiB 的文件不可用
    var editBtn = (!e.isDir && e.size <= 1048576)
      ? '<button class="btn txt" data-act="edit" title="编辑">编辑</button>'
      : '<button class="btn txt" data-act="edit" title="目录或超过 1 MiB,不可在线编辑" disabled>编辑</button>';
    return '<div class="ftp-item' + (e.isDir ? ' dir' : '') + sel + '" data-path="' + esc(e.path) + '" data-dir="' + !!e.isDir + '" data-size="' + esc(e.size || 0) + '" data-mode="' + esc(e.mode || '') + '" draggable="false">' +
      '<input class="ftp-select" type="checkbox" aria-label="选择 ' + esc(e.name) + '">' +
      '<span class="ftp-item-icon">' + (e.isDir ? '📁' : '📄') + '</span>' +
      '<span class="ftp-item-main">' +
        '<span class="ftp-item-name" title="' + esc(e.path) + '">' + esc(e.name) + '</span>' + meta +
      '</span>' +
      '<span class="ftp-item-more">' +
        '<button class="btn txt" data-act="download" title="下载">下载</button>' + editBtn +
        '<button class="btn txt" data-act="rename" title="重命名">重命名</button>' +
        '<button class="btn txt" data-act="attrs" title="权限">权限</button>' +
        '<button class="btn txt danger" data-act="del" title="删除">删除</button>' +
      '</span></div>';
  }

  // 顶栏文字操作栏。动作全部走 runFtpAct,与右键菜单同源,语义不会漂。
  // 刷新只在标题栏留一份(原来图标栏里还重复了一个 ⟳)。
  function ftpActionBarHtml(nSel, ftp) {
    var sel = selectedFtpPaths();
    var one = nSel === 1;
    var onePath = one ? sel[0] : '';
    var entry = one ? (ftp.entries || []).filter(function (e) { return e.path === onePath; })[0] : null;
    var editOk = !!(entry && !entry.isDir && entry.size <= 1048576);
    var hasClip = !!(ftp.clip && ftp.clip.paths && ftp.clip.paths.length);
    function d() { return one ? ' data-path="' + esc(onePath) + '"' : ''; }
    function dis(ok) { return ok ? '' : ' disabled'; }
    // 每组包一层 .grp(nowrap):窄面板下换行只发生在组与组之间,
    // 不会把某组从中间劈开——否则换行位置看着像意外断行。
    return '<span class="grp">' +
        '<button class="btn txt" data-act="mkfile" title="新建文件">新建文件</button>' +
        '<button class="btn txt" data-act="newdir" title="新建文件夹">新建文件夹</button>' +
        '<button class="btn txt" data-act="upload" title="上传文件">上传</button>' +
      '</span>' +
      '<span class="sep"></span>' +
      '<span class="grp">' +
        '<button class="btn txt" data-act="copy"' + dis(nSel > 0) + ' title="复制选中项">复制</button>' +
        '<button class="btn txt" data-act="cut"' + dis(nSel > 0) + ' title="剪切选中项">剪切</button>' +
        '<button class="btn txt" data-act="paste"' + dis(hasClip) + ' title="粘贴到当前目录">粘贴</button>' +
      '</span>' +
      '<span class="sep"></span>' +
      '<span class="grp">' +
        '<button class="btn txt" data-act="download"' + d() + dis(one) + ' title="下载">下载</button>' +
        '<button class="btn txt" data-act="edit"' + d() + dis(editOk) + ' title="编辑">编辑</button>' +
        '<button class="btn txt" data-act="rename"' + d() + dis(one) + ' title="重命名">重命名</button>' +
        '<button class="btn txt" data-act="attrs"' + d() + dis(one) + ' title="权限">权限</button>' +
        '<button class="btn txt danger" data-act="del"' + d() + dis(nSel > 0) + ' title="删除">删除</button>' +
      '</span>';
  }

  // 右键菜单:空白区(komari)——新建文件/新建文件夹/上传/粘贴/刷新
  function ftpContextBlankItems() {
    var hasClip = !!(state.ftp && state.ftp.clip && state.ftp.clip.paths.length);
    return [
      { act: 'mkfile', label: '新建文件' },
      { act: 'newdir', label: '新建文件夹' },
      { act: 'upload', label: '上传文件' },
      { sep: true },
      { act: 'paste', label: '粘贴到当前目录', disabled: !hasClip },
      { sep: true },
      { act: 'refresh', label: '刷新' },
    ];
  }

  // 右键菜单:文件/目录上(komari 分流)——目录:打开/刷新此目录;
  // 文件:(单选)编辑、压缩包解压 + 下载;随后 复制(计数)/复制路径/剪切(计数),目录才有"粘贴到此目录";
  // (单选)重命名 + 权限;删除(destructive, 计数)。
  function ftpContextFileItems(path) {
    var ftp = state.ftp;
    var sel = selectedFtpPaths();
    // 右键命中的项不在选中集里时,komari 把操作范围缩成这一项
    if (path && sel.indexOf(path) < 0) sel = [path];
    var n = sel.length;
    var hit = path ? (ftp.entries.filter(function (e) { return e.path === path; })[0] || null) : null;
    var isDir = hit ? hit.isDir : false;
    var hasClip = !!(ftp && ftp.clip && ftp.clip.paths.length);
    var items = [];
    if (isDir) {
      items.push({ act: 'open', label: '打开', path: path });
      items.push({ act: 'opendir', label: '刷新此目录', path: path, sepBefore: true });
    } else {
      if (n === 1) items.push({ act: 'edit', label: '编辑', path: path });
      if (n === 1 && ftpExtractName(hit)) {
        items.push({ act: 'extract', label: ftp.extracting ? '解压中…' : '解压缩…', path: path, disabled: !!ftp.extracting });
      }
      items.push({ act: 'download', label: n > 1 ? '下载 (' + n + ')' : '下载', path: path, sepBefore: items.length > 0 });
    }
    items.push({ sep: true });
    items.push({ act: 'copy', label: '复制' + (n > 1 ? ' (' + n + ')' : ''), disabled: !n });
    items.push({ act: 'path', label: n > 1 ? '复制路径 (' + n + ')' : '复制路径', disabled: !n });
    items.push({ act: 'cut', label: '剪切' + (n > 1 ? ' (' + n + ')' : ''), disabled: !n });
    if (isDir) items.push({ act: 'paste-into', label: '粘贴到此目录', path: path, disabled: !hasClip });
    items.push({ sep: true });
    if (n === 1) {
      items.push({ act: 'rename', label: '重命名', path: path });
      items.push({ act: 'attrs', label: '权限', path: path });
    }
    items.push({ act: 'del', label: n > 1 ? '删除 (' + n + ')' : '删除', danger: true, disabled: !n, sepBefore: true });
    return items;
  }

  function showFtpContext(x, y, isBlank, path) {
    var ftp = state.ftp;
    var old = el('ftp-context'); if (old) old.remove();
    var items = isBlank ? ftpContextBlankItems() : ftpContextFileItems(path || null);
    var menu = document.createElement('div');
    menu.id = 'ftp-context';
    menu.className = 'ftp-context';
    menu.innerHTML = items.map(function (it) {
      if (it.sep) return '<div class="sep"></div>';
      // sepBefore 的项前插分隔线,与 komari 的分组一致
      var pre = it.sepBefore ? '<div class="sep"></div>' : '';
      return pre + '<button data-act="' + esc(it.act) + '"' + (it.disabled ? ' disabled' : '') +
        (it.path ? ' data-path="' + esc(it.path) + '"' : '') +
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
        if (state.ftp === ftp) runFtpAct(act, b.dataset.path);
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
    var ftp = state.ftp; if (!ftpReady()) return;
    var sel = selectedFtpPaths();
    if (act === 'download') { if (path) ftpDownload(path); else sel.forEach(ftpDownload); }
    if (act === 'extract') ftpExtract(path);
    if (act === 'edit') { var p = path || sel[0]; if (p) { var en = ftp.entries.filter(function (e) { return e.path === p; })[0]; ftpEdit(p, en ? en.size : 0); } }
    if (act === 'rename') { var rp = path || sel[0]; if (rp) ftpRename(rp); }
    if (act === 'del') { var list = path ? [path] : sel; if (!list.length) return; if (!confirm('删除 ' + list.length + ' 项?')) return; list.forEach(ftpDelete); }
    // 复制/剪切后要重渲染:常显操作栏里的「粘贴」得立刻变成可用态,
    // 否则用户点了复制却看不到反馈,以为没生效。
    if (act === 'copy') { if (sel.length) { ftp.clip = { mode: 'copy', paths: sel }; renderFtp(); } }
    if (act === 'cut') { if (sel.length) { ftp.clip = { mode: 'cut', paths: sel }; renderFtp(); } }
    if (act === 'paste') ftpPaste();
    if (act === 'paste-into') ftpPasteInto(path);
    if (act === 'open') ftpList(path);
    if (act === 'opendir') ftpList(path);
    if (act === 'attrs') ftpAttrs(path || sel[0]);
    if (act === 'path') copyText(sel.join('\n'));
    if (act === 'mkfile') ftpMkfile();
    if (act === 'newdir') ftpNewdir();
    if (act === 'upload') { var inp = el('ftp-fileinput'); if (inp) inp.click(); }
    if (act === 'refresh') ftpList(ftp.cwd);
  }

  // 粘贴到指定目录(komari:目录右键的"粘贴到此目录")
  function ftpPasteInto(dir) {
    var ftp = state.ftp, clip = ftp && ftp.clip;
    if (!ftp || !dir) return;
    if (!clip || !clip.paths.length) { showFtpErr('剪贴板为空'); return; }
    // 目标目录就在源路径里(或相同)时跳过,避免自己移进自己
    var sources = clip.paths.filter(function (s) {
      return isInvalidMove(s, dir) === false;
    });
    if (!sources.length) return;
    var url = '/api/sftp/' + (clip.mode === 'cut' ? 'move' : 'copy') + '?token=' + encodeURIComponent(ftp.token);
    handleFtpResult(ftp, ftpApi('POST', url, { sources: sources, dst: dir }), function (j) {
      if (j.errors && j.errors.length) showFtpErr('部分失败: ' + j.errors.join('; '));
      if (clip.mode === 'cut') ftp.clip = null;
      ftpList(ftp.cwd);
    });
  }

  // 源等于目标、或目标在源目录内部 → 非法移动(komari 的 isInvalidMoveDestination)
  function isInvalidMove(source, dest) {
    if (!source || !dest) return true;
    var src = source.replace(/\/+$/, '');
    var dst = dest.replace(/\/+$/, '');
    if (src === dst) return true;
    var base = src.slice(src.lastIndexOf('/') + 1);
    var target = dst + '/' + base;
    if (target === src) return true;
    // 目标是源路径自身或其后代
    if (dst === src || dst.indexOf(src + '/') === 0) return true;
    return false;
  }

  // 递归搜索:走服务端 /api/sftp/search,上限由服务端硬编码。
  // 文件名筛选(ftp-filter)是纯前端的当前目录过滤,这里才是跨目录搜索。
  function ftpRunSearch() {
    var ftp = state.ftp; if (!ftp) return;
    var q = (ftp.filter || '').trim();
    if (!q) { showFtpErr('搜索词不能为空'); return; }
    // 搜索期间禁用重复触发;结果挂在 ftp 上,随会话切换自动失效
    if (ftp.searching) return;
    ftp.searching = true;
    ftp.searchResult = null;
    renderFtp();
    var url = '/api/sftp/search?token=' + encodeURIComponent(ftp.token) +
      '&path=' + encodeURIComponent(ftp.cwd || '/') +
      '&q=' + encodeURIComponent(q) +
      '&content=' + (ftp.searchContent ? '1' : '0') +
      '&case=' + (ftp.searchCase ? '1' : '0');
    handleFtpResult(ftp, ftpApi('GET', url), function (j) {
      ftp.searching = false;
      ftp.searchResult = j;
      renderFtp();
    }, function (msg) {
      ftp.searching = false;
      renderFtp();
      showFtpErr(msg);
    });
  }

  // 搜索结果面板:命中列表(path:line)+ 截断/超时提示,可点击跳到所在目录。
  function ftpSearchResultHtml(res) {
    var matches = (res && res.matches) || [];
    var notes = [];
    if (res && res.limited) notes.push('结果已截断,仅显示前 ' + matches.length + ' 条');
    if (res && res.timedOut) notes.push('搜索超时,以下是已找到的结果');
    var head = '<div class="ftp-search-head"><span>找到 ' + matches.length + ' 条</span>' +
      (notes.length ? '<span class="muted">' + esc(notes.join('; ')) + '</span>' : '') +
      '<span class="spacer"></span><button class="btn xs" id="ftp-search-clear">清除</button></div>';
    var body = matches.map(function (m) {
      var label = m.path + (m.line ? ':' + m.line : '');
      return '<button type="button" class="ftp-search-hit" data-path="' + esc(m.path) + '" title="' + esc(m.path) + '">' +
        '<span class="name">' + esc(m.name) + '</span>' +
        '<span class="loc">' + esc(label) + '</span>' +
        (m.text ? '<span class="snip">' + esc(m.text) + '</span>' : '') +
        '</button>';
    }).join('');
    return '<div class="ftp-search-result" id="ftp-search-result">' + head +
      (matches.length ? '<div class="ftp-search-list">' + body + '</div>' : '<div class="ftp-empty">没有匹配</div>') +
      '</div>';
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

  // 旧版单级右键菜单已删除:renderFtp 里统一走 showFtpContext(x, y, isBlank),
  // 空白区/文件上两级菜单,与 komari 对齐。重复定义会让后一个覆盖前一个。

  function copyText(text) {
    if (!text) return;
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).catch(function () { legacyCopy(text); }); else legacyCopy(text);
  }

  function ftpPaste() {
    var ftp = state.ftp, clip = ftp && ftp.clip;
    if (!ftp || !clip || !clip.paths.length) { showFtpErr('剪贴板为空'); return; }
    var url = '/api/sftp/' + (clip.mode === 'cut' ? 'move' : 'copy') + '?token=' + encodeURIComponent(ftp.token);
    handleFtpResult(ftp, ftpApi('POST', url, { sources: clip.paths, dst: ftp.cwd }), function (j) {
      if (j.errors && j.errors.length) showFtpErr('部分失败: ' + j.errors.join('; '));
      if (clip.mode === 'cut') ftp.clip = null;
      ftpList(ftp.cwd);
    });
  }

  // 目录打包下载:交给浏览器直接拉 zip 流
  function ftpArchive(path) {
    var ftp = state.ftp; if (!ftp) return;
    var url = '/api/sftp/archive?token=' + encodeURIComponent(ftp.token) + '&path=' + encodeURIComponent(path);
    window.open(url, '_blank');
  }

  // 复合后缀要整体去掉，单独的 .gz/.bz2 则保留原文件扩展名。
  function ftpExtractName(entry) {
    if (!entry || entry.isDir || (entry.mode && entry.mode[0] !== '-')) return '';
    var name = entry.name || entry.path.split('/').pop();
    var base = name.replace(/\.(zip|tar(?:\.gz|\.bz2)?|tgz|tbz2?|gz|bz2)$/i, '');
    if (base === name) return '';
    return !base || base === '.' || base === '..' ? '解压文件' : base;
  }

  function ftpExtract(path) {
    var ftp = state.ftp, wrap = el('ftp-uploads');
    if (!ftpReady() || !wrap || ftp.extracting) return;
    var entry = ftp.entries.find(function (e) { return e.path === path; });
    var suggested = ftpExtractName(entry);
    if (!suggested) return;
    var old = el('ftp-extract'); if (old) old.remove();
    var dir = ftp.cwd;
    var form = document.createElement('form');
    form.id = 'ftp-extract';
    form.innerHTML = '<div class="ftp-search-status muted" role="status"></div>' +
      '<div class="ftp-create-row">' +
        '<input aria-label="解压到新文件夹" placeholder="新文件夹名称" autocomplete="off" spellcheck="false" required>' +
        '<button class="btn xs primary" type="submit">解压</button>' +
        '<button class="btn xs" type="button">取消</button>' +
      '</div>';
    wrap.appendChild(form);
    var input = form.querySelector('input'), row = form.querySelector('.ftp-create-row');
    var status = form.querySelector('[role="status"]');
    var hint = '将 ' + entry.name + ' 解压到同级新文件夹（不覆盖已有内容）';
    status.textContent = hint;
    input.value = suggested;
    input.focus(); input.select();
    form.querySelector('[type="button"]').onclick = function () { form.remove(); };
    input.onkeydown = function (e) {
      if (e.key === 'Escape') { e.preventDefault(); form.remove(); }
      e.stopPropagation();
    };
    form.onsubmit = function (e) {
      e.preventDefault();
      if (state.ftp !== ftp || !form.isConnected || ftp.extracting || ftp.cwd !== dir) return;
      var name = input.value.trim();
      if (!name || name === '.' || name === '..' || /[\\/:\0]/.test(name)) {
        showFtpErr('请输入有效的新文件夹名称'); return;
      }
      ftp.extracting = true;
      row.style.display = 'none';
      status.textContent = '正在解压 ' + entry.name + '…';
      var request = ftpApi('POST', '/api/sftp/extract?token=' + encodeURIComponent(ftp.token), { path: path, name: name });
      handleFtpResult(ftp, request, function (j) {
        ftp.extracting = false;
        status.textContent = '已解压到 ' + j.path + '（' + j.files + ' 个文件）';
        setTimeout(function () { form.remove(); }, 4000);
        // 不抢占解压期间发起的目录跳转。
        if (ftp.cwd === dir && (!ftp.listRequest || ftp.listTarget === dir)) ftpList(dir);
      }, function (msg) {
        ftp.extracting = false;
        if (ftp.cwd !== dir || (ftp.listRequest && ftp.listTarget !== dir)) form.remove();
        status.textContent = hint;
        row.style.display = '';
        showFtpErr(msg);
      });
    };
  }

  function ftpStartCreate(kind) {
    var ftp = state.ftp;
    if (!ftp) return;
    ftp.createMode = kind === 'dir' ? 'dir' : 'file';
    renderFtp();
  }

  function ftpCancelCreate() {
    if (!state.ftp) return;
    state.ftp.createMode = null;
    renderFtp();
  }

  function ftpCommitCreate() {
    var ftp = state.ftp;
    var input = el('ftp-create-input');
    if (!ftp || !input) return;
    var name = input.value.trim();
    if (!name) return;
    if (name === '.' || name === '..' || /[\\\\/]/.test(name)) {
      showFtpErr('名称不能含 /');
      return;
    }
    var kind = ftp.createMode;
    var target = ((ftp.cwd || '/').replace(/\/+$/, '')) + '/' + name;
    var endpoint = kind === 'dir' ? '/api/sftp/mkdir' : '/api/sftp/mkfile';
    var payload = { path: target };
    ftp.createMode = null;
    var request = ftpApi('POST', endpoint + '?token=' + encodeURIComponent(ftp.token), payload);
    handleFtpResult(ftp, request, function () { ftpList(ftp.cwd); }, function (msg) { showFtpErr(msg); renderFtp(); });
  }

  // 新建空文件或目录的入口都保留在 ftpMkfile 片段附近,方便回归测试覆盖两条动作链。
  function ftpMkfile() {
    ftpStartCreate('file');
  }

  function ftpNewdir() {
    // 提交时使用这个端点, token 通过查询参数编码发送。
    // /api/sftp/mkdir?token= + encodeURIComponent(token)
    ftpStartCreate('dir');
  }


  function ftpList(dir) {
    var ftp = state.ftp; if (!ftpReady()) return;
    var extract = el('ftp-extract');
    if (extract && !ftp.extracting && dir !== ftp.cwd) extract.remove();
    var body = el('ftp-body');
    if (body) body.innerHTML = '<div class="muted" style="padding:16px">加载中...</div>';
    var request = ftpApi('GET', '/api/sftp/list?token=' + encodeURIComponent(ftp.token) + '&path=' + encodeURIComponent(dir || ''));
    ftp.listRequest = request;
    ftp.listTarget = dir;
    handleFtpResult(ftp, request, function (j) {
      if (ftp.listRequest !== request) return;
      ftp.listRequest = null;
      ftp.cwd = j.path || dir || '/';
      ftp.entries = j.entries || [];
      // 换目录后旧选中项可能已不存在,先清掉,避免复制/删除打到失效路径
      ftp.selected = filterStaleSelection(ftp.entries, ftp.selected);
      if (el('ftp-body')) renderFtp();
    }, function (msg) {
      if (ftp.listRequest !== request) return;
      ftp.listRequest = null;
      showFtpErr(msg);
    });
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
    var ftp = state.ftp;
    if (!ftpReady() || !confirm('删除 ' + path + ' ?')) return;
    var request = ftpApi('POST', '/api/sftp/delete?token=' + encodeURIComponent(ftp.token), { path: path });
    handleFtpResult(ftp, request, function () { ftpList(ftp.cwd); });
  }

  function ftpEdit(path, size) {
    if (size > 1048576) {
      showFtpErr('文件超过 1 MiB，禁止在线编辑');
      return;
    }
    var ftp = state.ftp;
    if (!ftp) return;
    var request = ftpApi('GET', '/api/sftp/edit?token=' + encodeURIComponent(ftp.token) + '&path=' + encodeURIComponent(path));
    handleFtpResult(ftp, request, function (j) {
      if (el('ftp-body')) openFtpEditor(j.path || path, j.content || '', Number(j.size || 0));
    });
  }

  function openFtpEditor(path, content, size) {
    var ftp = state.ftp;
    if (!ftpReady()) return;
    if (ftp.disposeEditor) ftp.disposeEditor();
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
      '<div class="ftp-edit-wrap" id="ftp-edit-wrap">' +
      '<div class="ftp-edit-gutter" id="ftp-edit-gutter" aria-hidden="true"></div>' +
      '<textarea id="ftp-edit-content" class="ftp-edit-content" spellcheck="false" wrap="off"></textarea>' +
      '</div>' +
      '<div id="ftp-edit-err" class="err-banner" style="display:none"></div>' +
      '<div class="footer"><button id="ftp-edit-cancel" class="btn">取消</button><button id="ftp-edit-save" class="btn primary">保存</button></div>' +
      '</div>';
    document.body.appendChild(screen);
    var textarea = el('ftp-edit-content');
    var save = el('ftp-edit-save');
    var dirtyFlag = el('ftp-edit-dirty');
    var savedContent = content;
    textarea.value = content;
    textarea.focus();
    // 行号槽:与 textarea 并排,follow scrollTop 保持对齐。
    // (曾尝试用 CodeMirror 做语法高亮,但那份脚本 824KB/203KB gzip,
    //  占首屏资源的一半以上且每次打开页面都要解析,故回退到这个轻量方案。)
    var gutter = el('ftp-edit-gutter');
    function getValue() { return textarea.value; }
    function focusEditor() { textarea.focus(); }
    function onChange(fn) { textarea.addEventListener('input', fn); }

    // 刷新前提醒:有未保存内容时拦住页面刷新/关闭
    function guard(e) {
      // 必须走 getValue():CM 挂载后 textarea 已脱离文档,它的值停在初始内容,
      // 读 textarea 会让"有未保存改动"永远判断为假,关页面不再提醒。
      if (getValue() !== savedContent) { e.preventDefault(); e.returnValue = ''; }
    }
    window.addEventListener('beforeunload', guard);
    ftp.disposeEditor = dispose;
    function dispose() {
      window.removeEventListener('beforeunload', guard);
      screen.remove();
      ftp.disposeEditor = null;
    }

    var GUTTER_MAX = 2000; // 超大文件不渲行号槽,避免几万个 DOM 节点卡死页面
    function sync() {
      var v = getValue();
      var lines = v.split('\n').length;
      el('ftp-edit-lines').textContent = lines;
      // 行号槽:超过 GUTTER_MAX 行就整体隐去,避免生成几万个文本行
      var many = lines > GUTTER_MAX;
      gutter.style.display = many ? 'none' : '';
      if (!many) {
        var w = String(lines).length, parts = new Array(lines);
        for (var i = 1; i <= lines; i++) parts[i - 1] = (' '.repeat(Math.max(0, w - String(i).length))) + i;
        gutter.textContent = parts.join('\n');
        gutter.scrollTop = textarea.scrollTop;
      }
      var bytes = new Blob([v]).size;
      el('ftp-edit-size').textContent = fmtSize(bytes);
      save.disabled = bytes > 1048576;
      dirtyFlag.style.display = v !== savedContent ? '' : 'none';
      if (bytes > 1048576) showFtpEditorErr('内容超过 1 MiB，无法保存');
    }
    onChange(sync);
    // 滚动时行号跟着走,否则行号与正文会错位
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
      if (state.ftp !== ftp || !screen.isConnected) return;
      var v = getValue();
      var bytes = new Blob([v]).size;
      if (bytes > 1048576) { showFtpEditorErr('内容超过 1 MiB，无法保存'); return; }
      save.disabled = true;
      save.textContent = '保存中...';
      var request = ftpApi('POST', '/api/sftp/edit?token=' + encodeURIComponent(ftp.token), { path: path, content: v });
      handleFtpResult(ftp, request, function () {
        if (!screen.isConnected) return;
        savedContent = v;
        dirtyFlag.style.display = 'none';
        save.textContent = '已保存';
        setTimeout(function () {
          if (state.ftp !== ftp || !screen.isConnected) return;
          dispose();
          ftpList(ftp.cwd);
        }, 500);
      }, function (msg) {
        if (!screen.isConnected) return;
        showFtpEditorErr(msg);
        save.disabled = false;
        save.textContent = '保存';
      });
    }
    el('ftp-edit-cancel').onclick = function () {
      if (getValue() !== savedContent && !confirm('内容还没保存，关闭会丢失修改。确定关闭？')) return;
      dispose();
    };
    save.onclick = doSave;
    sync();
    focusEditor();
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
      if (done || state.ftp !== ftp) return;
      done = true;
      renderFtp();
    }
    function commit() {
      if (done || state.ftp !== ftp) return;
      var newName = input.value.trim();
      if (!newName || newName === oldName) { cancel(); return; }
      if (newName.indexOf('/') >= 0) { showFtpErr('名称不能含 /'); return; }
      done = true;
      var dir = path.slice(0, path.lastIndexOf('/') + 1);
      var request = ftpApi('POST', '/api/sftp/rename?token=' + encodeURIComponent(ftp.token), { old: path, new: dir + newName });
      handleFtpResult(ftp, request, function () { ftpList(ftp.cwd); }, function (msg) { showFtpErr(msg); renderFtp(); });
    }
    input.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') { e.preventDefault(); commit(); }
      else if (e.key === 'Escape') { e.preventDefault(); cancel(); }
      e.stopPropagation();
    });
    input.addEventListener('blur', commit);
  }

  // 权限对话框(komari 的 Permissions):mode / owner / group 三个字段,
  // mode 非空走 chmod,owner 或 group 非空走 chown,两者可同时提交。
  function ftpAttrs(path) {
    var ftp = state.ftp; if (!ftp || !path) return;
    var row = document.querySelector('.ftp-item[data-path="' + cssEsc(path) + '"]');
    var name = path.split('/').pop();
    // 当前权限串(如 rwxr-xr-x)→ 八进制,作为输入框初值
    var cur = '';
    if (row) {
      var m = (row.dataset.mode || '');
      if (m.length >= 10) cur = symToOctal(m);
    }
    var old = el('ftp-attrs-screen'); if (old) old.remove();
    var html =
      '<div class="screen open" id="ftp-attrs-screen"><div class="card">' +
      '<div class="card-head"><h3>权限: ' + esc(name) + '</h3></div>' +
      '<div class="err-banner" id="ftp-attrs-err" style="display:none"></div>' +
      '<div class="field"><label>权限模式(mode,八进制,如 644 或 0755)</label>' +
      '<input type="text" id="ftp-attrs-mode" value="' + esc(cur) + '" placeholder="644" autocomplete="off" spellcheck="false"></div>' +
      '<div class="field"><label>属主(owner,用户名或 uid,可留空)</label>' +
      '<input type="text" id="ftp-attrs-owner" placeholder="root" autocomplete="off" spellcheck="false"></div>' +
      '<div class="field"><label>属组(group,组名或 gid,可留空)</label>' +
      '<input type="text" id="ftp-attrs-group" placeholder="root" autocomplete="off" spellcheck="false"></div>' +
      '<div class="hint">mode 留空则不改权限;owner/group 至少填一个才会改属主。</div>' +
      '<div class="footer"><button class="btn" id="ftp-attrs-cancel">取消</button>' +
      '<button class="btn primary" id="ftp-attrs-ok">确定</button></div>' +
      '</div></div>';
    var div = document.createElement('div');
    div.innerHTML = html;
    app.appendChild(div.firstChild);
    var screen = el('ftp-attrs-screen');
    var modeIn = el('ftp-attrs-mode');
    modeIn.focus(); modeIn.select();

    el('ftp-attrs-cancel').addEventListener('click', function () { screen.remove(); });
    el('ftp-attrs-ok').addEventListener('click', function () {
      if (state.ftp !== ftp || !screen.isConnected) return;
      var mode = modeIn.value.trim();
      var owner = el('ftp-attrs-owner').value.trim();
      var group = el('ftp-attrs-group').value.trim();
      if (!mode && !owner && !group) { showFtpAttrsErr('mode 与 owner/group 至少填一项'); return; }
      if (mode && !/^[0-7]{3,4}$/.test(mode)) { showFtpAttrsErr('mode 必须是 3-4 位八进制,如 644'); return; }
      if (owner && !/^[A-Za-z0-9._-]{1,32}$/.test(owner)) { showFtpAttrsErr('owner 只允许字母数字 . _ -'); return; }
      if (group && !/^[A-Za-z0-9._-]{1,32}$/.test(group)) { showFtpAttrsErr('group 只允许字母数字 . _ -'); return; }

      var jobs = [];
      if (mode) {
        jobs.push(ftpApi('POST', '/api/sftp/chmod?token=' + encodeURIComponent(ftp.token), { path: path, mode: mode }));
      }
      if (owner || group) {
        jobs.push(ftpApi('POST', '/api/sftp/chown?token=' + encodeURIComponent(ftp.token), { path: path, owner: owner, group: group }));
      }
      handleFtpResult(ftp, Promise.all(jobs), function () {
        screen.remove();
        ftpList(ftp.cwd);
      }, function (msg) {
        if (screen.isConnected) showFtpAttrsErr(msg);
      });
    });
  }

  function showFtpAttrsErr(msg) {
    var b = el('ftp-attrs-err');
    if (!b) return;
    b.textContent = msg;
    b.style.display = 'block';
  }

  // 符号权限串(rwxr-xr-x)→ 八进制。供权限对话框回填初值。
  // setuid/setgid/sticky 在符号串里表现为 s/S/t/T,只影响专用位,
  // 但在低位里它同时代表 x 已置位,所以要按 x 计入。
  function symToOctal(sym) {
    var s = sym.slice(1); // 去掉首位的文件类型字符
    if (s.length !== 9) return '';
    var out = '';
    for (var g = 0; g < 3; g++) {
      var v = 0;
      var c0 = s[g * 3], c1 = s[g * 3 + 1], c2 = s[g * 3 + 2];
      if (c0 === 'r') v |= 4;
      if (c1 === 'w') v |= 2;
      // x 位:s=setuid/setgid+t 已置 x,S/T 表示未置 x
      if (c2 === 'x' || c2 === 's' || c2 === 't') v |= 1;
      out += String(v);
    }
    return out;
  }

  // CSS.escape 的兜底:文件名里可能有引号/反斜杠,直接拼选择器会炸
  function cssEsc(s) {
    if (window.CSS && CSS.escape) return CSS.escape(s);
    return String(s).replace(/[\\"\n\r]/g, '\\$&');
  }

  function ftpUploadFiles(files) {
    var ftp = state.ftp;
    if (!ftpReady()) { showFtpErr('SFTP 尚未连接，暂时无法上传文件'); return; }
    var dir = ftp.cwd || '/';
    Array.prototype.forEach.call(files, function (file) { uploadOneFile(file, dir); });
  }

  // 单文件上传,带进度条。必须用 XHR:fetch 拿不到上传(upload)进度。
  // 进度条渲染在列表上方的 #ftp-uploads 容器里,ftpList 只刷 #ftp-body,互不干扰。
  function uploadOneFile(file, dir) {
    var ftp = state.ftp;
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
    fd.append('token', ftp.token);
    fd.append('dir', dir);
    fd.append('file', file); // 文件放最后，网关可先验证会话再流式转发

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
      if (finished || state.ftp !== ftp) return;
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
    var ftp = state.ftp;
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
      e.dataTransfer.dropEffect = 'copy';
    });
    zone.addEventListener('dragleave', function () {
      if (depth > 0 && --depth === 0) zone.classList.remove('dragover');
    });
    zone.addEventListener('drop', function (e) {
      var files = e.dataTransfer.files;
      if (!files.length) return;
      e.preventDefault();
      if (state.ftp !== ftp) return;
      depth = 0;
      zone.classList.remove('dragover');
      ftpUploadFiles(files);
    });
  }

  function hasFiles(e) {
    // 放下之前 files 可以为空,此时用拖入项的类型判断。
    var dt = e.dataTransfer;
    return dt.types.includes('Files') || Array.from(dt.items).some(function (item) { return item.kind === 'file'; });
  }

  function showFtpErr(msg) {
    var b = el('ftp-err');
    if (b) { b.textContent = msg; b.style.display = 'block'; setTimeout(function () { b.style.display = 'none'; }, 5000); }
    else alert(msg);
  }

  window.addEventListener('pagehide', function (event) {
    if (!event.persisted && state.ftp) closeFtp();
  });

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
  if (m && typeof window !== 'undefined' && window.history && window.history.replaceState) {
    window.history.replaceState(null, '', location.pathname + location.search);
  }
  if (hashConn && hashConn.connId) {
    var record = state.conns.find(function (c) { return c.id === hashConn.connId; });
    try {
      if (!record || record.savePass !== true) throw new Error('连接已移除或未保存凭据，请在原页面连接');
      // 旧版链接可能附带指纹。只允许它与本机记录一致，不能用链接指定新指纹或命令。
      if (hashConn.fingerprint !== undefined && hashConn.fingerprint !== '' &&
          checkedFingerprint(hashConn.fingerprint) !== knownFingerprint(record)) throw new Error('链接与本地主机指纹冲突');
      var hspec = specFromConn(record);
      if (hspec) openTerminal(hspec, record);
    } catch (err) { renderHome(); alert(err.message); }
  } else if (hashConn && hashConn.host && hashConn.user && hashConn.authType !== 'key' && typeof hashConn.password === 'string') {
    // 只兼容旧版密码链接，绝不从 URL 接收私钥。外部指纹也必须通过本机信任检查。
    openTerminal({
      name: hashConn.name || hashConn.host, host: hashConn.host, port: hashConn.port || 22,
      user: hashConn.user, authType: 'password', password: hashConn.password, command: hashConn.command || '',
      fingerprint: hashConn.fingerprint === undefined ? '' : hashConn.fingerprint
    }, { id: 'hash', authType: 'password', savePass: false });
  } else if (new URLSearchParams(location.search).get('host')) {
    connectFromUrl(); // 快捷链接直达
  } else {
    renderHome();
  }
})();
