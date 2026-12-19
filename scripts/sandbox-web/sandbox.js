(function () {
  'use strict';

  var $ = function (id) {
    return document.getElementById(id);
  };

  var els = {
    pill: $('pill'),
    conn: $('conn-status'),
    log: $('log'),
    input: $('input'),
    send: $('btn-send'),
    reset: $('btn-reset'),
    userList: $('user-list'),
    sceneSwitch: $('scene-switch'),
    convList: $('conv-list'),
    mention: $('mention'),
    mentionWrap: $('mention-wrap'),
    hint: $('send-hint'),
  };

  var state = {
    users: [],
    scenes: ['private', 'group'],
    messages: [],
    self: { name: '沙盒机器人' },
    kind: 'private',
    userId: 'owner',
    connected: false,
    stream: null,
  };

  var DEFAULT_HINT = 'Enter 发送 / Shift+Enter 换行 · 发送中不锁输入';

  function setStatus(text, ok) {
    if (!els.conn) return;
    els.conn.textContent = text;
    els.conn.dataset.state = ok ? 'ok' : 'bad';
  }

  function setHint(text) {
    if (els.hint) els.hint.textContent = text || DEFAULT_HINT;
  }

  function parseJson(raw) {
    try {
      return JSON.parse(raw);
    } catch (e) {
      return null;
    }
  }

  /* 同源 POST：用 XMLHttpRequest 携带 cookie 与自定义头 */
  function postJson(path, body) {
    return new Promise(function (resolve) {
      var xhr = new XMLHttpRequest();
      xhr.open('POST', path, true);
      xhr.withCredentials = true;
      xhr.setRequestHeader('Content-Type', 'application/json');
      xhr.setRequestHeader('X-Roost-Sandbox', '1');
      xhr.onload = function () {
        resolve({
          ok: xhr.status >= 200 && xhr.status < 300,
          status: xhr.status,
          data: parseJson(xhr.responseText),
        });
      };
      xhr.onerror = function () {
        resolve({ ok: false, status: 0, data: null });
      };
      xhr.send(JSON.stringify(body || {}));
    });
  }

  function pad2(n) {
    return n < 10 ? '0' + n : String(n);
  }

  function formatTime(ms) {
    var d = new Date(typeof ms === 'number' ? ms : Date.now());
    if (isNaN(d.getTime())) return '';
    return pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
  }

  function badgeText(msg) {
    if (msg.direction === 'out') return '机器人';
    if (msg.kind === 'group') return msg.mentioned ? '群聊 @' : '群聊';
    return '私聊';
  }

  function findNode(id) {
    var nodes = els.log.children;
    for (var i = 0; i < nodes.length; i++) {
      if (nodes[i].dataset && nodes[i].dataset.id === id) return nodes[i];
    }
    return null;
  }

  function buildMessageNode(msg) {
    var wrap = document.createElement('div');
    wrap.className = 'msg ' + (msg.direction === 'out' ? 'out' : 'in');
    wrap.dataset.id = String(msg.id || '');

    var head = document.createElement('div');
    head.className = 'msg-head';
    var name = document.createElement('span');
    name.className = 'msg-name';
    name.textContent = String(msg.userName || (msg.direction === 'out' ? state.self.name : '未知'));
    var badge = document.createElement('span');
    badge.className = 'msg-badge';
    badge.textContent = badgeText(msg);
    var time = document.createElement('span');
    time.className = 'msg-time';
    time.textContent = formatTime(msg.at);
    head.appendChild(name);
    head.appendChild(badge);
    head.appendChild(time);

    var bubble = document.createElement('div');
    bubble.className = 'bubble';
    bubble.textContent = String(msg.text || '');

    var meta = document.createElement('details');
    meta.className = 'msg-meta';
    var summary = document.createElement('summary');
    summary.textContent = '消息详情';
    var metaBody = document.createElement('div');
    metaBody.className = 'msg-meta-body';
    metaBody.textContent =
      'kind=' + String(msg.kind || '') +
      ' · userId=' + String(msg.userId || '') +
      ' · mentioned=' + String(msg.mentioned === true);
    meta.appendChild(summary);
    meta.appendChild(metaBody);

    wrap.appendChild(head);
    wrap.appendChild(bubble);
    wrap.appendChild(meta);
    return wrap;
  }

  function scrollToBottom() {
    els.log.scrollTop = els.log.scrollHeight;
  }

  function ensureEmptyState() {
    var hasMsg = els.log.querySelector('.msg');
    var empty = els.log.querySelector('.empty');
    if (!hasMsg && !empty) {
      var div = document.createElement('div');
      div.className = 'empty';
      div.textContent = '发一句话试试，比如：在吗';
      els.log.appendChild(div);
    }
    if (hasMsg && empty) empty.remove();
  }

  function renderMessages() {
    while (els.log.firstChild) els.log.removeChild(els.log.firstChild);
    for (var i = 0; i < state.messages.length; i++) {
      els.log.appendChild(buildMessageNode(state.messages[i]));
    }
    ensureEmptyState();
    scrollToBottom();
  }

  function upsertMessage(msg, streaming) {
    if (!msg || !msg.id) return;
    var existing = null;
    for (var i = 0; i < state.messages.length; i++) {
      if (state.messages[i].id === msg.id) existing = state.messages[i];
    }
    if (!existing) state.messages.push(msg);

    var node = findNode(msg.id);
    if (!node) {
      node = buildMessageNode(msg);
      els.log.appendChild(node);
    } else {
      var bubble = node.querySelector('.bubble');
      if (bubble) bubble.textContent = String(msg.text || '');
      var metaBody = node.querySelector('.msg-meta-body');
      if (metaBody) {
        metaBody.textContent =
          'kind=' + String(msg.kind || '') +
          ' · userId=' + String(msg.userId || '') +
          ' · mentioned=' + String(msg.mentioned === true);
      }
    }
    var b = node.querySelector('.bubble');
    if (b) {
      if (streaming === true) b.classList.add('streaming');
      else if (streaming === false) b.classList.remove('streaming');
    }
    ensureEmptyState();
    scrollToBottom();
  }

  function applyDelta(id, delta) {
    if (!id) return;
    var node = findNode(id);
    if (!node) {
      upsertMessage(
        {
          id: id,
          direction: 'out',
          kind: state.kind,
          userId: 'bot',
          userName: state.self.name,
          text: '',
          mentioned: false,
          at: Date.now(),
        },
        true
      );
      node = findNode(id);
    }
    if (!node) return;
    var bubble = node.querySelector('.bubble');
    if (bubble) {
      bubble.textContent = String(bubble.textContent || '') + String(delta || '');
      bubble.classList.add('streaming');
    }
    scrollToBottom();
  }

  function markDone(id) {
    var node = findNode(id);
    if (!node) return;
    var bubble = node.querySelector('.bubble');
    if (bubble) bubble.classList.remove('streaming');
  }

  function clearLog() {
    state.messages = [];
    while (els.log.firstChild) els.log.removeChild(els.log.firstChild);
    ensureEmptyState();
  }

  function applySnapshot(data) {
    if (!data || typeof data !== 'object') return;
    if (Array.isArray(data.users)) state.users = data.users;
    if (data.self && typeof data.self.name === 'string') state.self = { name: data.self.name };
    state.messages = Array.isArray(data.messages) ? data.messages.slice() : [];
    if (state.users.length && !state.users.some(function (u) { return u.id === state.userId; })) {
      state.userId = state.users[0].id;
      state.kind = state.users[0].kind || state.kind;
    }
    renderUsers();
    updateSelectionUI();
    renderMessages();
  }

  function renderUsers() {
    if (!els.userList) return;
    while (els.userList.firstChild) els.userList.removeChild(els.userList.firstChild);
    for (var i = 0; i < state.users.length; i++) {
      (function (user) {
        var btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'user';
        btn.dataset.userId = user.id;
        btn.setAttribute('aria-pressed', String(user.id === state.userId));
        var name = document.createElement('span');
        name.textContent = user.name;
        var small = document.createElement('small');
        small.textContent = user.label;
        btn.appendChild(name);
        btn.appendChild(small);
        btn.addEventListener('click', function () {
          state.userId = user.id;
          if (user.kind) state.kind = user.kind;
          updateSelectionUI();
        });
        els.userList.appendChild(btn);
      })(state.users[i]);
    }
  }

  function updateSelectionUI() {
    var chips = els.sceneSwitch ? els.sceneSwitch.querySelectorAll('button[data-kind]') : [];
    for (var i = 0; i < chips.length; i++) {
      chips[i].setAttribute('aria-pressed', String(chips[i].dataset.kind === state.kind));
    }
    var users = els.userList ? els.userList.querySelectorAll('button[data-user-id]') : [];
    for (var j = 0; j < users.length; j++) {
      users[j].setAttribute('aria-pressed', String(users[j].dataset.userId === state.userId));
    }
    var convs = els.convList ? els.convList.querySelectorAll('button[data-conv]') : [];
    for (var k = 0; k < convs.length; k++) {
      var active = convs[k].dataset.kind === state.kind;
      if (convs[k].dataset.conv === 'owner') active = state.kind === 'private' && state.userId === 'owner';
      if (convs[k].dataset.conv === 'group') active = state.kind === 'group';
      convs[k].classList.toggle('is-active', active);
    }
    if (els.mentionWrap) els.mentionWrap.hidden = state.kind !== 'group';
  }

  function connectStream() {
    if (state.stream) {
      try {
        state.stream.close();
      } catch (e) {
        /* ignore */
      }
    }
    if (typeof EventSource !== 'function') {
      setStatus('当前浏览器不支持 SSE', false);
      return;
    }
    var es = new EventSource('/api/stream', { withCredentials: true });
    state.stream = es;
    setStatus('连接中…', false);
    es.onopen = function () {
      state.connected = true;
      setStatus('已连接', true);
    };
    es.addEventListener('snapshot', function (ev) {
      state.connected = true;
      setStatus('已连接', true);
      applySnapshot(parseJson(ev.data));
    });
    es.addEventListener('message', function (ev) {
      var msg = parseJson(ev.data);
      if (msg) upsertMessage(msg, msg.direction === 'out' ? false : undefined);
    });
    es.addEventListener('delta', function (ev) {
      var d = parseJson(ev.data);
      if (d) applyDelta(d.id, d.delta);
    });
    es.addEventListener('done', function (ev) {
      var d = parseJson(ev.data);
      if (d) markDone(d.id);
    });
    es.addEventListener('reset', function () {
      clearLog();
    });
    es.onerror = function () {
      state.connected = false;
      setStatus('连接断开，重连中…', false);
    };
  }

  function sendCurrent() {
    var text = String(els.input.value || '').trim();
    if (!text) {
      setHint('请输入内容');
      return;
    }
    var payload = {
      kind: state.kind,
      userId: state.userId,
      text: text,
      mentioned: state.kind === 'group' && !!(els.mention && els.mention.checked),
    };
    els.input.value = '';
    setHint(DEFAULT_HINT);
    postJson('/api/send', payload).then(function (r) {
      if (!r.ok) {
        var message = r.data && r.data.message ? r.data.message : 'HTTP ' + r.status;
        setHint('发送失败：' + message);
      }
    });
  }

  function resetAll() {
    postJson('/api/reset', {}).then(function (r) {
      if (!r.ok) {
        var message = r.data && r.data.message ? r.data.message : 'HTTP ' + r.status;
        setHint('清空失败：' + message);
        return;
      }
      clearLog();
    });
  }

  function bindEvents() {
    if (els.sceneSwitch) {
      els.sceneSwitch.addEventListener('click', function (ev) {
        var btn = ev.target && ev.target.closest ? ev.target.closest('button[data-kind]') : null;
        if (!btn) return;
        state.kind = btn.dataset.kind === 'group' ? 'group' : 'private';
        updateSelectionUI();
      });
    }
    if (els.convList) {
      els.convList.addEventListener('click', function (ev) {
        var btn = ev.target && ev.target.closest ? ev.target.closest('button[data-kind]') : null;
        if (!btn) return;
        if (btn.dataset.conv === 'owner') {
          state.kind = 'private';
          state.userId = 'owner';
        } else {
          state.kind = 'group';
          if (state.userId === 'owner') state.userId = 'member';
        }
        updateSelectionUI();
      });
    }
    if (els.send) els.send.addEventListener('click', sendCurrent);
    if (els.reset) els.reset.addEventListener('click', resetAll);
    if (els.input) {
      els.input.addEventListener('keydown', function (ev) {
        if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) {
          ev.preventDefault();
          sendCurrent();
        }
      });
    }
  }

  function readToken() {
    var raw = String(location.hash || '');
    if (!raw || raw.length < 2) return '';
    try {
      return new URLSearchParams(raw.slice(1)).get('token') || '';
    } catch (e) {
      return '';
    }
  }

  function boot() {
    if (els.pill) els.pill.textContent = String(location.host || '127.0.0.1') + ' · 假模型回显';
    bindEvents();
    updateSelectionUI();
    ensureEmptyState();
    var token = readToken();
    if (location.hash) {
      try {
        history.replaceState(null, '', location.pathname + location.search);
      } catch (e) {
        /* ignore */
      }
    }
    if (!token) {
      connectStream();
      return;
    }
    setStatus('认证中…', false);
    postJson('/api/auth', { token: token }).then(function (r) {
      if (!r.ok) {
        setStatus('认证失败：口令无效或已使用，请重新启动沙盒', false);
        return;
      }
      connectStream();
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
