/**
 * admin-comms.js — ComboMaster admin dashboard extension
 * ---------------------------------------------------------------------------
 * Adds to the existing admin-dashboard.html (which already defines:
 *   apiCall, openModal, closeModal, showConfirm, toast, $, esc,
 *   state.clients, state.loaded, Loader, lucide).
 *
 * WHAT THIS FILE PROVIDES (all attached to window.* so the inline onclick=
 * handlers and the existing dashboard can reach them):
 *
 *   CLIENT MULTI-SELECT & BULK ACTIONS
 *     - initClientMultiSelect()  → augments the existing clients table with
 *       a checkbox column, "select all", and a sticky bulk-action bar.
 *     - window.commsDeleteSelected() → confirm + DELETE /admin/clients/bulk
 *     - window.commsMessageSelected() → opens the composer pre-loaded with
 *       the selected recipient ids.
 *     - window.commsRestoreClient(id) → POST /admin/clients/:id/restore
 *     - window.openTrashBin() → modal listing soft-deleted clients with restore.
 *
 *   COMPOSER (individual + bulk SMS/email)
 *     - window.openMessageComposer({ recipientIds }) → modal with tabs
 *       Email | SMS, template picker, placeholder insertion, schedule,
 *       test-send, recipient + consent preview, send.
 *
 *   CAMPAIGNS VIEW
 *     - window.loadCampaigns() / renderCampaigns() → a new "Campaigns"
 *       pseudo-section surfaced inside the existing Messages view.
 *     - window.openCampaignDetail(id) → per-recipient delivery table with retry.
 *
 *   TEMPLATES MANAGER
 *     - window.openTemplatesManager() → CRUD for SMS/email templates.
 *
 *   CONSENT MANAGER
 *     - window.setConsent(userId, channel, status) → POST /admin/consent/:userId
 *
 * WIRE-UP: in admin-dashboard.html, AFTER the existing <script> block,
 * add:  <script src="assets/js/admin-comms.js" defer></script>
 * and in the existing boot() function (or DOMContentLoaded) call
 * window.initClientMultiSelect(). See INTEGRATION.md.
 *
 * All styling lives in admin-comms.css (linked separately).
 */
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

  /* ═══ state shared with the rest of the dashboard ═══ */
  if (!window.state) window.state = {};
  const commsState = window.state.comms = window.state.comms || {
    selectedIds: new Set(),
    templates: [],
    campaigns: []
  };

  /* ═══════════════════════════════════════════════════════
     CLIENT MULTI-SELECT — augments the existing renderClients()
     output in place by adding a checkbox column and a bulk bar.
     Called once on boot and after every renderClients().
     ═══════════════════════════════════════════════════════ */
  window.initClientMultiSelect = function () {
    ensureBulkBar();
    patchClientsTableHeader();
    hookRenderClients();
  };

  function ensureBulkBar() {
    if ($('commsBulkBar')) return;
    const bar = document.createElement('div');
    bar.id = 'commsBulkBar';
    bar.className = 'comms-bulk-bar hidden';
    bar.innerHTML = `
      <div class="comms-bulk-count"><span id="commsBulkCount">0</span> selected</div>
      <div class="comms-bulk-actions">
        <button class="btn-gold" onclick="commsMessageSelected()">
          <i data-lucide="send" class="w-4 h-4"></i> Message
        </button>
        <button class="btn-outline" onclick="commsExportSelected()">
          <i data-lucide="download" class="w-4 h-4"></i> Export
        </button>
        <button class="btn-danger" onclick="commsDeleteSelected()">
          <i data-lucide="trash-2" class="w-4 h-4"></i> Delete
        </button>
        <button class="btn-neutral" onclick="commsClearSelection()">Clear</button>
      </div>`;
    // insert above the clients table card
    const tbody = $('clientListTbody');
    if (tbody) tbody.closest('.glass-card').parentNode.insertBefore(bar, tbody.closest('.glass-card'));
    if (window.lucide) lucide.createIcons();
  }

  function patchClientsTableHeader() {
    const thead = document.querySelector('#clientListTbody')?.closest('table')?.querySelector('thead tr');
    if (!thead || thead.dataset.commsPatched === '1') return;
    const th = document.createElement('th');
    th.style.width = '1%';
    th.innerHTML = `<input type="checkbox" id="commsSelectAll" onchange="commsToggleSelectAll(this.checked)" aria-label="Select all clients">`;
    thead.insertBefore(th, thead.firstChild);
    thead.dataset.commsPatched = '1';
  }

  function hookRenderClients() {
    if (window.renderClients && !window.renderClients.__commsWrapped) {
      const original = window.renderClients;
      window.renderClients = function () {
        const result = original.apply(this, arguments);
        decorateClientRows();
        return result;
      };
      window.renderClients.__commsWrapped = true;
    }
  }

  function decorateClientRows() {
    const rows = document.querySelectorAll('#clientListTbody tr');
    rows.forEach((row) => {
      if (row.dataset.commsDecorated === '1') return;
      // find the id from the existing View button onclick
      const viewBtn = row.querySelector('button[onclick*="openClientDetail"]');
      if (!viewBtn) return;
      const m = /openClientDetail\((\d+)\)/.exec(viewBtn.getAttribute('onclick') || '');
      if (!m) return;
      const id = Number(m[1]);
      row.dataset.clientId = id;
      const td = document.createElement('td');
      td.innerHTML = `<input type="checkbox" class="comms-row-check" data-client-id="${id}" onchange="commsRowToggle(${id}, this.checked)" aria-label="Select ${esc('')}">`;
      row.insertBefore(td, row.firstChild);
      row.dataset.commsDecorated = '1';
    });
    syncSelectionFromDom();
    refreshBulkBar();
  }

  window.commsRowToggle = function (id, checked) {
    if (checked) commsState.selectedIds.add(id); else commsState.selectedIds.delete(id);
    refreshBulkBar();
    syncSelectAllCheckbox();
  };

  window.commsToggleSelectAll = function (checked) {
    document.querySelectorAll('#clientListTbody .comms-row-check').forEach((cb) => {
      cb.checked = checked;
      const id = Number(cb.dataset.clientId);
      if (checked) commsState.selectedIds.add(id); else commsState.selectedIds.delete(id);
    });
    refreshBulkBar();
  };

  function syncSelectAllCheckbox() {
    const all = document.querySelectorAll('#clientListTbody .comms-row-check');
    const sa = $('commsSelectAll');
    if (!sa || !all.length) return;
    const checkedCount = document.querySelectorAll('#clientListTbody .comms-row-check:checked').length;
    sa.checked = checkedCount === all.length;
    sa.indeterminate = checkedCount > 0 && checkedCount < all.length;
  }

  function syncSelectionFromDom() {
    // drop ids that are no longer in the rendered table (search/filter)
    const visible = new Set(Array.from(document.querySelectorAll('#clientListTbody .comms-row-check')).map((cb) => Number(cb.dataset.clientId)));
    // keep selected ids that are still present anywhere in state.clients
    const known = new Set((window.state.clients || []).map((c) => Number(c.id)));
    commsState.selectedIds = new Set([...commsState.selectedIds].filter((id) => known.has(id)));
    document.querySelectorAll('#clientListTbody .comms-row-check').forEach((cb) => {
      cb.checked = commsState.selectedIds.has(Number(cb.dataset.clientId));
    });
    syncSelectAllCheckbox();
  }

  function refreshBulkBar() {
    const bar = $('commsBulkBar');
    if (!bar) return;
    const n = commsState.selectedIds.size;
    bar.classList.toggle('hidden', n === 0);
    const cnt = $('commsBulkCount');
    if (cnt) cnt.textContent = String(n);
  }

  window.commsClearSelection = function () {
    commsState.selectedIds.clear();
    document.querySelectorAll('#clientListTbody .comms-row-check').forEach((cb) => (cb.checked = false));
    const sa = $('commsSelectAll'); if (sa) { sa.checked = false; sa.indeterminate = false; }
    refreshBulkBar();
  };

  window.commsSelectedIds = function () { return [...commsState.selectedIds]; };

  /* ═══════════════════════════════════════════════════════
     BULK DELETE — individual already exists (deleteClient);
     this adds bulk with a confirm that requires typing DELETE
     when more than one client is selected.
     ═══════════════════════════════════════════════════════ */
  window.commsDeleteSelected = async function () {
    const ids = window.commsSelectedIds();
    if (!ids.length) return;
    const many = ids.length > 1;
    const confirmHtml = `
      <div class="confirm-ico-wrap danger"><i data-lucide="trash-2" class="w-7 h-7"></i></div>
      <h3 class="confirm-title">Delete ${ids.length} clients?</h3>
      <p class="confirm-msg">This soft-deletes the clients and all their data (bookings, messages, plans, payments) for 30 days. You can restore them from the Trash Bin.</p>
      <label class="comms-field">
        <span>Reason (optional)</span>
        <input type="text" id="commsDelReason" class="form-input" placeholder="e.g. duplicate accounts" maxlength="200">
      </label>
      ${many ? `
      <label class="comms-field">
        <span>Type <strong>DELETE</strong> to confirm</span>
        <input type="text" id="commsDelConfirm" class="form-input" autocomplete="off" placeholder="DELETE">
      </label>` : ''}
      <div class="comms-actions">
        <button class="btn-neutral" onclick="closeModal()">Cancel</button>
        <button class="btn-danger" id="commsDelBtn"><i data-lucide="trash-2" class="w-4 h-4"></i> Delete</button>
      </div>`;
    openModal('Delete clients', confirmHtml, { hideHeader: true });
    if (window.lucide) lucide.createIcons();
    setTimeout(() => {
      const btn = $('commsDelBtn');
      btn.addEventListener('click', async () => {
        if (many) {
          const typed = $('commsDelConfirm')?.value.trim();
          if (typed !== 'DELETE') { toast('Type DELETE to confirm', 'error'); return; }
        }
        const reason = $('commsDelReason')?.value.trim() || '';
        Loader?.button(btn, true, 'Deleting…');
        try {
          const res = await apiCall('/admin/clients/bulk', { method: 'DELETE', body: { ids, reason } });
          toast(`${res.deleted} of ${res.requested} deleted${res.failed ? ', ' + res.failed + ' failed' : ''}`, res.failed ? 'warning' : 'success');
          if (res.results) {
            const failedIds = res.results.filter((r) => !r.ok).map((r) => r.id);
            failedIds.forEach((id) => commsState.selectedIds.delete(id));
          }
          window.commsClearSelection();
          closeModal();
          if (typeof loadClients === 'function') await loadClients();
        } catch (err) {
          toast(err.message || 'Could not delete clients', 'error');
          Loader?.button(btn, false);
        }
      });
    }, 40);
  };

  /* ═══════════════════════════════════════════════════════
     RESTORE / TRASH BIN
     ═══════════════════════════════════════════════════════ */
  window.openTrashBin = async function () {
    openModal('Trash bin', '<p class="text-sm" style="color:var(--text-muted)">Loading…</p>');
    try {
      const { deleted } = await apiCall('/admin/clients/deleted');
      if (!deleted.length) {
        $('modalBody').innerHTML = '<div class="empty-state"><p>No deleted clients. Soft-deleted clients are restorable for 30 days.</p></div>';
        return;
      }
      $('modalBody').innerHTML = `
        <div class="overflow-x-auto">
          <table class="w-full dash-table">
            <thead><tr><th>Name</th><th>Email</th><th>Deleted</th><th>Restorable until</th><th></th></tr></thead>
            <tbody>${deleted.map((c) => `
              <tr>
                <td class="font-medium">${esc(c.name)}</td>
                <td style="color:var(--text-muted)">${esc(c.email)}</td>
                <td style="color:var(--text-muted)">${esc(c.deleted_at || '—')}</td>
                <td style="color:var(--text-muted)">${esc(c.restorable_until || '—')}</td>
                <td><button class="btn-gold" onclick="commsRestoreClient(${c.id})">Restore</button></td>
              </tr>`).join('')}</tbody>
          </table>
        </div>`;
      if (window.lucide) lucide.createIcons();
    } catch (err) {
      $('modalBody').innerHTML = `<p class="text-sm" style="color:var(--c-red)">${esc(err.message || 'Failed to load')}</p>`;
    }
  };

  window.commsRestoreClient = async function (id) {
    try {
      await apiCall('/admin/clients/' + id + '/restore', { method: 'POST' });
      toast('Client restored', 'success');
      window.openTrashBin();
    } catch (err) { toast(err.message || 'Could not restore', 'error'); }
  };

  /* ═══════════════════════════════════════════════════════
     COMPOSER — individual + bulk SMS/email
     ═══════════════════════════════════════════════════════ */
  window.commsMessageSelected = function () {
    const ids = window.commsSelectedIds();
    if (!ids.length) return;
    openMessageComposer({ recipientIds: ids });
  };

  /**
   * openMessageComposer({ recipientIds })
   * recipientIds: number[] — if 1 entry, individual mode; if >1, bulk mode
   * with a recipient/consent preview.
   */
  window.openMessageComposer = function ({ recipientIds }) {
    if (!Array.isArray(recipientIds) || !recipientIds.length) {
      toast('No recipients selected', 'warning'); return;
    }
    const isBulk = recipientIds.length > 1;
    const clients = (window.state.clients || []).filter((c) => recipientIds.includes(Number(c.id)));
    const html = `
      <div class="comms-composer">
        <div class="comms-tabs">
          <button class="comms-tab active" data-channel="email" onclick="commsPickChannel('email')">Email</button>
          <button class="comms-tab" data-channel="sms" onclick="commsPickChannel('sms')">SMS</button>
        </div>
        ${isBulk ? `<div class="comms-recipients">
          <div class="comms-recipients-count"><i data-lucide="users" class="w-4 h-4"></i> ${recipientIds.length} recipients</div>
          <button class="btn-outline comms-recipients-toggle" onclick="commsToggleRecipientList()">View / consent</button>
        </div>` : `<div class="comms-recipients"><div class="comms-recipients-count"><i data-lucide="user" class="w-4 h-4"></i> ${esc(clients[0]?.name || 'Recipient')}</div></div>`}
        <div id="commsRecipientPreview" class="comms-recipient-preview hidden">
          <table class="w-full text-xs">
            <thead><tr><th>Recipient</th><th>Channel</th><th>Consent</th></tr></thead>
            <tbody>${clients.map((c) => `
              <tr>
                <td>${esc(c.name)}<br><span style="color:var(--text-muted)">${esc(c.email || '')}</span></td>
                <td id="commsCh_${c.id}">—</td>
                <td id="commsCons_${c.id}" class="comms-consent">…</td>
              </tr>`).join('')}</tbody>
          </table>
        </div>
        <label class="comms-field">
          <span>Template <small style="color:var(--text-muted)">(optional)</small></span>
          <select id="commsTemplate" class="form-input" onchange="commsApplyTemplate()">
            <option value="">— Blank —</option>
          </select>
        </label>
        <label class="comms-field comms-subject-wrap">
          <span>Subject</span>
          <input type="text" id="commsSubject" class="form-input" placeholder="Subject line" maxlength="200">
        </label>
        <label class="comms-field">
          <span>Message body <small style="color:var(--text-muted)">— supports {{first_name}}, {{name}}, {{email}}, {{plan}}, {{amount_due}}</small></span>
          <textarea id="commsBody" class="form-input comms-body" rows="6" maxlength="918" oninput="commsUpdateCharCount()"></textarea>
          <div class="comms-charcount"><span id="commsCharCount">0</span> characters <span id="commsSegments"></span></div>
        </label>
        <label class="comms-field comms-schedule-wrap">
          <span><input type="checkbox" id="commsScheduleChk" onchange="commsToggleSchedule()"> Schedule for later</span>
          <input type="datetime-local" id="commsScheduleAt" class="form-input hidden" disabled>
        </label>
        <div class="comms-actions">
          <button class="btn-outline" onclick="commsTestSend()">Test send to me</button>
          <button class="btn-neutral" onclick="closeModal()">Cancel</button>
          <button class="btn-gold" id="commsSendBtn"><i data-lucide="send" class="w-4 h-4"></i> Send</button>
        </div>
      </div>`;
    openModal(isBulk ? `Send to ${recipientIds.length} clients` : 'Send message', html);
    if (window.lucide) lucide.createIcons();
    setTimeout(() => {
      commsState.composer = { recipientIds, isBulk };
      commsPickChannel('email'); // default tab
      commsLoadTemplates('email');
      // consent preview (lazy, non-blocking)
      commsLoadConsentPreview(recipientIds, 'email');
      $('commsSendBtn').addEventListener('click', commsSendCampaign);
    }, 40);
  };

  let commsChannel = 'email';
  window.commsPickChannel = function (channel) {
    commsChannel = channel;
    document.querySelectorAll('.comms-tab').forEach((t) => t.classList.toggle('active', t.dataset.channel === channel));
    const subjectWrap = document.querySelector('.comms-subject-wrap');
    if (subjectWrap) subjectWrap.style.display = channel === 'email' ? '' : 'none';
    const body = $('commsBody');
    if (body) body.maxLength = channel === 'sms' ? 918 : 5000;
    commsLoadTemplates(channel);
    if (commsState.composer) commsLoadConsentPreview(commsState.composer.recipientIds, channel);
    commsUpdateCharCount();
  };

  window.commsToggleRecipientList = function () {
    $('commsRecipientPreview')?.classList.toggle('hidden');
  };

  window.commsToggleSchedule = function () {
    const chk = $('commsScheduleChk');
    const inp = $('commsScheduleAt');
    if (!inp) return;
    inp.disabled = !chk.checked;
    inp.classList.toggle('hidden', !chk.checked);
    if (chk.checked && !inp.value) {
      const now = new Date(Date.now() + 60 * 60 * 1000);
      inp.value = now.toISOString().slice(0, 16);
    }
  };

  window.commsUpdateCharCount = function () {
    const body = $('commsBody'); if (!body) return;
    const n = body.value.length;
    $('commsCharCount').textContent = String(n);
    if (commsChannel === 'sms') {
      const seg = n <= 0 ? 0 : n <= 160 ? 1 : Math.ceil(n / 153);
      $('commsSegments').textContent = '· ' + seg + ' SMS segment' + (seg === 1 ? '' : 's');
    } else {
      $('commsSegments').textContent = '';
    }
  };

  async function commsLoadTemplates(channel) {
    try {
      const { templates } = await apiCall('/admin/templates?channel=' + channel);
      commsState.templates = templates;
      const sel = $('commsTemplate'); if (!sel) return;
      sel.innerHTML = '<option value="">— Blank —</option>' + templates.map((t) =>
        `<option value="${t.id}">${esc(t.name)}</option>`).join('');
    } catch { /* ignore — blank stays selected */ }
  }

  window.commsApplyTemplate = function () {
    const id = Number($('commsTemplate')?.value);
    const tpl = commsState.templates.find((t) => Number(t.id) === id);
    if (!tpl) return;
    if ($('commsSubject')) $('commsSubject').value = tpl.subject || '';
    if ($('commsBody')) $('commsBody').value = tpl.body || '';
    commsUpdateCharCount();
  };

  async function commsLoadConsentPreview(ids, channel) {
    for (const id of ids) {
      const ch = $('commsCh_' + id); const co = $('commsCons_' + id);
      if (!ch || !co) continue;
      ch.textContent = channel === 'sms' ? 'SMS' : 'Email';
      try {
        const { consent } = await apiCall('/admin/consent/' + id);
        const latest = consent.find((c) => c.channel === channel);
        if (!latest) {
          co.textContent = 'not set';
          co.className = 'comms-consent warn';
        } else if (latest.status === 'opt_in') {
          co.textContent = 'opted in';
          co.className = 'comms-consent ok';
        } else {
          co.textContent = 'opted out';
          co.className = 'comms-consent bad';
        }
      } catch {
        co.textContent = '—'; co.className = 'comms-consent warn';
      }
    }
  }

  window.commsTestSend = async function () {
    const body = $('commsBody')?.value.trim();
    if (!body) { toast('Message body is empty', 'warning'); return; }
    const subject = $('commsSubject')?.value.trim() || '';
    const btn = event?.target;
    try {
      if (btn) Loader?.button(btn, true, 'Sending…');
      const res = await apiCall('/admin/campaigns', {
        method: 'POST',
        body: { channel: commsChannel, subject, body, recipient_ids: [], test: true }
      });
      toast('Test sent to your account', 'success');
    } catch (err) { toast(err.message || 'Test send failed', 'error'); }
    finally { if (btn) Loader?.button(btn, false); }
  };

  async function commsSendCampaign() {
    const { recipientIds, isBulk } = commsState.composer || {};
    if (!recipientIds?.length) return;
    const body = $('commsBody')?.value.trim();
    const subject = $('commsSubject')?.value.trim() || '';
    if (!body) { toast('Message body is empty', 'warning'); return; }
    if (commsChannel === 'email' && !subject) {
      if (!confirm('Send email with no subject?')) return;
    }
    const scheduleChk = $('commsScheduleChk')?.checked;
    const scheduleAt = $('commsScheduleAt')?.value;
    if (scheduleChk && !scheduleAt) { toast('Pick a schedule time', 'warning'); return; }

    // Consent gate: refuse bulk send if any recipient is opted out for this channel.
    if (isBulk) {
      const optedOut = document.querySelectorAll('.comms-consent.bad');
      if (optedOut.length) {
        if (!confirm(`${optedOut.length} recipient(s) have opted out of ${commsChannel}. They will be skipped. Continue?`)) return;
      }
    }

    const payload = {
      channel: commsChannel,
      subject,
      body,
      recipient_ids: recipientIds,
      schedule_for: scheduleChk ? new Date(scheduleAt).toISOString() : undefined
    };
    const btn = $('commsSendBtn');
    Loader?.button(btn, true, 'Sending…');
    try {
      const res = await apiCall('/admin/campaigns', { method: 'POST', body: payload });
      if (res.scheduled) {
        toast(`Scheduled for ${new Date(res.campaign.scheduled_for).toLocaleString()}`, 'success');
      } else {
        const s = res.summary || {};
        toast(`Sent ${s.sent || 0}${s.failed ? ', ' + s.failed + ' failed' : ''}${s.skipped ? ', ' + s.skipped + ' skipped (no consent/missing address)' : ''}`,
          s.failed ? 'warning' : 'success');
      }
      window.commsClearSelection();
      closeModal();
    } catch (err) {
      toast(err.message || 'Send failed', 'error');
      Loader?.button(btn, false);
    }
  }

  /* ═══════════════════════════════════════════════════════
     CAMPAIGNS VIEW — delivery status per recipient
     ═══════════════════════════════════════════════════════ */
  window.loadCampaigns = async function () {
    try {
      const { campaigns } = await apiCall('/admin/campaigns?limit=100');
      commsState.campaigns = campaigns;
      renderCampaigns();
    } catch (err) { toast(err.message || 'Could not load campaigns', 'error'); }
  };

  window.renderCampaigns = function () {
    const wrap = $('commsCampaignsList');
    if (!wrap) return;
    if (!commsState.campaigns.length) {
      wrap.innerHTML = '<div class="empty-state"><p>No campaigns yet. Use “Message” on a client or bulk-select to send one.</p></div>';
      return;
    }
    wrap.innerHTML = commsState.campaigns.map((c) => `
      <div class="comms-campaign-row" onclick="openCampaignDetail(${c.id})">
        <div class="cc-left">
          <div class="cc-title">${c.test ? '<span class="badge badge-purple">TEST</span> ' : ''}${esc(c.subject || c.body.slice(0, 60))}</div>
          <div class="cc-meta">
            <span class="badge ${c.channel === 'sms' ? 'badge-gold' : 'badge-blue'}">${c.channel.toUpperCase()}</span>
            <span class="badge ${c.status === 'completed' ? 'badge-green' : c.status === 'scheduled' ? 'badge-gold' : c.status === 'cancelled' ? 'badge-gray' : 'badge-gray'}">${esc(c.status)}</span>
            <span style="color:var(--text-muted)">${esc(c.sent_at || c.created_at || '')}</span>
          </div>
        </div>
        <div class="cc-right">
          <span>${c.sent || 0} sent</span>
          <span style="color:var(--c-red)">${c.failed || 0} failed</span>
          <span style="color:var(--text-muted)">${c.skipped || 0} skipped</span>
        </div>
      </div>`).join('');
  };

  window.openCampaignDetail = async function (id) {
    openModal('Campaign', '<p class="text-sm" style="color:var(--text-muted)">Loading…</p>');
    try {
      const { campaign, recipients } = await apiCall('/admin/campaigns/' + id);
      $('modalBody').innerHTML = `
        <div class="comms-campaign-detail">
          <div class="ccd-head">
            <div><span class="badge ${campaign.channel === 'sms' ? 'badge-gold' : 'badge-blue'}">${campaign.channel.toUpperCase()}</span>
              <span class="badge badge-gray">${esc(campaign.status)}</span></div>
            <h3 class="font-display font-bold text-gold">${esc(campaign.subject || '(no subject)')}</h3>
            <p class="text-xs" style="color:var(--text-muted)">Sent ${esc(campaign.created_at || '')} · ${recipients.length} recipients</p>
          </div>
          <div class="ccd-body"><pre class="comms-pre">${esc(campaign.body)}</pre></div>
          ${campaign.status === 'scheduled' ? `<button class="btn-danger" onclick="commsCancelCampaign(${id})">Cancel scheduled send</button>` : ''}
          ${campaign.failed ? `<button class="btn-gold" onclick="commsRetryCampaign(${id})">Retry ${campaign.failed} failed</button>` : ''}
          <div class="overflow-x-auto">
            <table class="w-full dash-table">
              <thead><tr><th>Recipient</th><th>To</th><th>Status</th><th>Updated</th><th>Error</th></tr></thead>
              <tbody>${recipients.map((r) => `
                <tr>
                  <td>${esc(r.user_id)}</td>
                  <td style="color:var(--text-muted)">${esc(r.to || '—')}</td>
                  <td><span class="badge ${r.status === 'sent' || r.status === 'delivered' ? 'badge-green' : r.status === 'failed' || r.status === 'bounced' ? 'badge-red' : 'badge-gray'}">${esc(r.status)}</span></td>
                  <td style="color:var(--text-muted)">${esc(r.updated_at || '—')}</td>
                  <td style="color:var(--c-red)">${esc(r.error || '')}</td>
                </tr>`).join('')}</tbody>
            </table>
          </div>
        </div>`;
      if (window.lucide) lucide.createIcons();
    } catch (err) {
      $('modalBody').innerHTML = `<p style="color:var(--c-red)">${esc(err.message || 'Failed to load')}</p>`;
    }
  };

  window.commsCancelCampaign = async function (id) {
    try {
      await apiCall('/admin/campaigns/' + id + '/cancel', { method: 'POST' });
      toast('Campaign cancelled', 'success');
      window.openCampaignDetail(id);
      window.loadCampaigns();
    } catch (err) { toast(err.message || 'Could not cancel', 'error'); }
  };

  window.commsRetryCampaign = async function (id) {
    try {
      const res = await apiCall('/admin/campaigns/' + id + '/retry', { method: 'POST' });
      toast(`Retried ${res.ok}/${res.retried}`, res.fail ? 'warning' : 'success');
      window.openCampaignDetail(id);
      window.loadCampaigns();
    } catch (err) { toast(err.message || 'Retry failed', 'error'); }
  };

  /* ═══════════════════════════════════════════════════════
     TEMPLATES MANAGER
     ═══════════════════════════════════════════════════════ */
  window.openTemplatesManager = async function () {
    openModal('Message templates', '<p class="text-sm" style="color:var(--text-muted)">Loading…</p>');
    await commsRenderTemplates();
  };

  async function commsRenderTemplates() {
    try {
      const [sms, email] = await Promise.all([
        apiCall('/admin/templates?channel=sms'),
        apiCall('/admin/templates?channel=email')
      ]);
      const all = [...(email.templates || []), ...(sms.templates || [])];
      $('modalBody').innerHTML = `
        <div class="comms-templates">
          <div class="comms-actions">
            <button class="btn-gold" onclick="commsOpenTemplateEditor()"><i data-lucide="plus" class="w-4 h-4"></i> New template</button>
          </div>
          <div class="overflow-x-auto">
            <table class="w-full dash-table">
              <thead><tr><th>Name</th><th>Channel</th><th>Preview</th><th></th></tr></thead>
              <tbody>${all.map((t) => `
                <tr>
                  <td class="font-medium">${esc(t.name)}</td>
                  <td><span class="badge ${t.channel === 'sms' ? 'badge-gold' : 'badge-blue'}">${t.channel.toUpperCase()}</span></td>
                  <td style="color:var(--text-muted)">${esc((t.subject ? t.subject + ' — ' : '') + (t.body || '').slice(0, 80))}</td>
                  <td class="whitespace-nowrap">
                    <button class="text-xs hover:underline mr-2" style="color:var(--text-muted)" onclick="commsOpenTemplateEditor(${t.id})">Edit</button>
                    <button class="text-xs hover:underline" style="color:var(--c-red)" onclick="commsDeleteTemplate(${t.id})">Delete</button>
                  </td>
                </tr>`).join('') || '<tr><td colspan="4" class="empty-state">No templates yet.</td></tr>'}</tbody>
            </table>
          </div>
        </div>`;
      commsState.templates = all;
      if (window.lucide) lucide.createIcons();
    } catch (err) {
      $('modalBody').innerHTML = `<p style="color:var(--c-red)">${esc(err.message || 'Failed to load')}</p>`;
    }
  }

  window.commsOpenTemplateEditor = async function (id) {
    const existing = id ? commsState.templates.find((t) => Number(t.id) === Number(id)) : null;
    const html = `
      <form id="commsTplForm" class="comms-tpl-form">
        <label class="comms-field"><span>Name</span><input type="text" id="tplName" class="form-input" required maxlength="120" value="${existing ? esc(existing.name) : ''}"></label>
        <label class="comms-field"><span>Channel</span>
          <select id="tplChannel" class="form-input" ${existing ? 'disabled' : ''} onchange="commsTplChannelChanged()">
            <option value="email" ${existing && existing.channel === 'email' ? 'selected' : ''}>Email</option>
            <option value="sms" ${existing && existing.channel === 'sms' ? 'selected' : ''}>SMS</option>
          </select>
        </label>
        <label class="comms-field comms-subject-wrap"><span>Subject (email only)</span>
          <input type="text" id="tplSubject" class="form-input" maxlength="200" value="${existing ? esc(existing.subject || '') : ''}">
        </label>
        <label class="comms-field"><span>Body <small style="color:var(--text-muted)">— {{first_name}}, {{name}}, {{plan}}…</small></span>
          <textarea id="tplBody" class="form-input" rows="6" maxlength="5000" required>${existing ? esc(existing.body || '') : ''}</textarea>
        </label>
        <div class="comms-actions">
          <button type="button" class="btn-neutral" onclick="openTemplatesManager()">Back</button>
          <button type="submit" class="btn-gold" id="tplSaveBtn">Save</button>
        </div>
      </form>`;
    openModal(existing ? 'Edit template' : 'New template', html);
    if (window.lucide) lucide.createIcons();
    commsTplChannelChanged();
    setTimeout(() => {
      $('commsTplForm').addEventListener('submit', async (e) => {
        e.preventDefault();
        const payload = {
          name: $('tplName').value.trim(),
          channel: $('tplChannel').value,
          subject: $('tplSubject').value.trim(),
          body: $('tplBody').value
        };
        const btn = $('tplSaveBtn');
        Loader?.button(btn, true, 'Saving…');
        try {
          if (existing) await apiCall('/admin/templates/' + existing.id, { method: 'PUT', body: payload });
          else await apiCall('/admin/templates', { method: 'POST', body: payload });
          toast('Template saved', 'success');
          await commsRenderTemplates();
        } catch (err) { toast(err.message || 'Save failed', 'error'); Loader?.button(btn, false); }
      });
    }, 40);
  };

  window.commsTplChannelChanged = function () {
    const ch = $('tplChannel')?.value;
    const sw = document.querySelector('#commsTplForm .comms-subject-wrap');
    if (sw) sw.style.display = ch === 'email' ? '' : 'none';
  };

  window.commsDeleteTemplate = async function (id) {
    const ok = await showConfirm({ title: 'Delete this template?', message: 'This cannot be undone.', confirmText: 'Delete', variant: 'danger', icon: 'trash-2' });
    if (!ok) return;
    try {
      await apiCall('/admin/templates/' + id, { method: 'DELETE' });
      toast('Template deleted', 'success');
      await commsRenderTemplates();
    } catch (err) { toast(err.message || 'Delete failed', 'error'); }
  };

  /* ═══════════════════════════════════════════════════════
     CONSENT — set from client detail or row menu
     ═══════════════════════════════════════════════════════ */
  window.setConsent = async function (userId, channel, status) {
    try {
      await apiCall('/admin/consent/' + userId, { method: 'POST', body: { channel, status } });
      toast(`${channel} ${status === 'opt_in' ? 'opt-in' : 'opt-out'} recorded`, 'success');
    } catch (err) { toast(err.message || 'Could not update consent', 'error'); }
  };

  /* ═══════════════════════════════════════════════════════
     EXPORT selected — reuse the existing exportData but scope
     to the selected ids (the backend export ignores filters
     today, so we filter client-side before download).
     ═══════════════════════════════════════════════════════ */
  window.commsExportSelected = function () {
    const ids = window.commsSelectedIds();
    if (!ids.length) return;
    const rows = (window.state.clients || []).filter((c) => ids.includes(Number(c.id)));
    const headers = ['id', 'name', 'email', 'goal', 'latestWeightKg', 'membership_status', 'membership_plan', 'lastActivity'];
    const csv = [headers.join(','), ...rows.map((r) => headers.map((h) => JSON.stringify(r[h] ?? '')).join(','))].join('\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = 'clients-selected.csv'; a.click();
    URL.revokeObjectURL(url);
  };

  /* ═══════════════════════════════════════════════════════
     BOOT HOOK — fire after the dashboard's own boot finishes.
     We poll briefly for #clientListTbody so we work even if
     this <script defer> runs before the inline IIFE.
     ═══════════════════════════════════════════════════════ */
  function bootComms() {
    window.initClientMultiSelect();
  }
  if (document.readyState === 'complete' || document.readyState === 'interactive') {
    setTimeout(bootComms, 200);
  } else {
    document.addEventListener('DOMContentLoaded', () => setTimeout(bootComms, 200));
  }
})();