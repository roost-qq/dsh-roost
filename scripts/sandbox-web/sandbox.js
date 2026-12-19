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
    detailPanel: $('detail-panel'),
    detailBody: $('detail-body'),
    detailClose: $('detail-close'),
    replyBar: $('reply-bar'),
    replyText: $('reply-text'),
    replyCancel: $('reply-cancel'),
    attachBar: $('attach-bar'),
    attachList: $('attach-list'),
    attachHint: $('attach-hint'),
    btnAttach: $('btn-attach'),
    fileInput: $('file-input'),
  };

  var MAX_ATTACHMENTS = 5;
  var MAX_ATTACH_BYTES = 5 * 1024 * 1024;
  var ALLOWED_MIME = {
    'image/png': true,
    'image/jpeg': true,
    'image/gif': true,
    'image/webp': true,
  };
  var DEFAULT_HINT = 'Enter 发送 / Shift+Enter 换行 · 发送中不锁输入';
  var AVATAR_TONES = 6;

  var state = {
    users: [],
    scenes: ['private', 'group'],
    messages: [],
    self: { name: '沙盒机器人' },
    kind: 'private',
    userId: 'owner',
    connected: false,
    stream: null,
    streamGen: 0,
    reconnectTimer: null,
    lastSeq: 0,
    replyTo: null,
    attachments: [],
    selectedId: null,
  };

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

  function make(tag, className, text) {
    var el = document.createElement(tag);
    if (className) el.className = className;
    if (text !== undefined && text !== null) el.textContent = String(text);
    return el;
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

  function formatFullTime(ms) {
    var d = new Date(typeof ms === 'number' ? ms : Date.now());
    if (isNaN(d.getTime())) return '';
    return (
      d.getFullYear() +
      '-' +
      pad2(d.getMonth() + 1) +
      '-' +
      pad2(d.getDate()) +
      ' ' +
      pad2(d.getHours()) +
      ':' +
      pad2(d.getMinutes()) +
      ':' +
      pad2(d.getSeconds())
    );
  }

  function convIdOf(kind, userId) {
    return kind === 'group' ? 'group' : 'private:' + String(userId || 'owner');
  }

  function currentConvId() {
    return convIdOf(state.kind, state.userId);
  }

  function convIdFor(msg) {
    if (msg && typeof msg.conversationId === 'string' && msg.conversationId) {
      return msg.conversationId;
    }
    if (msg && msg.kind === 'group') return 'group';
    if (msg && msg.direction === 'out') return currentConvId();
    return convIdOf('private', msg && msg.userId);
  }

  function userById(id) {
    for (var i = 0; i < state.users.length; i++) {
      if (state.users[i].id === id) return state.users[i];
    }
    return null;
  }

  function safeAssetId(id) {
    return typeof id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(id);
  }

  function avatarOf(msg) {
    var user = msg.direction === 'out' ? null : userById(msg.userId);
    if (user && user.avatar) {
      return {
        text: String(user.avatar.text || String(user.name || '?').slice(0, 1)),
        tone: Number(user.avatar.tone) % AVATAR_TONES,
      };
    }
    var name = String(msg.userName || (msg.direction === 'out' ? state.self.name : '?'));
    return { text: name.slice(0, 1) || '?', tone: msg.direction === 'out' ? 0 : 1 };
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

  function findMessageIndex(id) {
    for (var i = 0; i < state.messages.length; i++) {
      if (state.messages[i].id === id) return i;
    }
    return -1;
  }

  function buildBubble(msg) {
    var bubble = make('div', 'bubble');
    var text = make('span', 'msg-text', msg.text || '');
    bubble.appendChild(text);
    var atts = Array.isArray(msg.attachments) ? msg.attachments : [];
    if (atts.length) {
      var wrap = make('div', 'msg-attachments');
      atts.forEach(function (att) {
        if (!att || !safeAssetId(att.id)) return;
        var btn = make('button', 'thumb-btn');
        btn.type = 'button';
        var img = document.createElement('img');
        img.className = 'thumb';
        img.src = '/api/assets/' + att.id;
        img.alt = '图片附件';
        img.loading = 'lazy';
        btn.appendChild(img);
        btn.addEventListener('click', function (ev) {
          ev.stopPropagation();
          selectMessage(msg.id);
        });
        wrap.appendChild(btn);
      });
      if (wrap.children.length) bubble.appendChild(wrap);
    }
    return bubble;
  }

  function buildQuoteBlock(msg) {
    if (!msg || !msg.quote || typeof msg.quote !== 'object') return null;
    var q = msg.quote;
    var block = make('div', 'quote-block');
    block.textContent = '引用 ' + String(q.userName || '未知') + '：' + String(q.text || '');
    return block;
  }

  function buildMessageNode(msg) {
    var wrap = make('div', 'msg ' + (msg.direction === 'out' ? 'out' : 'in'));
    wrap.dataset.id = String(msg.id || '');
    wrap.addEventListener('click', function () {
      selectMessage(msg.id);
    });

    var head = make('div', 'msg-head');
    var avatar = avatarOf(msg);
    var av = make('span', 'avatar', avatar.text);
    av.dataset.tone = String(avatar.tone);
    head.appendChild(av);
    var name = make(
      'span',
      'msg-name',
      msg.userName || (msg.direction === 'out' ? state.self.name : '未知')
    );
    var badge = make('span', 'msg-badge', badgeText(msg));
    var time = make('span', 'msg-time', formatTime(msg.at));
    head.appendChild(name);
    head.appendChild(badge);
    head.appendChild(time);

    var actions = make('div', 'msg-actions');
    var quoteBtn = make('button', 'link-btn', '引用');
    quoteBtn.type = 'button';
    quoteBtn.addEventListener('click', function (ev) {
      ev.stopPropagation();
      setReply(msg);
    });
    var detailBtn = make('button', 'link-btn', '详情');
    detailBtn.type = 'button';
    detailBtn.addEventListener('click', function (ev) {
      ev.stopPropagation();
      selectMessage(msg.id);
    });
    actions.appendChild(quoteBtn);
    actions.appendChild(detailBtn);
    head.appendChild(actions);

    wrap.appendChild(head);
    var quoteBlock = buildQuoteBlock(msg);
    if (quoteBlock) wrap.appendChild(quoteBlock);
    wrap.appendChild(buildBubble(msg));
    return wrap;
  }

  function scrollToBottom() {
    els.log.scrollTop = els.log.scrollHeight;
  }

  function ensureEmptyState() {
    var hasMsg = els.log.querySelector('.msg');
    var empty = els.log.querySelector('.empty');
    if (!hasMsg && !empty) {
      els.log.appendChild(make('div', 'empty', '发一句话试试，比如：在吗'));
    }
    if (hasMsg && empty) empty.remove();
  }

  function visibleMessages() {
    var active = currentConvId();
    return state.messages.filter(function (m) {
      return convIdFor(m) === active;
    });
  }

  function renderMessages() {
    while (els.log.firstChild) els.log.removeChild(els.log.firstChild);
    var list = visibleMessages();
    for (var i = 0; i < list.length; i++) {
      els.log.appendChild(buildMessageNode(list[i]));
    }
    ensureEmptyState();
    scrollToBottom();
    if (state.selectedId) {
      var sel = findMessageIndex(state.selectedId);
      if (sel < 0 || convIdFor(state.messages[sel]) !== currentConvId()) closeDetail();
      else renderDetail(state.messages[sel]);
    }
  }

  function upsertMessage(msg, streaming) {
    if (!msg || !msg.id) return;
    var idx = findMessageIndex(msg.id);
    if (idx < 0) {
      state.messages.push(msg);
      idx = state.messages.length - 1;
    } else {
      var cur = state.messages[idx];
      for (var k in msg) {
        if (Object.prototype.hasOwnProperty.call(msg, k)) cur[k] = msg[k];
      }
    }
    var stored = state.messages[idx];
    if (typeof stored.seq === 'number' && stored.seq > state.lastSeq) state.lastSeq = stored.seq;

    if (convIdFor(stored) === currentConvId()) {
      var node = findNode(stored.id);
      var fresh = buildMessageNode(stored);
      if (streaming === true) fresh.querySelector('.bubble').classList.add('streaming');
      if (node) node.parentNode.replaceChild(fresh, node);
      else els.log.appendChild(fresh);
      ensureEmptyState();
      scrollToBottom();
      if (state.selectedId === stored.id) renderDetail(stored);
    } else {
      ensureEmptyState();
    }
  }

  function applyDelta(id, delta, convId) {
    if (!id) return;
    var idx = findMessageIndex(id);
    if (idx < 0) {
      var placeholder = {
        id: id,
        direction: 'out',
        kind: state.kind,
        conversationId: typeof convId === 'string' && convId ? convId : currentConvId(),
        userId: 'bot',
        userName: state.self.name,
        text: '',
        mentioned: false,
        replyTo: null,
        quote: null,
        attachments: [],
        at: Date.now(),
      };
      state.messages.push(placeholder);
      idx = state.messages.length - 1;
    }
    var msg = state.messages[idx];
    if (!msg.conversationId && typeof convId === 'string' && convId) msg.conversationId = convId;
    msg.text = String(msg.text || '') + String(delta || '');
    if (convIdFor(msg) !== currentConvId()) return;
    var node = findNode(id);
    if (!node) {
      node = buildMessageNode(msg);
      els.log.appendChild(node);
    }
    var textEl = node.querySelector('.msg-text');
    if (textEl) textEl.textContent = msg.text;
    var bubble = node.querySelector('.bubble');
    if (bubble) bubble.classList.add('streaming');
    ensureEmptyState();
    scrollToBottom();
    if (state.selectedId === msg.id) renderDetail(msg);
  }

  function markDone(id) {
    var node = findNode(id);
    if (node) {
      var bubble = node.querySelector('.bubble');
      if (bubble) bubble.classList.remove('streaming');
    }
    var idx = findMessageIndex(id);
    if (idx >= 0 && state.selectedId === id) renderDetail(state.messages[idx]);
  }

  function clearLog() {
    state.messages = [];
    state.lastSeq = 0;
    while (els.log.firstChild) els.log.removeChild(els.log.firstChild);
    ensureEmptyState();
    closeDetail();
  }

  function renderDetail(msg) {
    if (!els.detailBody || !els.detailPanel) return;
    while (els.detailBody.firstChild) els.detailBody.removeChild(els.detailBody.firstChild);
    function row(label, value) {
      var r = make('div', 'detail-row');
      r.appendChild(make('span', 'detail-label', label));
      r.appendChild(make('span', 'detail-value', value));
      els.detailBody.appendChild(r);
    }
    var isOut = msg.direction === 'out';
    row('角色', isOut ? '沙盒机器人（出站）' : '假用户（入站）');
    row('假用户', isOut ? '沙盒机器人' : String(msg.userName || '') + '（' + String(msg.userId || '') + '）');
    row('时间', formatFullTime(msg.at));
    row('序号', '#' + String(msg.seq === undefined ? '' : msg.seq));
    row('会话', String(convIdFor(msg)));
    row('@ 点名', msg.kind === 'group' ? (msg.mentioned === true ? '是（@ 她）' : '否') : '不适用（私聊）');
    row('引用', msg.replyTo ? String(msg.replyTo) + (msg.quote ? '：' + String(msg.quote.userName || '') + '「' + String(msg.quote.text || '') + '」' : '') : '无');
    row('文本', String(msg.text || ''));
    row('模型', isOut ? '假模型回显（非真实 AI）' : '—');
    var attRow = make('div', 'detail-row');
    attRow.appendChild(make('span', 'detail-label', '附件'));
    var attVal = make('div', 'detail-value detail-attachments');
    var atts = Array.isArray(msg.attachments) ? msg.attachments : [];
    if (!atts.length) {
      attVal.appendChild(make('span', 'muted-text', '无'));
    } else {
      atts.forEach(function (att) {
        if (!att || !safeAssetId(att.id)) return;
        var box = make('div', 'detail-attach');
        var img = document.createElement('img');
        img.className = 'detail-thumb';
        img.src = '/api/assets/' + att.id;
        img.alt = '附件缩略图';
        box.appendChild(img);
        box.appendChild(
          make('span', 'detail-attach-meta', String(att.mime || '') + ' · ' + String(att.size || 0) + ' B')
        );
        attVal.appendChild(box);
      });
    }
    attRow.appendChild(attVal);
    els.detailBody.appendChild(attRow);
    els.detailPanel.hidden = false;
  }

  function selectMessage(id) {
    var idx = findMessageIndex(id);
    if (idx < 0) return;
    state.selectedId = id;
    renderDetail(state.messages[idx]);
  }

  function closeDetail() {
    state.selectedId = null;
    if (els.detailBody) {
      while (els.detailBody.firstChild) els.detailBody.removeChild(els.detailBody.firstChild);
    }
    if (els.detailPanel) els.detailPanel.hidden = true;
  }

  function applySnapshot(data) {
    if (!data || typeof data !== 'object') return;
    if (Array.isArray(data.users)) state.users = data.users;
    if (data.self && typeof data.self.name === 'string') state.self = { name: data.self.name };
    var replay = typeof data.since === 'number';
    if (!replay) {
      state.messages = Array.isArray(data.messages) ? data.messages.slice() : [];
      state.lastSeq = typeof data.seq === 'number' ? data.seq : 0;
    } else if (typeof data.seq === 'number' && data.seq > state.lastSeq) {
      state.lastSeq = data.seq;
    }
    if (state.users.length && !state.users.some(function (u) { return u.id === state.userId; })) {
      state.userId = state.users[0].id;
      state.kind = state.users[0].kind || state.kind;
    }
    renderUsers();
    renderConversations();
    updateSelectionUI();
    if (!replay) {
      closeDetail();
      renderMessages();
    }
  }

  function renderUsers() {
    if (!els.userList) return;
    while (els.userList.firstChild) els.userList.removeChild(els.userList.firstChild);
    state.users.forEach(function (user) {
      var btn = make('button', 'user');
      btn.type = 'button';
      btn.dataset.userId = user.id;
      btn.setAttribute('aria-pressed', String(user.id === state.userId));
      var avatar = user.avatar || { text: String(user.name || '?').slice(0, 1), tone: 0 };
      var av = make('span', 'avatar', avatar.text);
      av.dataset.tone = String(Number(avatar.tone) % AVATAR_TONES);
      var info = make('span', 'user-info');
      info.appendChild(make('span', 'user-name', user.name));
      info.appendChild(make('small', 'user-label', (user.role ? user.role + ' · ' : '') + user.label));
      btn.appendChild(av);
      btn.appendChild(info);
      btn.addEventListener('click', function () {
        state.userId = user.id;
        if (user.kind) state.kind = user.kind;
        clearReply();
        updateSelectionUI();
        renderMessages();
      });
      els.userList.appendChild(btn);
    });
  }

  function renderConversations() {
    if (!els.convList) return;
    while (els.convList.firstChild) els.convList.removeChild(els.convList.firstChild);
    state.users
      .filter(function (u) { return u.kind === 'private'; })
      .forEach(function (user) {
        var btn = make('button', 'conv', '私聊 · ' + user.name);
        btn.type = 'button';
        btn.dataset.conv = convIdOf('private', user.id);
        btn.addEventListener('click', function () {
          state.kind = 'private';
          state.userId = user.id;
          clearReply();
          updateSelectionUI();
          renderMessages();
        });
        els.convList.appendChild(btn);
      });
    var groupBtn = make('button', 'conv', '群聊 · 测试群');
    groupBtn.type = 'button';
    groupBtn.dataset.conv = 'group';
    groupBtn.addEventListener('click', function () {
      state.kind = 'group';
      if (state.userId === 'owner' || state.userId === 'alice' || state.userId === 'dave') {
        var firstGroup = null;
        for (var i = 0; i < state.users.length; i++) {
          if (state.users[i].kind === 'group') {
            firstGroup = state.users[i];
            break;
          }
        }
        state.userId = firstGroup ? firstGroup.id : 'member';
      }
      clearReply();
      updateSelectionUI();
      renderMessages();
    });
    els.convList.appendChild(groupBtn);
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
      convs[k].classList.toggle('is-active', convs[k].dataset.conv === currentConvId());
    }
    if (els.mentionWrap) els.mentionWrap.hidden = state.kind !== 'group';
  }

  function clearReply() {
    state.replyTo = null;
    if (els.replyBar) els.replyBar.hidden = true;
    if (els.replyText) els.replyText.textContent = '';
  }

  function setReply(msg) {
    if (!msg || !msg.id) return;
    state.replyTo = { id: msg.id, userName: msg.userName || '', text: msg.text || '' };
    if (els.replyBar && els.replyText) {
      els.replyText.textContent =
        '引用 ' + String(state.replyTo.userName || '未知') + '：' + String(state.replyTo.text).slice(0, 80);
      els.replyBar.hidden = false;
    }
  }

  function renderAttachments() {
    if (!els.attachBar || !els.attachList) return;
    while (els.attachList.firstChild) els.attachList.removeChild(els.attachList.firstChild);
    state.attachments.forEach(function (item, idx) {
      var chip = make('span', 'attach-item');
      chip.appendChild(make('span', 'attach-name', item.name + ' · ' + Math.round(item.size / 1024) + 'KB'));
      var rm = make('button', 'link-btn', '移除');
      rm.type = 'button';
      rm.addEventListener('click', function () {
        state.attachments.splice(idx, 1);
        renderAttachments();
      });
      chip.appendChild(rm);
      els.attachList.appendChild(chip);
    });
    els.attachBar.hidden = state.attachments.length === 0;
  }

  function handleFiles(fileList) {
    var files = Array.prototype.slice.call(fileList || []);
    if (!files.length) return;
    var next = state.attachments.slice();
    var totalBytes = next.reduce(function (sum, it) { return sum + it.size; }, 0);
    var tasks = [];
    files.forEach(function (file) {
      if (next.length + tasks.length >= MAX_ATTACHMENTS) {
        setHint('图片最多 ' + MAX_ATTACHMENTS + ' 张');
        return;
      }
      if (!ALLOWED_MIME[file.type]) {
        setHint('仅支持 PNG/JPEG/GIF/WebP 图片');
        return;
      }
      if (totalBytes + file.size > MAX_ATTACH_BYTES) {
        setHint('图片合计不能超过 5MB');
        return;
      }
      totalBytes += file.size;
      tasks.push(
        new Promise(function (resolve) {
          var reader = new FileReader();
          reader.onload = function () {
            var dataUrl = String(reader.result || '');
            if (!/^data:image\/(png|jpeg|gif|webp);base64,/.test(dataUrl)) {
              resolve(null);
              return;
            }
            resolve({ name: file.name || 'image', mime: file.type, size: file.size, dataUrl: dataUrl });
          };
          reader.onerror = function () {
            resolve(null);
          };
          reader.readAsDataURL(file);
        })
      );
    });
    Promise.all(tasks).then(function (items) {
      items.forEach(function (it) {
        if (it && state.attachments.length < MAX_ATTACHMENTS) state.attachments.push(it);
      });
      renderAttachments();
    });
  }

  function scheduleReconnect() {
    if (state.reconnectTimer) return;
    state.reconnectTimer = setTimeout(function () {
      state.reconnectTimer = null;
      connectStream(state.lastSeq || 0);
    }, 1200);
  }

  function connectStream(since) {
    state.streamGen += 1;
    var gen = state.streamGen;
    if (state.reconnectTimer) {
      clearTimeout(state.reconnectTimer);
      state.reconnectTimer = null;
    }
    if (state.stream) {
      try {
        state.stream.close();
      } catch (e) {
        /* ignore */
      }
      state.stream = null;
    }
    if (typeof EventSource !== 'function') {
      setStatus('当前浏览器不支持 SSE', false);
      return;
    }
    var url = '/api/stream';
    if (typeof since === 'number' && since > 0) url += '?since=' + encodeURIComponent(String(since));
    var es = new EventSource(url, { withCredentials: true });
    state.stream = es;
    setStatus('连接中…', false);
    es.onopen = function () {
      if (gen !== state.streamGen) return;
      state.connected = true;
      setStatus('已连接', true);
    };
    es.addEventListener('snapshot', function (ev) {
      if (gen !== state.streamGen) return;
      state.connected = true;
      setStatus('已连接', true);
      applySnapshot(parseJson(ev.data));
    });
    es.addEventListener('message', function (ev) {
      if (gen !== state.streamGen) return;
      var msg = parseJson(ev.data);
      if (!msg) return;
      if (typeof msg.seq === 'number' && msg.seq > state.lastSeq) state.lastSeq = msg.seq;
      upsertMessage(msg, msg.direction === 'out' ? false : undefined);
    });
    es.addEventListener('delta', function (ev) {
      if (gen !== state.streamGen) return;
      var d = parseJson(ev.data);
      if (d) applyDelta(d.id, d.delta, d.conversationId);
    });
    es.addEventListener('done', function (ev) {
      if (gen !== state.streamGen) return;
      var d = parseJson(ev.data);
      if (d) markDone(d.id);
    });
    es.addEventListener('reset', function () {
      if (gen !== state.streamGen) return;
      clearLog();
      state.replyTo = null;
      if (els.replyBar) els.replyBar.hidden = true;
      state.attachments = [];
      renderAttachments();
    });
    es.onerror = function () {
      if (gen !== state.streamGen) return;
      state.connected = false;
      setStatus('连接断开，重连中…', false);
      try {
        es.close();
      } catch (e) {
        /* ignore */
      }
      state.stream = null;
      scheduleReconnect();
    };
  }

  function sendCurrent() {
    var text = String(els.input.value || '').trim();
    var attachmentUrls = state.attachments.map(function (a) { return a.dataUrl; });
    if (!text && !attachmentUrls.length) {
      setHint('请输入内容或添加图片');
      return;
    }
    var payload = {
      kind: state.kind,
      userId: state.userId,
      text: text,
      mentioned: state.kind === 'group' && !!(els.mention && els.mention.checked),
    };
    if (attachmentUrls.length) payload.attachments = attachmentUrls;
    if (state.replyTo && state.replyTo.id) payload.replyTo = state.replyTo.id;
    els.input.value = '';
    state.attachments = [];
    renderAttachments();
    clearReply();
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
      clearReply();
      state.attachments = [];
      renderAttachments();
    });
  }

  function bindEvents() {
    if (els.sceneSwitch) {
      els.sceneSwitch.addEventListener('click', function (ev) {
        var btn = ev.target && ev.target.closest ? ev.target.closest('button[data-kind]') : null;
        if (!btn) return;
        state.kind = btn.dataset.kind === 'group' ? 'group' : 'private';
        if (state.kind === 'private' && userById(state.userId) && userById(state.userId).kind !== 'private') {
          var firstPrivate = null;
          for (var i = 0; i < state.users.length; i++) {
            if (state.users[i].kind === 'private') {
              firstPrivate = state.users[i];
              break;
            }
          }
          state.userId = firstPrivate ? firstPrivate.id : 'owner';
        }
        if (state.kind === 'group' && userById(state.userId) && userById(state.userId).kind !== 'group') {
          var firstGroup = null;
          for (var j = 0; j < state.users.length; j++) {
            if (state.users[j].kind === 'group') {
              firstGroup = state.users[j];
              break;
            }
          }
          state.userId = firstGroup ? firstGroup.id : 'member';
        }
        clearReply();
        updateSelectionUI();
        renderMessages();
      });
    }
    if (els.send) els.send.addEventListener('click', sendCurrent);
    if (els.reset) els.reset.addEventListener('click', resetAll);
    if (els.detailClose) els.detailClose.addEventListener('click', closeDetail);
    if (els.replyCancel) els.replyCancel.addEventListener('click', clearReply);
    if (els.btnAttach && els.fileInput) {
      els.btnAttach.addEventListener('click', function () {
        els.fileInput.click();
      });
      els.fileInput.addEventListener('change', function () {
        handleFiles(els.fileInput.files);
        els.fileInput.value = '';
      });
    }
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
      connectStream(0);
      return;
    }
    setStatus('认证中…', false);
    postJson('/api/auth', { token: token }).then(function (r) {
      if (!r.ok) {
        setStatus('认证失败：口令无效或已使用，请重新启动沙盒', false);
        return;
      }
      connectStream(0);
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
