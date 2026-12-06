/**
 * admin-ops.js — ComboMaster admin dashboard operations extension
 * ---------------------------------------------------------------------------
 * Closes the remaining dashboard gaps:
 *   editClient, bookings/payments bulk actions, server-side pagination +
 *   filters, reschedule, client notes, plan assignment, GDPR export/forget,
 *   session-timeout idle warning, offline/reconnecting banner.
 *
 * Assumes the dashboard already defines: apiCall, openModal, closeModal,
 * showConfirm, toast, $, esc, state, lucide, Loader.
 *
 * Wire-up: <script src="assets/js/admin-ops.js" defer></script>
 * after the existing <script> block. Self-initialises on DOMContentLoaded.
 * See INTEGRATION_OPS.md.
 */
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

  if (!window.state) window.state = {};
  const ops = window.state.ops = window.state.ops || {
    bookingsPage: 1, bookingsPageSize: 25, bookingsFilter: { status: 'all', q: '', from: '', to: '' },
    paymentsPage: 1, paymentsPageSize: 25, paymentsFilter: { status: 'all', q: '', from: '', to: '' },
    notesCache: {}
  };

  /* ═══════════════════════════════════════════════════════
     OFFLINE / RECONNECTING BANNER
     ═══════════════════════════════════════════════════════ */
  function ensureConnBanner() {
    if ($('opsConnBanner')) return;
    const b = document.createElement('div');
    b.id = 'opsConnBanner';
    b.className = 'ops-conn-banner hidden';
    b.innerHTML = '<i data-lucide="wifi-off" class="w-4 h-4"></i> <span>Connection lost — retrying…</span>';
    document.body.appendChild(b);
    if (window.lucide) lucide.createIcons();
  }
  function showConn(text, kind) {
    ensureConnBanner();
    const b = $('opsConnBanner');
    b.querySelector('span').textContent = text;
    b.className = 'ops-conn-banner ' + (kind === 'ok' ? 'ops-conn-ok' : kind === 'lost' ? 'ops-conn-lost' : '');
    if (kind === 'ok') setTimeout(() => b.classList.add('hidden'), 2500);
  }
  window.addEventListener('online', () => showConn('Back online', 'ok'));
  window.addEventListener('offline', () => showConn('Connection lost — retrying…', 'lost'));

  // patch apiCall so network failures surface the banner instead of failing silently
  function wrapApiCall() {
    if (!window.apiCall || window.apiCall.__opsWrapped) return;
    const orig = window.apiCall;
    window.apiCall = async function (path, options) {
      try {
        const r = await orig.call(this, path, options);
        if (!navigator.onLine) showConn('Back online', 'ok');
        return r;
      } catch (err) {
        if (!navigator.onLine) showConn('Connection lost — retrying…', 'lost');
        throw err;
      }
    };
    window.apiCall.__opsWrapped = true;
  }

  /* ═══════════════════════════════════════════════════════
     SESSION TIMEOUT — idle warning
     Warns 60s before the configured session expiry and offers
     "Stay logged in" (pings /admin/health) or auto-logout.
     ═══════════════════════════════════════════════════════ */
  const SESSION_TIMEOUT_MS = Number(window.SESSION_TIMEOUT_MS) || 30 * 60 * 1000; // 30 min default
  const WARN_BEFORE_MS = 60 * 1000;
  let idleTimer = null, warnTimer = null;

  function resetIdle() {
    clearTimeout(idleTimer); clearTimeout(warnTimer);
    if ($('opsTimeoutModal')) closeModal();
    warnTimer = setTimeout(showIdleWarning, SESSION_TIMEOUT_MS - WARN_BEFORE_MS);
    idleTimer = setTimeout(forceLogout, SESSION_TIMEOUT_MS);
  }
  function showIdleWarning() {
    const html = `
      <div class="ops-idle">
        <i data-lucide="clock" class="w-10 h-10" style="color:var(--gold)"></i>
        <h3 class="font-display font-bold text-gold text-xl mt-2">Are you still there?</h3>
        <p class="text-sm" style="color:var(--text-muted)">You'll be logged out in <span id="opsIdleCountdown">60</span>s for security.</p>
        <div class="ops-actions mt-4">
          <button class="btn-gold" id="opsStayBtn">Stay logged in</button>
        </div>
      </div>`;
    openModal('Session expiring', html, { hideHeader: true });
    if (window.lucide) lucide.createIcons();
    let n = 60;
    const iv = setInterval(() => {
      n--; const el = $('opsIdleCountdown');
      if (el) el.textContent = String(n);
      if (n <= 0) { clearInterval(iv); forceLogout(); }
    }, 1000);
    $('opsStayBtn')?.addEventListener('click', () => { clearInterval(iv); resetIdle(); closeModal(); apiCall('/admin/health').catch(() => {}); });
  }
  function forceLogout() {
    if (typeof window.logoutAdmin === 'function') window.logoutAdmin();
    else window.location.href = '/admin-login.html';
  }
  ['mousemove', 'keydown', 'click', 'scroll', 'touchstart'].forEach((ev) =>
    document.addEventListener(ev, () => { resetIdle(); }, { passive: true }));

  /* ═══════════════════════════════════════════════════════
     EDIT CLIENT — window.editClient(id)
     Loads profile + user fields into a modal, PATCHes /admin/clients/:id
     ═══════════════════════════════════════════════════════ */
  window.editClient = async function (id) {
    const c = (window.state.clients || []).find((x) => Number(x.id) === Number(id));
    openModal('Edit client', '<p class="text-sm" style="color:var(--text-muted)">Loading…</p>');
    let detail = c || {};
    try {
      const data = await apiCall('/admin/clients/' + id);
      if (data.client) detail = { ...detail, ...data.client };
    } catch { /* fall back to list row */ }

    const html = `
      <form id="opsEditClientForm" class="ops-edit-grid">
        <label class="comms-field"><span>First name</span><input class="form-input" id="ec_first_name" value="${esc(detail.first_name || detail.name?.split(' ')[0] || '')}" maxlength="60"></label>
        <label class="comms-field"><span>Last name</span><input class="form-input" id="ec_last_name" value="${esc(detail.last_name || '')}" maxlength="60"></label>
        <label class="comms-field"><span>Email</span><input class="form-input" id="ec_email" type="email" value="${esc(detail.email || '')}"></label>
        <label class="comms-field"><span>Phone</span><input class="form-input" id="ec_phone" value="${esc(detail.phone || '')}" maxlength="30"></label>
        <label class="comms-field"><span>Goal</span><input class="form-input" id="ec_goal" value="${esc(detail.goal || '')}" maxlength="200"></label>
        <label class="comms-field"><span>Height (cm)</span><input class="form-input" id="ec_height_cm" type="number" min="50" max="300" value="${esc(detail.height_cm ?? '')}"></label>
        <label class="comms-field"><span>Target weight (kg)</span><input class="form-input" id="ec_target_weight_kg" type="number" min="20" max="500" value="${esc(detail.target_weight_kg ?? '')}"></label>
        <label class="comms-field"><span>Membership status</span>
          <select class="form-input" id="ec_membership_status">
            ${['none','active','trialing','past_due','paused','cancelled'].map(s =>
              `<option value="${s}" ${detail.membership_status === s ? 'selected' : ''}>${s}</option>`).join('')}
          </select>
        </label>
        <label class="comms-field"><span>Membership plan</span><input class="form-input" id="ec_membership_plan" value="${esc(detail.membership_plan || '')}" maxlength="120"></label>
        <label class="comms-field"><span>Active</span>
          <select class="form-input" id="ec_is_active">
            <option value="true" ${detail.is_active !== false ? 'selected' : ''}>Yes</option>
            <option value="false" ${detail.is_active === false ? 'selected' : ''}>No</option>
          </select>
        </label>
        <div class="ops-edit-actions">
          <button type="button" class="btn-neutral" onclick="closeModal()">Cancel</button>
          <button type="submit" class="btn-gold" id="ecSaveBtn">Save</button>
        </div>
      </form>`;
    openModal('Edit client', html);
    setTimeout(() => {
      $('opsEditClientForm').addEventListener('submit', async (e) => {
        e.preventDefault();
        const body = {
          first_name: $('ec_first_name').value.trim(),
          last_name: $('ec_last_name').value.trim(),
          email: $('ec_email').value.trim(),
          phone: $('ec_phone').value.trim(),
          goal: $('ec_goal').value.trim(),
          height_cm: $('ec_height_cm').value === '' ? null : Number($('ec_height_cm').value),
          target_weight_kg: $('ec_target_weight_kg').value === '' ? null : Number($('ec_target_weight_kg').value),
          membership_status: $('ec_membership_status').value,
          membership_plan: $('ec_membership_plan').value.trim(),
          is_active: $('ec_is_active').value === 'true'
        };
        const btn = $('ecSaveBtn'); Loader?.button(btn, true, 'Saving…');
        try {
          await apiCall('/admin/clients/' + id, { method: 'PATCH', body });
          toast('Client updated', 'success');
          closeModal();
          if (typeof loadClients === 'function') await loadClients();
        } catch (err) { toast(err.message || 'Save failed', 'error'); Loader?.button(btn, false); }
      });
    }, 40);
  };

  /* ═══════════════════════════════════════════════════════
     BOOKINGS — bulk actions + filters + pagination + reschedule
     Augments the existing loadBookings flow by switching it to the
     v2 endpoint when present, and injects a bulk bar + filter row.
     ═══════════════════════════════════════════════════════ */
  function ensureBookingsToolbar() {
    const view = $('bookingsView');
    if (!view || view.querySelector('.ops-toolbar')) return;
    const toolbar = document.createElement('div');
    toolbar.className = 'ops-toolbar';
    toolbar.innerHTML = `
      <input class="form-input ops-search" id="opsBookingsQ" placeholder="Search client / service…" />
      <select class="form-input" id="opsBookingsStatus">
        <option value="all">All statuses</option>
        ${['pending','approved','declined','cancelled'].map(s => `<option value="${s}">${s}</option>`).join('')}
      </select>
      <input class="form-input" type="date" id="opsBookingsFrom" />
      <input class="form-input" type="date" id="opsBookingsTo" />
      <button class="btn-outline" id="opsBookingsApply">Apply</button>
      <button class="btn-neutral" id="opsBookingsReset">Reset</button>`;
    view.insertBefore(toolbar, view.firstChild);

    const bulk = document.createElement('div');
    bulk.className = 'ops-bulk-bar hidden';
    bulk.id = 'opsBookingsBulk';
    bulk.innerHTML = `
      <div class="comms-bulk-count"><span id="opsBookingsCount">0</span> selected</div>
      <div class="comms-bulk-actions">
        <button class="btn-gold" data-act="approve">Approve</button>
        <button class="btn-outline" data-act="decline">Decline</button>
        <button class="btn-outline" data-act="cancel">Cancel</button>
        <button class="btn-danger" data-act="delete">Delete</button>
      </div>`;
    view.insertBefore(bulk, toolbar.nextSibling);

    const pager = document.createElement('div');
    pager.className = 'ops-pager';
    pager.id = 'opsBookingsPager';
    view.appendChild(pager);

    $('opsBookingsApply').addEventListener('click', () => { ops.bookingsPage = 1; reloadBookings(); });
    $('opsBookingsReset').addEventListener('click', () => {
      ops.bookingsFilter = { status: 'all', q: '', from: '', to: '' };
      $('opsBookingsQ').value = ''; $('opsBookingsStatus').value = 'all';
      $('opsBookingsFrom').value = ''; $('opsBookingsTo').value = '';
      ops.bookingsPage = 1; reloadBookings();
    });
    bulk.querySelectorAll('[data-act]').forEach((btn) =>
      btn.addEventListener('click', () => bookingsBulk(btn.dataset.act)));
  }

  window.loadBookingsOps = async function () {
    ensureBookingsToolbar();
    await reloadBookings();
  };

  async function reloadBookings() {
    const f = ops.bookingsFilter;
    const qs = new URLSearchParams({
      page: ops.bookingsPage, pageSize: ops.bookingsPageSize,
      status: f.status, q: f.q, from: f.from, to: f.to
    });
    try {
      const { bookings } = await apiCall('/admin/v2/bookings?' + qs.toString());
      renderBookingsV2(bookings);
    } catch (err) {
      // fall back to existing loadBookings if v2 missing
      if (typeof window.loadBookings === 'function') return window.loadBookings();
      toast(err.message || 'Could not load bookings', 'error');
    }
  }

  function renderBookingsV2(page) {
    const view = $('bookingsView');
    const table = view.querySelector('table tbody') || $('bookingsListTbody');
    if (!table) return;
    table.innerHTML = page.rows.map((b) => `
      <tr data-id="${b.id}">
        <td><input type="checkbox" class="ops-row-check" data-id="${b.id}"></td>
        <td>${esc(b.clientName || '')}<br><span style="color:var(--text-muted)">${esc(b.clientEmail || '')}</span></td>
        <td>${esc(b.service || '')}</td>
        <td><span class="badge ${b.status === 'approved' ? 'badge-green' : b.status === 'pending' ? 'badge-gold' : 'badge-gray'}">${esc(b.status)}</span></td>
        <td style="color:var(--text-muted)">${esc(b.scheduled_at || b.requested_at || '')}</td>
        <td class="whitespace-nowrap">
          <button class="text-xs hover:underline" style="color:var(--gold)" onclick="rescheduleBooking(${b.id}, '${esc(b.scheduled_at || b.requested_at || '')}')">Reschedule</button>
        </td>
      </tr>`).join('') || '<tr><td colspan="6" class="empty-state">No bookings match these filters.</td></tr>';

    table.querySelectorAll('.ops-row-check').forEach((cb) =>
      cb.addEventListener('change', () => syncBookingsBulk()));
    renderPager('opsBookingsPager', page, (p) => { ops.bookingsPage = p; reloadBookings(); });
  }

  function syncBookingsBulk() {
    const ids = [...document.querySelectorAll('#bookingsView .ops-row-check:checked')].map((cb) => Number(cb.dataset.id));
    const bar = $('opsBookingsBulk');
    bar.classList.toggle('hidden', !ids.length);
    $('opsBookingsCount').textContent = String(ids.length);
    bar._selectedIds = ids;
  }
  async function bookingsBulk(action) {
    const ids = $('opsBookingsBulk')._selectedIds || [];
    if (!ids.length) return;
    const ok = await showConfirm({ title: `${action} ${ids.length} bookings?`, message: action === 'delete' ? 'This cannot be undone.' : `This will mark the selected bookings as ${action}.`, confirmText: action, variant: action === 'delete' ? 'danger' : 'primary', icon: action === 'delete' ? 'trash-2' : 'check' });
    if (!ok) return;
    try {
      const res = await apiCall('/admin/bookings/bulk', { method: 'POST', body: { ids, action } });
      toast(`${res.updated} of ${res.requested} ${action === 'delete' ? 'deleted' : 'updated'}`, res.failed ? 'warning' : 'success');
      await reloadBookings();
    } catch (err) { toast(err.message || 'Bulk action failed', 'error'); }
  }

  window.rescheduleBooking = async function (id, current) {
    const html = `
      <form id="opsReschedForm" class="ops-edit-grid">
        <label class="comms-field"><span>New date & time</span>
          <input class="form-input" type="datetime-local" id="opsReschedAt" required value="${current ? current.slice(0, 16) : ''}">
        </label>
        <label class="comms-field"><span>Note (optional)</span>
          <textarea class="form-input" id="opsReschedNote" rows="3" maxlength="500"></textarea>
        </label>
        <div class="ops-edit-actions">
          <button type="button" class="btn-neutral" onclick="closeModal()">Cancel</button>
          <button type="submit" class="btn-gold">Reschedule</button>
        </div>
      </form>`;
    openModal('Reschedule booking', html);
    setTimeout(() => {
      $('opsReschedForm').addEventListener('submit', async (e) => {
        e.preventDefault();
        const at = $('opsReschedAt').value;
        if (!at) return;
        try {
          await apiCall('/admin/bookings/' + id + '/reschedule', {
            method: 'PATCH', body: { scheduled_at: new Date(at).toISOString(), note: $('opsReschedNote').value.trim() }
          });
          toast('Booking rescheduled', 'success'); closeModal(); await reloadBookings();
        } catch (err) { toast(err.message || 'Reschedule failed', 'error'); }
      });
    }, 40);
  };

  /* ═══════════════════════════════════════════════════════
     PAYMENTS — filters + pagination + bulk on shop_orders
     ═══════════════════════════════════════════════════════ */
  function ensurePaymentsToolbar() {
    const view = $('paymentsView');
    if (!view || view.querySelector('.ops-toolbar')) return;
    const toolbar = document.createElement('div');
    toolbar.className = 'ops-toolbar';
    toolbar.innerHTML = `
      <input class="form-input ops-search" id="opsPaymentsQ" placeholder="Search name / email / ref…" />
      <select class="form-input" id="opsPaymentsStatus">
        <option value="all">All statuses</option>
        ${['successful','pending','failed','refunded','cancelled'].map(s => `<option value="${s}">${s}</option>`).join('')}
      </select>
      <input class="form-input" type="date" id="opsPaymentsFrom" />
      <input class="form-input" type="date" id="opsPaymentsTo" />
      <button class="btn-outline" id="opsPaymentsApply">Apply</button>
      <button class="btn-neutral" id="opsPaymentsReset">Reset</button>`;
    view.insertBefore(toolbar, view.firstChild);

    const bulk = document.createElement('div');
    bulk.className = 'ops-bulk-bar hidden';
    bulk.id = 'opsPaymentsBulk';
    bulk.innerHTML = `
      <div class="comms-bulk-count"><span id="opsPaymentsCount">0</span> selected</div>
      <div class="comms-bulk-actions">
        <button class="btn-gold" data-act="mark_paid">Mark paid</button>
        <button class="btn-outline" data-act="refund">Refund</button>
        <button class="btn-outline" data-act="cancel">Cancel</button>
        <button class="btn-danger" data-act="delete">Delete</button>
      </div>`;
    view.insertBefore(bulk, toolbar.nextSibling);

    const pager = document.createElement('div');
    pager.className = 'ops-pager';
    pager.id = 'opsPaymentsPager';
    view.appendChild(pager);

    $('opsPaymentsApply').addEventListener('click', () => { ops.paymentsPage = 1; reloadPayments(); });
    $('opsPaymentsReset').addEventListener('click', () => {
      ops.paymentsFilter = { status: 'all', q: '', from: '', to: '' };
      $('opsPaymentsQ').value = ''; $('opsPaymentsStatus').value = 'all';
      $('opsPaymentsFrom').value = ''; $('opsPaymentsTo').value = '';
      ops.paymentsPage = 1; reloadPayments();
    });
    bulk.querySelectorAll('[data-act]').forEach((btn) =>
      btn.addEventListener('click', () => paymentsBulk(btn.dataset.act)));
  }

  window.loadPaymentsOps = async function () {
    ensurePaymentsToolbar();
    await reloadPayments();
  };

  async function reloadPayments() {
    const f = ops.paymentsFilter;
    const qs = new URLSearchParams({
      page: ops.paymentsPage, pageSize: ops.paymentsPageSize,
      status: f.status, q: f.q, from: f.from, to: f.to
    });
    try {
      const { orders } = await apiCall('/admin/v2/orders?' + qs.toString());
      renderPaymentsV2(orders);
    } catch (err) {
      if (typeof window.loadPayments === 'function') return window.loadPayments();
      toast(err.message || 'Could not load payments', 'error');
    }
  }

  function renderPaymentsV2(page) {
    const view = $('paymentsView');
    const table = view.querySelector('table tbody');
    if (!table) return;
    table.innerHTML = page.rows.map((o) => `
      <tr data-id="${o.id}">
        <td><input type="checkbox" class="ops-row-check" data-id="${o.id}"></td>
        <td>${esc(o.customer_name || '')}<br><span style="color:var(--text-muted)">${esc(o.customer_email || '')}</span></td>
        <td style="color:var(--text-muted)">${esc(o.tx_ref || '')}</td>
        <td>${esc(o.amount || '')} ${esc(o.currency || '')}</td>
        <td><span class="badge ${o.status === 'successful' ? 'badge-green' : o.status === 'refunded' || o.status === 'failed' ? 'badge-red' : 'badge-gold'}">${esc(o.status)}</span></td>
        <td style="color:var(--text-muted)">${esc(o.created_at || '')}</td>
      </tr>`).join('') || '<tr><td colspan="6" class="empty-state">No payments match these filters.</td></tr>';
    table.querySelectorAll('.ops-row-check').forEach((cb) =>
      cb.addEventListener('change', () => syncPaymentsBulk()));
    renderPager('opsPaymentsPager', page, (p) => { ops.paymentsPage = p; reloadPayments(); });
  }

  function syncPaymentsBulk() {
    const ids = [...document.querySelectorAll('#paymentsView .ops-row-check:checked')].map((cb) => Number(cb.dataset.id));
    const bar = $('opsPaymentsBulk');
    bar.classList.toggle('hidden', !ids.length);
    $('opsPaymentsCount').textContent = String(ids.length);
    bar._selectedIds = ids;
  }
  async function paymentsBulk(action) {
    const ids = $('opsPaymentsBulk')._selectedIds || [];
    if (!ids.length) return;
    const ok = await showConfirm({ title: `${action} ${ids.length} payments?`, message: action === 'delete' ? 'This cannot be undone.' : `Status will be set to ${action}.`, confirmText: action, variant: action === 'delete' ? 'danger' : 'primary', icon: action === 'delete' ? 'trash-2' : 'check' });
    if (!ok) return;
    try {
      const res = await apiCall('/admin/orders/bulk', { method: 'POST', body: { ids, action } });
      toast(`${res.updated} of ${res.requested} ${action === 'delete' ? 'deleted' : 'updated'}`, res.failed ? 'warning' : 'success');
      await reloadPayments();
    } catch (err) { toast(err.message || 'Bulk action failed', 'error'); }
  }

  /* ═══════════════════════════════════════════════════════
     PAGINATION RENDER — generic
     ═══════════════════════════════════════════════════════ */
  function renderPager(elId, page, onPage) {
    const el = $(elId); if (!el) return;
    const { page: cur, totalPages, total, pageSize } = page;
    const btn = (n, label, disabled) => `<button class="btn-outline ops-page-btn ${n === cur ? 'active' : ''}" data-page="${n}" ${disabled ? 'disabled' : ''}>${label}</button>`;
    let html = `<span class="ops-page-info">${(cur - 1) * pageSize + 1}–${Math.min(cur * pageSize, total)} of ${total}</span>`;
    html += btn(cur - 1, '‹', cur === 1);
    // window of pages
    const start = Math.max(1, cur - 2), end = Math.min(totalPages, cur + 2);
    if (start > 1) html += btn(1, '1', false) + (start > 2 ? '<span>…</span>' : '');
    for (let i = start; i <= end; i++) html += btn(i, String(i), false);
    if (end < totalPages) html += (end < totalPages - 1 ? '<span>…</span>' : '') + btn(totalPages, String(totalPages), false);
    html += btn(cur + 1, '›', cur === totalPages);
    el.innerHTML = html;
    el.querySelectorAll('.ops-page-btn').forEach((b) =>
      b.addEventListener('click', () => { const n = Number(b.dataset.page); if (n && n !== cur) onPage(n); }));
  }

  /* ═══════════════════════════════════════════════════════
     CLIENT NOTES — surfaced inside the existing client detail modal
     openClientNotes(userId) injects a notes panel + composer.
     ═══════════════════════════════════════════════════════ */
  window.openClientNotes = async function (userId) {
    openModal('Client notes', '<p class="text-sm" style="color:var(--text-muted)">Loading…</p>');
    await renderNotes(userId);
  };

  async function renderNotes(userId) {
    try {
      const { notes } = await apiCall('/admin/clients/' + userId + '/notes');
      ops.notesCache[userId] = notes;
      $('modalBody').innerHTML = `
        <div class="ops-notes">
          <form id="opsNoteForm" class="ops-note-composer">
            <textarea class="form-input" id="opsNoteBody" rows="3" maxlength="4000" placeholder="Internal note (not visible to client)…" required></textarea>
            <label class="ops-note-pin"><input type="checkbox" id="opsNotePinned"> Pin to top</label>
            <button type="submit" class="btn-gold">Add note</button>
          </form>
          <div class="ops-notes-list">
            ${notes.map((n) => `
              <div class="ops-note ${n.pinned ? 'pinned' : ''}">
                ${n.pinned ? '<i data-lucide="pin" class="w-3 h-3" style="color:var(--gold)"></i>' : ''}
                <div class="ops-note-body">${esc(n.body)}</div>
                <div class="ops-note-meta">${esc(n.author_id)} · ${esc(n.created_at)} <button class="text-xs hover:underline ml-2" style="color:var(--c-red)" onclick="deleteClientNote(${n.id}, ${userId})">delete</button></div>
              </div>`).join('') || '<div class="empty-state">No notes yet.</div>'}
          </div>
        </div>`;
      if (window.lucide) lucide.createIcons();
      $('opsNoteForm').addEventListener('submit', async (e) => {
        e.preventDefault();
        const body = $('opsNoteBody').value.trim(); if (!body) return;
        const pinned = $('opsNotePinned').checked;
        try {
          await apiCall('/admin/clients/' + userId + '/notes', { method: 'POST', body: { body, pinned } });
          toast('Note added', 'success'); await renderNotes(userId);
        } catch (err) { toast(err.message || 'Could not add note', 'error'); }
      });
    } catch (err) {
      $('modalBody').innerHTML = `<p style="color:var(--c-red)">${esc(err.message || 'Failed to load notes')}</p>`;
    }
  }
  window.deleteClientNote = async function (noteId, userId) {
    try {
      await apiCall('/admin/notes/' + noteId, { method: 'DELETE' });
      toast('Note deleted', 'success'); await renderNotes(userId);
    } catch (err) { toast(err.message || 'Delete failed', 'error'); }
  };

  /* ═══════════════════════════════════════════════════════
     PLAN ASSIGNMENT — from client detail
     openAssignPlan(userId)
     ═══════════════════════════════════════════════════════ */
  window.openAssignPlan = async function (userId) {
    openModal('Assign plan', '<p class="text-sm" style="color:var(--text-muted)">Loading…</p>');
    try {
      const { plans } = await apiCall('/admin/plans').catch(() => ({ plans: [] }));
      const html = `
        <form id="opsAssignForm" class="ops-edit-grid">
          <label class="comms-field"><span>Plan type</span>
            <select class="form-input" id="opsPlanType">
              <option value="meal">Meal plan</option>
              <option value="workout">Workout plan</option>
            </select>
          </label>
          <label class="comms-field"><span>Plan</span>
            <select class="form-input" id="opsPlanId" required>
              ${plans.map((p) => `<option value="${p.id}">${esc(p.name || p.title || 'Plan #' + p.id)}</option>`).join('') || '<option value="">No plans found — create one first</option>'}
            </select>
          </label>
          <label class="comms-field"><span>Note (optional)</span>
            <textarea class="form-input" id="opsPlanNote" rows="2" maxlength="500"></textarea>
          </label>
          <label class="ops-note-pin"><input type="checkbox" id="opsPlanNotify"> Notify client in-app</label>
          <div class="ops-edit-actions">
            <button type="button" class="btn-neutral" onclick="closeModal()">Cancel</button>
            <button type="submit" class="btn-gold">Assign</button>
          </div>
        </form>`;
      $('modalBody').innerHTML = html;
      $('opsAssignForm').addEventListener('submit', async (e) => {
        e.preventDefault();
        const plan_id = Number($('opsPlanId').value); if (!plan_id) { toast('Select a plan', 'warning'); return; }
        try {
          await apiCall('/admin/clients/' + userId + '/assign-plan', {
            method: 'POST', body: {
              plan_id, plan_type: $('opsPlanType').value,
              note: $('opsPlanNote').value.trim(),
              notify: $('opsPlanNotify').checked
            }
          });
          toast('Plan assigned', 'success'); closeModal();
        } catch (err) { toast(err.message || 'Assign failed', 'error'); }
      });
    } catch (err) {
      $('modalBody').innerHTML = `<p style="color:var(--c-red)">${esc(err.message || 'Failed to load plans')}</p>`;
    }
  };

  /* ═══════════════════════════════════════════════════════
     GDPR — export my data + forget
     gdprExportClient(userId), gdprForgetClient(userId)
     ═══════════════════════════════════════════════════════ */
  window.gdprExportClient = async function (userId) {
    const ok = await showConfirm({ title: 'Export this client\'s data?', message: 'Downloads a JSON bundle of everything we store for this client. Logged in the audit trail.', confirmText: 'Export', variant: 'primary', icon: 'download' });
    if (!ok) return;
    try {
      const url = '/api/admin/clients/' + userId + '/export';
      const res = await fetch(url, { credentials: 'include' });
      if (!res.ok) throw new Error('Export failed (' + res.status + ')');
      const blob = await res.blob();
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `client-${userId}-data.json`; a.click();
      URL.revokeObjectURL(a.href);
      toast('Data exported', 'success');
    } catch (err) { toast(err.message || 'Export failed', 'error'); }
  };

  window.gdprForgetClient = async function (userId) {
    const html = `
      <div class="ops-idle">
        <i data-lucide="alert-triangle" class="w-10 h-10" style="color:var(--c-red)"></i>
        <h3 class="font-display font-bold text-xl mt-2" style="color:var(--c-red)">Erase this client?</h3>
        <p class="text-sm" style="color:var(--text-muted)">GDPR right to be forgotten. This <strong>permanently deletes</strong> the client and ALL their data — profile, bookings, messages, plans, progress, notes, consent records. The action itself stays in the audit log. Cancel and refund any active subscription first.</p>
        <label class="comms-field mt-3"><span>Reason (required, min 5 chars)</span>
          <input class="form-input" id="opsForgetReason" maxlength="500" placeholder="e.g. client requested erasure — ticket #4321">
        </label>
        <div class="ops-actions mt-3">
          <button class="btn-neutral" onclick="closeModal()">Cancel</button>
          <button class="btn-danger" id="opsForgetBtn">Erase permanently</button>
        </div>
      </div>`;
    openModal('Erase client — GDPR', html, { hideHeader: true });
    if (window.lucide) lucide.createIcons();
    setTimeout(() => {
      $('opsForgetBtn').addEventListener('click', async () => {
        const reason = $('opsForgetReason').value.trim();
        if (reason.length < 5) { toast('Reason is required', 'error'); return; }
        try {
          await apiCall('/admin/clients/' + userId + '/forget', { method: 'POST', body: { reason } });
          toast('Client data erased', 'success');
          closeModal();
          if (typeof loadClients === 'function') await loadClients();
        } catch (err) { toast(err.message || 'Erase failed', 'error'); }
      });
    }, 40);
  };

  /* ═══════════════════════════════════════════════════════
     FILTERED EXPORT — honours active filters
     exportFiltered(type, filter)
     ═══════════════════════════════════════════════════════ */
  window.exportFiltered = function (type, filter = {}) {
    const qs = new URLSearchParams({ format: 'csv', ...Object.fromEntries(Object.entries(filter).map(([k, v]) => [k, String(v)])) });
    const url = '/api/admin/export/' + type + '/filter?' + qs.toString();
    const a = document.createElement('a');
    a.href = url; a.download = `${type}-filtered.csv`;
    document.body.appendChild(a); a.click(); a.remove();
    toast('Export started (filtered)', 'success');
  };

  /* ═══════════════════════════════════════════════════════
     BOOT
     ═══════════════════════════════════════════════════════ */
  function boot() {
    wrapApiCall();
    resetIdle();
    ensureConnBanner();
    // hook the existing section switcher so v2 loaders + toolbars appear
    if (window.switchSection && !window.switchSection.__opsWrapped) {
      const orig = window.switchSection;
      window.switchSection = function (s) {
        const r = orig.apply(this, arguments);
        if (s === 'bookings') setTimeout(window.loadBookingsOps, 50);
        if (s === 'payments') setTimeout(window.loadPaymentsOps, 50);
        return r;
      };
      window.switchSection.__opsWrapped = true;
    }
  }
  if (document.readyState === 'complete' || document.readyState === 'interactive') {
    setTimeout(boot, 250);
  } else {
    document.addEventListener('DOMContentLoaded', () => setTimeout(boot, 250));
  }
})();