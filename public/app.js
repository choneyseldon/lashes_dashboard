import { createClient } from 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm';
import { SUPABASE_URL, SUPABASE_KEY, CURRENCY, LOW_STOCK } from './config.js';

const sb = createClient(SUPABASE_URL, SUPABASE_KEY);
const BUCKET = 'product-photos';
const TZ = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

// ---------- order stages ----------
// Delivery: pending -> ready -> out_for_delivery -> (completed)
// Pickup:   pending -> ready_for_pickup -> (completed)
const TABS = [
  { key: 'pending', status: 'pending',          label: 'Pending',          color: '#c98a1b' },
  { key: 'ready',   status: 'ready',            label: 'Ready',            color: '#2d5ea8' },
  { key: 'out',     status: 'out_for_delivery', label: 'Out for delivery', color: '#b0466f' },
  { key: 'pickup',  status: 'ready_for_pickup', label: 'Pickup',           color: '#6b4bb5' },
];
const STATUS_LABEL = {
  pending: 'Pending', ready: 'Ready', out_for_delivery: 'Out for delivery', ready_for_pickup: 'Ready for pickup',
};
const STATUS_FOR = { pickup: ['pending', 'ready_for_pickup'], delivery: ['pending', 'ready', 'out_for_delivery'] };
const tabOfStatus = (s) => TABS.find((t) => t.status === s);

function nextStep(o) {
  if (o.fulfillment === 'pickup') {
    return o.status === 'pending'
      ? { to: 'ready_for_pickup', label: 'Ready for pickup' }
      : { complete: true, label: 'Picked up' };
  }
  if (o.status === 'pending') return { to: 'ready', label: 'Mark ready' };
  if (o.status === 'ready') return { to: 'out_for_delivery', label: 'Send out' };
  return { complete: true, label: 'Delivered' };
}

const state = { products: [], orders: [], stats: null, view: 'dashboard', tab: 'pending', channel: null };

// ---------- helpers ----------
const $ = (sel) => document.querySelector(sel);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
));
const num = (n) => Number(n || 0).toLocaleString(undefined, { maximumFractionDigits: 2 });
const money = (n) => `${CURRENCY} ${num(n)}`;
const photoUrl = (path) => (path ? sb.storage.from(BUCKET).getPublicUrl(path).data.publicUrl : '');
const productById = (id) => state.products.find((p) => p.id === id);
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

function orderTotal(items) {
  const priced = items.filter((i) => i.unit_price != null);
  return priced.length ? priced.reduce((s, i) => s + Number(i.unit_price) * i.quantity, 0) : null;
}

function timeAgo(ts) {
  const mins = Math.round((Date.now() - new Date(ts)) / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins} min ago`;
  const hrs = Math.round(mins / 60);
  if (hrs < 24) return `${hrs} hr${hrs === 1 ? '' : 's'} ago`;
  const days = Math.round(hrs / 24);
  if (days < 7) return `${days} day${days === 1 ? '' : 's'} ago`;
  return new Date(ts).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
}

let toastTimer;
function toast(msg, bad = false) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.toggle('bad', bad);
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 3200);
}

function friendlyError(err) {
  const msg = err?.message || String(err);
  if (/order_items|dashboard_stats|ready_for_pickup|function .* does not exist/i.test(msg)) {
    return 'The database needs the latest update. Run the newest file in supabase/migrations in the Supabase SQL Editor.';
  }
  if (err?.code === '23503') return msg.includes('open order') ? msg : 'This lash style is in an open order. Finish or cancel it first.';
  if (/Failed to fetch|NetworkError|Load failed/i.test(msg)) return 'No connection. Check your internet and try again.';
  return msg;
}

function thumb(path, cls = 'thumb') {
  return path
    ? `<img class="${cls}" src="${esc(photoUrl(path))}" alt="" loading="lazy">`
    : `<div class="${cls} placeholder"><svg><use href="#i-lash"/></svg></div>`;
}

// Shrinks photos before upload so the free storage lasts longer.
async function resizeImage(file, max = 1200) {
  try {
    const bmp = await createImageBitmap(file);
    const scale = Math.min(1, max / Math.max(bmp.width, bmp.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(bmp.width * scale);
    canvas.height = Math.round(bmp.height * scale);
    canvas.getContext('2d').drawImage(bmp, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise((res) => canvas.toBlob(res, 'image/jpeg', 0.85));
    if (blob) return { blob, ext: 'jpg', type: 'image/jpeg' };
  } catch { /* fall back to the original file */ }
  const ext = (file.name.split('.').pop() || 'jpg').toLowerCase();
  return { blob: file, ext, type: file.type };
}

// ---------- auth ----------
async function showView(session) {
  if (!session) {
    teardownRealtime();
    $('#app-view').classList.add('hidden');
    $('#login-view').classList.remove('hidden');
    return;
  }
  const { data: ok, error } = await sb.rpc('is_admin');
  if (error || !ok) {
    await sb.auth.signOut();
    $('#login-error').textContent = 'This account is not an admin.';
    return;
  }
  $('#user-email').textContent = session.user.email;
  $('#login-view').classList.add('hidden');
  $('#app-view').classList.remove('hidden');
  route();
  await loadAll();
  setupRealtime();
}

$('#login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  const btn = f.querySelector('button');
  btn.disabled = true;
  $('#login-error').textContent = '';
  const { error } = await sb.auth.signInWithPassword({ email: f.email.value.trim(), password: f.password.value });
  btn.disabled = false;
  if (error) $('#login-error').textContent = 'Wrong email or password.';
});

const signOut = () => sb.auth.signOut();
$('#logout').addEventListener('click', signOut);
$('#mobile-logout').addEventListener('click', signOut);

let lastUserId = 'unset';
sb.auth.onAuthStateChange((_event, session) => {
  // Token refreshes fire this too; only re-render when the user changes.
  const uid = session?.user?.id;
  if (uid === lastUserId) return;
  lastUserId = uid;
  setTimeout(() => showView(session), 0);
});

// ---------- data ----------
async function loadAll() {
  const [p, o, s] = await Promise.all([
    sb.from('products').select('*').order('name'),
    sb.from('orders').select('*, order_items(*)').neq('status', 'completed').order('created_at', { ascending: true }),
    sb.rpc('dashboard_stats', { p_tz: TZ }),
  ]);
  // Show whatever loaded; never blank the screen because one part failed.
  const problems = [p.error, o.error, s.error].filter(Boolean);
  if (!p.error) state.products = p.data;
  if (!o.error) state.orders = o.data.map((x) => ({ ...x, order_items: [...(x.order_items ?? [])].sort((a, b) => a.id - b.id) }));
  state.stats = s.error ? null : s.data;
  showBanner(problems.length ? friendlyError(o.error || p.error || s.error) : '');
  renderAll();
}

function showBanner(msg) {
  const b = $('#banner');
  b.textContent = msg ? `${msg} Your data is safe. It just can't be shown until this is fixed.` : '';
  b.classList.toggle('hidden', !msg);
}

let reloadTimer;
function scheduleReload() {
  clearTimeout(reloadTimer);
  reloadTimer = setTimeout(loadAll, 350);
}

function setupRealtime() {
  teardownRealtime();
  state.channel = sb.channel('lash-admin');
  for (const table of ['products', 'orders', 'order_items']) {
    state.channel.on('postgres_changes', { event: '*', schema: 'public', table }, scheduleReload);
  }
  state.channel.subscribe();
}

function teardownRealtime() {
  if (state.channel) sb.removeChannel(state.channel);
  state.channel = null;
}

document.addEventListener('visibilitychange', () => {
  if (!document.hidden && !$('#app-view').classList.contains('hidden')) loadAll();
});

// ---------- routing ----------
const VIEWS = {
  dashboard: { title: 'Dashboard', action: 'New order' },
  orders: { title: 'Orders', action: 'New order' },
  products: { title: 'Lash styles', action: 'New lash style' },
};

function route() {
  const [view, sub] = location.hash.replace(/^#/, '').split('/');
  state.view = VIEWS[view] ? view : 'dashboard';
  if (state.view === 'orders' && TABS.some((t) => t.key === sub)) state.tab = sub;

  for (const v of Object.keys(VIEWS)) $(`#view-${v}`).classList.toggle('hidden', v !== state.view);
  document.querySelectorAll('[data-view]').forEach((a) => a.classList.toggle('active', a.dataset.view === state.view));
  $('#page-title').textContent = VIEWS[state.view].title;
  $('#primary-action span').textContent = VIEWS[state.view].action;
  $('#tooltip').classList.remove('show');
  renderAll();
  window.scrollTo({ top: 0 });
}
window.addEventListener('hashchange', route);

$('#primary-action').addEventListener('click', () => {
  if (state.view === 'products') return openProductForm();
  if (!state.products.length) return toast('Add a lash style first.', true);
  openOrderForm();
});

document.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', () => b.closest('dialog').close()));

function renderAll() {
  const open = state.orders.length;
  for (const id of ['#nav-order-count', '#bnav-order-count']) {
    const el = $(id);
    el.textContent = open;
    el.toggleAttribute('data-zero', open === 0);
  }
  const sub = {
    dashboard: new Date().toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' }),
    orders: `${plural(open, 'open order')}`,
    products: `${plural(state.products.length, 'style')} · ${num(state.products.reduce((s, p) => s + p.stock, 0))} lashes in stock`,
  };
  $('#page-sub').textContent = sub[state.view];

  if (state.view === 'dashboard') renderDashboard();
  if (state.view === 'orders') renderOrders();
  if (state.view === 'products') renderProducts();
}

// ---------- dashboard ----------
function renderDashboard() {
  const st = state.stats;
  const per = st?.periods ?? {};
  const pendingCount = state.orders.filter((o) => o.status === 'pending').length;
  const card = (cls, label, value, sub) => `
    <div class="card stat ${cls}"><span class="label">${label}</span><span class="value">${value}</span><span class="sub">${sub}</span></div>`;
  const periodSub = (p) => (p ? `${plural(p.orders, 'order')} · ${plural(Number(p.items), 'lash')}` : '—');

  $('#stats').innerHTML = [
    card('hero', "Today's sales", money(per.today?.revenue), periodSub(per.today)),
    card('', 'This week', money(per.week?.revenue), periodSub(per.week)),
    card('', 'This month', money(per.month?.revenue), periodSub(per.month)),
    card('', 'Open orders', state.orders.length, `${pendingCount} waiting to prepare`),
  ].join('');

  $('#pipeline').innerHTML = TABS.map((t) => {
    const n = state.orders.filter((o) => o.status === t.status).length;
    return `<a class="stage" href="#orders/${t.key}">
      <span class="t"><span class="dot" style="background:${t.color}"></span>${t.label}</span>
      <span class="n">${n}</span></a>`;
  }).join('');

  renderChart(st?.daily ?? []);

  const low = state.products.filter((p) => p.stock <= LOW_STOCK).sort((a, b) => a.stock - b.stock).slice(0, 6);
  $('#low-stock').innerHTML = low.length ? low.map((p) => `
    <div class="mini">${thumb(p.photo_path)}
      <div class="grow"><div class="title">${esc(p.name)}</div><div class="meta">${p.price != null ? esc(money(p.price)) : 'No price'}</div></div>
      <span class="stock-flag ${p.stock ? 'low' : ''}">${p.stock ? `${p.stock} left` : 'Out of stock'}</span>
    </div>`).join('') : '<p class="empty small">All styles are well stocked.</p>';

  const top = st?.top ?? [];
  $('#top-styles').innerHTML = top.length ? top.map((t, i) => {
    const p = productById(t.product_id);
    return `<div class="mini"><span class="rank">${i + 1}</span>${thumb(p?.photo_path)}
      <div class="grow"><div class="title">${esc(t.name)}</div><div class="meta">${plural(Number(t.items), 'lash')} sold</div></div>
      <span class="right">${esc(money(t.revenue))}</span></div>`;
  }).join('') : '<p class="empty small">Sales will show here once orders are completed.</p>';

  const recent = st?.recent ?? [];
  $('#recent').innerHTML = recent.length ? recent.map((r) => `
    <div class="mini">
      <div class="grow"><div class="title">${esc(r.customer_name)} <span class="badge ${r.fulfillment}">${r.fulfillment}</span></div>
        <div class="meta">${esc((r.items ?? []).map((i) => `${i.name} × ${i.quantity}`).join(', '))} · ${esc(timeAgo(r.completed_at))}</div></div>
      <span class="right">${esc(money(r.total))}</span>
    </div>`).join('') : '<p class="empty small">No completed orders yet.</p>';

  if (!st) $('#chart').innerHTML = '<p class="empty small">Sales numbers are unavailable. The database may need the latest update.</p>';
}

function niceMax(v) {
  if (v <= 0) return 1;
  const p = 10 ** Math.floor(Math.log10(v));
  return [1, 2, 2.5, 5, 10].map((m) => m * p).find((m) => m >= v);
}

function parseDay(s) {
  const [y, m, d] = s.slice(0, 10).split('-').map(Number);
  return new Date(y, m - 1, d);
}

function renderChart(daily) {
  const byRevenue = daily.some((d) => Number(d.revenue) > 0);
  const val = (d) => Number(byRevenue ? d.revenue : d.items);
  const fmt = (v) => (byRevenue ? money(v) : plural(v, 'lash'));
  const max = niceMax(Math.max(0, ...daily.map(val)));
  const total = daily.reduce((s, d) => s + val(d), 0);
  $('#chart-total').textContent = `Total ${fmt(total)}`;

  const yFmt = (v) => (byRevenue ? num(v) : v);
  $('#chart').innerHTML = `
    <div class="chart-y"><span>${yFmt(max)}</span><span>${yFmt(max / 2)}</span><span>0</span></div>
    <div class="chart-plot">
      <div class="chart-grid"><i></i><i></i><i></i></div>
      <div class="bars">${daily.map((d, i) => {
        const v = val(d);
        const h = (v / max) * 100;
        return `<button type="button" class="bar-col" data-i="${i}" aria-label="${esc(parseDay(d.day).toDateString())}: ${esc(fmt(v))}">
          <span class="bar ${v === 0 ? 'zero' : ''} ${i === daily.length - 1 ? 'today' : ''}" style="height:${h}%"></span></button>`;
      }).join('')}</div>
    </div>
    <div class="chart-x">${daily.map((d, i) => {
      const dt = parseDay(d.day);
      const showMonth = i === 0 || dt.getDate() === 1;
      return `<span>${dt.toLocaleDateString(undefined, showMonth ? { day: 'numeric', month: 'short' } : { day: 'numeric' })}</span>`;
    }).join('')}</div>
    <table class="sr-only"><caption>Sales per day</caption><tr><th>Day</th><th>${byRevenue ? 'Sales' : 'Lashes'}</th></tr>
      ${daily.map((d) => `<tr><td>${esc(parseDay(d.day).toDateString())}</td><td>${esc(fmt(val(d)))}</td></tr>`).join('')}</table>`;

  const tip = $('#tooltip');
  const show = (el) => {
    const d = daily[Number(el.dataset.i)];
    const r = el.getBoundingClientRect();
    tip.innerHTML = `<b>${esc(fmt(val(d)))}</b>${esc(parseDay(d.day).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' }))}${byRevenue ? ` · ${esc(plural(Number(d.items), 'lash'))}` : ''}`;
    const barTop = el.querySelector('.bar').getBoundingClientRect().top;
    tip.style.left = `${Math.min(Math.max(r.left + r.width / 2, 70), window.innerWidth - 70)}px`;
    tip.style.top = `${Math.max(barTop, r.top + 20)}px`;
    tip.classList.add('show');
  };
  const hide = () => tip.classList.remove('show');
  document.querySelectorAll('.bar-col').forEach((el) => {
    el.addEventListener('mouseenter', () => show(el));
    el.addEventListener('focus', () => show(el));
    el.addEventListener('click', () => show(el));
    el.addEventListener('mouseleave', hide);
    el.addEventListener('blur', hide);
  });
}

// ---------- orders ----------
function renderOrders() {
  const counts = Object.fromEntries(TABS.map((t) => [t.key, state.orders.filter((o) => o.status === t.status).length]));
  $('#status-tabs').innerHTML = TABS.map((t) => `
    <a class="status-tab ${state.tab === t.key ? 'active' : ''}" role="tab" aria-selected="${state.tab === t.key}" href="#orders/${t.key}">
      <span class="dot" style="background:${t.color}"></span>${t.label}<span class="count">${counts[t.key]}</span></a>`).join('');

  const tab = TABS.find((t) => t.key === state.tab);
  const q = $('#order-search').value.trim().toLowerCase();
  const list = state.orders.filter((o) => {
    if (o.status !== tab.status) return false;
    if (!q) return true;
    const names = o.order_items.map((i) => i.product_name).join(' ');
    return `${o.customer_name} ${o.contact_number} ${o.location ?? ''} ${names}`.toLowerCase().includes(q);
  });

  const box = $('#orders-list');
  if (!list.length) {
    const msg = q ? 'No orders match your search.' : {
      pending: 'New orders will appear here.',
      ready: 'Delivery orders that are packed and ready go here.',
      out: 'Orders on their way to the customer go here.',
      pickup: 'Pickup orders waiting for the customer go here.',
    }[tab.key];
    box.innerHTML = `<div class="card empty"><strong>Nothing in ${esc(tab.label)}</strong>${esc(msg)}</div>`;
    return;
  }

  box.innerHTML = list.map((o) => {
    const total = orderTotal(o.order_items);
    const step = nextStep(o);
    return `
    <article class="card order" data-id="${o.id}">
      <div class="order-top">
        <div><div class="order-name">${esc(o.customer_name)}</div><div class="order-age">${esc(timeAgo(o.created_at))}</div></div>
        <div class="badges"><span class="badge ${o.fulfillment}">${o.fulfillment}</span></div>
      </div>
      <div class="order-info">
        <div><svg><use href="#i-phone"/></svg><a href="tel:${esc(o.contact_number)}">${esc(o.contact_number)}</a></div>
        ${o.location ? `<div><svg><use href="#i-pin"/></svg><span>${esc(o.location)}</span></div>` : ''}
        ${o.notes ? `<div><svg><use href="#i-note"/></svg><span>${esc(o.notes)}</span></div>` : ''}
      </div>
      <div class="order-items">
        ${o.order_items.map((i) => {
          const p = productById(i.product_id);
          return `<div class="order-item">${thumb(p?.photo_path)}
            <span class="name">${esc(i.product_name)}</span><span class="qty">× ${i.quantity}</span>
            <span class="amt">${i.unit_price != null ? esc(money(i.unit_price * i.quantity)) : ''}</span></div>`;
        }).join('')}
        ${total != null ? `<div class="order-total"><span>Total</span><span>${esc(money(total))}</span></div>` : ''}
      </div>
      <div class="order-actions">
        <button class="btn ${step.complete ? 'ok' : 'primary'} small next" data-act="next">${step.label}</button>
        <select data-act="move" aria-label="Move to stage">
          ${STATUS_FOR[o.fulfillment].map((s) => `<option value="${s}" ${s === o.status ? 'selected' : ''}>${s === o.status ? tabOfStatus(s).label : `Move to ${tabOfStatus(s).label}`}</option>`).join('')}
        </select>
      </div>
      <div class="order-sub">
        <button class="btn ghost small" data-act="edit">Edit order</button>
        <button class="btn ghost small danger" data-act="cancel">Cancel order</button>
      </div>
    </article>`;
  }).join('');
}

$('#order-search').addEventListener('input', renderOrders);

async function moveOrder(o, status) {
  const { error } = await sb.rpc('set_order_status', { p_id: o.id, p_status: status });
  if (error) { toast(friendlyError(error), true); return loadAll(); }
  o.status = status;
  toast(`Moved to ${tabOfStatus(status).label}`);
  renderAll();
}

$('#orders-list').addEventListener('change', (e) => {
  if (e.target.dataset.act !== 'move') return;
  const o = state.orders.find((x) => x.id === Number(e.target.closest('[data-id]').dataset.id));
  if (o && e.target.value !== o.status) moveOrder(o, e.target.value);
});

$('#orders-list').addEventListener('click', async (e) => {
  const btn = e.target.closest('button[data-act]');
  if (!btn) return;
  const o = state.orders.find((x) => x.id === Number(btn.closest('[data-id]').dataset.id));
  if (!o) return;

  if (btn.dataset.act === 'edit') return openOrderForm(o);

  if (btn.dataset.act === 'next') {
    const step = nextStep(o);
    if (!step.complete) return moveOrder(o, step.to);
    if (!confirm(`Mark ${o.customer_name}'s order as ${step.label.toLowerCase()}? It moves to sales history.`)) return;
    btn.disabled = true;
    const { error } = await sb.rpc('complete_order', { p_id: o.id });
    btn.disabled = false;
    if (error) return toast(friendlyError(error), true);
    toast(`${step.label}! Added to sales.`);
    return loadAll();
  }

  if (btn.dataset.act === 'cancel') {
    if (!confirm(`Cancel ${o.customer_name}'s order? The stock will be put back.`)) return;
    const { error } = await sb.rpc('cancel_order', { p_id: o.id });
    if (error) return toast(friendlyError(error), true);
    toast('Order cancelled, stock returned');
    return loadAll();
  }
});

// ---------- order form ----------
const orderForm = $('#order-form');
const orderDialog = $('#order-dialog');
let editing = null;     // order being edited, or null
let formItems = [];     // [{ product_id, quantity }]

// Stock the form may use for a style: shelf stock plus what this order already holds.
function available(productId) {
  const p = productById(productId);
  if (!p) return 0;
  const held = editing ? editing.order_items.filter((i) => i.product_id === productId).reduce((s, i) => s + i.quantity, 0) : 0;
  return p.stock + held;
}

function renderItemRows() {
  $('#item-rows').innerHTML = formItems.map((it, idx) => {
    const p = productById(it.product_id);
    const options = state.products.map((pr) => {
      const avail = available(pr.id);
      const disabled = avail === 0 && pr.id !== it.product_id;
      return `<option value="${pr.id}" ${pr.id === it.product_id ? 'selected' : ''} ${disabled ? 'disabled' : ''}>${esc(pr.name)} · ${avail} available</option>`;
    }).join('');
    const line = p?.price != null && it.quantity > 0 ? `${money(p.price)} × ${it.quantity} = ${money(p.price * it.quantity)}` : '';
    return `<div class="item-row" data-idx="${idx}">
      <select data-f="product" required aria-label="Lash style"><option value="">Choose a style…</option>${options}</select>
      <input data-f="qty" type="number" min="1" step="1" value="${it.quantity}" required inputmode="numeric" aria-label="Quantity">
      <button type="button" class="btn ghost icon-only" data-f="remove" aria-label="Remove style" ${formItems.length === 1 ? 'disabled' : ''}><svg><use href="#i-x"/></svg></button>
      <div class="line-amt">${esc(line)}</div>
    </div>`;
  }).join('');
  updateTotal();
}

function updateTotal() {
  const lines = formItems.map((it) => ({ p: productById(it.product_id), q: it.quantity })).filter((x) => x.p && x.q > 0);
  const priced = lines.filter((x) => x.p.price != null);
  const qty = lines.reduce((s, x) => s + x.q, 0);
  $('#order-total').textContent = priced.length
    ? `${money(priced.reduce((s, x) => s + x.p.price * x.q, 0))} · ${plural(qty, 'lash')}`
    : (qty ? plural(qty, 'lash') : '–');
}

$('#item-rows').addEventListener('change', (e) => {
  const row = e.target.closest('.item-row');
  if (!row) return;
  const it = formItems[Number(row.dataset.idx)];
  if (e.target.dataset.f === 'product') it.product_id = e.target.value ? Number(e.target.value) : null;
  if (e.target.dataset.f === 'qty') it.quantity = Math.max(1, Number(e.target.value) || 1);
  renderItemRows();
});
$('#item-rows').addEventListener('input', (e) => {
  if (e.target.dataset.f !== 'qty') return;
  formItems[Number(e.target.closest('.item-row').dataset.idx)].quantity = Number(e.target.value) || 0;
  updateTotal();
});
$('#item-rows').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-f=remove]');
  if (!btn || formItems.length === 1) return;
  formItems.splice(Number(btn.closest('.item-row').dataset.idx), 1);
  renderItemRows();
});
$('#add-item').addEventListener('click', () => {
  formItems.push({ product_id: null, quantity: 1 });
  renderItemRows();
  $('#item-rows .item-row:last-child select').focus();
});

function fulfillmentChanged() {
  const f = orderForm.fulfillment.value;
  orderForm.location.required = f === 'delivery';
  $('#location-hint').textContent = f === 'delivery' ? '(required for delivery)' : '(optional for pickup)';
  const sel = orderForm.status;
  const current = sel.value;
  sel.innerHTML = STATUS_FOR[f].map((s) => `<option value="${s}">${STATUS_LABEL[s]}</option>`).join('');
  const fitted = { pickup: { ready: 'ready_for_pickup', out_for_delivery: 'ready_for_pickup' }, delivery: { ready_for_pickup: 'ready' } }[f][current] ?? current;
  sel.value = STATUS_FOR[f].includes(fitted) ? fitted : 'pending';
}
orderForm.querySelectorAll('input[name=fulfillment]').forEach((r) => r.addEventListener('change', fulfillmentChanged));

function openOrderForm(o = null) {
  editing = o;
  orderForm.reset();
  $('#order-error').textContent = '';
  $('#order-form-title').textContent = o ? 'Edit order' : 'New order';
  $('#status-field').classList.toggle('hidden', !o);
  orderForm.status.innerHTML = '';

  if (o) {
    orderForm.customer_name.value = o.customer_name;
    orderForm.contact_number.value = o.contact_number;
    orderForm.fulfillment.value = o.fulfillment;
    orderForm.location.value = o.location ?? '';
    orderForm.notes.value = o.notes ?? '';
    formItems = o.order_items.map((i) => ({ product_id: i.product_id, quantity: i.quantity }));
  } else {
    formItems = [{ product_id: null, quantity: 1 }];
  }
  fulfillmentChanged();
  if (o) orderForm.status.value = o.status;
  renderItemRows();
  orderDialog.showModal();
}

orderForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = orderForm;
  const err = $('#order-error');
  err.textContent = '';

  const items = formItems.filter((it) => it.product_id);
  if (!items.length || items.length !== formItems.length) { err.textContent = 'Choose a lash style for every line.'; return; }
  if (items.some((it) => !(it.quantity >= 1))) { err.textContent = 'Quantity must be at least 1.'; return; }
  const totals = {};
  for (const it of items) totals[it.product_id] = (totals[it.product_id] || 0) + it.quantity;
  for (const [pid, qty] of Object.entries(totals)) {
    const avail = available(Number(pid));
    if (qty > avail) { err.textContent = `Only ${avail} of "${productById(Number(pid)).name}" available.`; return; }
  }

  const args = {
    p_customer_name: f.customer_name.value.trim(),
    p_contact_number: f.contact_number.value.trim(),
    p_fulfillment: f.fulfillment.value,
    p_location: f.location.value.trim(),
    p_notes: f.notes.value.trim(),
    p_items: items.map((it) => ({ product_id: it.product_id, quantity: it.quantity })),
  };
  const saveBtn = f.querySelector('button[type=submit]');
  saveBtn.disabled = true;
  const { error } = editing
    ? await sb.rpc('update_order', { p_id: editing.id, p_status: f.status.value, ...args })
    : await sb.rpc('place_order', args);
  saveBtn.disabled = false;
  if (error) { err.textContent = friendlyError(error); return; }

  orderDialog.close();
  const status = editing ? f.status.value : 'pending';
  toast(editing ? `Order updated · in ${tabOfStatus(status).label}` : 'Order added to Pending, stock updated');
  editing = null;
  loadAll();
});

// ---------- products ----------
function renderProducts() {
  const q = $('#product-search').value.trim().toLowerCase();
  const list = state.products.filter((p) => !q || `${p.name} ${p.description ?? ''}`.toLowerCase().includes(q));
  const grid = $('#products-grid');
  if (!list.length) {
    grid.innerHTML = state.products.length
      ? '<div class="card empty">No styles match your search.</div>'
      : '<div class="card empty"><strong>No lash styles yet</strong>Add your first style with a sample photo.</div>';
    return;
  }
  grid.innerHTML = list.map((p) => `
    <article class="card product" data-id="${p.id}">
      <div class="photo">${thumb(p.photo_path)}
        ${p.stock <= LOW_STOCK ? `<span class="stock-flag ${p.stock ? 'low' : ''}">${p.stock ? 'Low stock' : 'Out of stock'}</span>` : ''}
      </div>
      <div class="product-body">
        <div class="product-top"><span class="product-name">${esc(p.name)}</span>
          ${p.price != null ? `<span class="product-price">${esc(money(p.price))}</span>` : ''}</div>
        ${p.description ? `<p class="product-desc">${esc(p.description)}</p>` : ''}
        <div class="stock-row">
          <span class="muted small-text">In stock</span>
          <div class="stepper">
            <button class="btn" data-act="dec" aria-label="Decrease stock">−</button>
            <span class="num">${p.stock}</span>
            <button class="btn" data-act="inc" aria-label="Increase stock">+</button>
          </div>
        </div>
        <div class="product-actions">
          <button class="btn small soft" data-act="edit">Edit</button>
          <button class="btn small danger" data-act="delete">Delete</button>
        </div>
      </div>
    </article>`).join('');
}

$('#product-search').addEventListener('input', renderProducts);

$('#products-grid').addEventListener('click', async (e) => {
  const btn = e.target.closest('button[data-act]');
  if (!btn) return;
  const p = productById(Number(btn.closest('[data-id]').dataset.id));
  if (!p) return;

  if (btn.dataset.act === 'edit') return openProductForm(p);

  if (btn.dataset.act === 'inc' || btn.dataset.act === 'dec') {
    const next = p.stock + (btn.dataset.act === 'inc' ? 1 : -1);
    if (next < 0) return;
    btn.disabled = true;
    const { error } = await sb.from('products').update({ stock: next }).eq('id', p.id);
    btn.disabled = false;
    if (error) return toast(friendlyError(error), true);
    p.stock = next;
    renderAll();
    return;
  }

  if (btn.dataset.act === 'delete') {
    if (!confirm(`Delete "${p.name}"? Past sales stay in the history.`)) return;
    const { error } = await sb.from('products').delete().eq('id', p.id);
    if (error) return toast(friendlyError(error), true);
    if (p.photo_path) await sb.storage.from(BUCKET).remove([p.photo_path]);
    toast('Lash style deleted');
    loadAll();
  }
});

const productForm = $('#product-form');
const productDialog = $('#product-dialog');

function setPreview(src) {
  $('#photo-preview').src = src || '';
  $('#photo-preview').classList.toggle('hidden', !src);
  $('#photo-empty').classList.toggle('hidden', !!src);
}

function openProductForm(p = null) {
  productForm.reset();
  $('#product-error').textContent = '';
  $('#product-form-title').textContent = p ? 'Edit lash style' : 'New lash style';
  productForm.id.value = p?.id ?? '';
  productForm.name.value = p?.name ?? '';
  productForm.description.value = p?.description ?? '';
  productForm.price.value = p?.price ?? '';
  productForm.stock.value = p?.stock ?? 0;
  setPreview(p?.photo_path ? photoUrl(p.photo_path) : '');
  productDialog.showModal();
}

productForm.photo.addEventListener('change', () => {
  const file = productForm.photo.files[0];
  if (file) setPreview(URL.createObjectURL(file));
});

productForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = productForm;
  const saveBtn = f.querySelector('button[type=submit]');
  const id = f.id.value ? Number(f.id.value) : null;
  const existing = id ? productById(id) : null;
  const row = {
    name: f.name.value.trim(),
    description: f.description.value.trim() || null,
    price: f.price.value === '' ? null : Number(f.price.value),
    stock: Number(f.stock.value),
  };

  saveBtn.disabled = true;
  $('#product-error').textContent = '';
  try {
    const file = f.photo.files[0];
    if (file) {
      const { blob, ext, type } = await resizeImage(file);
      const path = `${crypto.randomUUID()}.${ext}`;
      const up = await sb.storage.from(BUCKET).upload(path, blob, { contentType: type });
      if (up.error) throw up.error;
      row.photo_path = path;
    }

    const res = id ? await sb.from('products').update(row).eq('id', id) : await sb.from('products').insert(row);
    if (res.error) {
      if (row.photo_path) await sb.storage.from(BUCKET).remove([row.photo_path]);
      throw res.error;
    }
    if (row.photo_path && existing?.photo_path) await sb.storage.from(BUCKET).remove([existing.photo_path]);

    productDialog.close();
    toast(id ? 'Lash style updated' : 'Lash style added');
    loadAll();
  } catch (err) {
    $('#product-error').textContent = friendlyError(err);
  } finally {
    saveBtn.disabled = false;
  }
});
