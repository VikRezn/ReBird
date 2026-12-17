// X Back Fix
// Keeps your place in an X feed when you open a post and go back.
//
// The bug: after Back, X jumps to the right place, but then it re-adjusts the
// page for posts that changed height above you (hidden ads, late pictures),
// and it sometimes makes the same adjustment several times in a row. Each
// extra one throws the page further off.
//
// The fix: when you press on a post, this script remembers which posts are on
// screen and where. After Back it lets X make its first jump, then takes over
// for a moment: every time X wants to adjust the page, the script puts the
// post you opened exactly where it was instead. It lets go the instant you
// scroll, click or press a key, and by itself once the page has been calm.
//
// It only runs on x.com / twitter.com and sends nothing anywhere. It keeps a
// short log of the last Backs (numbers only) in this browser, for fixing bugs.
(() => {
  'use strict';
  if (window.__xBackFix) return;

  const MAX_ANCHORS = 8;         // posts remembered per feed
  const CLICK_SHIELD_MS = 2000;  // a click's snapshot is not overwritten for this long
  const MOVE_PX = 4;             // put the post back if it is off by more than this
  const DRIFT_MS = 100;          // ...once in place, only if it stays off this long (X's list wobbles)
  const CALM_MS = 1500;          // let go once nothing has changed for this long
  const MAX_MS = 6000;           // let go by now no matter what
  const NO_POST_MS = 3500;       // give up if none of the remembered posts shows up
  const WATCH_MS = 3000;         // watch-only mode: how long to watch after Back
  const REPEAT_MS = 20;          // X making the very same adjustment again this fast is the bug
  const AFTER_MS = 3000;         // keep dropping such repeats this long after we let go
  const LOG_KEY = 'xBackFix.log';
  const LOG_MAX = 40;
  const MODIFIER_KEYS = new Set(['Control', 'Shift', 'Alt', 'Meta']);

  const saved = new Map();   // feed address -> { y, anchors: [{ id, top }], clickAt, at }
  let run = null;            // the restore in progress, if any
  let dropRepeatsUntil = 0;  // after a restore: still drop X's repeated adjustments until then
  let lastCall = null;       // X's last scripted scroll: { name, value, t }
  let recordQueued = false;
  let lastUserAt = 0;

  const now = () => performance.now();
  const root = () => document.documentElement;
  const viewHeight = () => window.innerHeight || root().clientHeight || 0;
  const pageHeight = () => Math.max(root().scrollHeight, document.body ? document.body.scrollHeight : 0);
  // X's rebuilt site. The fix is only proven on the old one, so there we just watch and log.
  const newSite = () => root().hasAttribute('data-app-version');

  // ---- The log ----

  function readLog() {
    try { return JSON.parse(localStorage.getItem(LOG_KEY)) || []; } catch (_) { return []; }
  }
  function writeLog(entry) {
    try {
      const all = readLog();
      if (all.length && all[all.length - 1].at === entry.at) all.pop(); // an update of the last entry
      all.push(entry);
      localStorage.setItem(LOG_KEY, JSON.stringify(all.slice(-LOG_MAX)));
    } catch (_) {}
  }
  // Set localStorage 'xBackFix.mode' to 'watch' to only log what X does, without fixing.
  function watchOnly() {
    try { return localStorage.getItem('xBackFix.mode') === 'watch'; } catch (_) { return false; }
  }
  window.__xBackFix = { version: '1.0.0', log: readLog };

  // ---- Scrolling: ours always works; X's goes through the gate below ----

  const nativeScrollTo = window.scrollTo.bind(window);
  const setY = (y) => nativeScrollTo({ top: Math.max(0, Math.round(y)), behavior: 'instant' });
  const isPage = (el) => el === root() || el === document.body;

  // One of X's scripted scrolls. Returns true to ignore it.
  function gate(name, args) {
    const t = now();
    const r = run;
    if (!r && t >= dropRepeatsUntil) return false;
    const first = args[0];
    const value = Math.round(Number(first && typeof first === 'object' ? first.top : args[1]) || 0);
    const repeat = name === 'scrollBy' && lastCall !== null && lastCall.name === name
      && lastCall.value === value && t - lastCall.t <= REPEAT_MS;
    lastCall = { name, value, t };
    if (!r) return repeat; // we already let go: only drop X's repeats
    const note = [Math.round(t - r.start), name, value, 0]; // last number: 0 let through, 1 replaced, 2 dropped
    if (r.calls.length < 24) r.calls.push(note);
    if (!r.fixing) return false;
    const change = name === 'scrollBy' ? value : value - window.scrollY;
    if (Math.abs(change) >= 8) r.lastChange = t;
    // X's first jump after Back goes to the right place: let it through.
    if (!r.xJumped && !r.pinned) {
      r.xJumped = true;
      return false;
    }
    const off = offBy(r);
    if (off === null) { // the post is not in the page: trust X, but not its repeats
      note[3] = repeat ? 2 : 0;
      return repeat;
    }
    note[3] = 1; // we are in charge: place the remembered post ourselves instead
    place(r, off, true);
    // X may move its posts just after asking to scroll: check again once it has finished.
    queueMicrotask(() => {
      const again = run === r ? offBy(r) : null;
      if (again !== null) place(r, again, true);
    });
    return true;
  }

  function hold(owner, name, applies) {
    const native = owner[name];
    if (typeof native !== 'function') return;
    owner[name] = function (...args) {
      if (applies(this) && gate(name, args)) return undefined;
      return native.apply(this === undefined ? window : this, args);
    };
  }
  for (const name of ['scrollTo', 'scrollBy', 'scroll']) {
    hold(window, name, () => true);
    hold(Element.prototype, name, isPage);
  }
  // X sometimes writes scrollTop on the page itself instead.
  const scrollTop = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop');
  if (scrollTop && scrollTop.set) {
    Object.defineProperty(root(), 'scrollTop', {
      configurable: true,
      get() { return scrollTop.get.call(this); },
      set(value) {
        if (gate('scrollTop', [0, value])) return;
        scrollTop.set.call(this, value);
      },
    });
  }

  // ---- Which page, which post ----

  // The address of the feed we are on, or null on a single post's own page.
  function feedKey() {
    const path = location.pathname.replace(/\/+$/, '') || '/home';
    if (/\/status\/\d+/.test(path)) return null;
    return path + location.search;
  }

  const POST_PATH = /^\/[^/]+\/status\/(\d+)\/?$/;
  function postId(article) {
    const box = article.closest('[data-href*="/status/"]'); // rebuilt X
    let m = box && /\/status\/(\d+)/.exec(box.getAttribute('data-href'));
    if (m) return m[1];
    const time = article.querySelector('a[href*="/status/"] time'); // old X: the time stamp
    m = time && /\/status\/(\d+)/.exec(time.closest('a').getAttribute('href'));
    if (m) return m[1];
    for (const a of article.querySelectorAll('a[href*="/status/"]')) { // any plain link to the post
      m = POST_PATH.exec(a.pathname);
      if (m) return m[1];
    }
    return null;
  }

  // Every post now in the page: [{ id, el, top, bottom }]
  function postsOnPage() {
    const out = [];
    for (const el of document.querySelectorAll('article')) {
      if (el.closest('[role="dialog"], [aria-hidden="true"], [hidden], [inert]')) continue;
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;
      const id = postId(el);
      if (id) out.push({ id, el, top: r.top, bottom: r.bottom });
    }
    return out;
  }

  // ---- Remembering where you are ----

  function snapshot(clicked) {
    const h = viewHeight();
    const rank = (p) => (p.el === clicked ? -1         // the post you pressed comes first
      : p.top >= 0 && p.bottom <= h ? p.top            // then posts fully on screen, top down
      : p.top >= 0 ? h + p.top : 2 * h - p.top);       // then the cut-off ones
    const inView = postsOnPage().filter((p) => p.bottom > 0 && p.top < h);
    inView.sort((a, b) => rank(a) - rank(b));
    const anchors = [];
    for (const p of inView) {
      if (anchors.some((a) => a.id === p.id)) continue;
      anchors.push({ id: p.id, top: Math.round(p.top) });
      if (anchors.length === MAX_ANCHORS) break;
    }
    return anchors.length ? { y: Math.round(window.scrollY), anchors, clickAt: 0, at: now() } : null;
  }

  function rememberSoon() {
    if (recordQueued || run) return;
    recordQueued = true;
    requestAnimationFrame(() => {
      recordQueued = false;
      const key = feedKey();
      if (run || !key) return;
      const old = saved.get(key);
      if (old && old.clickAt && now() - old.clickAt < CLICK_SHIELD_MS) return;
      const snap = snapshot(null);
      if (snap) saved.set(key, snap);
    });
  }
  addEventListener('scroll', rememberSoon, { passive: true });

  // ---- Putting you back ----

  // Old X only: right after Back the post's own page is still on screen for a moment.
  function feedIsUp(key) {
    if (key !== '/home') return true;
    const column = document.querySelector('[data-testid="primaryColumn"]');
    return !column || !!column.querySelector('[role="tablist"]');
  }

  // The remembered post, if it is in the page. Until we have seen it once, a copy
  // far from where it used to be does not count: right after Back the post's own
  // page can still be on screen. Later the whole feed may shift a long way, so
  // then any copy counts.
  function findAnchor(want, strict) {
    const posts = postsOnPage();
    const y = window.scrollY;
    const slack = Math.max(900, Math.min(2800, want.y * 0.22 + 500));
    for (const a of want.anchors) {
      let best = null;
      for (const p of posts) {
        if (p.id !== a.id) continue;
        if (strict && Math.abs((y + p.top) - (want.y + a.top)) > slack) continue;
        if (!best || Math.abs(p.top - a.top) < Math.abs(best.top - a.top)) best = p;
      }
      if (best) return { el: best.el, top: a.top };
    }
    return null;
  }

  // How far the remembered post is from where it was (px), or null if it is not in the page.
  function offBy(r) {
    const hit = feedIsUp(r.key) ? findAnchor(r.want, !r.found) : null;
    if (!hit) return null;
    const off = hit.el.getBoundingClientRect().top - hit.top;
    if (!r.found) {
      r.found = true;
      r.firstOff = Math.round(off);
    }
    return off;
  }

  // Put the remembered post back where it was. "sure" skips the wait for a wobble to pass.
  function place(r, off, sure) {
    const t = now();
    if (Math.abs(off) <= MOVE_PX) {
      r.pinned = true;
      r.driftSince = null;
      r.goodY = window.scrollY;
      return;
    }
    if (r.pinned && !sure) {
      if (r.driftSince === null) r.driftSince = t;
      if (t - r.driftSince < DRIFT_MS) return;
    }
    setY(window.scrollY + off);
    r.moves += 1;
    r.pinned = true;
    r.driftSince = null;
    r.lastChange = t;
    r.goodY = window.scrollY;
  }

  function begin() {
    if (run) stop('replaced');
    const key = feedKey();
    if (!key) return;
    const want = saved.get(key);
    if (!want) return writeLog({ at: new Date().toISOString(), page: key.split('?')[0], result: 'no-snapshot' });
    const t = now();
    run = {
      key, want, start: t, fixing: !watchOnly() && !newSite(), found: false, pinned: false, xJumped: false,
      goodY: null, driftSince: null, lastChange: t, height: pageHeight(), moves: 0, calls: [], firstOff: null,
    };
    requestAnimationFrame(step);
  }

  function collapsedCells() {
    let n = 0;
    for (const cell of document.querySelectorAll('[data-testid="cellInnerDiv"]')) {
      if (cell.offsetHeight === 0 && cell.querySelector('article')) n += 1;
    }
    return n;
  }

  function stop(result) {
    const r = run;
    if (!r) return;
    const round = (v) => (v === null ? null : Math.round(v));
    const entry = {
      at: new Date().toISOString(), mode: r.fixing ? 'fix' : 'watch', site: newSite() ? 'new' : 'old',
      page: r.key.split('?')[0], result,
      ms: Math.round(now() - r.start), wantedY: r.want.y, snapAgeMs: Math.round(r.start - r.want.at),
      clicked: r.want.clickAt > 0, firstOff: r.firstOff, endOff: round(offBy(r)), endY: Math.round(window.scrollY),
      moves: r.moves, pageH: pageHeight(), collapsed: collapsedCells(), x: r.calls,
    };
    run = null;
    writeLog(entry);
    if (!r.fixing) return;
    const stoppedAt = now();
    dropRepeatsUntil = stoppedAt + AFTER_MS;
    setTimeout(() => { // did it stay put after we let go?
      entry.laterOff = feedKey() === r.key ? round(offBy(r)) : 'left';
      entry.laterY = Math.round(window.scrollY);
      entry.touched = lastUserAt >= stoppedAt;
      writeLog(entry);
    }, 1500);
  }

  function step() {
    const r = run;
    if (!r) return;
    const t = now();
    const age = t - r.start;
    const height = pageHeight();
    if (Math.abs(height - r.height) >= 8) r.lastChange = t;
    r.height = height;
    const off = offBy(r);

    if (!r.fixing) { // watch-only: note where X puts the post, touch nothing
      if (age > WATCH_MS) return stop('watched');
      return void requestAnimationFrame(step);
    }

    if (age > MAX_MS) return stop('timeout');
    const calm = t - r.lastChange >= CALM_MS;
    if (off !== null) {
      place(r, off, false);
      if (calm && Math.abs(off) <= MOVE_PX) return stop('done');
    } else {
      r.driftSince = null;
      // X's list sometimes drops the post for a frame right after a good placement.
      if (calm && r.goodY !== null && Math.abs(window.scrollY - r.goodY) <= 140) return stop('done');
      // X did not bring the post back at all: nothing for us to hold on to.
      if (!r.found && age > NO_POST_MS) return stop('no-post');
    }
    requestAnimationFrame(step);
  }

  addEventListener('popstate', begin, true);

  // ---- You are the boss ----
  // Any scroll, click or key press stops a restore at once and hands the page back to X.
  function userInput(e) {
    if (e.type === 'wheel' && Math.abs(e.deltaX) >= Math.abs(e.deltaY)) return;
    if (e.type === 'keydown' && (e.repeat || MODIFIER_KEYS.has(e.key))) return; // a held Back shortcut repeats
    lastUserAt = now();
    if (run) stop('user');
    const key = feedKey();
    if (!key) return;
    if (e.type === 'pointerdown') { // the most exact moment: you press on the post you are about to open
      const article = e.target instanceof Element && e.target.closest('article');
      const snap = article && snapshot(article);
      if (snap) saved.set(key, { ...snap, clickAt: now() });
    } else {
      const snap = saved.get(key);
      if (snap) snap.clickAt = 0; // you moved on: let the snapshot follow you again
    }
  }
  for (const type of ['pointerdown', 'wheel', 'keydown']) {
    addEventListener(type, userInput, { capture: true, passive: true });
  }
})();
