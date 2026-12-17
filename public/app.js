import { createClient } from 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm';
import { SUPABASE_URL, SUPABASE_KEY, CURRENCY, LOW_STOCK } from './config.js';

const sb = createClient(SUPABASE_URL, SUPABASE_KEY);
const BUCKET = 'product-photos';

const state = { products: [], orders: [], channel: null };

// ---------- helpers ----------
const $ = (sel) => document.querySelector(sel);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
));
const money = (n) => (n == null ? '' : `${CURRENCY} ${Number(n).toLocaleString(undefined, { maximumFractionDigits: 2 })}`);
const photoUrl = (path) => (path ? sb.storage.from(BUCKET).getPublicUrl(path).data.publicUrl : '');
const productById = (id) => state.products.find((p) => p.id === id);
const STATUS_LABELS = { pending: 'Pending', ready: 'Ready', out_for_delivery: 'Out for delivery' };

let toastTimer;
function toast(msg, bad = false) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.toggle('bad', bad);
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 3000);
}

function friendlyError(err) {
  const msg = err?.message || String(err);
  if (err?.code === '23503') return 'This lash style still has open orders. Finish or cancel them first.';
  if (/Failed to fetch|NetworkError/i.test(msg)) return 'No connection. Check your internet and try again.';
  return msg;
}

function thumb(path, cls = 'thumb') {
  return path
    ? `<img class="${cls}" src="${esc(photoUrl(path))}" alt="" loading="lazy">`
    : `<div class="${cls} placeholder">✦</div>`;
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
  } catch { /* fall through to the original file */ }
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
  $('#login-view').classList.add('hidden');
  $('#app-view').classList.remove('hidden');
  await loadAll();
  setupRealtime();
}

$('#login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  const btn = f.querySelector('button');
  btn.disabled = true;
  $('#login-error').textContent = '';
  const { error } = await sb.auth.signInWithPassword({
    email: f.email.value.trim(),
    password: f.password.value,
  });
  btn.disabled = false;
  if (error) $('#login-error').textContent = 'Wrong email or password.';
});

$('#logout').addEventListener('click', () => sb.auth.signOut());

let lastUserId = 'unset';
sb.auth.onAuthStateChange((_event, session) => {
  // Token refreshes fire this too; only re-render when the user actually changes.
  const uid = session?.user?.id;
  if (uid === lastUserId) return;
  lastUserId = uid;
  setTimeout(() => showView(session), 0);
});

// ---------- data ----------
async function loadAll() {
  const [p, o] = await Promise.all([
    sb.from('products').select('*').order('name'),
    sb.from('orders').select('*').order('created_at', { ascending: true }),
  ]);
  if (p.error || o.error) return toast(friendlyError(p.error || o.error), true);
  state.products = p.data;
  state.orders = o.data;
  renderProducts();
  renderOrders();
}

let reloadTimer;
function scheduleReload() {
  clearTimeout(reloadTimer);
  reloadTimer = setTimeout(loadAll, 300);
}

function setupRealtime() {
  teardownRealtime();
  state.channel = sb.channel('lash-admin')
    .on('postgres_changes', { event: '*', schema: 'public', table: 'products' }, scheduleReload)
    .on('postgres_changes', { event: '*', schema: 'public', table: 'orders' }, scheduleReload)
    .subscribe();
}

function teardownRealtime() {
  if (state.channel) sb.removeChannel(state.channel);
  state.channel = null;
}

// Refresh when the phone/tab comes back to the foreground.
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && !$('#app-view').classList.contains('hidden')) loadAll();
});

// ---------- tabs ----------
document.querySelectorAll('.tab').forEach((tab) => tab.addEventListener('click', () => {
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t === tab));
  document.querySelectorAll('.tab-panel').forEach((p) => p.classList.toggle('hidden', p.id !== `tab-${tab.dataset.tab}`));
}));

document.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', () => b.closest('dialog').close()));

// ---------- products ----------
function renderProducts() {
  const q = $('#product-search').value.trim().toLowerCase();
  const list = state.products.filter((p) => !q || `${p.name} ${p.description ?? ''}`.toLowerCase().includes(q));
  const grid = $('#products-grid');
  if (!list.length) {
    grid.innerHTML = `<p class="empty">${state.products.length ? 'No match.' : 'No lash styles yet. Add your first one.'}</p>`;
    return;
  }
  grid.innerHTML = list.map((p) => `
    <article class="card product" data-id="${p.id}">
      ${thumb(p.photo_path)}
      <div class="product-body">
        <div class="product-name">${esc(p.name)}</div>
        ${p.price != null ? `<div>${esc(money(p.price))}</div>` : ''}
        ${p.description ? `<p class="product-desc">${esc(p.description)}</p>` : ''}
        <div class="stock">
          <button class="btn stock-btn" data-act="dec" aria-label="Decrease stock">−</button>
          <span class="stock-num">${p.stock}</span>
          <button class="btn stock-btn" data-act="inc" aria-label="Increase stock">+</button>
          <span class="muted">in stock</span>
        </div>
        ${p.stock <= LOW_STOCK ? `<span class="low">${p.stock === 0 ? 'Out of stock' : 'Low stock'}</span>` : ''}
        <div class="product-actions">
          <button class="btn small" data-act="edit">Edit</button>
          <button class="btn small danger" data-act="delete">Delete</button>
        </div>
      </div>
    </article>`).join('');
}

$('#product-search').addEventListener('input', renderProducts);

$('#products-grid').addEventListener('click', async (e) => {
  const btn = e.target.closest('button[data-act]');
  if (!btn) return;
  const id = Number(btn.closest('[data-id]').dataset.id);
  const p = productById(id);
  if (!p) return;

  if (btn.dataset.act === 'edit') return openProductForm(p);

  if (btn.dataset.act === 'inc' || btn.dataset.act === 'dec') {
    const next = p.stock + (btn.dataset.act === 'inc' ? 1 : -1);
    if (next < 0) return;
    btn.disabled = true;
    const { error } = await sb.from('products').update({ stock: next }).eq('id', id);
    btn.disabled = false;
    if (error) return toast(friendlyError(error), true);
    p.stock = next;
    renderProducts();
    return;
  }

  if (btn.dataset.act === 'delete') {
    if (!confirm(`Delete "${p.name}"? This cannot be undone.`)) return;
    const { error } = await sb.from('products').delete().eq('id', id);
    if (error) return toast(friendlyError(error), true);
    if (p.photo_path) await sb.storage.from(BUCKET).remove([p.photo_path]);
    toast('Lash style deleted');
    loadAll();
  }
});

const productForm = $('#product-form');
const productDialog = $('#product-dialog');

function openProductForm(p = null) {
  productForm.reset();
  $('#product-error').textContent = '';
  $('#product-form-title').textContent = p ? 'Edit lash style' : 'New lash style';
  productForm.id.value = p?.id ?? '';
  productForm.name.value = p?.name ?? '';
  productForm.description.value = p?.description ?? '';
  productForm.price.value = p?.price ?? '';
  productForm.stock.value = p?.stock ?? 0;
  const prev = $('#photo-preview');
  prev.src = p?.photo_path ? photoUrl(p.photo_path) : '';
  prev.classList.toggle('hidden', !p?.photo_path);
  productDialog.showModal();
}

$('#add-product').addEventListener('click', () => openProductForm());

productForm.photo.addEventListener('change', () => {
  const file = productForm.photo.files[0];
  const prev = $('#photo-preview');
  if (!file) return;
  prev.src = URL.createObjectURL(file);
  prev.classList.remove('hidden');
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

    const res = id
      ? await sb.from('products').update(row).eq('id', id)
      : await sb.from('products').insert(row);
    if (res.error) {
      if (row.photo_path) await sb.storage.from(BUCKET).remove([row.photo_path]);
      throw res.error;
    }

    // Replaced photo: remove the old one.
    if (row.photo_path && existing?.photo_path) {
      await sb.storage.from(BUCKET).remove([existing.photo_path]);
    }

    productDialog.close();
    toast(id ? 'Lash style updated' : 'Lash style added');
    loadAll();
  } catch (err) {
    $('#product-error').textContent = friendlyError(err);
  } finally {
    saveBtn.disabled = false;
  }
});

// ---------- orders ----------
function renderOrders() {
  $('#order-count').textContent = state.orders.length;
  const q = $('#order-search').value.trim().toLowerCase();
  const type = $('#order-filter').value;
  const list = state.orders.filter((o) => {
    if (type && o.fulfillment !== type) return false;
    if (!q) return true;
    const p = productById(o.product_id);
    return `${o.customer_name} ${o.contact_number} ${o.location ?? ''} ${p?.name ?? ''}`.toLowerCase().includes(q);
  });

  const box = $('#orders-list');
  if (!list.length) {
    box.innerHTML = `<p class="empty">${state.orders.length ? 'No match.' : 'No open orders.'}</p>`;
    return;
  }
  box.innerHTML = list.map((o) => {
    const p = productById(o.product_id);
    const date = new Date(o.created_at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
    const total = p?.price != null ? ` · ${money(p.price * o.quantity)}` : '';
    return `
    <article class="card order" data-id="${o.id}">
      ${thumb(p?.photo_path)}
      <div>
        <div class="order-head">
          <span class="order-name">${esc(o.customer_name)}</span>
          <span class="badge ${o.fulfillment}">${o.fulfillment}</span>
        </div>
        <div class="order-meta">
          <span>📞 <a href="tel:${esc(o.contact_number)}">${esc(o.contact_number)}</a></span>
          ${o.location ? `<span>📍 ${esc(o.location)}</span>` : ''}
          <span>${esc(p?.name ?? 'Unknown style')} × ${o.quantity}${esc(total)}</span>
          ${o.notes ? `<span class="muted">📝 ${esc(o.notes)}</span>` : ''}
          <span class="muted">${esc(date)}</span>
        </div>
      </div>
      <div class="order-side">
        <select data-act="status" aria-label="Order status">
          ${Object.entries(STATUS_LABELS).map(([v, l]) => `<option value="${v}" ${o.status === v ? 'selected' : ''}>${l}</option>`).join('')}
        </select>
        <div class="order-buttons">
          <button class="btn small" data-act="edit">Edit</button>
          <button class="btn small ok" data-act="done">${o.fulfillment === 'pickup' ? 'Picked up' : 'Delivered'}</button>
          <button class="btn small danger" data-act="cancel">Cancel</button>
        </div>
      </div>
    </article>`;
  }).join('');
}

$('#order-search').addEventListener('input', renderOrders);
$('#order-filter').addEventListener('change', renderOrders);

$('#orders-list').addEventListener('change', async (e) => {
  if (e.target.dataset.act !== 'status') return;
  const id = Number(e.target.closest('[data-id]').dataset.id);
  const { error } = await sb.rpc('set_order_status', { p_id: id, p_status: e.target.value });
  if (error) { toast(friendlyError(error), true); return loadAll(); }
  const o = state.orders.find((x) => x.id === id);
  if (o) o.status = e.target.value;
  toast('Status updated');
});

$('#orders-list').addEventListener('click', async (e) => {
  const btn = e.target.closest('button[data-act]');
  if (!btn) return;
  const id = Number(btn.closest('[data-id]').dataset.id);
  const o = state.orders.find((x) => x.id === id);
  if (!o) return;

  if (btn.dataset.act === 'edit') return openOrderForm(o);

  if (btn.dataset.act === 'done') {
    if (!confirm(`Mark ${o.customer_name}'s order as done? It will be removed from the list.`)) return;
    const { error } = await sb.rpc('complete_order', { p_id: id });
    if (error) return toast(friendlyError(error), true);
    toast('Order completed and removed');
    return loadAll();
  }

  if (btn.dataset.act === 'cancel') {
    if (!confirm(`Cancel ${o.customer_name}'s order? The stock will be put back.`)) return;
    const { error } = await sb.rpc('cancel_order', { p_id: id });
    if (error) return toast(friendlyError(error), true);
    toast('Order cancelled, stock returned');
    return loadAll();
  }
});

const orderForm = $('#order-form');
const orderDialog = $('#order-dialog');

function updateLocationRequirement() {
  const delivery = orderForm.fulfillment.value === 'delivery';
  orderForm.location.required = delivery;
  $('#location-hint').textContent = delivery ? '(required for delivery)' : '(optional for pickup)';
}
orderForm.querySelectorAll('input[name=fulfillment]').forEach((r) => r.addEventListener('change', updateLocationRequirement));

function openOrderForm(o = null) {
  orderForm.reset();
  $('#order-error').textContent = '';
  $('#order-form-title').textContent = o ? 'Edit order' : 'New order';
  $('#status-field').classList.toggle('hidden', !o);

  // Available = stock on the shelf, plus what this order already holds.
  const sel = orderForm.product_id;
  sel.innerHTML = '<option value="">Choose a lash style…</option>' + state.products.map((p) => {
    const avail = p.stock + (o && o.product_id === p.id ? o.quantity : 0);
    return `<option value="${p.id}" ${avail === 0 ? 'disabled' : ''}>${esc(p.name)} (${avail} available)</option>`;
  }).join('');

  if (o) {
    orderForm.id.value = o.id;
    orderForm.customer_name.value = o.customer_name;
    orderForm.contact_number.value = o.contact_number;
    orderForm.fulfillment.value = o.fulfillment;
    orderForm.location.value = o.location ?? '';
    sel.value = o.product_id;
    orderForm.quantity.value = o.quantity;
    orderForm.status.value = o.status;
    orderForm.notes.value = o.notes ?? '';
  } else {
    orderForm.id.value = '';
  }
  updateLocationRequirement();
  orderDialog.showModal();
}

$('#add-order').addEventListener('click', () => {
  if (!state.products.length) return toast('Add a lash style first.', true);
  openOrderForm();
});

orderForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = orderForm;
  const saveBtn = f.querySelector('button[type=submit]');
  const id = f.id.value ? Number(f.id.value) : null;
  const args = {
    p_customer_name: f.customer_name.value.trim(),
    p_contact_number: f.contact_number.value.trim(),
    p_fulfillment: f.fulfillment.value,
    p_location: f.location.value.trim(),
    p_product_id: Number(f.product_id.value),
    p_quantity: Number(f.quantity.value),
    p_notes: f.notes.value.trim(),
  };
  saveBtn.disabled = true;
  $('#order-error').textContent = '';
  const { error } = id
    ? await sb.rpc('update_order', { p_id: id, p_status: f.status.value, ...args })
    : await sb.rpc('place_order', args);
  saveBtn.disabled = false;
  if (error) { $('#order-error').textContent = friendlyError(error); return; }
  orderDialog.close();
  toast(id ? 'Order updated' : 'Order added, stock updated');
  loadAll();
});
