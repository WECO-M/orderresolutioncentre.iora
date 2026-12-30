/* Order Resolution Centre: live layer.
   Runs after the page script. It keeps the page's screens and buttons, and adds:
   - real sign-in (Firebase), 6-digit email code and administrator approval (same method as the other IORA dashboards)
   - every order case, user, role tick, store setting and activity line saved in the database (Firestore)
   - order details pulled from Shopify through the backend (Apps Script); Shopify keys never reach this page
   config.js: ORC_CONFIG = { mode: 'firebase' | 'test', firebase: {...}, backendUrl: '...' } */
(function () {
  'use strict';
  const C = window.ORC_CONFIG || {};
  const TEST = C.mode === 'test';
  const json = o => JSON.stringify(o);
  const ts = () => (TEST ? new Date() : firebase.firestore.FieldValue.serverTimestamp());
  const okEmail = e => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e);

  /* Text from Shopify or the database is shown inside the page: strip < and > so it can never become HTML. */
  const clean = v => typeof v === 'string' ? v.replace(/[<>]/g, '') : Array.isArray(v) ? v.map(clean)
    : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clean(x)])) : v;

  /* ---------------- start empty and signed out ---------------- */
  CASES = []; USERS = []; AUDIT = []; RPERM = seedPerm();
  S.out = true; S.lm = 'signin'; S.contact = {};
  try { localStorage.removeItem('orc.role'); localStorage.removeItem('orc.me'); } catch (e) {}

  let auth = null, db = null, uid = null, me = null, unsubs = [], profUnsub = null, entered = false, gateKey = '';
  const saved = new Map();          // case id -> last saved JSON
  const savedAudit = new WeakSet(); // activity lines already saved
  const savedUsers = new Map();     // uid -> last saved JSON
  let savedPerm = json(RPERM), savedOvr = json(SOVR), savedSignup = S.selfSignup;

  if (!TEST) {
    firebase.initializeApp(C.firebase);
    auth = firebase.auth(); db = firebase.firestore();
  }

  /* ---------------- backend (Apps Script) ---------------- */
  async function post(action, data) {
    if (TEST) return testBackend(action, data || {});
    if (!C.backendUrl) return { ok: false, error: 'The backend link is not set yet.' };
    const idToken = await auth.currentUser.getIdToken();
    const r = await fetch(C.backendUrl, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: json(Object.assign({ action, idToken }, data || {})) });
    return r.json();
  }

  /* ---------------- rendering without losing what someone is typing ---------------- */
  let pending = false;
  function safeRender() {
    const a = document.activeElement;
    if (a && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName) && a.closest('#app,#modal') && !a.classList.contains('otp-d')) { pending = true; return; }
    pending = false; render();
  }
  document.addEventListener('focusout', () => setTimeout(() => { if (pending) safeRender(); }, 150));
  function bootDone() { const b = $('boot'); if (b) b.classList.add('hide'); }

  /* ---------------- profile <-> page user ---------------- */
  function toUser(id, p) {
    const approved = p.status === 'approved';
    return { uid: id, n: p.name || '', em: p.email || '', role: approved ? (p.role || 'Pending') : 'Pending',
      cty: p.countries || [], allB: p.allBrands !== false, br: p.brands || [], allS: p.allStores !== false, st: p.stores || [],
      active: p.active !== false, locked: !!p.locked, ev: !!(p.emailVerified || p.owner), owner: !!p.owner, color: p.color || "", ini: p.ini || "" };
  }
  function toProfile(u) {
    return { name: u.n, role: u.role === 'Pending' ? 'Pending' : u.role, status: u.role === 'Pending' ? 'pending' : 'approved',
      countries: u.cty, allBrands: u.allB, brands: u.allB ? [] : u.br, allStores: u.allS, stores: u.allS ? [] : u.st,
      active: u.active, locked: u.locked };
  }

  /* ---------------- sign-in ---------------- */
  const ERR = {
    'auth/invalid-credential': 'Email or password is incorrect.', 'auth/wrong-password': 'Email or password is incorrect.',
    'auth/user-not-found': 'Email or password is incorrect.', 'auth/invalid-email': 'That email address does not look right.',
    'auth/email-already-in-use': 'That email already has an account. Sign in instead.', 'auth/weak-password': 'Password needs at least 6 characters.',
    'auth/too-many-requests': 'Too many tries. Please wait a few minutes and try again.', 'auth/network-request-failed': 'No connection. Check the internet and try again.'
  };
  const errText = e => ERR[e && e.code] || 'Something went wrong. Please try again.';
  let signupName = '';

  ACT.lgsignin = function () {
    const e = val('lgE').toLowerCase(), p = $('lgP').value; S.lf = { e }; S.lok = '';
    if (!e || !p) { S.lmsg = 'Enter your email and password.'; return; }
    S.lmsg = ''; S.lok = 'Signing in…';
    if (TEST) { testSignIn(e); return; }
    auth.signInWithEmailAndPassword(e, p).catch(err => { S.lok = ''; S.lmsg = errText(err); render(); });
  };
  ACT.lgsignup = function () {
    const n = val('lgN'), e = val('lgE').toLowerCase(), p = $('lgP').value; S.lf = { n, e }; S.lok = '';
    if (!n) { S.lmsg = 'Please enter your name.'; return; }
    if (!okEmail(e)) { S.lmsg = 'That email address does not look right.'; return; }
    if (p.length < 8) { S.lmsg = 'Password needs at least 8 characters.'; return; }
    S.lmsg = ''; S.lok = 'Creating your account…'; signupName = n;
    if (TEST) return;
    auth.createUserWithEmailAndPassword(e, p).catch(err => { S.lok = ''; S.lmsg = errText(err); render(); });
  };
  ACT.lgreset = function () {
    const e = val('lgE'); S.lf = { e }; S.lmsg = ''; S.lok = '';
    if (!okEmail(e)) { S.lmsg = 'That email address does not look right.'; return; }
    S.lok = 'If that email has an account, a reset link is on its way. Check your inbox (and Junk).';
    if (!TEST) auth.sendPasswordResetEmail(e).catch(() => {});
  };
  ACT.signout = function () { doSignOut(); };
  ACT.lgout = function () { doSignOut(); };
  function doSignOut() { if (TEST) { onUser(null); return; } auth.signOut(); }

  /* 6-digit email code through the backend */
  const ORIG = { cgverify: ACT.cgverify };
  ACT.cgsend = function (_, t, auto) {
    const g = S.cg; if (!g) return;
    g.err = ''; g.ok = 'Sending…'; g.sent = Date.now();
    post('send').then(r => { g.ok = r.ok ? (auto ? 'Code sent.' : 'New code sent. Only the newest code works.') : ''; g.err = r.ok ? '' : r.error; render(); })
      .catch(() => { g.ok = ''; g.err = 'Could not send the code. Check the connection and try again.'; render(); });
  };
  ACT.cgverify = function () {
    const g = S.cg; if (!g || g.busy || g.asking) return false;
    const c = (($('cgC') || {}).value || '').replace(/\D/g, '');
    g.err = ''; g.ok = '';
    if (c.length !== 6) { g.err = 'Enter the 6 digits from the email.'; return; }
    g.asking = true; const bl = $('otpBtn') && $('otpBtn').querySelector('.otp-bl'); if (bl) bl.textContent = 'Checking code…';
    post('verify', { code: c }).then(r => {
      g.asking = false;
      if (r.ok) { g.code = c; g.exp = Date.now() + 600000; g.tries = 0; ORIG.cgverify(); }
      else { g.err = r.error + (r.left != null ? ' ' + r.left + ' tries left.' : ''); g.typed = ''; render(); const row = $('otpRow'); if (row) row.classList.add('shake'); }
    }).catch(() => { g.asking = false; g.err = 'Could not check the code. Try again.'; render(); });
    return false;
  };

  /* one place that reacts to sign-in / sign-out */
  function onUser(user) {
    unsubs.forEach(f => f()); unsubs = []; if (profUnsub) { profUnsub(); profUnsub = null; }
    hookStop();
    entered = false; gateKey = ''; me = null; uid = user ? user.uid : null;
    CASES = []; USERS = []; AUDIT = []; saved.clear(); savedUsers.clear(); S.contact = {};
    if (!user) { leave(); bootDone(); render(); return; }
    S.lok = 'Opening…'; render();
    if (TEST) { profileArrived(testProfile); return; }
    const ref = db.collection('users').doc(user.uid);
    profUnsub = ref.onSnapshot(snap => {
      if (!snap.exists) { createProfile(user).catch(() => { S.lok = ''; S.lmsg = 'Your account has no profile yet and sign-up is closed. Ask an administrator.'; render(); }); return; }
      profileArrived(snap.data());
    }, () => { S.lok = ''; S.lmsg = 'Could not read your account. Please sign in again.'; bootDone(); render(); });
  }
  async function createProfile(user) {
    const base = { name: signupName || (user.email || '').split('@')[0], email: (user.email || '').toLowerCase(), color: '#14213d',
      countries: [], allBrands: true, brands: [], allStores: true, stores: [], active: true, locked: false, emailVerified: false, createdAt: ts() };
    const ref = db.collection('users').doc(user.uid);
    // Always pending. Never try "owner" here: the page would believe it before the database refuses, and skip the email code (30 Dec bug).
    // A transaction reaches the page only after the database has accepted it, so a refused sign-up cannot show or repeat anything.
    await db.runTransaction(async t => { const s = await t.get(ref); if (!s.exists) t.set(ref, Object.assign({}, base, { status: 'pending', role: 'Pending' })); });
  }
  function profileArrived(p) {
    me = p; const u = toUser(uid, p);
    if (u.owner) OWNER = u.em;
    S.color = p.color || S.color;
    const key = [u.role, u.cty.join(), u.active, u.locked, u.ev].join('|');
    if (entered && key === gateKey) { S.me = Object.assign(S.me || {}, u); safeRender(); return; }
    gateKey = key; S.lok = ''; bootDone();
    if (entered) { entered = false; unsubs.forEach(f => f()); unsubs = []; S.out = true; }
    checkGates(u); render();
  }

  /* the page calls enterAs() once every gate is passed: start the live data then */
  const _enterAs = enterAs;
  enterAs = function (k, u) { _enterAs(k, u); entered = true; startData(); };
  const hooks = [];
  const hookStart = () => hooks.forEach(h => { try { h.start && h.start(); } catch (e) { console.warn(e); } });
  const hookStop = () => hooks.forEach(h => { try { h.stop && h.stop(); } catch (e) { console.warn(e); } });

  /* ---------------- live data ---------------- */
  function startData() {
    hookStart();
    if (TEST) { testData(); return; }
    const admin = S.me && S.me.role === 'Administrator';
    const cq = admin ? db.collection('cases') : db.collection('cases').where('cty', 'in', S.me.cty.length ? S.me.cty : ['none']);
    unsubs.push(cq.onSnapshot(s => { gotCases(s.docs.map(d => d.data())); }, e => console.warn('cases', e.code)));
    unsubs.push(db.collection('config').doc('roles').onSnapshot(d => { if (d.exists && d.data().perm) { RPERM = clean(d.data().perm); savedPerm = json(RPERM); safeRender(); } }, () => {}));
    unsubs.push(db.collection('config').doc('stores').onSnapshot(d => {
      const v = d.exists ? d.data() : {};
      Object.keys(SOVR).forEach(k => delete SOVR[k]); Object.assign(SOVR, clean(v.ovr || {}));
      putLastSale(clean(v.lastSale || {}));
      savedOvr = json(SOVR); safeRender();
    }, () => {}));
    unsubs.push((admin ? db.collection('tags') : db.collection('tags').where('cty', 'in', S.me.cty.length ? S.me.cty : ['none'])).onSnapshot(s => gotTags(s.docs.map(d => [d.id, d.data()])), e => console.warn('tags', e.code)));
    unsubs.push(db.collection('stock').doc('meta').onSnapshot(d => gotStockMeta(d.exists ? d.data() : null), e => { console.warn('stock', e.code); gotStockMeta(null); }));
    unsubs.push(db.collection('config').doc('app').onSnapshot(d => { S.selfSignup = !(d.exists && d.data().allowSelfSignup === false); savedSignup = S.selfSignup; safeRender(); }, () => {}));
    if (admin) {
      unsubs.push(db.collection('users').onSnapshot(s => {
        USERS = s.docs.map(d => { const u = toUser(d.id, clean(d.data())); savedUsers.set(d.id, json(toProfile(u))); if (u.owner) OWNER = u.em; return u; });
        if (S.me) { const mine = USERS.find(x => x.uid === uid); if (mine) S.me = Object.assign(S.me, mine); }
        safeRender();
      }, e => console.warn('users', e.code)));
      unsubs.push(db.collection('audit').orderBy('at', 'desc').limit(300).onSnapshot(s => {
        const local = AUDIT.filter(a => !savedAudit.has(a));
        AUDIT = local.concat(s.docs.map(d => { const a = clean(d.data()); delete a.at; savedAudit.add(a); return a; }));
        safeRender();
      }, e => console.warn('audit', e.code)));
    }
  }
  /* ---------------- stock from SWIMS (daily feed): stock/{country}_{0-63}, one line per item; only the parts needed are read ---------------- */
  const stk = { ver: '', at: '', state: 'load', parts: new Map() };
  const shardOf = sku => { let n = 0; for (const ch of sku) n += ch.codePointAt(0); return n % 64; };
  function putStock(c) {
    const it = bad(c); if (!it) return;
    const sku = String(it.sku || '').trim().toUpperCase(), id = c.cty + '_' + shardOf(sku), p = stk.parts.get(id);
    c.locs = [['Warehouse (H)', null]]; c.transit = 0; c.stkAt = stk.at; c.stk = stk.state;
    if (stk.state !== 'ok') return;
    if (!p) { c.stk = 'load'; getPart(id); return; }
    if (!p.map) { c.stk = p.err ? 'off' : 'load'; return; }
    const v = (p.map.get(sku) || '0|0|').split('|');
    c.locs = [['Warehouse (H)', +v[0]]]; c.transit = +v[1];
    if (v[2]) v[2].split(',').forEach(x => { const a = x.split(':'); c.locs.push([STORE_NAME[a[0]] ? sname(a[0]) : 'Store ' + a[0], +a[1], +a[2]]); });
  }
  function getPart(id) {
    const p = {}; stk.parts.set(id, p);
    (TEST ? Promise.resolve(TESTSTOCK) : db.collection('stock').doc(id).get().then(d => (d.exists ? clean(d.data().d) : '')))
      .then(t => { p.map = new Map(t.split('\n').map(x => { const i = x.indexOf('|'); return [x.slice(0, i), x.slice(i + 1)]; })); }, e => { p.err = 1; console.warn('stock', e.code); })
      .then(() => { if (stk.parts.get(id) === p) { CASES.forEach(putStock); refreshSearch(); } });
  }
  function gotStockMeta(m) {
    if (m && m.src === stk.ver && stk.state === 'ok') return;
    stk.parts.clear(); cats.clear(); catV++; stk.ver = m ? m.src : ''; stk.at = m ? m.asOf : ''; stk.state = m ? 'ok' : 'off';
    CASES.forEach(putStock); safeRender();
  }
  /* ---------------- item list (exchange search, stock search): stock/{country}_cat_{I|S|T|M}{0-3}, read once when someone searches ---------------- */
  const cats = new Map(); let catV = 0; const catMemo = new Map();
  itemList = function (cty, groups) {
    if (stk.state !== 'ok') return { st: stk.state, items: [], at: '' };
    const ids = []; for (const g of groups) for (let k = 0; k < 4; k++) ids.push(cty + '_cat_' + g + k);
    ids.forEach(id => { if (!cats.has(id)) getCat(id); });
    const got = ids.map(id => cats.get(id));
    if (got.some(x => x.err)) return { st: 'off', items: [], at: '' };
    if (got.some(x => !x.items)) return { st: 'load', items: [], at: '' };
    const key = cty + groups; let m = catMemo.get(key);
    if (!m || m.v !== catV) { m = { v: catV, items: [].concat(...got.map(x => x.items)) }; catMemo.set(key, m); }
    return { st: 'ok', items: m.items, at: stk.at };
  };
  function getCat(id) {
    const p = {}; cats.set(id, p);
    (TEST ? Promise.resolve(id.endsWith('_cat_I0') ? TESTCAT : '') : db.collection('stock').doc(id).get().then(d => (d.exists ? clean(d.data().d) : '')))
      .then(t => { const out = [];
        t.split('\n').forEach(x => { const [art, d, pr, vars] = x.split('|'); if (!vars) return;
          vars.split(',').forEach(v => { const a = v.split(':'); out.push({ sku: a[0] ? art + '-' + a[0] : art, art, d, p: +pr || 0, h: +a[1], s: +a[2] }); }); });
        p.items = out; }, e => { p.err = 1; console.warn('items', e.code); })
      .then(() => { if (cats.get(id) === p) { catV++; if ([...cats.values()].every(x => x.items || x.err)) refreshSearch(); } });
  }
  /* repaint the search results without touching the box someone is typing in */
  function refreshSearch() {
    const x = $('xres'), c = x && get(x.dataset.id); if (c && c.draft) x.innerHTML = xRes(c);
    const r = $('res-sq'); if (r) r.innerHTML = finderRes('sq');
    safeRender();
  }
  /* a stand-in "order" so any SKU can use the stock-by-location table */
  let psCase = null;
  stockCase = function (cty, sku) {
    if (!psCase || psCase.cty !== cty || psCase.items[0].sku !== sku) psCase = { id: -1, cty, items: [{ sku, d: '', q: 1 }], bad: 0 };
    putStock(psCase); return psCase;
  };
  /* the live Shopify price and quantity of the exchange item someone chose */
  const _pickx = ACT.pickx;
  ACT.pickx = function (c, t) {
    const r = _pickx.apply(this, arguments), sku = t.dataset.v; if (!c.store) return r;
    const show = x => { S.xshop = { sku, t: x }; refreshSearch(); };
    S.xshop = { sku, t: 'Checking the Shopify price…' };
    post('stock', { sku, store: c.store }).then(a => { const v = a.ok && clean(a.variants || []).find(y => String(y.sku).toUpperCase() === sku);
      show(!a.ok ? 'Could not check Shopify.' : v ? 'Shopify now: <b>' + esc(money(c, v.price)) + '</b> · ' + (+v.qty) + ' online' : 'Not on the online store.'); }, () => show('Could not check Shopify.'));
    return r;
  };

  /* ---------------- tag (EPC) look-up results: tags/{order}, written by the daily feed ---------------- */
  const TAGS = new Map();
  function putTag(c) { c.tag = TAGS.get(String(c.id)) || null; }
  function gotTags(docs) {
    TAGS.clear();
    docs.forEach(([id, d]) => { try { const t = clean(JSON.parse(d.j)); ['hist', 'sold', 'h', 'mv'].forEach(k => { t[k] = Array.isArray(t[k]) ? t[k] : []; }); TAGS.set(id, t); } catch (e) {} });
    CASES.forEach(putTag); safeRender();
  }
  const TESTCAT = 'AFTEST01|Test top|59|BLK-M:2:5,BLK-L:0:3,BLK-S:1:9\nAFTEST03|Test dress|79.9|RED-S:4:0';
  const TESTSTOCK = 'AFTEST01-BLK-S|1|2|A3S:3:8,AJE:2:1,ACL:1:6,ABJ:3:1,AHF:5:0';
  /* stores with no sale in the feed count as closed; ignore the feed when it has stopped (otherwise every store would close) */
  function putLastSale(ls) {
    Object.keys(LASTSALE).forEach(k => delete LASTSALE[k]);
    const max = Object.values(ls).sort().pop(); if (!max || Date.now() - Date.parse(max) > 7 * 864e5) return;
    [...STORES.SG, ...STORES.MY].forEach(s => { LASTSALE[scode(s)] = null; }); Object.keys(STORE_NAME).forEach(k => { LASTSALE[k] = null; });
    Object.assign(LASTSALE, ls);
  }
  function gotCases(list) {
    const drafts = new Map(CASES.map(c => [c.id, c.draft]));
    CASES = list.map(doc => { let c; try { c = clean(JSON.parse(doc.j)); } catch (e) { return null; }
      saved.set(c.id, json(strip(c))); if (drafts.get(c.id)) c.draft = drafts.get(c.id); hydrate(c); putStock(c); putTag(c); return c; }).filter(Boolean)
      .sort((a, b) => (b.rep || '').localeCompare(a.rep || ''));
    safeRender();
  }
  function hydrate(c) {
    if (c.rep) c.age = Math.max(0, Math.floor((Date.now() - Date.parse(c.rep)) / 864e5));
    c.contacts = c.contacts || []; c.log = c.log || []; c.locs = [['Warehouse (H)', null]];
    c.inv = c.inv || { status: 'Open', clue: '' }; c.epc = c.epc || { id: '(no tag scanned)', hist: [] };
    return c;
  }
  /* what is saved for a case: everything except screen-only fields */
  function strip(c) {
    const o = Object.assign({}, c); delete o.draft; delete o.age; delete o.locs; delete o.stk; delete o.stkAt; delete o.transit; delete o.tag; // stock is looked up, never saved
    if (o.refund && o.refund.proof && String(o.refund.proof).startsWith('blob:')) { o.refund = Object.assign({}, o.refund); delete o.refund.proof; }
    return o;
  }

  /* ---------------- save whatever a click or a change has altered ---------------- */
  /* refunds marked done in the last 30 days are compared with Shopify by the backend, every 5 minutes */
  const rfCheck = c => { const r = c.refund; return r && r.type !== 'Store credit' && r.status === 'Done' && r.doneIso && Date.now() - Date.parse(r.doneIso) < 30 * 864e5 ? 'Y' : 'N'; };
  let syncing = false;
  function sync() {
    if (!entered || !S.me || syncing) return;
    syncing = true;
    try {
      const batch = TEST ? null : db.batch(); let n = 0;
      CASES.forEach(c => {
        const s = strip(c), j = json(s);
        if (saved.get(c.id) === j) return;
        saved.set(c.id, j); n++;
        if (TEST) return;
        batch.set(db.collection('cases').doc(String(c.id)), { cty: c.cty, brand: c.brand || '', order: c.order || '', stage: c.stage || '', rfCheck: rfCheck(c), j, updatedAt: ts(), updatedBy: uid });
      });
      AUDIT.forEach(a => {
        if (savedAudit.has(a)) return;
        savedAudit.add(a); n++;
        if (TEST) return;
        batch.set(db.collection('audit').doc(), { t: a.t || '', w: a.w || '', n: a.n || (S.me && S.me.n) || '', x: a.x || '', o: a.o || '', cty: a.cty || '', uid, at: ts() });
      });
      const admin = S.me.role === 'Administrator';
      if (admin && json(RPERM) !== savedPerm) { savedPerm = json(RPERM); n++; if (!TEST) batch.set(db.collection('config').doc('roles'), { perm: RPERM, updatedBy: uid, updatedAt: ts() }); }
      if (admin && json(SOVR) !== savedOvr) { savedOvr = json(SOVR); n++; if (!TEST) batch.set(db.collection('config').doc('stores'), { ovr: SOVR, updatedBy: uid, updatedAt: ts() }, { merge: true }); }
      if (admin && S.selfSignup !== savedSignup) { savedSignup = S.selfSignup; n++; if (!TEST) batch.set(db.collection('config').doc('app'), { allowSelfSignup: S.selfSignup }, { merge: true }); }
      if (admin) syncUsers(batch);
      if (!TEST && n) batch.commit().then(() => foot('Saved online'), e => { foot('Not saved: ' + (e.code || 'error')); console.warn('save', e); });
    } finally { syncing = false; }
  }
  function foot(t) { const f = $('syncFoot'); if (f) f.textContent = t; }
  ['click', 'change'].forEach(ev => document.addEventListener(ev, () => setTimeout(sync, 0)));
  document.addEventListener('keydown', e => { if (e.key === 'Enter') setTimeout(sync, 0); });

  /* admin deletes a pending order: remove the saved copy too */
  const _cdel = ACT.cdel;
  ACT.cdel = function (c) {
    const confirming = c && S.cdel === c.id, r = _cdel.apply(this, arguments);
    if (confirming && !CASES.includes(c)) { saved.delete(c.id); if (!TEST) db.collection("cases").doc(String(c.id)).delete().then(() => foot("Saved online"), e => foot("Not deleted: " + (e.code || "error"))); }
    return r;
  };

  /* ---------------- users (administrators) ---------------- */
  let newPw = null;
  const _usave = ACT.usave;
  ACT.usave = function () { const d = S.ued; newPw = d && d.i < 0 ? { pw: d.pw, mail: d.mail } : null; return _usave.apply(this, arguments); };
  const _ureset = ACT.ureset;
  ACT.ureset = function () { const d = S.ued; _ureset.apply(this, arguments); if (!TEST && d && d.em) auth.sendPasswordResetEmail(d.em).catch(() => { d.ok = ''; d.err = 'Could not send the reset email.'; render(); }); };
  function syncUsers(batch) {
    const seen = new Set();
    USERS.forEach(u => {
      if (!u.uid) { if (!u._creating) createAccount(u); return; }
      seen.add(u.uid);
      const p = toProfile(u), j = json(p);
      if (savedUsers.get(u.uid) === j || u.uid === uid) return;
      savedUsers.set(u.uid, j);
      if (!TEST) batch.update(db.collection('users').doc(u.uid), p);
    });
    savedUsers.forEach((_, id) => { if (!seen.has(id) && id !== uid) { savedUsers.delete(id); if (!TEST) batch.delete(db.collection('users').doc(id)); } });
  }
  /* create a colleague's sign-in without signing the administrator out: a second, temporary Firebase app */
  async function createAccount(u) {
    u._creating = true;
    const pw = newPw && newPw.pw, mail = newPw && newPw.mail; newPw = null;
    if (TEST) { u.uid = 'test-' + Date.now(); return; }
    let tmp;
    try {
      tmp = firebase.initializeApp(C.firebase, 'create-' + Date.now());
      const cred = await tmp.auth().createUserWithEmailAndPassword(u.em, pw);
      const p = Object.assign(toProfile(u), { email: u.em, color: '#14213d', emailVerified: false, owner: false, createdAt: ts(), createdBy: uid });
      await db.collection('users').doc(cred.user.uid).set(p);
      if (mail) await tmp.auth().sendPasswordResetEmail(u.em).catch(() => {});
      await tmp.auth().signOut();
      u.uid = cred.user.uid; savedUsers.set(u.uid, json(toProfile(u)));
      S.unote = 'Account created for ' + mask(u.em) + '.' + (mail ? ' A set-your-password email was sent.' : ' Share the temporary password in person.');
    } catch (e) {
      USERS.splice(USERS.indexOf(u), 1);
      S.unote = ''; S.ued = null;
      alertLine('Could not create the account: ' + (e.code === 'auth/email-already-in-use' ? 'that email already has a sign-in. Ask them to use "Create account" or "Forgot password".' : errText(e)));
    } finally { if (tmp) tmp.delete().catch(() => {}); render(); }
  }
  function alertLine(t) { S.unote = t; render(); }

  /* ---------------- my profile, password, history log ---------------- */
  ACT.saveprofile = function () {
    const n = (($('pfName') || {}).value || '').trim().slice(0, 80);
    if (!n) return;
    S.me.n = n; sysLog("Updated own profile.");
    if (!TEST) db.collection('users').doc(uid).update({ name: n, color: S.color }).catch(e => console.warn(e));
  };
  ACT.pwreset = function () { if (!TEST) auth.sendPasswordResetEmail(S.me.em).catch(() => {}); S.unote = 'A password reset link was sent to ' + mask(S.me.em) + '.'; sysLog('Asked for a password reset email.'); };
  ACT.openlog = function () {
    const p = (($('logPw') || {}).value || ''); S.logErr = '';
    if (!p) { S.logErr = 'Type your password.'; return; }
    if (TEST) { S.logOpen = true; return; }
    const cred = firebase.auth.EmailAuthProvider.credential(auth.currentUser.email, p);
    auth.currentUser.reauthenticateWithCredential(cred).then(() => { S.logOpen = true; render(); },
      () => { S.logErr = 'That password is not right.'; render(); });
    return false;
  };

  /* one problem case from a Shopify order (x = backend "order" answer, i = index of the missing item) */
  function newCase(x, i, epc, reason, stage, who, note) {
    const c = hydrate({
      id: Date.now(), cty: x.cty, brand: x.brand, store: x.store, order: x.order, shopifyId: x.shopifyId,
      date: TODAY, rep: new Date().toISOString(), ordered: x.createdAt, channel: x.channel === 'web' ? 'Online store' : (x.channel || 'Online store'),
      cust: x.cust, phone: x.phone, email: x.email, pay: x.pay, currency: x.currency,
      items: x.items.map(it => ({ sku: it.sku, d: it.d, q: it.q, p: it.p, disc: it.disc })), bad: i, ship: x.ship,
      financial: x.financial, fulfilment: x.fulfilment, refunded: x.refunded, refunds: x.refunds,
      reason, stage, contacts: [], shopify: x.items[i].shopifyQty == null ? 0 : x.items[i].shopifyQty, market: 0,
      inv: { status: 'Open', clue: '' }, epc: { id: epc || '(no tag scanned)', hist: [] }, log: []
    });
    putStock(c); CASES.unshift(c); log(c, who, note || 'Reported: ' + reason.toLowerCase() + '.');
    if (x.refunded > 0) log(c, 'System', 'Note: Shopify already shows ' + money(c, x.refunded) + ' refunded on this order.');
    return c;
  }

  /* ---------------- report a problem parcel: details from Shopify ---------------- */
  ACT.form = function () { S.form = !S.form; S.addMsg = ''; S.addF = {}; };
  ACT.add = function () {
    const o = val('fOrder'), s = val('fSku'), e = val('fEpc'), r = val('fReason');
    S.addF = { o, s, e, r }; S.addOk = false;
    if (!o) { S.addMsg = 'Type or scan the order number.'; return; }
    if (!s) { S.addMsg = 'Type or scan the item code (SKU) of the missing item.'; return; }
    if (!r) { S.addMsg = 'Select what is wrong.'; return; }
    const on = (o.charAt(0) === '#' ? o : '#' + o).toUpperCase();
    const open = CASES.find(c => String(c.order).toUpperCase() === on && c.stage !== 'done' && bad(c) && String(bad(c).sku).toUpperCase() === s.toUpperCase());
    if (open) { S.addMsg = on + ' with this item is already on the list (' + STAGE[open.stage].t + ').'; return; }
    S.addBusy = true; S.addMsg = '';
    post('order', { order: o }).then(res => {
      S.addBusy = false;
      if (!res.ok) { S.addMsg = res.error; safeRender(); return; }
      const x = clean(res.order), i = x.items.findIndex(it => String(it.sku).toUpperCase() === s.toUpperCase());
      if (i < 0) { S.addMsg = 'Item ' + s + ' is not in order ' + x.order + '. Items in this order: ' + x.items.map(it => it.sku || '(no SKU)').join(', ') + '.'; safeRender(); return; }
      if (x.cancelled) { S.addMsg = 'Order ' + x.order + ' is already cancelled in Shopify.'; safeRender(); return; }
      newCase(x, i, e, r, 'merch', 'Warehouse');
      S.form = false; S.addF = {}; S.addOk = true; S.addMsg = '';
      sync(); render();
    }).catch(() => { S.addBusy = false; S.addMsg = 'Could not reach Shopify just now. Try again.'; safeRender(); });
  };

  /* full customer contact, live from Shopify, Customer Service + Administrator only, never saved */
  window.contactBtn = function (c, f) {
    if (!S.me || !['cs', 'admin'].includes(S.role) || !c.order) return '';
    return f ? '<p class="small mut" style="margin:4px 0 0">Full contact shown from Shopify. It is not saved and disappears when you leave the page.</p>'
      : (S.contactErr&&S.contactErr[c.id]?`<div class="m-err">${esc(S.contactErr[c.id])}</div>`:"")+`<button class="btn sm" data-act="reveal" data-id="${c.id}" style="margin-top:6px">Show full contact (from Shopify)</button>`;
  };
  ACT.reveal = function (c) {
    post('contact', { order: c.order, store: c.store }).then(r => {
      S.contactErr = S.contactErr || {};
      if (!r.ok) { S.contactErr[c.id] = r.error; render(); const m0 = $("modal"); if (m0 && m0.innerHTML) m0.innerHTML = detailModal(c); return; }
      delete S.contactErr[c.id];
      S.contact[c.id] = clean(r.contact); log(c, ROLES[S.role].name, 'Viewed the full customer contact from Shopify.'); sync();
      render(); const m = $('modal'); if (m && m.innerHTML) m.innerHTML = detailModal(c);
    });
    return false;
  };

  /* ---------------- local test mode (no database, made-up order) ---------------- */
  let testProfile = null;
  function testSignIn(e) {
    testProfile = { name: 'Test admin', email: e, status: 'approved', role: 'Administrator', owner: true, countries: ['SG', 'MY'], emailVerified: true, color: '#14213d' };
    uid = 'test-uid'; onUser({ uid: 'test-uid', email: e });
  }
  function testData() { gotStockMeta({ src: 't', asOf: new Date().toISOString() }); gotCases([]); }
  function testBackend(action, d) {
    if (action === 'order') {
      if (!/^#?TEST/i.test(d.order)) return Promise.resolve({ ok: false, error: 'Order ' + d.order + ' was not found (test mode: use TEST1).' });
      return Promise.resolve({ ok: true, order: { store: 'IORA_SG', brand: 'iORA', cty: 'SG', order: '#TEST1', shopifyId: 'gid://test', createdAt: new Date().toISOString(),
        channel: 'web', cancelled: false, financial: 'PAID', fulfilment: 'UNFULFILLED', pay: 'shopify_payments', currency: 'SGD', subtotal: 108, total: 108, ship: 0, discount: 0, refunded: 0, refunds: [],
        cust: 'T*** U.', email: 't***@example.com', phone: '+65 ****0000', items: [{ sku: 'AFTEST01-BLK-S', d: 'Test top <b>, black, S', q: 1, p: 59, disc: 0, shopifyQty: 2 }, { sku: 'AFTEST02-WHT-M', d: 'Test skirt, white, M', q: 1, p: 49, disc: 0, shopifyQty: 0 }] } });
    }
    if (action === 'stock') return Promise.resolve({ ok: true, variants: [{ sku: d.sku, price: 49.9, qty: 3 }] });
    if (action === 'contact') return Promise.resolve({ ok: true, contact: { name: 'Test User', email: 'test@example.com', phone: '+65 0000 0000' } });
    return Promise.resolve({ ok: true });
  }

  /* shared with mnq.js (MONOLOQ daily orders) */
  window.ORC = { rfCheck, post, clean, ts, TEST, json, hooks, db: () => db, uid: () => uid, safeRender, newCase, stockOf: (cty, sku) => { const c = { cty, items: [{ sku }], bad: 0 }; putStock(c); return c; }, gotTags, sync: () => sync() };

  /* ---------------- go ---------------- */
  if (TEST) { bootDone(); render(); }
  else auth.onAuthStateChanged(onUser);
})();
