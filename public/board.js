(function () {
  'use strict';
  var $ = function (id) { return document.getElementById(id); };
  var sid = decodeURIComponent((location.pathname.split('/')[2] || ''));
  var hm = location.hash.match(/[#&]k=([^&]+)/);
  var teacherKey = hm ? decodeURIComponent(hm[1]) : '';
  var role = teacherKey ? 'teacher' : 'student';

  var SHAPES = { line: 1, arrow: 1, rect: 1, ellipse: 1, triangle: 1, rtriangle: 1 };
  var WIDTHS = [0.002, 0.004, 0.008];
  var COLORS = ['#000000', '#e53935', '#1e88e5', '#43a047', '#fb8c00', '#8e24aa', '#fdd835', '#ffffff'];
  var TOOLKEYS = { p: 'pen', e: 'eraser', l: 'line', a: 'arrow', r: 'rect', o: 'ellipse', t: 'triangle' };

  var ws = null, backoff = 1000, expired = false, connected = false;
  var decks = [];
  var teacherDeck = null, teacherSlide = 0;
  var curDeck = null, curSlide = 0, follow = true;
  var strokes = {};
  // Default colours differ by role so the two people's notes are easy to tell apart: teacher red, student blue.
  var tool = 'pen', color = /[#&]k=/.test(location.hash) ? '#e53935' : '#1e88e5', wIdx = 1;
  var presence = { teacher: 0, student: 0 };

  var mode = 'desk';
  var stage = $('stage'), box = $('box'), img = $('img'), cv = $('cv');
  var mainCtx = cv.getContext('2d');
  var layers = {};
  ['teacher', 'student'].forEach(function (a) {
    var c = document.createElement('canvas');
    layers[a] = { c: c, ctx: c.getContext('2d') };
  });

  function rid() {
    var s = '';
    for (var i = 0; i < 4; i++) s += Math.random().toString(36).slice(2, 8);
    return s;
  }
  function skey(d, s) { return d + ':' + s; }
  function getDeck(id) { for (var i = 0; i < decks.length; i++) if (decks[i].id === id) return decks[i]; return null; }
  function toast(msg) {
    var t = $('toast'); t.textContent = msg; t.classList.remove('hidden');
    clearTimeout(toast.t); toast.t = setTimeout(function () { t.classList.add('hidden'); }, 2500);
  }

  /* ---------- rendering ---------- */
  function drawStroke(ctx, s, W, H) {
    var pts = s.points;
    if (!pts || !pts.length) return;
    ctx.save();
    ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    var lw = Math.max(1, s.width * W);
    ctx.lineWidth = lw; ctx.strokeStyle = s.color; ctx.fillStyle = s.color;
    if (s.tool === 'eraser') ctx.globalCompositeOperation = 'destination-out';
    if (s.tool === 'pen' || s.tool === 'eraser') {
      tracePen(ctx, pts, 0, W, H, lw);
    } else {
      var a = pts[0], b = pts[1] || pts[0];
      var x0 = a[0] * W, y0 = a[1] * H, x1 = b[0] * W, y1 = b[1] * H;
      ctx.beginPath();
      switch (s.tool) {
        case 'line':
          ctx.moveTo(x0, y0); ctx.lineTo(x1, y1); ctx.stroke(); break;
        case 'arrow': {
          var ang = Math.atan2(y1 - y0, x1 - x0), len = Math.hypot(x1 - x0, y1 - y0);
          var hl = Math.max(4 * lw, 12);
          var ex = x1, ey = y1;
          if (len > hl) { ex = x1 - Math.cos(ang) * hl * 0.8; ey = y1 - Math.sin(ang) * hl * 0.8; }
          ctx.moveTo(x0, y0); ctx.lineTo(ex, ey); ctx.stroke();
          ctx.beginPath(); ctx.moveTo(x1, y1);
          ctx.lineTo(x1 - hl * Math.cos(ang - 0.45), y1 - hl * Math.sin(ang - 0.45));
          ctx.lineTo(x1 - hl * Math.cos(ang + 0.45), y1 - hl * Math.sin(ang + 0.45));
          ctx.closePath(); ctx.fill(); ctx.stroke();
          break;
        }
        case 'rect':
          ctx.rect(Math.min(x0, x1), Math.min(y0, y1), Math.abs(x1 - x0), Math.abs(y1 - y0)); ctx.stroke(); break;
        case 'ellipse':
          ctx.ellipse((x0 + x1) / 2, (y0 + y1) / 2, Math.abs(x1 - x0) / 2, Math.abs(y1 - y0) / 2, 0, 0, Math.PI * 2); ctx.stroke(); break;
        case 'triangle':
          ctx.moveTo((x0 + x1) / 2, y0); ctx.lineTo(x1, y1); ctx.lineTo(x0, y1); ctx.closePath(); ctx.stroke(); break;
        case 'rtriangle':
          ctx.moveTo(x0, y0); ctx.lineTo(x0, y1); ctx.lineTo(x1, y1); ctx.closePath(); ctx.stroke(); break;
      }
    }
    ctx.restore();
  }
  // draws pen points from index `from` (segment from-1 -> from ...) ; assumes style already set
  function tracePen(ctx, pts, from, W, H, lw) {
    if (pts.length === 1 && from === 0) {
      ctx.beginPath(); ctx.arc(pts[0][0] * W, pts[0][1] * H, lw / 2, 0, Math.PI * 2); ctx.fill(); return;
    }
    var st = Math.max(from - 1, 0);
    if (st >= pts.length - 1) return;
    ctx.beginPath(); ctx.moveTo(pts[st][0] * W, pts[st][1] * H);
    for (var i = st + 1; i < pts.length; i++) ctx.lineTo(pts[i][0] * W, pts[i][1] * H);
    ctx.stroke();
  }
  function drawPenTail(ctx, s, from, W, H) {
    ctx.save();
    ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    var lw = Math.max(1, s.width * W);
    ctx.lineWidth = lw; ctx.strokeStyle = s.color; ctx.fillStyle = s.color;
    if (s.tool === 'eraser') ctx.globalCompositeOperation = 'destination-out';
    tracePen(ctx, s.points, from, W, H, lw);
    ctx.restore();
  }
  function renderLayer(ctx, list, author, W, H) {
    ctx.clearRect(0, 0, W, H);
    for (var i = 0; i < list.length; i++) if (list[i].author === author) drawStroke(ctx, list[i], W, H);
  }
  function composite() {
    mainCtx.clearRect(0, 0, cv.width, cv.height);
    mainCtx.drawImage(layers.teacher.c, 0, 0);
    mainCtx.drawImage(layers.student.c, 0, 0);
  }
  function curList() { return strokes[skey(curDeck, curSlide)] || []; }
  function redrawLayer(author) {
    renderLayer(layers[author].ctx, curList(), author, cv.width, cv.height);
  }
  function redrawAll() { redrawLayer('teacher'); redrawLayer('student'); composite(); }

  function layout() {
    var deck = getDeck(curDeck);
    var ar = deck && deck.width && deck.height ? deck.width / deck.height : 16 / 9;
    var cs = getComputedStyle(stage), m = mode === 'desk' ? 16 : 0;
    var sw = stage.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight) - m;
    var sh = stage.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom) - m;
    if (sw < 20 || sh < 20) return;
    var w = sw, h = w / ar;
    if (h > sh) { h = sh; w = h * ar; }
    w = Math.floor(w); h = Math.floor(w / ar);
    box.style.width = w + 'px'; box.style.height = h + 'px';
    var dpr = window.devicePixelRatio || 1;
    var pw = Math.round(w * dpr), ph = Math.round(h * dpr);
    if (cv.width !== pw || cv.height !== ph) {
      cv.width = pw; cv.height = ph;
      layers.teacher.c.width = layers.student.c.width = pw;
      layers.teacher.c.height = layers.student.c.height = ph;
      redrawAll();
    }
  }
  if (window.ResizeObserver) new ResizeObserver(layout).observe(stage);
  window.addEventListener('resize', layout);
  function relayout() { layout(); setTimeout(layout, 120); setTimeout(layout, 400); }
  window.addEventListener('orientationchange', function () { applyMode(); relayout(); });
  document.addEventListener('fullscreenchange', relayout);
  document.addEventListener('webkitfullscreenchange', relayout);

  /* ---------- slide navigation ---------- */
  function showSlide(deckId, n) {
    if (drawing) finishDrawing();
    var deck = getDeck(deckId);
    if (!deck) return;
    n = Math.max(0, Math.min(deck.slideCount - 1, n | 0));
    var changedDeck = deckId !== curDeck;
    curDeck = deckId; curSlide = n;
    img.src = '/slides/' + sid + '/' + deckId + '/' + n + '.png';
    if (n + 1 < deck.slideCount) { (new Image()).src = '/slides/' + sid + '/' + deckId + '/' + (n + 1) + '.png'; }
    if (changedDeck) { cv.width = 0; }
    layout(); redrawAll(); updateNavUI();
  }
  function updateNavUI() {
    var deck = getDeck(curDeck);
    var total = deck ? deck.slideCount : 0;
    $('slideLabel').innerHTML = '<span class="lw">Слайд </span>' + (deck ? curSlide + 1 : '–') + ' / ' + (deck ? total : '–');
    $('prevBtn').disabled = !deck || curSlide <= 0;
    $('nextBtn').disabled = !deck || curSlide >= total - 1;
    var sel = $('deckSel');
    sel.classList.toggle('hidden', decks.length < 2);
    if (sel.options.length !== decks.length) {
      sel.innerHTML = '';
      decks.forEach(function (d, i) {
        var o = document.createElement('option'); o.value = d.id; o.textContent = (i + 1) + '. ' + d.name; sel.appendChild(o);
      });
    }
    sel.value = curDeck || '';
    if (role === 'student') {
      var fb = $('followBtn');
      fb.classList.toggle('active', follow);
      fb.textContent = mode !== 'desk' ? (follow ? 'Слідую ✓' : 'Слідувати') : (follow ? 'Слідувати за вчителем: увімк.' : 'Слідувати за вчителем: вимк.');
      var away = !follow;
      $('teacherAt').classList.toggle('hidden', !away);
      $('toTeacher').classList.toggle('hidden', !away);
      if (away) {
        var same = teacherDeck === curDeck;
        $('teacherAt').textContent = 'Вчитель на слайді ' + (teacherSlide + 1) + (same ? '' : ' (інша презентація)');
      }
    }
  }
  function step(d) {
    var deck = getDeck(curDeck); if (!deck) return;
    var n = curSlide + d;
    if (n < 0 || n >= deck.slideCount) return;
    if (role === 'teacher') {
      teacherDeck = curDeck; teacherSlide = n;
      showSlide(curDeck, n); send({ t: 'goto', deck: curDeck, slide: n });
    } else {
      follow = false; showSlide(curDeck, n);
    }
  }
  function goTeacher() {
    follow = true;
    if (teacherDeck) showSlide(teacherDeck, teacherSlide);
    updateNavUI();
  }
  $('prevBtn').onclick = function () { step(-1); };
  $('nextBtn').onclick = function () { step(1); };
  $('followBtn').onclick = function () { if (follow) { follow = false; updateNavUI(); } else goTeacher(); };
  $('toTeacher').onclick = goTeacher;
  $('deckSel').onchange = function () {
    var id = this.value;
    if (role === 'teacher') {
      teacherDeck = id; teacherSlide = 0; showSlide(id, 0); send({ t: 'goto', deck: id, slide: 0 });
    } else { follow = false; showSlide(id, 0); }
  };

  /* ---------- stroke storage ---------- */
  function listFor(d, s, create) {
    var k = skey(d, s);
    if (!strokes[k] && create) strokes[k] = [];
    return strokes[k];
  }
  function findStroke(d, s, id) {
    var l = strokes[skey(d, s)]; if (!l) return null;
    for (var i = l.length - 1; i >= 0; i--) if (l[i].id === id) return l[i];
    return null;
  }
  function isCurrent(d, s) { return d === curDeck && s === curSlide; }

  /* ---------- drawing (local) ---------- */
  var drawing = null;
  function pos(e) {
    var r = cv.getBoundingClientRect();
    return [Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)), Math.min(1, Math.max(0, (e.clientY - r.top) / r.height))];
  }
  function constrain(t, p0, p1, shift) {
    if (!shift) return p1;
    var w = cv.width, h = cv.height;
    var dx = (p1[0] - p0[0]) * w, dy = (p1[1] - p0[1]) * h;
    var sx = dx < 0 ? -1 : 1, sy = dy < 0 ? -1 : 1;
    if (t === 'line' || t === 'arrow') {
      var len = Math.hypot(dx, dy), q = Math.PI / 4;
      var a = Math.round(Math.atan2(dy, dx) / q) * q;
      dx = len * Math.cos(a); dy = len * Math.sin(a);
    } else if (t === 'rect' || t === 'ellipse' || t === 'rtriangle') {
      var m = Math.max(Math.abs(dx), Math.abs(dy)); dx = sx * m; dy = sy * m;
    } else if (t === 'triangle') {
      var side = Math.max(Math.abs(dx), Math.abs(dy) * 2 / Math.sqrt(3));
      dx = sx * side; dy = sy * side * Math.sqrt(3) / 2;
    }
    return [Math.min(1.5, Math.max(-0.5, p0[0] + dx / w)), Math.min(1.5, Math.max(-0.5, p0[1] + dy / h))];
  }

  cv.addEventListener('pointerdown', function (e) {
    if (drawing || !curDeck) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    e.preventDefault();
    if (mode === 'land') setPanel(false);
    closePops();
    try { cv.setPointerCapture(e.pointerId); } catch (x) { /* ignore */ }
    var p = pos(e), shape = !!SHAPES[tool];
    var s = {
      id: rid(), author: role, tool: tool, color: color,
      width: tool === 'eraser' ? WIDTHS[wIdx] * 4 : WIDTHS[wIdx],
      points: shape ? [p, p.slice()] : [p]
    };
    drawing = { s: s, deck: curDeck, slide: curSlide, pid: e.pointerId, sent: s.points.length, timer: null, shape: shape, shift: e.shiftKey };
    listFor(curDeck, curSlide, true).push(s);
    send({ t: 'begin', deck: curDeck, slide: curSlide, stroke: { id: s.id, tool: s.tool, color: s.color, width: s.width, points: s.points.map(function (q) { return q.slice(); }) } });
    if (shape) redrawLayer(role); else drawPenTail(layers[role].ctx, s, 0, cv.width, cv.height);
    composite();
  });
  cv.addEventListener('pointermove', function (e) {
    if (!drawing || e.pointerId !== drawing.pid) return;
    var d = drawing, s = d.s;
    d.shift = e.shiftKey; d.last = [e.clientX, e.clientY];
    if (d.shape) {
      updateShape(pos(e));
    } else {
      var evs = e.getCoalescedEvents ? e.getCoalescedEvents() : null;
      if (!evs || !evs.length) evs = [e];
      var from = s.points.length;
      for (var i = 0; i < evs.length; i++) s.points.push(pos(evs[i]));
      drawPenTail(layers[role].ctx, s, from, cv.width, cv.height);
      composite();
      schedule();
    }
  });
  function updateShape(p) {
    var d = drawing; if (!d) return;
    d.lastP = p;
    var s = d.s;
    s.points = [s.points[0], constrain(s.tool, s.points[0], p, d.shift)];
    redrawLayer(role); composite(); schedule();
  }
  function schedule() {
    if (drawing.timer) return;
    var d = drawing;
    d.timer = setTimeout(function () { d.timer = null; flush(d); }, 30);
  }
  function flush(d) {
    if (d.shape) {
      send({ t: 'replace', deck: d.deck, slide: d.slide, id: d.s.id, points: d.s.points });
    } else if (d.s.points.length > d.sent) {
      send({ t: 'append', deck: d.deck, slide: d.slide, id: d.s.id, points: d.s.points.slice(d.sent) });
      d.sent = d.s.points.length;
    }
  }
  function finishDrawing() {
    var d = drawing; if (!d) return;
    drawing = null;
    if (d.timer) clearTimeout(d.timer);
    flush(d);
    send({ t: 'end', deck: d.deck, slide: d.slide, id: d.s.id });
  }
  function up(e) { if (drawing && e.pointerId === drawing.pid) finishDrawing(); }
  cv.addEventListener('pointerup', up);
  cv.addEventListener('pointercancel', up);
  cv.addEventListener('contextmenu', function (e) { e.preventDefault(); });
  function shiftChanged(e) {
    if (!drawing || !drawing.shape || e.key !== 'Shift' || !drawing.lastP) return;
    drawing.shift = e.type === 'keydown'; updateShape(drawing.lastP);
  }
  // keep last normalized position for shift toggling
  cv.addEventListener('pointermove', function (e) { if (drawing && drawing.shape) drawing.lastP = pos(e); });
  window.addEventListener('keydown', shiftChanged);
  window.addEventListener('keyup', shiftChanged);

  /* ---------- toolbar ---------- */
  function setTool(t) {
    tool = t;
    Array.prototype.forEach.call(document.querySelectorAll('[data-tool]'), function (b) { b.classList.toggle('active', b.dataset.tool === t); });
  }
  Array.prototype.forEach.call(document.querySelectorAll('[data-tool]'), function (b) { b.onclick = function () { setTool(b.dataset.tool); }; });
  var colorInp = document.createElement('input'); colorInp.type = 'color'; colorInp.value = color; colorInp.title = 'Свій колір';
  function setColor(c) {
    color = c; colorInp.value = c; $('curSw').style.background = c;
    Array.prototype.forEach.call(document.querySelectorAll('.sw'), function (b) { b.classList.toggle('active', b.dataset.c === c); });
    if (tool === 'eraser') setTool('pen');
  }
  COLORS.forEach(function (c) {
    var b = document.createElement('button'); b.className = 'sw'; b.dataset.c = c; b.style.background = c; b.title = c;
    b.onclick = function () { setColor(c); };
    $('colors').appendChild(b);
  });
  colorInp.oninput = function () { setColor(colorInp.value); };
  $('colors').appendChild(colorInp);
  setColor(color);
  Array.prototype.forEach.call(document.querySelectorAll('[data-w]'), function (b) {
    b.onclick = function () {
      wIdx = +b.dataset.w;
      Array.prototype.forEach.call(document.querySelectorAll('[data-w]'), function (x) { x.classList.toggle('active', x === b); });
    };
  });
  function undo() { if (curDeck) send({ t: 'undo', deck: curDeck, slide: curSlide }); }
  $('undoBtn').onclick = undo;
  $('clearBtn').onclick = function () { if (curDeck) send({ t: 'clear', deck: curDeck, slide: curSlide }); };

  document.addEventListener('keydown', function (e) {
    var tg = e.target && e.target.tagName;
    if (tg === 'INPUT' || tg === 'SELECT' || tg === 'TEXTAREA') return;
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 'z') { e.preventDefault(); undo(); return; }
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown' || e.key === 'PageDown') { e.preventDefault(); step(1); }
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp' || e.key === 'PageUp') { e.preventDefault(); step(-1); }
    else if (TOOLKEYS[e.key.toLowerCase()]) setTool(TOOLKEYS[e.key.toLowerCase()]);
  });

  /* ---------- network ---------- */
  function send(m) { if (ws && ws.readyState === 1) ws.send(JSON.stringify(m)); }
  function connect() {
    if (expired) return;
    var proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    ws = new WebSocket(proto + '//' + location.host + '/ws?s=' + encodeURIComponent(sid) + '&k=' + encodeURIComponent(teacherKey));
    ws.onopen = function () { backoff = 1000; connected = true; document.body.classList.remove('offline'); $('connBadge').classList.add('hidden'); };
    ws.onmessage = function (ev) { var m; try { m = JSON.parse(ev.data); } catch (x) { return; } handle(m); };
    ws.onclose = function () {
      connected = false; document.body.classList.add('offline');
      if (drawing) drawing = null;
      if (expired) return;
      $('connBadge').classList.remove('hidden');
      setTimeout(connect, backoff);
      backoff = Math.min(5000, backoff + 1000);
    };
    ws.onerror = function () { try { ws.close(); } catch (x) { /* ignore */ } };
  }
  function handle(m) {
    switch (m.t) {
      case 'init': {
        role = m.role; document.body.dataset.role = role;
        decks = m.session.decks || [];
        strokes = m.strokes || {};
        teacherDeck = m.session.currentDeck; teacherSlide = m.session.currentSlide || 0;
        if (role === 'teacher' || follow || !getDeck(curDeck)) {
          if (role === 'student') follow = follow || !getDeck(curDeck);
          showSlide(teacherDeck, teacherSlide);
        } else { updateNavUI(); redrawAll(); }
        applyPresence();        break;
      }
      case 'presence': presence = { teacher: m.teacher, student: m.student }; applyPresence(); break;
      case 'nav':
        teacherDeck = m.deck; teacherSlide = m.slide;
        if (role === 'teacher' || follow) { if (m.deck !== curDeck || m.slide !== curSlide) showSlide(m.deck, m.slide); }
        updateNavUI();
        break;
      case 'deck':
        decks = m.decks || decks; teacherDeck = m.currentDeck; teacherSlide = m.currentSlide || 0;
        follow = true; $('deckSel').innerHTML = '';
        showSlide(teacherDeck, teacherSlide);
        break;
      case 'begin': {
        var l = listFor(m.deck, m.slide, true);
        if (findStroke(m.deck, m.slide, m.stroke.id)) break;
        var s = m.stroke; l.push(s);
        if (isCurrent(m.deck, m.slide)) {
          if (SHAPES[s.tool]) redrawLayer(s.author); else drawPenTail(layers[s.author].ctx, s, 0, cv.width, cv.height);
          composite();
        }
        break;
      }
      case 'append': {
        var st = findStroke(m.deck, m.slide, m.id); if (!st) break;
        var from = st.points.length;
        for (var i = 0; i < m.points.length; i++) st.points.push(m.points[i]);
        if (isCurrent(m.deck, m.slide)) { drawPenTail(layers[st.author].ctx, st, from, cv.width, cv.height); composite(); }
        break;
      }
      case 'replace': {
        var sr = findStroke(m.deck, m.slide, m.id); if (!sr) break;
        sr.points = m.points;
        if (isCurrent(m.deck, m.slide)) { redrawLayer(sr.author); composite(); }
        break;
      }
      case 'remove': {
        var k = skey(m.deck, m.slide), lst = strokes[k]; if (!lst) break;
        var au = null;
        strokes[k] = lst.filter(function (x) { if (x.id === m.id) { au = x.author; return false; } return true; });
        if (drawing && drawing.s.id === m.id) drawing = null;
        if (au && isCurrent(m.deck, m.slide)) { redrawLayer(au); composite(); }
        break;
      }
      case 'clear': {
        var k2 = skey(m.deck, m.slide);
        if (strokes[k2]) strokes[k2] = strokes[k2].filter(function (x) { return x.author !== m.author; });
        if (drawing && drawing.s.author === m.author && drawing.deck === m.deck && drawing.slide === m.slide) drawing = null;
        if (isCurrent(m.deck, m.slide)) { redrawLayer(m.author); composite(); }
        break;
      }
      case 'expired':
        expired = true; $('expired').classList.remove('hidden'); try { ws.close(); } catch (x) { /* ignore */ }
        break;
    }
  }
  function applyPresence() {
    var on = role === 'teacher' ? presence.student > 0 : presence.teacher > 0;
    $('pdot').classList.toggle('on', on);
    $('ptext').textContent = role === 'teacher' ? (on ? 'Учень онлайн' : 'Учень не підключений') : (on ? 'Вчитель онлайн' : 'Вчитель не підключений');
  }

  /* ---------- teacher: link + upload ---------- */
  function setupLinkBox() {
    var inp = $('linkInp');
    function fill(origin, hint) {
      inp.value = origin + '/s/' + sid;
      $('linkHint').classList.toggle('hidden', !hint);
    }
    fill(location.origin, false);
    fetch('/api/public-url').then(function (r) { return r.json(); }).then(function (j) {
      if (j && j.url) fill(String(j.url).replace(/\/$/, ''), false); else fill(location.origin, true);
    }).catch(function () { fill(location.origin, true); });
    $('copyBtn').onclick = function () {
      function ok() { toast(mode === 'desk' ? 'Посилання скопійовано' : 'Скопійовано'); }
      if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(inp.value).then(ok, fallback); else fallback();
      function fallback() { inp.select(); try { document.execCommand('copy'); ok(); } catch (x) { /* ignore */ } }
    };
    $('linkMini').onclick = $('menuLink').onclick = function () { closePops(); $('copyBtn').onclick(); };
    $('uploadBtn').onclick = function () { closePops(); $('deckFile').click(); };
    $('deckFile').onchange = function () {
      var f = this.files[0]; this.value = '';
      if (!f) return;
      var b = $('uploadBtn'), old = b.textContent;
      b.disabled = true; b.innerHTML = '<span class="spin"></span>Конвертація…';
      fetch('/api/sessions/' + encodeURIComponent(sid) + '/decks?key=' + encodeURIComponent(teacherKey), {
        method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'X-Filename': encodeURIComponent(f.name) }, body: f
      }).then(function (r) { return r.json().catch(function () { return {}; }).then(function (j) { if (!r.ok) throw new Error(j.error || 'Помилка завантаження'); }); })
        .catch(function (e) { toast(e.message || 'Помилка завантаження'); })
        .then(function () { b.disabled = false; b.textContent = old; });
    };
  }
  if (teacherKey) setupLinkBox(); else $('linkbox').classList.add('hidden');
  document.body.dataset.role = role;

  /* ---------- PDF export ---------- */
  function loadImg(url) {
    return new Promise(function (res, rej) {
      var im = new Image(); im.onload = function () { res(im); }; im.onerror = function () { rej(new Error('img')); }; im.src = url;
    });
  }
  function dataUrlToBytes(u) {
    var b = atob(u.slice(u.indexOf(',') + 1)), a = new Uint8Array(b.length);
    for (var i = 0; i < b.length; i++) a[i] = b.charCodeAt(i);
    return a;
  }
  function exportPdf() {
    var btn = $('pdfBtn'), old = btn.textContent;
    var jobs = [];
    decks.forEach(function (d) { for (var i = 0; i < d.slideCount; i++) jobs.push({ d: d, i: i }); });
    if (!jobs.length) return;
    btn.disabled = true;
    var pages = [], n = 0;
    function next() {
      if (n >= jobs.length) return Promise.resolve();
      var j = jobs[n];
      btn.textContent = 'Експорт… ' + (n + 1) + '/' + jobs.length;
      return loadImg('/slides/' + sid + '/' + j.d.id + '/' + j.i + '.png').then(function (im) {
        var W = 1600, H = Math.round(W * (im.naturalHeight || j.d.height) / (im.naturalWidth || j.d.width));
        var c = document.createElement('canvas'); c.width = W; c.height = H;
        var ctx = c.getContext('2d');
        ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, W, H);
        ctx.drawImage(im, 0, 0, W, H);
        var list = strokes[skey(j.d.id, j.i)] || [];
        ['teacher', 'student'].forEach(function (a) {
          var lc = document.createElement('canvas'); lc.width = W; lc.height = H;
          renderLayer(lc.getContext('2d'), list, a, W, H);
          ctx.drawImage(lc, 0, 0);
        });
        pages.push({ jpegBytes: dataUrlToBytes(c.toDataURL('image/jpeg', 0.85)), width: W, height: H, pageW: 842, pageH: 842 * H / W });
        n++;
        return new Promise(function (r) { setTimeout(r, 0); }).then(next);
      });
    }
    next().then(function () {
      var blob = window.makePdf(pages);
      var a = document.createElement('a'), url = URL.createObjectURL(blob);
      var dt = new Date(), p2 = function (x) { return (x < 10 ? '0' : '') + x; };
      a.href = url; a.download = 'notes-' + dt.getFullYear() + '-' + p2(dt.getMonth() + 1) + '-' + p2(dt.getDate()) + '.pdf';
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(function () { URL.revokeObjectURL(url); }, 10000);
    }).catch(function () { toast('Не вдалося створити PDF'); })
      .then(function () { btn.disabled = false; btn.textContent = old; });
  }
  $('pdfBtn').onclick = exportPdf;

  /* ---------- mobile: modes, popovers, floating panel ---------- */
  var mqLand = window.matchMedia('(orientation: landscape) and (max-height: 500px)');
  var mqPort = window.matchMedia('(orientation: portrait) and (max-width: 600px)');
  var moved = [];
  function moveInto(el, target) {
    if (!el || el.parentNode === target) return;
    var ph = document.createComment('ph'); el.parentNode.insertBefore(ph, el);
    moved.push({ el: el, ph: ph }); target.appendChild(el);
  }
  function restoreAll() {
    while (moved.length) { var m = moved.pop(); m.ph.parentNode.insertBefore(m.el, m.ph); m.ph.remove(); }
  }
  function closePops() { $('colorPop').classList.add('hidden'); $('menuPop').classList.add('hidden'); }
  function setPanel(on) {
    document.body.classList.toggle('panel-open', on);
    $('panelBtn').innerHTML = on ? '&#10005;' : '&#9998;';
    if (!on) closePops();
  }
  function togglePop(pop, anchor) {
    var was = !pop.classList.contains('hidden');
    closePops();
    if (was) return;
    pop.classList.remove('hidden');
    var r = anchor.getBoundingClientRect(), pr = pop.getBoundingClientRect();
    var left = Math.max(8, Math.min(window.innerWidth - pr.width - 8, r.left));
    var top = r.bottom + 6;
    if (top + pr.height > window.innerHeight - 8) top = Math.max(8, r.top - pr.height - 6);
    pop.style.left = left + 'px'; pop.style.top = top + 'px';
  }
  function applyMode() {
    var nm = mqLand.matches ? 'land' : (mqPort.matches ? 'port' : 'desk');
    if (nm === mode && document.body.dataset.mode) return;
    mode = nm; document.body.dataset.mode = nm;
    closePops();
    restoreAll();
    if (nm !== 'desk') {
      moveInto($('colors'), $('colorPop')); moveInto($('widths'), $('colorPop'));
      var mp = $('menuPop');
      ['clearBtn', 'pdfBtn', 'uploadBtn'].forEach(function (id) { moveInto($(id), mp); });
      moveInto(document.querySelector('.status'), mp);
    }
    setPanel(false);
    updateNavUI(); layout();
  }
  $('colorBtn').onclick = function () { togglePop($('colorPop'), $('colorBtn')); };
  $('menuBtn').onclick = function () { togglePop($('menuPop'), $('menuBtn')); };
  $('panelBtn').onclick = function () { setPanel(!document.body.classList.contains('panel-open')); };
  ['clearBtn', 'pdfBtn'].forEach(function (id) { $(id).addEventListener('click', closePops); });
  document.addEventListener('pointerdown', function (e) {
    if (e.target.closest && !e.target.closest('.pop, #colorBtn, #menuBtn')) closePops();
  }, true);
  document.addEventListener('touchmove', function (e) { if (e.target === cv) e.preventDefault(); }, { passive: false });
  var de = document.documentElement;
  var fsReq = de.requestFullscreen || de.webkitRequestFullscreen;
  function fsEl() { return document.fullscreenElement || document.webkitFullscreenElement; }
  if (fsReq) {
    $('fsBtn').classList.remove('hidden');
    $('fsBtn').onclick = function () {
      if (fsEl()) { (document.exitFullscreen || document.webkitExitFullscreen).call(document); return; }
      var p = fsReq.call(de);
      Promise.resolve(p).then(function () {
        try { var l = screen.orientation && screen.orientation.lock('landscape'); if (l && l.catch) l.catch(function () {}); } catch (x) { /* ignore */ }
      }).catch(function () { /* ignore */ });
    };
  }
  if (mqLand.addEventListener) { mqLand.addEventListener('change', applyMode); mqPort.addEventListener('change', applyMode); }
  else { mqLand.addListener(applyMode); mqPort.addListener(applyMode); }
  applyMode();

  updateNavUI();
  connect();
})();
