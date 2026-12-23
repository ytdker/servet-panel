/* ghdb.js: the panel's data layer on GitHub instead of Claude.
 * Implements the interface index.html already uses: window.claude.use('db') → doc(path) / collection(name) with
 * get / set / update / delete / onSnapshot (+ orderBy / limit / where), and window.claude.use('mcp').callTool(…) for
 * fire_trigger (→ workflow_dispatch) and list_triggers (→ workflow runs). The page itself is unchanged.
 * Storage: the private data repo, file data/<collection>/<doc>.json. Version = git blob sha (the same value runner/store.js uses).
 * Reads: one recursive tree call per poll (conditional, ETag) + blob fetches for changed files only, cached by sha.
 * Writes: contents API PUT/DELETE with the known sha, serialized through one queue; a stale sha (409/422) is re-read and retried once.
 * Config (first-run screen): localStorage 'servet.gh' = {repo:'owner/name', token, branch}. API base: window.__GH_API (build.js).
 */
(function () {
  'use strict';
  var API = (window.__GH_API || 'https://api.github.com').replace(/\/$/, '');
  var CFG_KEY = 'servet.gh', CACHE_KEY = 'servet.cache.v1', DIR = 'data/';
  var ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
  var POLL_MS = window.__GH_POLL_MS || 60e3, FAST_MS = window.__GH_FAST_MS || 10e3, FAST_FOR = 6 * 60e3, GET_MS = window.__GH_GET_MS || 20e3, PUT_MS = window.__GH_PUT_MS || 12e3;   // overrides: tests only
  // trigger ids the page knows (old Claude scheduled tasks) → workflow files of the data repo
  var TRIG = {
    'trig_01YMmufzqfp8CMw81nXANimy': { wf: 'aksam.yml', name: 'Akşam: Sapan + Servet', cron: 'CRON_TZ=Europe/Istanbul 15 19 * * *', at: [16, 15, null] },
    'trig_01N6BEtAYLzuXZ3JoMZDQ26e': { wf: 'gece.yml', name: 'Gece dönüş kontrolü', cron: 'CRON_TZ=Europe/Istanbul 20 3 * * *', at: [0, 20, null] },
    'trig_015iHE3zbB854bijEoieuGMG': { wf: 'yenile.yml', name: 'Fiyat güncelle (↻)', cron: null, at: null },
    'trig_01GDu2tPNunUG5WSJ9SdzsCs': { wf: 'yedek.yml', name: 'Haftalık yedek (GitHub)', cron: 'CRON_TZ=Europe/Istanbul 13 22 * * 5', at: [19, 13, 5] }
  };

  function lsGet(k) { try { return JSON.parse(localStorage.getItem(k) || 'null'); } catch (e) { return null; } }
  function lsSet(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); return true; } catch (e) { return false; } }
  function err(code, msg) { var e = new Error(msg || code); e.code = code; return e; }

  var cfg = lsGet(CFG_KEY);
  // ------------------------------------------------------------------ HTTP
  var rate = { until: 0 };
  function gh(method, url, body, extra) {
    if (Date.now() < rate.until) return Promise.reject(err('istek sınırı', 'GitHub istek sınırı; birazdan tekrar dene'));
    var h = { 'Accept': 'application/vnd.github+json', 'Authorization': 'Bearer ' + cfg.token, 'X-GitHub-Api-Version': '2022-11-28' };
    if (body) h['Content-Type'] = 'application/json';
    for (var k in (extra || {})) h[k] = extra[k];
    // a request that hangs on a weak signal is cut off, so a poll or a save always ends with an answer
    var ac = window.AbortController ? new AbortController() : null, tm = ac && setTimeout(function () { ac.abort(); }, method === 'GET' ? GET_MS : PUT_MS);
    return fetch(API + url, { method: method, headers: h, body: body ? JSON.stringify(body) : undefined, cache: 'no-store', signal: ac ? ac.signal : undefined }).then(function (r) { return r.text().then(function (t) {
      clearTimeout(tm); return new Response(r.status === 204 || r.status === 304 ? null : t, { status: r.status, headers: r.headers }); }); }, function (e) { clearTimeout(tm); throw e; }).then(function (r) {
      if (r.status === 401) { authFail(); throw err('yetki', 'Anahtar geçersiz ya da süresi dolmuş'); }
      if ((r.status === 403 || r.status === 429) && r.headers.get('x-ratelimit-remaining') === '0') { rate.until = (+r.headers.get('x-ratelimit-reset') || 0) * 1000 || Date.now() + 60e3; throw err('istek sınırı'); }
      return r;
    });
  }
  function json(r) { if (!r.ok) throw err('HTTP ' + r.status); return r.status === 204 ? null : r.json(); }
  var repoPath = function () { return '/repos/' + cfg.repo.split('/').map(encodeURIComponent).join('/'); };
  function b64enc(s) { var b = new TextEncoder().encode(s), x = ''; for (var i = 0; i < b.length; i += 0x8000) x += String.fromCharCode.apply(null, b.subarray(i, i + 0x8000)); return btoa(x); }
  function b64dec(s) { var x = atob(String(s).replace(/\s/g, '')), b = new Uint8Array(x.length); for (var i = 0; i < x.length; i++) b[i] = x.charCodeAt(i); return new TextDecoder().decode(b); }
  function ser(d) { return JSON.stringify(d, null, 2) + '\n'; }

  // ------------------------------------------------------------------ state: path 'c/id' → sha (tree) and sha → data (blobs)
  var cache = lsGet(CACHE_KEY) || { tree: {}, blobs: {} };
  var tree = cache.tree || {}, blobs = cache.blobs || {}, etag = null, lastTree = 0, fastUntil = 0;
  var listeners = [];   // {kind:'doc'|'col', key, q, cb, eb, sig}
  function splitPath(p) {
    var s = String(p).split('/'); if (s.length < 2 || !s.every(function (x) { return ID_RE.test(x); })) throw err('geçersiz yol', 'Geçersiz doküman yolu: ' + p);
    return { c: s.slice(0, -1).join('/'), id: s[s.length - 1] };
  }
  function filePath(c, id) { return DIR + c + '/' + id + '.json'; }
  function readTree(force) {
    var extra = {}; if (etag && !force) extra['If-None-Match'] = etag;
    return gh('GET', repoPath() + '/git/trees/' + encodeURIComponent(cfg.branch || 'main') + '?recursive=1', null, extra).then(function (r) {
      lastTree = Date.now(); if (r.status === 304) return false;
      return json(r).then(function (j) {
        etag = r.headers.get('etag'); var t = {};
        (j.tree || []).forEach(function (e) { if (e.type === 'blob' && e.path.indexOf(DIR) === 0 && /\.json$/.test(e.path)) t[e.path.slice(DIR.length, -5)] = e.sha; });
        tree = t; return true;
      });
    });
  }
  var inflight = {};
  function blob(sha) {
    if (blobs[sha] !== undefined) return Promise.resolve(blobs[sha]);
    if (inflight[sha]) return inflight[sha];
    return (inflight[sha] = gh('GET', repoPath() + '/git/blobs/' + sha).then(json).then(function (j) {
      delete inflight[sha]; var d = JSON.parse(b64dec(j.content)); blobs[sha] = d; return d;
    }, function (e) { delete inflight[sha]; throw e; }));
  }
  function wanted() {   // paths the page listens to
    var out = [];
    listeners.forEach(function (l) {
      if (l.kind === 'doc') { if (tree[l.key]) out.push(l.key); }
      else Object.keys(tree).forEach(function (p) { if (p.lastIndexOf('/') === l.key.length && p.indexOf(l.key + '/') === 0) out.push(p); });
    });
    return out;
  }
  function fetchAll(paths) {   // 6 at a time
    var q = paths.filter(function (p) { return blobs[tree[p]] === undefined; }).map(function (p) { return tree[p]; }), i = 0;
    function next() { if (i >= q.length) return Promise.resolve(); var s = q[i++]; return blob(s).catch(function () { }).then(next); }
    return Promise.all([next(), next(), next(), next(), next(), next()]);
  }
  function persist() {   // offline cache: tree + the blobs in use (prunes unused ones)
    var keep = {}; wanted().forEach(function (p) { var s = tree[p]; if (blobs[s] !== undefined) keep[s] = blobs[s]; });
    if (!lsSet(CACHE_KEY, { tree: tree, blobs: keep })) { try { localStorage.removeItem(CACHE_KEY); } catch (e) { } }
  }
  // ------------------------------------------------------------------ snapshots
  function docSnap(key) {
    var s = tree[key], d = s ? blobs[s] : undefined, i = key.lastIndexOf('/');
    var dd = d === undefined ? null : d;
    return { id: key.slice(i + 1), exists: !!s && d !== undefined && d !== null, ref: docRef(key), data: function () { return dd == null ? undefined : JSON.parse(JSON.stringify(dd)); }, get: function (f) { return dd ? dd[f] : undefined; } };
  }
  function colSnap(c, q) {
    var docs = Object.keys(tree).filter(function (p) { return p.lastIndexOf('/') === c.length && p.indexOf(c + '/') === 0 && blobs[tree[p]] !== undefined; }).sort().map(docSnap);
    (q.where || []).forEach(function (w) { docs = docs.filter(function (d) { var v = (d.data() || {})[w[0]]; return w[1] === '==' ? v === w[2] : w[1] === '!=' ? v !== w[2] : w[1] === '>' ? v > w[2] : w[1] === '>=' ? v >= w[2] : w[1] === '<' ? v < w[2] : w[1] === '<=' ? v <= w[2] : true; }); });
    if (q.order) { var f = q.order[0], dir = q.order[1] === 'desc' ? -1 : 1; docs.sort(function (a, b) { var x = (a.data() || {})[f], y = (b.data() || {})[f]; return x === y ? 0 : (x == null ? -1 : y == null ? 1 : x < y ? -1 : 1) * dir; }); }
    if (q.lim != null) docs = docs.slice(0, q.lim);
    return { docs: docs, size: docs.length, empty: !docs.length, forEach: function (fn) { docs.forEach(fn); } };
  }
  function sigOf(l) {
    if (l.kind === 'doc') return String(tree[l.key] || '-') + (blobs[tree[l.key]] !== undefined ? '' : '?');
    return Object.keys(tree).filter(function (p) { return p.indexOf(l.key + '/') === 0 && p.lastIndexOf('/') === l.key.length; }).sort().map(function (p) { return p + ':' + tree[p] + (blobs[tree[p]] !== undefined ? '' : '?'); }).join(',');
  }
  function emit(force) {
    listeners.slice().forEach(function (l) {
      var s = sigOf(l); if (!force && s === l.sig) return; if (s.indexOf('?') >= 0 && !force) return; l.sig = s;
      try { l.cb(l.kind === 'doc' ? docSnap(l.key) : colSnap(l.key, l.q)); } catch (e) { console.warn('ghdb listener', e); }
    });
  }
  var polling = null, timer = null, online = navigator.onLine !== false;
  function poll(force) {
    if (polling) return polling;
    polling = readTree(force).then(function () { return fetchAll(wanted()); }).then(function () { online = true; emit(); persist(); banner(''); haber(true); },
      function (e) { online = false; if (e && e.code !== 'yetki') banner((navigator.onLine === false ? 'Çevrimdışı' : e instanceof TypeError ? 'Bağlantı yok' : 'Veri alınamadı (' + (e.code || e.message) + ')') + (Object.keys(tree).length ? ' · son kayıtlı veri' : '')); haber(false); listeners.forEach(function (l) { if (l.eb && !l.sig) try { l.eb(e); } catch (x) { } }); })
      .then(function () { polling = null; schedule(); });
    return polling;
  }
  function schedule() { clearTimeout(timer); if (document.hidden) return; timer = setTimeout(function () { poll(false); }, Date.now() < fastUntil ? FAST_MS : POLL_MS); }
  document.addEventListener('visibilitychange', function () { if (!document.hidden && cfg) poll(false); });
  window.addEventListener('online', function () { if (cfg) poll(false); });
  var kick = null;
  function listen(l) { listeners.push(l); if (sigOf(l).indexOf('?') < 0 && Object.keys(tree).length) setTimeout(function () { if (listeners.indexOf(l) >= 0 && l.sig === undefined) { l.sig = sigOf(l); l.cb(l.kind === 'doc' ? docSnap(l.key) : colSnap(l.key, l.q)); } }, 0);
    clearTimeout(kick); kick = setTimeout(function () { poll(false); }, 30);   // one poll for all subscriptions made in the same tick
    return function () { var i = listeners.indexOf(l); if (i >= 0) listeners.splice(i, 1); }; }
  // ------------------------------------------------------------------ writes (one at a time: the contents API commits each)
  var wq = Promise.resolve();
  function enqueue(fn) { var p = wq.then(fn, fn); wq = p.catch(function () { }); return p; }
  function freshSha(key) { return readTree(true).then(function () { return tree[key] || null; }); }
  // git's own name for a file's content: tells after a lost answer whether the write arrived
  function gitSha(txt) {
    var b = new TextEncoder().encode(txt), h = new TextEncoder().encode('blob ' + b.length + '\0'), x = new Uint8Array(h.length + b.length); x.set(h); x.set(b, h.length);
    return crypto.subtle.digest('SHA-1', x).then(function (d) { return Array.prototype.map.call(new Uint8Array(d), function (n) { return ('0' + n.toString(16)).slice(-2); }).join(''); });
  }
  var koptu = function (e) { return e instanceof TypeError || (e && e.name === 'AbortError'); };
  // the answer to a write was lost: read the branch and see. Applied → done; not applied → a plain failure; still no connection → belirsiz.
  function sonuc(key, data, e) {
    var bil = function () { var x = err('bağlantı koptu', 'Bağlantı koptu'); x.belirsiz = true; return x; };
    return new Promise(function (r) { setTimeout(r, 1500); }).then(function () { return Promise.all([freshSha(key), data === undefined ? null : gitSha(ser(data))]); }).then(function (x) {
      if (x[0] === x[1]) { if (data !== undefined) blobs[x[1]] = JSON.parse(ser(data)); etag = null; emit(); persist(); return null; }
      if (e.name === 'AbortError') throw bil();   // a cut-off request may still arrive
      throw err('bağlantı koptu', 'Bağlantı koptu');
    }, function () { throw bil(); });
  }
  function putDoc(key, makeData, tries) {
    var p = splitPath(key), url = repoPath() + '/contents/' + filePath(p.c, p.id).split('/').map(encodeURIComponent).join('/');
    var sha = tree[key] || null;
    var cur = sha ? (blobs[sha] !== undefined ? Promise.resolve(blobs[sha]) : blob(sha)) : Promise.resolve(null);
    return cur.then(function (old) {
      var data = makeData(old), body = { message: 'panel: ' + (data === undefined ? 'delete ' : 'set ') + key, branch: cfg.branch || 'main' };
      if (sha) body.sha = sha;
      if (data !== undefined) body.content = b64enc(ser(data));
      if (data === undefined && !sha) return null;   // deleting a doc that does not exist
      return gh(data === undefined ? 'DELETE' : 'PUT', url, body).then(function (r) {
        if ((r.status === 409 || r.status === 422 || (r.status === 404 && data === undefined)) && tries > 0) return freshSha(key).then(function () { return putDoc(key, makeData, tries - 1); });
        if (r.status === 404 && data === undefined) return null;
        // a read-only key (Contents: Read) gets 403 on writes; the repo check at setup cannot see a fine-grained token's own permissions
        if (r.status === 403) throw err('yazma izni yok', 'Anahtarın yazma izni yok. GitHub’da anahtara Contents: Read and write ver.');
        return json(r).then(function (j) {
          if (data === undefined) delete tree[key]; else { tree[key] = j.content.sha; blobs[j.content.sha] = JSON.parse(ser(data)); }
          etag = null; emit(); persist(); return null;
        });
      }, function (e) { if (koptu(e)) return sonuc(key, data, e); throw e; });
    });
  }
  function merge(old, f) { var o = JSON.parse(JSON.stringify(old || {})); Object.keys(f || {}).forEach(function (k) { if (k.indexOf('.') < 0) { o[k] = f[k]; return; } var ks = k.split('.'), x = o; ks.slice(0, -1).forEach(function (s) { if (!x[s] || typeof x[s] !== 'object') x[s] = {}; x = x[s]; }); x[ks[ks.length - 1]] = f[k]; }); return o; }
  function docRef(key) {
    splitPath(key); var i = key.lastIndexOf('/');
    return {
      id: key.slice(i + 1), path: key,
      get: function () { var go = Date.now() - lastTree > 5e3 ? readTree(false).catch(function () { }) : Promise.resolve(); return go.then(function () { return tree[key] ? blob(tree[key]) : null; }).then(function () { return docSnap(key); }); },
      set: function (d) { return enqueue(function () { return putDoc(key, function () { return d; }, 1); }); },
      update: function (f) { return enqueue(function () { return putDoc(key, function (old) { if (!old) throw err('bulunamadı', 'Doküman yok: ' + key); return merge(old, f); }, 1); }); },
      delete: function () { return enqueue(function () { return putDoc(key, function () { return undefined; }, 1); }); },
      onSnapshot: function (cb, eb) { return listen({ kind: 'doc', key: key, cb: cb, eb: eb }); }
    };
  }
  function query(c, q) {
    return {
      where: function (f, op, v) { return query(c, Object.assign({}, q, { where: (q.where || []).concat([[f, op, v]]) })); },
      orderBy: function (f, d) { return query(c, Object.assign({}, q, { order: [f, d || 'asc'] })); },
      limit: function (n) { return query(c, Object.assign({}, q, { lim: n })); },
      doc: function (id) { return docRef(c + '/' + id); },
      get: function () { var l = { kind: 'col', key: c }; return readTree(false).catch(function () { }).then(function () { var ps = Object.keys(tree).filter(function (p) { return p.indexOf(c + '/') === 0 && p.lastIndexOf('/') === c.length; }); return fetchAll(ps); }).then(function () { return colSnap(c, q); }); },
      onSnapshot: function (cb, eb) { return listen({ kind: 'col', key: c, q: q, cb: cb, eb: eb }); }
    };
  }
  var DB = { doc: docRef, collection: function (c) { c.split('/').forEach(function (s) { if (!ID_RE.test(s)) throw err('geçersiz yol'); }); return query(c, {}); } };

  // ------------------------------------------------------------------ MCP replacement: workflows
  function runStatus(r) {
    if (!r) return null;
    var st = r.status !== 'completed' ? 'RUNNING' : r.conclusion === 'success' || r.conclusion === 'skipped' ? 'SUCCEEDED' : r.conclusion === 'cancelled' ? 'CANCELLED' : 'FAILED';
    return { status: st, fired_at: r.run_started_at || r.created_at, finished_at: r.status === 'completed' ? r.updated_at : null, url: r.html_url };
  }
  function nextRun(at) {   // at = [utcHour, utcMinute, weekday|null]
    if (!at) return null; var n = new Date(), t = Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), n.getUTCDate(), at[0], at[1]);
    for (var k = 0; k < 8; k++) { var x = t + k * 864e5; if (x > Date.now() && (at[2] == null || new Date(x).getUTCDay() === at[2])) return new Date(x).toISOString(); }
    return null;
  }
  function listTriggers() {
    return Promise.all([gh('GET', repoPath() + '/actions/runs?per_page=40').then(json), gh('GET', repoPath() + '/actions/workflows?per_page=50').then(json).catch(function () { return { workflows: [] }; })]).then(function (x) {
      var runs = x[0].workflow_runs || [], wfs = x[1].workflows || [];
      var data = Object.keys(TRIG).map(function (id) {
        var t = TRIG[id], wf = wfs.filter(function (w) { return /[^/]+$/.exec(w.path)[0] === t.wf; })[0];
        var r = runs.filter(function (r) { return r.path ? /[^/]+$/.exec(r.path)[0] === t.wf : wf && r.workflow_id === wf.id; })[0];
        var lr = runStatus(r);
        return { id: id, name: t.name, cron_expression: t.cron, enabled: !wf || wf.state === 'active', next_run_at: t.cron ? nextRun(t.at) : null, last_run: lr, last_fired_at: lr && lr.fired_at, workflow: t.wf };
      });
      return { payload: { data: data } };
    });
  }
  function fireTrigger(a) {
    var t = TRIG[a && a.trigger_id]; if (!t) return Promise.reject(err('bilinmeyen görev'));
    var inputs = t.wf === 'yenile.yml' ? { mod: /alarm/.test(String(a.text || '')) ? 'alarm' : 'tam' } : t.wf === 'gece.yml' ? { zorla: true } : {};
    return gh('POST', repoPath() + '/actions/workflows/' + t.wf + '/dispatches', { ref: cfg.branch || 'main', inputs: inputs }).then(function (r) {
      if (r.status !== 204 && !r.ok) throw err('HTTP ' + r.status, 'Görev başlatılamadı (HTTP ' + r.status + ')');
      fastUntil = Date.now() + FAST_FOR; schedule(); return { payload: { ok: true, workflow: t.wf } };
    });
  }
  var MCP = { callTool: function (server, tool, args) { return tool === 'fire_trigger' ? fireTrigger(args) : tool === 'list_triggers' ? listTriggers() : Promise.reject(err('desteklenmiyor', tool)); }, listTools: function () { return Promise.resolve([{ name: 'fire_trigger' }, { name: 'list_triggers' }]); } };

  // ------------------------------------------------------------------ first-run screen, status strip
  var CSS = '#ghk{position:fixed;inset:0;z-index:9999;display:flex;align-items:center;justify-content:center;padding:16px;background:rgba(8,14,26,.72);font-family:Geist,system-ui,sans-serif}' +
    '#ghk .k{width:100%;max-width:400px;background:var(--surface,#fff);color:var(--ink,#0B1424);border-radius:18px;padding:22px 20px;box-shadow:0 20px 60px rgba(0,0,0,.35)}' +
    '#ghk h2{margin:0 0 4px;font:600 20px/1.2 "Bricolage Grotesque",Geist,system-ui}#ghk p{margin:0 0 14px;font-size:13px;color:var(--ink-2,#465467)}' +
    '#ghk label{display:block;font-size:12px;font-weight:600;margin:10px 0 4px}#ghk input{width:100%;box-sizing:border-box;font:500 15px Geist Mono,monospace;padding:11px 12px;border-radius:10px;border:1px solid var(--line,#E2E7EE);background:var(--surface-2,#F7F9FC);color:inherit}' +
    '#ghk .w{margin:12px 0 0;padding:10px 12px;border-radius:10px;background:var(--accent-soft,#F4ECDC);color:var(--accent,#7E5E22);font-size:12px;line-height:1.45}' +
    '#ghk button{margin-top:14px;width:100%;min-height:46px;border:0;border-radius:12px;background:var(--brand,#0E2240);color:var(--brand-ink,#E9EEF7);font:600 15px Geist,system-ui}#ghk .m{min-height:18px;margin-top:8px;font-size:12px;color:#B42318}' +
    '#ghb{position:fixed;left:50%;transform:translateX(-50%);bottom:calc(10px + env(safe-area-inset-bottom));z-index:9998;max-width:92vw;padding:7px 12px;border-radius:999px;background:rgba(14,34,64,.92);color:#E9EEF7;font:500 12px Geist,system-ui;display:none}' +
    '#ghy{position:fixed;left:50%;transform:translateX(-50%);bottom:calc(92px + env(safe-area-inset-bottom));z-index:78;min-height:44px;padding:0 20px;border:0;border-radius:999px;background:#D9B15F;color:#1C1405;font:650 14px Geist,system-ui;box-shadow:0 8px 24px rgba(0,0,0,.35)}' +
    '@media (prefers-color-scheme:dark){#ghk .k{background:#141C2B;color:#E9EEF7}#ghk input{background:#0F1624;border-color:#243149}#ghk p{color:#9AA8BF}}';
  function addCss() { if (document.getElementById('ghk-css')) return; var s = document.createElement('style'); s.id = 'ghk-css'; s.textContent = CSS; (document.head || document.documentElement).appendChild(s); }
  // tells the page how the last poll ended; bos = there is no saved data to fall back on
  function haber(ok) { try { window.dispatchEvent(new CustomEvent('ghdb', { detail: { ok: ok, bos: !Object.keys(tree).length } })); } catch (e) { } }
  function banner(t) { var b = document.getElementById('ghb'); if (!b) { if (!t || !document.body) return; addCss(); b = document.createElement('div'); b.id = 'ghb'; b.setAttribute('role', 'status'); document.body.appendChild(b); } b.textContent = t; b.style.display = t ? 'block' : 'none'; }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }
  function setup(msg) {
    var go = function () {
      addCss(); var old = document.getElementById('ghk'); if (old) old.remove();
      var c = cfg || {}, d = document.createElement('div'); d.id = 'ghk';
      d.innerHTML = '<form class="k" autocomplete="off"><h2>Servet Paneli · Bağlan</h2><p>Veriler senin özel GitHub deponda. Bir kez bağlanman yeterli.</p>' +
        '<label for="ghk-r">Depo</label><input id="ghk-r" name="r" placeholder="kullanici/servet-veri" value="' + esc(c.repo || '') + '" required>' +
        '<label for="ghk-t">Erişim anahtarı (fine-grained)</label><input id="ghk-t" name="t" type="password" placeholder="github_pat_…" required>' +
        '<div class="w" data-tip="Anahtar yalnız bu tarayıcıda (localStorage) durur. Telefonu başkası kullanıyorsa bağlantıyı sil.">⚠ Anahtar yalnız bu cihazda saklanır.<br>Sadece bu depoya izinli ve süreli anahtar kullan.<br>Telefonu kaybedersen anahtarı GitHub’dan iptal et.</div>' +
        '<button type="submit">Bağlan</button><div class="m" role="alert">' + esc(msg || '') + '</div></form>';
      document.body.appendChild(d);
      d.querySelector('form').addEventListener('submit', function (e) {
        e.preventDefault(); var f = e.target, repo = f.r.value.trim().replace(/^https:\/\/github\.com\//, '').replace(/\/$/, ''), tok = f.t.value.trim(), m = f.querySelector('.m');
        if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) { m.textContent = 'Depo “kullanici/depo” biçiminde olmalı.'; return; }
        m.textContent = 'Kontrol ediliyor…';
        fetch(API + '/repos/' + repo, { headers: { Authorization: 'Bearer ' + tok, Accept: 'application/vnd.github+json' }, cache: 'no-store' }).then(function (r) {
          if (r.status === 401) throw err('', 'Anahtar geçersiz.'); if (r.status === 404) throw err('', 'Depo bulunamadı ya da anahtarın bu depoya izni yok.');
          if (!r.ok) throw err('', 'GitHub yanıtı: HTTP ' + r.status); return r.json();
        }).then(function (j) {
          if (j.permissions && j.permissions.push === false) throw err('', 'Anahtarın yazma izni yok (Contents: Read and write).');
          cfg = { repo: repo, token: tok, branch: j.default_branch || 'main' }; lsSet(CFG_KEY, cfg); try { localStorage.removeItem(CACHE_KEY); } catch (x) { } location.reload();
        }).catch(function (x) { m.textContent = x.message || 'Bağlanılamadı.'; });
      });
    };
    if (document.body) go(); else document.addEventListener('DOMContentLoaded', go);
  }
  var authShown = false;
  function authFail() { if (authShown) return; authShown = true; setup('Anahtar geçersiz ya da süresi dolmuş. Yeni anahtar gir.'); }
  // #baglanti in the address opens the screen again (change repo/key); #cikis removes the key from this device
  if (location.hash === '#cikis') { try { localStorage.removeItem(CFG_KEY); localStorage.removeItem(CACHE_KEY); localStorage.removeItem('servet.yarim'); } catch (e) { } cfg = null; history.replaceState(null, '', location.pathname); }
  window.__ghdb = { config: function () { return cfg ? { repo: cfg.repo, branch: cfg.branch } : null; }, poll: function () { return poll(true); }, setup: setup,
    // the branch's own content of these documents, read now; rejects without a connection (never the cache)
    taze: function (keys) { return enqueue(function () { return readTree(true).then(function () { return Promise.all(keys.map(function (k) { return tree[k] ? blob(tree[k]) : null; })); }); }); } };

  window.claude = window.claude || {};
  var kalici = false;   // ask once for persistent storage, so Android does not evict the key and the offline cache
  window.claude.use = function (name) {
    if (name !== 'db' && name !== 'mcp') return Promise.resolve(null);
    if (!cfg || !cfg.token || !cfg.repo) { if (!document.getElementById('ghk')) setup(''); return new Promise(function () { }); }   // resolves after setup (reload)
    if (!kalici && navigator.storage && navigator.storage.persist) { kalici = true; navigator.storage.persist().catch(function () { }); }
    return Promise.resolve(name === 'db' ? DB : MCP);
  };
  if (location.hash === '#baglanti') setup('');
  // New version: an installed app can stay open for days, so it asks for one whenever it comes to the front. When a new one has
  // taken over, the page reloads in the background, or on a tap; never while something is typed or being saved (window.__mesgul).
  if ('serviceWorker' in navigator && (location.protocol === 'https:' || window.__GH_SW)) {
    try {
      var sw = navigator.serviceWorker, eski = !!sw.controller, yeni = false, son = Date.now();
      var gec = function () { if (yeni && !(window.__mesgul && window.__mesgul())) location.reload(); };
      sw.register('sw.js').then(function (reg) {
        document.addEventListener('visibilitychange', function () { if (document.hidden) return gec(); if (Date.now() - son > (window.__GH_SW_MS || 10 * 60e3)) { son = Date.now(); reg.update().catch(function () { }); } });
      }, function () { });
      sw.addEventListener('controllerchange', function () {
        if (!eski) { eski = true; return; }   // the very first install
        yeni = true; if (document.hidden) return gec();
        addCss(); var b = document.createElement('button'); b.id = 'ghy'; b.type = 'button'; b.textContent = 'Yeni sürüm hazır · Aç'; b.addEventListener('click', function () { if (window.__mesgul && window.__mesgul()) { b.textContent = 'Önce yazdığını kaydet'; setTimeout(function () { b.textContent = 'Yeni sürüm hazır · Aç'; }, 2500); } else location.reload(); });
        var o = document.getElementById('ghy'); if (o) o.remove(); document.body.appendChild(b);
      });
    } catch (e) { }
  }
})();
