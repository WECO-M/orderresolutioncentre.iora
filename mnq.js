/* Order Resolution Centre: MONOLOQ daily orders.
   Replaces the 3 pm email + copying every order into the Google Sheet.
   Online MONOLOQ sells warehouse (H) + one store combined: SG = MWA + H, MY = MRX + H.
   1. Every MONOLOQ order arrives by itself (backend pulls Shopify; the day's list closes at 3 pm SG time).
   2. Merchandiser: for each item, From H, or Order from a store (which store).
   3. Warehouse: H items → Packed, or Not found at H (+ remark) → back to the Merchandiser.
      Store items → Arrived, packed, or Store can't send → back to the Merchandiser.
   4. Nowhere: "No stock anywhere" makes a normal problem case on the Warehouse list; Warehouse confirms Out of stock → Customer Service.
   Orders fulfilled or cancelled in Shopify close by themselves. */
(function () {
  'use strict';
  const O = window.ORC; if (!O) return;
  const COMBO = { SG: 'MWA', MY: 'MRX' };           // the store sold together with H online
  const DAYS = 7;                                    // daily lists kept on screen
  let MNQ = [], unsub = [], savedJ = new Map();

  /* ---------- page, menu, who sees it ---------- */
  IC.list = '<path d="M8 6h12M8 12h12M8 18h12"/><circle cx="4" cy="6" r="1"/><circle cx="4" cy="12" r="1"/><circle cx="4" cy="18" r="1"/>';
  PAGE.mnq = { t: 'MONOLOQ orders', s: 'Every MONOLOQ online order. Decide where each item comes from: the warehouse (H) or a store.', i: 'list', g: 'slate',
    how: ['Orders arrive by themselves; the day\'s list closes at 3 pm', 'Merchandiser: From H, or Order from a store', 'Warehouse: pack the H items, follow up the store ones'] };
  [['admin', 1], ['merch', 0], ['warehouse', 1]].forEach(([r, at]) => { if (!ROLES[r].tabs.includes('mnq')) ROLES[r].tabs.splice(at, 0, 'mnq'); });
  VIEWS.mnq = vMnq;
  const _fbar = fbar; fbar = function () { return S.tab === 'mnq' ? '' : _fbar.apply(this, arguments); };   // brand / date filters do not apply here

  /* ---------- dates in SG time ---------- */
  const sgDate = t => new Date(t + 8 * 3600e3).toISOString().slice(0, 10);
  function batchOf(iso) { const t = Date.parse(iso), h = new Date(t + 8 * 3600e3).getUTCHours(); return sgDate(h >= 15 ? t + 864e5 : t); }
  const todayBatch = () => batchOf(new Date().toISOString());
  const lastBatches = () => Array.from({ length: DAYS }, (_, k) => sgDate(Date.parse(todayBatch() + 'T12:00:00+08:00') - k * 864e5 - 8 * 3600e3 + 8 * 3600e3));
  const sgTime = iso => { const d = new Date(Date.parse(iso) + 8 * 3600e3); return d.getUTCDate() + ' ' + MON[d.getUTCMonth()] + ' ' + String(d.getUTCHours()).padStart(2, '0') + ':' + String(d.getUTCMinutes()).padStart(2, '0'); };
  const dayLabel = b => { const d = new Date(b + 'T00:00:00Z'); return (b === todayBatch() ? 'Today · ' : '') + d.getUTCDate() + ' ' + MON[d.getUTCMonth()]; };

  /* ---------- data ---------- */
  function fromDoc(id, d) {
    let items = [], shop = {}, st = {};
    try { items = JSON.parse(d.items || '[]'); } catch (e) {}
    try { shop = JSON.parse(d.shop || '{}'); } catch (e) {}
    try { st = d.j ? JSON.parse(d.j) : {}; } catch (e) {}
    const o = O.clean({ id, cty: d.cty, order: d.order, createdAt: d.createdAt, batch: d.batch, items, shop, lines: st.lines || [], log: st.log || [] });
    o.items.forEach((_, i) => { o.lines[i] = o.lines[i] || { src: '', store: '', status: 'new', wh: '', md: '' }; });
    savedJ.set(id, O.json({ lines: o.lines, log: o.log }));
    return o;
  }
  function start() {
    stop();
    if (O.TEST) { MNQ = testOrders(); return; }
    const db = O.db(), admin = S.me.role === 'Administrator';
    const ctys = admin ? ['SG', 'MY'] : S.me.cty.filter(c => c === 'SG' || c === 'MY');
    const byId = new Map(), two = new Map();
    const apply = () => { MNQ = [...new Map([...two.values()].flat().map(o => [o.id, o])).values()]; O.safeRender(); };
    ctys.forEach(c => {
      [['recent', db.collection('mnq').where('cty', '==', c).where('batch', 'in', lastBatches())],
       ['open', db.collection('mnq').where('cty', '==', c).where('shopOpen', '==', 'Y')]].forEach(([k, q]) => {
        unsub.push(q.onSnapshot(s => { two.set(c + k, s.docs.map(d => fromDoc(d.id, d.data()))); apply(); }, e => console.warn('mnq', e.code)));
      });
    });
    byId.clear();
  }
  function stop() { unsub.forEach(f => f()); unsub = []; MNQ = []; savedJ.clear(); }
  O.hooks.push({ start, stop });

  function save(o) {
    const j = O.json({ lines: o.lines, log: o.log });
    if (savedJ.get(o.id) === j) return; savedJ.set(o.id, j);
    if (O.TEST) return;
    O.db().collection('mnq').doc(o.id).update({ j, updatedBy: O.uid(), updatedAt: O.ts() }).catch(e => console.warn('mnq save', e.code));
  }
  function note(o, i, x) {
    const who = ROLES[S.role].name;
    o.log.push({ t: now(), w: who, n: S.me ? S.me.n : '', i, x });
    AUDIT.unshift({ t: now(), w: who, n: S.me ? S.me.n : '', x: (o.items[i] ? o.items[i].sku + ': ' : '') + x, o: o.order, cty: o.cty });
  }

  /* ---------- line state ---------- */
  const closedByShop = o => o.shop.cancelled ? 'Cancelled in Shopify' : o.shop.fulfilment === 'FULFILLED' ? 'Fulfilled in Shopify' : '';
  function lineState(o, i) {
    const l = o.lines[i], it = o.items[i], cl = closedByShop(o);
    if (cl) return [cl, 'grey', 'closed'];
    if (it && it.open === 0) return ['Fulfilled in Shopify', 'grey', 'closed'];
    if (l.status === 'done') return ['Packed', 'green', 'closed'];
    if (l.status === 'case') return ['No stock: on the Warehouse list', 'red', 'closed'];
    if (l.status === 'pick') return ['Pick from H', 'amber', 'wh'];
    if (l.status === 'transfer') return ['Ordered from ' + (l.store || 'store'), 'blue', 'wh'];
    if (l.status === 'nf') return ['Not found at H', 'red', 'md'];
    if (l.status === 'tfail') return [(l.lastStore || 'Store') + ' can\'t send', 'red', 'md'];
    return ['To check', 'amber', 'md'];
  }
  const storesFor = cty => { const all = (STORES[cty] || []).filter(storeOpen).map(scode); const m = all.filter(k => k[0] === 'M');
    return [COMBO[cty]].concat(m).filter((k, j, a) => k && a.indexOf(k) === j); };   // MONOLOQ stores only (30 Dec, user)

  /* ---------- SWIMS stock beside each item (daily feed) ---------- */
  const qtyAt = (c, k) => { const l = c.locs.find(x => x[0] !== 'Warehouse (H)' && scode(x[0]) === k); return l ? l[1] : 0; };
  function stockCell(o, it) {
    const c = O.stockOf(o.cty, it.sku); if (c.stk !== 'ok') return '<span class="mut">' + (c.stk === 'load' ? '…' : '–') + '</span>';
    const k = COMBO[o.cty], oth = c.locs.slice(1).filter(l => scode(l[0]) !== k && scode(l[0])[0] === 'M' && storeOpen(l[0]) && l[1] > 0), n = oth.reduce((a, l) => a + l[1], 0);
    return `<span style="white-space:nowrap">H <b>${c.locs[0][1]}</b> · ${k} <b>${qtyAt(c, k)}</b></span><br><span class="small mut" title="${esc(oth.map(l => l[0] + ': ' + l[1]).join(', '))}">other stores ${n}</span>`;
  }
  function storeOpts(o, it) {
    const c = O.stockOf(o.cty, it.sku), ok = c.stk === 'ok', a = storesFor(o.cty).map(k => [k, ok ? qtyAt(c, k) : null]);
    if (ok) a.sort((x, y) => (y[1] > 0) - (x[1] > 0) || y[1] - x[1]);
    return a.map(([k, n]) => `<option value="${k}">${esc(sname(k))}${n == null ? '' : ' · ' + n + ' pcs'}</option>`).join('');
  }

  /* ---------- the page ---------- */
  function vMnq() {
    const isWh = S.role === 'warehouse', isMd = S.role === 'merch' || S.role === 'admin';
    S.mnqDay = S.mnqDay || todayBatch(); S.mnqF = S.mnqF || (isWh ? 'wh' : 'md');
    const mine = MNQ.filter(o => o.cty === S.cty);
    const rows = [];
    mine.forEach(o => o.items.forEach((it, i) => rows.push({ o, i, it, s: lineState(o, i) })));
    const inDay = r => S.mnqDay === 'open' ? r.s[2] !== 'closed' : r.o.batch === S.mnqDay;
    const cnt = f => rows.filter(r => inDay(r) && (f === 'all' || r.s[2] === f)).length;
    const shown = rows.filter(r => inDay(r) && (S.mnqF === 'all' || r.s[2] === S.mnqF))
      .sort((a, b) => (a.o.createdAt || '').localeCompare(b.o.createdAt || '') || a.i - b.i);
    const openOld = rows.filter(r => r.s[2] !== 'closed' && r.o.batch < todayBatch()).length;
    const days = lastBatches().map(b => [b, dayLabel(b) + ' (' + new Set(rows.filter(r => r.o.batch === b).map(r => r.o.id)).size + ')']);
    const cutoff = (() => { const d = new Date(Date.parse(todayBatch() + 'T00:00:00Z')); return 'Today\'s list = orders from 3 pm yesterday to 3 pm today (SG time). Orders after 3 pm go to tomorrow\'s list.'; })();
    const store = COMBO[S.cty];

    return `<div class="row" style="margin-bottom:10px;flex-wrap:wrap;gap:8px">
      <select class="inp" data-mnqday style="margin:0;width:auto">${days.map(([b, l]) => `<option value="${b}" ${S.mnqDay === b ? 'selected' : ''}>${esc(l)}</option>`).join('')}<option value="open" ${S.mnqDay === 'open' ? 'selected' : ''}>Everything still open (${openOld} from earlier days)</option></select>
      ${seg('mnqF', [['md', 'Merchandiser to do (' + cnt('md') + ')'], ['wh', 'Warehouse to do (' + cnt('wh') + ')'], ['closed', 'Done (' + cnt('closed') + ')'], ['all', 'All (' + cnt('all') + ')']])}
      <span class="sp"></span><button class="btn" data-act="mnqrefresh" ${S.mnqBusy ? 'disabled' : ''}>${S.mnqBusy ? 'Refreshing…' : '↻ Refresh from Shopify'}</button></div>
    <p class="small mut" style="margin:0 0 10px">${cutoff} Online ${ctyName(S.cty)} sells <b>H + ${esc(sname(store))}</b> together, so every item needs a decision.${S.mnqMsg ? ' <b>' + esc(S.mnqMsg) + '</b>' : ''}</p>
    ${openOld && S.mnqDay !== 'open' ? `<div class="m-err" style="margin:0 0 10px">${openOld} item${openOld > 1 ? 's' : ''} from earlier days still open. <a class="lnk" data-act="mnqopen">Show them</a></div>` : ''}
    <div class="card tw" style="padding:4px"><table class="wt"><thead><tr><th>Ordered</th><th>Order</th><th>Item</th><th class="num">Qty</th><th>Stock in SWIMS</th><th>From</th><th>Status</th><th>Warehouse remark</th><th>To do</th></tr></thead><tbody>
    ${shown.map(({ o, i, it, s }) => { const l = o.lines[i], k = o.id + ':' + i;
      const from = l.src === 'H' ? chip('H (warehouse)', 'amber') : l.src === 'store' ? chip(sname(l.store || ''), 'blue') : '<span class="mut">–</span>';
      let todo = '<span class="mut small">' + (s[2] === 'closed' ? 'closed' : 'wait') + '</span>';
      if (s[2] === 'md' && isMd) todo = S.mnqPick === k
        ? `<div class="td-stack"><select class="inp" id="mnqStore" style="margin:0;min-width:150px"><option value="">Choose a store</option>${storeOpts(o, it)}</select>
            <button class="btn sm ok" data-act="mnqstore" data-k="${k}">Ordered</button><button class="btn sm" data-act="mnqcancel">Back</button></div>`
        : `<div class="td-stack">${l.status === 'nf' ? '' : `<button class="btn sm ok" data-act="mnqh" data-k="${k}">From H</button>`}<button class="btn sm" data-act="mnqpick" data-k="${k}">Order from store</button><button class="btn sm no" data-act="mnqnone" data-k="${k}">No stock anywhere</button></div>`;
      if (s[2] === 'wh' && (isWh || S.role === 'admin')) todo = l.status === 'pick'
        ? (S.mnqNf === k ? `<div class="td-stack"><input class="inp" id="mnqWhy" placeholder="Remark, e.g. SWIMS shows 1 at H-03-05, not there" style="margin:0;min-width:200px"><button class="btn sm no" data-act="mnqnf" data-k="${k}">Send to Merchandiser</button><button class="btn sm" data-act="mnqcancel">Back</button></div>`
          : todoSel(k, 'mnqauto', [['mnqdone', 'Packed'], ['mnqnfask', 'Not found at H']]))
        : todoSel(k, 'mnqauto', [['mnqdone', 'Arrived, packed'], ['mnqtfail', 'Store can\'t send, back to Merchandiser']]);
      return `<tr><td style="white-space:nowrap">${esc(sgTime(o.createdAt))}</td><td><b>${esc(o.order)}</b></td><td><span class="mono">${esc(it.sku)}</span><br><span class="small mut clip" title="${esc(it.d)}">${esc(it.d)}</span></td><td class="num">${it.q}</td><td>${stockCell(o, it)}</td>
        <td>${from}</td><td>${chip(s[0], s[1])}${l.md ? `<span class="small clip" title="${esc(l.md)}">${esc(l.md)}</span>` : ''}</td><td>${l.wh ? `<span class="small clip" title="${esc(l.wh)}">${esc(l.wh)}</span>` : '<span class="mut">–</span>'}</td><td>${todo}</td></tr>`; }).join('')
      || `<tr><td colspan="9" class="mut ctr" style="padding:22px">${MNQ.length ? 'Nothing here.' : 'No MONOLOQ orders yet. They appear by themselves after 3 pm, or press Refresh.'}</td></tr>`}
    </tbody></table></div>
    <p class="small mut">"No stock anywhere" puts the order on the Warehouse page. When the warehouse selects "Out of stock", it goes to Customer Service, who contacts the customer.</p>`;
  }

  /* ---------- buttons ---------- */
  const find = k => { const [id, i] = String(k).split(':'); const o = MNQ.find(x => x.id === id); return o ? [o, +i] : [null, -1]; };
  const act = fn => (_, t) => { const [o, i] = find(t.dataset.k); if (!o) return; const r = fn(o, i, o.lines[i]); save(o); O.sync(); return r; };
  ACT.mnqpick = (_, t) => { S.mnqPick = t.dataset.k; S.mnqNf = null; };
  ACT.mnqnfask = (_, t) => { S.mnqNf = t.dataset.k; S.mnqPick = null; };
  /* the item may have been changed by someone else while the choice was waiting: then nothing is saved */
  ACT.mnqauto = (k, v) => { const [o, i] = find(k); if (!o || closedByShop(o)) return; const st = o.lines[i].status;
    if ((v === 'mnqdone' && (st === 'pick' || st === 'transfer')) || (v === 'mnqnfask' && st === 'pick') || (v === 'mnqtfail' && st === 'transfer')) ACT[v](null, { dataset: { k } }); };
  ACT.mnqcancel = () => { S.mnqPick = null; S.mnqNf = null; };
  ACT.mnqopen = () => { S.mnqDay = 'open'; S.mnqF = 'all'; };
  ACT.mnqh = act((o, i, l) => { Object.assign(l, { src: 'H', store: '', status: 'pick', md: '' }); note(o, i, 'From H. Sent to Warehouse to pick.'); });
  ACT.mnqstore = act((o, i, l) => { const st = val('mnqStore'); if (!need('mnqStore')) return false;
    Object.assign(l, { src: 'store', store: st, status: 'transfer', md: 'Ordered from ' + sname(st) + '.' }); S.mnqPick = null;
    note(o, i, 'Ordered from ' + sname(st) + '. Warehouse to follow up.'); });
  ACT.mnqdone = act((o, i, l) => { const was = l.status; l.status = 'done'; note(o, i, was === 'transfer' ? 'Arrived from ' + sname(l.store) + '. Packed.' : 'Picked from H. Packed.'); });
  ACT.mnqnf = act((o, i, l) => { const why = val('mnqWhy'); Object.assign(l, { status: 'nf', wh: why || 'Not found at H.' }); S.mnqNf = null;
    note(o, i, 'Not found at H.' + (why ? ' Remark: ' + why : '') + ' Back to Merchandiser.'); });
  ACT.mnqtfail = act((o, i, l) => { Object.assign(l, { status: 'tfail', lastStore: l.store, src: '', md: sname(l.store) + ' could not send it.' }); note(o, i, sname(l.lastStore) + ' could not send it. Back to Merchandiser.'); });
  ACT.mnqnone = function (_, t) {
    const [o, i] = find(t.dataset.k); if (!o) return;
    S.mnqMsg = 'Opening a case for ' + o.order + '…';
    O.post('order', { order: o.order, store: 'MONOLOQ_' + o.cty }).then(res => {
      if (!res.ok) { S.mnqMsg = res.error; O.safeRender(); return; }
      const x = O.clean(res.order), sku = o.items[i].sku, j = x.items.findIndex(it => it.sku === sku);
      const c = O.newCase(x, j < 0 ? 0 : j, '', 'Cannot find item', 'search', 'Merchandiser', 'MONOLOQ: no stock at H or in any store. Sent to Warehouse to confirm.');
      Object.assign(c, { mdOos: true, searchLoc: 'HQ warehouse', mdRemark: 'No stock anywhere.' });
      Object.assign(o.lines[i], { status: 'case' }); note(o, i, 'No stock anywhere. Sent to the Warehouse page to confirm.');
      save(o); O.sync(); S.mnqMsg = 'Case opened for ' + o.order + '. It is on the Warehouse page to confirm.'; O.safeRender();
    }).catch(() => { S.mnqMsg = 'Could not reach Shopify. Try again.'; O.safeRender(); });
  };
  ACT.mnqrefresh = function () {
    S.mnqBusy = true; S.mnqMsg = '';
    O.post('mnqRefresh').then(r => { S.mnqBusy = false; if (!r.ok) { S.mnqMsg = r.error; } else { const a = r.result || {}; const n = k => (a[k] || {}).added || 0;
      S.mnqMsg = 'Up to date. New: SG ' + n('MONOLOQ_SG') + ', MY ' + n('MONOLOQ_MY') + '.'; if (O.TEST) MNQ = MNQ.concat([]); } O.safeRender(); })
      .catch(() => { S.mnqBusy = false; S.mnqMsg = 'Could not reach Shopify. Try again.'; O.safeRender(); });
  };
  document.addEventListener('change', e => { if (e.target.dataset && e.target.dataset.mnqday !== undefined) { S.mnqDay = e.target.value; render(); } });

  /* ---------- local test data (made up) ---------- */
  /* store orders for the Merchandiser's "Ordered from stores" list */
  O.mnqStore = cty => MNQ.filter(o => o.cty === cty).flatMap(o => o.items.flatMap((it, i) =>
    storeOrdersOf(o.log.filter(l => l.i === i), o.createdAt, o.lines[i].status === 'transfer' && !closedByShop(o)).map(x => Object.assign(x, { order: o.order, sku: it.sku, d: it.d, q: it.q }))));

  function testOrders() {
    const t = todayBatch(), at = h => new Date(Date.parse(t + 'T00:00:00+08:00') + h * 3600e3).toISOString();
    const mk = (id, cty, h, items, shop) => fromDoc(id, { cty, order: '#' + id, createdAt: at(h), batch: batchOf(at(h)), items: O.json(items), shop: O.json(shop || { fulfilment: 'UNFULFILLED' }), j: '' });
    return [mk('MTEST1SG', 'SG', 9, [{ sku: 'MFTEST1-NOI-M', d: 'Test pants, noir, M', q: 1, open: 1 }, { sku: 'MFTEST2-BLU-S', d: 'Test blouse, blue, S', q: 1, open: 1 }]),
      mk('MTEST2SG', 'SG', 11, [{ sku: 'MFTEST3-CRE-L', d: 'Test dress, cream, L', q: 2, open: 2 }]),
      mk('MTEST3SG', 'SG', -30, [{ sku: 'MFTEST4-BLK-M', d: 'Test top, black, M', q: 1, open: 1 }]),
      mk('MTEST4SG', 'SG', 10, [{ sku: 'MFTEST5-BLK-M', d: 'Test skirt, black, M', q: 1, open: 0 }], { fulfilment: 'FULFILLED' }),
      mk('MTEST5MY', 'MY', 8, [{ sku: 'MFTEST6-NOI-S', d: 'Test coat, noir, S', q: 1, open: 1 }])];
  }
})();
