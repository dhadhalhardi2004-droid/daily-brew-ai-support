import { escapeHtml, formatDateTime, formatCompactDateTime, formatInr, renderBars } from './ui-utils.js';
import { updatePageHeader } from './page-config.js';
import { renderRecentOrders, renderRecentTickets } from './overview-view.js';
import { renderOrdersTable } from './orders-view.js';
import { renderAnalytics } from './analytics-view.js';
import { renderKnowledgeEntries } from './knowledge-base-view.js';
import { AudioAssistant } from './audio-assistant.js';
import { buildOpsBriefing } from './ops-briefing.js';

let audioAssistant = null;
let latestOverviewMetrics = null;
let latestRepeatOpenCustomers = null;
let overviewFlagsReady = false;

function showToast(message, variant = 'success') {
  const toast = document.getElementById('toast');
  toast.textContent = message;
  toast.className = `toast ${variant}`;
  toast.hidden = false;
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => {
    toast.hidden = true;
  }, 3500);
}

function updateOpsBriefingAvailability() {
  audioAssistant?.setBriefingEnabled(Boolean(latestOverviewMetrics && overviewFlagsReady && latestRepeatOpenCustomers !== null));
}

function playOpsBriefing() {
  if (!latestOverviewMetrics || !overviewFlagsReady || latestRepeatOpenCustomers === null) {
    showToast('Live dashboard data is still loading. Try again shortly.', 'info');
    return;
  }
  try { audioAssistant.speak(buildOpsBriefing(latestOverviewMetrics, latestRepeatOpenCustomers), { briefing: true }); }
  catch (error) { showToast(error.message, 'error'); }
}

audioAssistant = new AudioAssistant({ onNotice: showToast, onBriefing: playOpsBriefing });

function setInlineFeedback(el, message, variant = 'info') {
  if (!message) {
    el.hidden = true;
    el.textContent = '';
    el.className = 'inline-feedback';
    return;
  }
  el.textContent = message;
  el.className = `inline-feedback ${variant}`;
  el.hidden = false;
}

async function apiFetch(url, options) {
  const res = await fetch(url, { credentials: 'same-origin', ...options });
  let data = {};
  try {
    data = await res.json();
  } catch {
    data = {};
  }
  if (!res.ok) {
    if (res.status === 401 && !url.startsWith('/api/auth/')) window.location.replace('/login.html');
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  const updated = document.getElementById('last-updated');
  if (updated) updated.textContent = 'Last updated: Just now';
  return data;
}

function renderStatusBadge(status) {
  const safe = escapeHtml(status);
  return `<span class="badge badge-${safe}">${safe}</span>`;
}

function switchTab(tabName) {
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    const active = btn.dataset.tab === tabName;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
  });
  document.querySelectorAll('.tab-panel').forEach((panel) => {
    const active = panel.id === `panel-${tabName}`;
    panel.classList.toggle('active', active);
    panel.hidden = !active;
  });
}

async function runSearch(query) {
  const input = document.getElementById('search-input');
  const submitBtn = document.getElementById('search-submit-btn');
  const clearBtn = document.getElementById('clear-search-btn');
  const feedbackEl = document.getElementById('search-feedback');
  const container = document.getElementById('search-results');

  const trimmed = String(query ?? input.value ?? '').trim();
  if (!trimmed) {
    setInlineFeedback(
      feedbackEl,
      'Please enter a customer phone number (e.g. 9876500011), Order ID (e.g. DB10231), or AWB (e.g. DL883201).',
      'error'
    );
    container.hidden = true;
    input.focus();
    return;
  }

  input.value = trimmed;
  clearBtn.hidden = false;
  setInlineFeedback(feedbackEl, '');
  submitBtn.disabled = true;
  submitBtn.textContent = 'Searching...';
  container.hidden = false;
  container.innerHTML = '<div class="loading-state">Looking up customer orders...</div>';

  try {
    const data = await apiFetch(`/api/orders/search?q=${encodeURIComponent(trimmed)}`);

    if (!data.found) {
      container.innerHTML = `
        <div class="empty-state">
          <strong>No orders matched "${escapeHtml(trimmed)}"</strong>
          Check the spelling or try searching by the customer's 10-digit phone number, Order ID (DB...), or courier AWB.
        </div>
      `;
      return;
    }

    const c = data.customer;
    const matchLabel =
      data.matchedBy === 'order_id'
        ? 'Order ID'
        : data.matchedBy === 'awb'
          ? 'Courier AWB'
          : 'Phone Number';

    const repeatFlag = c.multipleOpenTickets
      ? `<span class="badge badge-flag-repeat">Flagged: ${escapeHtml(c.openTicketCount)} Open Tickets</span>`
      : '';

    const staleCount = data.orders.filter((o) => o.is_stale_shipment).length;
    const staleBanner = staleCount
      ? `<span class="badge badge-flag-stale">Flagged: ${staleCount} Delayed Shipment${staleCount > 1 ? 's' : ''} (&gt;7d)</span>`
      : '';

    const flagExplanation =
      c.multipleOpenTickets || staleCount
        ? `<div class="flag-reason-bar ${c.multipleOpenTickets ? 'urgent' : ''}">
            <span>
              <strong>Why flagged:</strong>
              ${c.multipleOpenTickets ? `Customer currently has ${escapeHtml(c.openTicketCount)} open tickets.` : ''}
              ${staleCount ? `${staleCount} order(s) remain in "shipped" status more than 7 days after creation.` : ''}
            </span>
          </div>`
        : '';

    container.innerHTML = `
      <div class="customer-banner">
        <div>
          <div class="customer-title">${escapeHtml(c.name)} · <span class="mono">${escapeHtml(c.phone)}</span></div>
          <div class="customer-sub">
            Matched via <strong>${escapeHtml(matchLabel)}</strong> · Showing all ${escapeHtml(c.totalOrders)} order(s), newest first
          </div>
        </div>
        <div class="banner-badges">
          ${staleBanner}
          ${repeatFlag}
          <span class="badge badge-open">Open tickets: ${escapeHtml(c.openTicketCount)}</span>
        </div>
      </div>
      ${flagExplanation}
      ${renderOrdersTable(data.orders, data.matchedOrderId)}
    `;
  } catch (err) {
    container.hidden = true;
    setInlineFeedback(feedbackEl, err.message, 'error');
  } finally {
    submitBtn.disabled = false;
    submitBtn.textContent = 'Search Orders';
  }
}

function buildFlagReasons(ticket) {
  const reasons = [];
  if (ticket.flags.staleShipment) {
    reasons.push(
      `Order ${ticket.latestOrder?.order_id} was shipped ${ticket.latestOrder?.days_since_created} days ago and is still not marked delivered.`
    );
  }
  if (ticket.flags.multipleOpenTickets) {
    reasons.push(
      `Customer currently has ${ticket.flags.openTicketCount} open support tickets.`
    );
  }
  if (ticket.flags.missingOrder) {
    reasons.push('No order is linked to this phone number in the database.');
  }
  return reasons;
}

function renderTicketCard(ticket) {
  const customerName = ticket.latestOrder?.customer_name || 'Unlinked Customer';
  const flagBadges = [];
  if (ticket.flags.staleShipment) {
    flagBadges.push(
      `<span class="badge badge-flag-stale">Delayed Shipment (${escapeHtml(ticket.latestOrder?.days_since_created)}d)</span>`
    );
  }
  if (ticket.flags.multipleOpenTickets) {
    flagBadges.push(
      `<span class="badge badge-flag-repeat">${escapeHtml(ticket.flags.openTicketCount)} Open Tickets</span>`
    );
  }
  if (ticket.flags.missingOrder) {
    flagBadges.push('<span class="badge badge-returned">No Linked Order</span>');
  }

  const reasons = buildFlagReasons(ticket);
  const flagReasonHtml = reasons.length
    ? `<div class="flag-reason-bar ${ticket.flags.multipleOpenTickets ? 'urgent' : ''}">
        <span><strong>Attention:</strong> ${escapeHtml(reasons.join(' '))}</span>
      </div>`
    : '';

  const orderHtml = ticket.latestOrder
    ? `
      <div class="latest-order-box">
        <div>
          <div class="ticket-meta-top">
            <strong>Latest Order: <button type="button" class="order-detail-btn mono" data-order-id="${escapeHtml(ticket.latestOrder.order_id)}">${escapeHtml(ticket.latestOrder.order_id)}</button></strong>
            ${renderStatusBadge(ticket.latestOrder.status)}
            <strong>${formatInr(ticket.latestOrder.total)}</strong>
          </div>
          <div class="order-summary-grid">
            <span><strong>Items:</strong> ${escapeHtml(ticket.latestOrder.items)}</span>
            <span><strong>Courier:</strong> ${escapeHtml(ticket.latestOrder.courier || 'Pending pickup')}</span>
            <span><strong>AWB:</strong> <span class="mono">${escapeHtml(ticket.latestOrder.awb || 'Pending')}</span></span>
            <span><strong>Pincode:</strong> <span class="mono">${escapeHtml(ticket.latestOrder.pincode)}</span></span>
            <span><strong>Placed:</strong> ${formatDateTime(ticket.latestOrder.created_at)}</span>
          </div>
        </div>
        <button type="button" class="btn btn-secondary btn-sm inspect-customer-btn" data-phone="${escapeHtml(ticket.customer_phone)}">
          View All Orders
        </button>
      </div>
    `
    : `
      <div class="latest-order-box">
        <span class="customer-sub">No order records found for phone <strong class="mono">${escapeHtml(ticket.customer_phone)}</strong>.</span>
      </div>
    `;

  const basisLabel = ticket.latestOrder
    ? `Based on status: ${ticket.latestOrder.status}`
    : 'Missing-order fallback';

  const savedNotice = ticket.sent_reply
    ? `<div class="saved-reply-note">
        <strong>Saved reply (${formatDateTime(ticket.replied_at)}):</strong> ${escapeHtml(ticket.sent_reply)}
      </div>`
    : '';

  const initialTextareaValue = ticket.sent_reply || ticket.suggestedReply;
  const cardFlagClass = ticket.flags.multipleOpenTickets
    ? 'has-repeat-flag'
    : ticket.flags.staleShipment
      ? 'has-flag'
      : '';

  return `
    <article
      class="ticket-card ${cardFlagClass}"
      data-ticket-id="${escapeHtml(ticket.ticket_id)}"
      data-suggested-reply="${escapeHtml(ticket.suggestedReply)}"
    >
      <div class="ticket-head">
        <div class="ticket-identity">
          <div class="ticket-meta-top">
            <span class="ticket-id">${escapeHtml(ticket.ticket_id)}</span>
            <span class="badge badge-channel">${escapeHtml(ticket.channel)}</span>
            ${renderStatusBadge(ticket.status)}
            <span class="customer-sub">${formatDateTime(ticket.created_at)}</span>
            <span class="badge badge-priority-${escapeHtml(ticket.priority || 'low')}" title="Rule: ${escapeHtml(ticket.priorityReason || 'Routine support request')}">${escapeHtml(ticket.priority || 'low')} priority</span>
          </div>
          <div class="ticket-customer-line">
            <strong>${escapeHtml(customerName)}</strong> · <span class="mono">${escapeHtml(ticket.customer_phone)}</span>
          </div>
        </div>
        <div class="ticket-flags">${flagBadges.join('')}</div>
      </div>

      ${flagReasonHtml}

      <div class="customer-message">
        <span class="message-label">Customer Message</span>
        <div class="message-text">${escapeHtml(ticket.message)}</div>
      </div>

      ${orderHtml}

      <div class="reply-box">
        <div class="reply-box-header">
          <div class="reply-box-title">
            <label for="reply-${escapeHtml(ticket.ticket_id)}">Suggested Reply (editable)</label>
            <span class="reply-basis-tag">${escapeHtml(basisLabel)}</span>
          </div>
          <div class="reply-tools"><button type="button" class="btn btn-secondary btn-sm generate-reply-btn">Generate AI suggestion</button><button type="button" class="btn btn-ghost btn-sm reset-reply-btn">Reset to template</button></div>
        </div>
        <textarea id="reply-${escapeHtml(ticket.ticket_id)}">${escapeHtml(initialTextareaValue)}</textarea>
        <div class="draft-sources muted" hidden></div>
        <div class="inline-feedback ticket-feedback" hidden></div>
        ${savedNotice}
        <button type="button" class="btn btn-ghost btn-sm reply-history-btn" data-ticket-id="${escapeHtml(ticket.ticket_id)}">View reply history</button>
        <div class="reply-history" data-history-for="${escapeHtml(ticket.ticket_id)}" hidden></div>
        <div class="reply-actions">
          <label class="status-after-label">Status after saving <select class="status-after"><option value="open" ${ticket.status==='open'?'selected':''}>Open / pending</option><option value="resolved" ${ticket.status==='resolved'?'selected':''}>Resolved</option></select></label>
          <button type="button" class="btn btn-secondary btn-sm copy-reply-btn">Copy reply</button>
          <button type="button" class="btn btn-primary btn-sm send-reply-btn">
            ${ticket.status === 'resolved' ? 'Update Saved Reply' : 'Send Reply'}
          </button>
        </div>
      </div>
    </article>
  `;
}

async function loadTickets() {
  const status = document.getElementById('ticket-status-filter').value;
  const listEl = document.getElementById('tickets-list');
  const noteEl = document.getElementById('tickets-summary-note');
  listEl.innerHTML = '<div class="loading-state">Loading support tickets...</div>';

  try {
    const data = await apiFetch(`/api/tickets?status=${encodeURIComponent(status)}`);
    noteEl.textContent = `Showing ${data.tickets.length} ${status === 'all' ? '' : status + ' '}ticket(s), newest first.`;

    if (!data.tickets.length) {
      listEl.innerHTML = `
        <div class="empty-state">
          <strong>No ${escapeHtml(status)} tickets</strong>
          Switch the status filter above to review resolved or all tickets.
        </div>
      `;
      return;
    }
    listEl.innerHTML = data.tickets.map(renderTicketCard).join('');
  } catch (err) {
    listEl.innerHTML = `<div class="inline-feedback error">${escapeHtml(err.message)}</div>`;
  }
}

async function loadFlagsAndHealth() {
  overviewFlagsReady = false;
  updateOpsBriefingAvailability();
  const [health, flags] = await Promise.all([
    apiFetch('/api/health'),
    apiFetch('/api/flags?days=7'),
  ]);

  document.getElementById('stat-orders').textContent = Number(health.counts.orders).toLocaleString('en-IN');
  document.getElementById('stat-open-tickets').textContent = health.counts.openTickets;
  document.getElementById('stat-stale').textContent = flags.counts.staleShipments;
  document.getElementById('stat-repeat').textContent = flags.counts.repeatOpenTicketCustomers;
  latestRepeatOpenCustomers = Number(flags.counts.repeatOpenTicketCustomers) || 0;
  if (latestOverviewMetrics) latestOverviewMetrics.repeat_open_customers = latestRepeatOpenCustomers;
  overviewFlagsReady = true;
  updateOpsBriefingAvailability();

  document.getElementById('tab-count-tickets').textContent = health.counts.openTickets;
  document.getElementById('tab-count-stale').textContent = flags.counts.staleShipments;
  document.getElementById('tab-count-repeat').textContent = flags.counts.repeatOpenTicketCustomers;

  const attentionEl = document.getElementById('attention-banner');
  if (flags.counts.staleShipments > 0 || flags.counts.repeatOpenTicketCustomers > 0) {
    attentionEl.hidden = false;
    attentionEl.innerHTML = `
      <div>
        <strong>Needs Attention:</strong>
        ${escapeHtml(flags.counts.staleShipments)} shipment(s) have exceeded 7 days in transit, and
        ${escapeHtml(flags.counts.repeatOpenTicketCustomers)} customer(s) have multiple open tickets.
      </div>
      <div class="attention-banner-actions">
        <button type="button" class="btn btn-secondary btn-sm" data-jump-tab="stale">Review Delayed</button>
        <button type="button" class="btn btn-secondary btn-sm" data-jump-tab="repeat">Review Repeat Tickets</button>
      </div>
    `;
  } else {
    attentionEl.hidden = true;
  }

  const staleEl = document.getElementById('stale-list');
  if (!flags.staleShipments.length) {
    staleEl.innerHTML = `
      <div class="empty-state">
        <strong>All clear on delayed shipments</strong>
        No orders have remained in "shipped" status for more than 7 days.
      </div>
    `;
  } else {
    const rows = flags.staleShipments
      .map(
        (o) => `
        <tr>
          <td><strong class="mono">${escapeHtml(o.order_id)}</strong></td>
          <td>
            <div><strong>${escapeHtml(o.customer_name)}</strong></div>
            <div class="mono customer-sub">${escapeHtml(o.customer_phone)}</div>
          </td>
          <td>${formatDateTime(o.created_at)}</td>
          <td><span class="badge badge-flag-stale">${escapeHtml(o.days_since_created)} days old</span></td>
          <td>
            <div>${escapeHtml(o.courier || '—')}</div>
            <div class="mono customer-sub">${escapeHtml(o.awb || '—')}</div>
          </td>
          <td>${escapeHtml(o.items)}</td>
          <td>
            <button type="button" class="btn btn-secondary btn-sm inspect-customer-btn" data-phone="${escapeHtml(o.order_id)}">
              Inspect Order
            </button>
          </td>
        </tr>
      `
      )
      .join('');
    staleEl.innerHTML = `
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Order ID</th>
              <th>Customer</th>
              <th>Order / Ship Date</th>
              <th>Flag Reason</th>
              <th>Courier / AWB</th>
              <th>Items</th>
              <th>Action</th>
            </tr>
          </thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
    `;
  }

  const repeatEl = document.getElementById('repeat-list');
  if (!flags.repeatOpenTicketCustomers.length) {
    repeatEl.innerHTML = `
      <div class="empty-state">
        <strong>No repeat open-ticket flags</strong>
        Every customer currently has at most one open ticket.
      </div>
    `;
  } else {
    const rows = flags.repeatOpenTicketCustomers
      .map(
        (c) => `
        <tr>
          <td class="mono"><strong>${escapeHtml(c.customer_phone)}</strong></td>
          <td><strong>${escapeHtml(c.customer_name)}</strong></td>
          <td><span class="badge badge-flag-repeat">${escapeHtml(c.open_count)} open tickets</span></td>
          <td class="mono">${escapeHtml(c.ticket_ids.join(', '))}</td>
          <td>
            ${
              c.latestOrder
                ? `<span class="mono">${escapeHtml(c.latestOrder.order_id)}</span> ${renderStatusBadge(c.latestOrder.status)}`
                : '<span class="muted">No orders</span>'
            }
          </td>
          <td>
            <button type="button" class="btn btn-secondary btn-sm inspect-customer-btn" data-phone="${escapeHtml(c.customer_phone)}">
              Inspect Customer
            </button>
          </td>
        </tr>
      `
      )
      .join('');
    repeatEl.innerHTML = `
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Phone</th>
              <th>Customer Name</th>
              <th>Flag Reason</th>
              <th>Open Ticket IDs</th>
              <th>Latest Order</th>
              <th>Action</th>
            </tr>
          </thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
    `;
  }
}

async function refreshDashboard() {
  await Promise.all([loadFlagsAndHealth(), loadTickets()]);
}

function activatePage(page) {
  if (currentPage !== page) audioAssistant.stopAll();
  currentPage = page;
  updatePageHeader(page);
  document.querySelectorAll('[data-page-content]').forEach((el) => { el.hidden = el.dataset.pageContent !== page; });
  document.querySelectorAll('.nav-link[data-page]').forEach((el) => el.classList.toggle('active', el.dataset.page === page));
  if (page === 'overview') {
    loadOverview();
    loadFlagsAndHealth().catch((err) => showToast(`Failed to load dashboard alerts: ${err.message}`, 'error'));
  }
  if (page === 'orders') loadOrderPage();
  if (page === 'customers') loadCustomers();
  if (page === 'analytics') loadAnalytics();
  if (page === 'knowledge-base') loadKnowledgeBase();
  if (page === 'inbox') loadTickets();
}

let currentPage = 'overview';

async function loadOverview() {
  overviewFlagsReady = false;
  updateOpsBriefingAvailability();
  try {
    const data = await apiFetch('/api/overview');
    const m = data.metrics;
    latestOverviewMetrics = { ...m, repeat_open_customers: latestRepeatOpenCustomers };
    document.getElementById('stat-orders').textContent = Number(m.total_orders).toLocaleString('en-IN');
    document.getElementById('stat-open-tickets').textContent = Number(m.open_tickets).toLocaleString('en-IN');
    document.getElementById('stat-stale').textContent = Number(m.delayed_shipments).toLocaleString('en-IN');
    document.getElementById('stat-revenue').textContent = formatInr(m.revenue);
    document.getElementById('stat-delivered').textContent = Number(m.delivered||0).toLocaleString('en-IN');
    document.getElementById('stat-in-transit').textContent = Number(m.in_transit||0).toLocaleString('en-IN');
    document.getElementById('overview-status-chart').innerHTML = renderBars(data.orders_by_status,'status','count');
    document.getElementById('overview-revenue-chart').innerHTML = renderBars(data.revenue_by_month,'month','amount',formatInr);
    document.getElementById('recent-orders').innerHTML = renderRecentOrders(data.recent_orders);
    document.getElementById('recent-tickets').innerHTML = renderRecentTickets(data.recent_tickets);
    updateOpsBriefingAvailability();
  } catch (err) { showToast(`Overview failed: ${err.message}`,'error'); }
}

let orderPage = 1;
async function loadOrderPage() {
  const status = document.getElementById('orders-status').value;
  const delayed = document.getElementById('orders-delayed').checked;
  try {
    const data = await apiFetch(`/api/orders?page=${orderPage}&limit=25&status=${encodeURIComponent(status)}&delayed=${delayed}`);
    document.getElementById('orders-table').innerHTML = renderOrdersTable(data.orders);
    document.getElementById('orders-count').textContent = `${data.total.toLocaleString('en-IN')} orders`;
    document.getElementById('orders-page-note').textContent = `Page ${data.page} of ${Math.max(1,data.pages)}`;
    document.getElementById('orders-prev').disabled = data.page <= 1;
    document.getElementById('orders-next').disabled = data.page >= data.pages;
  } catch (err) { document.getElementById('orders-table').innerHTML = `<div class="inline-feedback error">${escapeHtml(err.message)}</div>`; }
}

let customerPage = 1;
async function loadCustomers() {
  const q = document.getElementById('customer-search').value.trim();
  const target = document.getElementById('customers-table');
  target.innerHTML = '<div class="loading-state">Loading customer summaries…</div>';
  try {
    const data = await apiFetch(`/api/customers?q=${encodeURIComponent(q)}&page=${customerPage}&limit=25`);
    target.innerHTML = data.customers.length ? `<div class="table-wrap customer-table-wrap"><table class="customer-table"><thead><tr><th>Customer</th><th>Phone</th><th>Orders</th><th>Total spend</th><th>Latest order</th><th>Open tickets</th><th>Signals</th><th>Action</th></tr></thead><tbody>${data.customers.map(c=>`<tr><td><strong>${escapeHtml(c.name)}</strong></td><td class="mono">${escapeHtml(c.phone)}</td><td>${c.total_orders}</td><td class="tabular-nums">${formatInr(c.total_spend)}</td><td class="customer-latest-order">${formatCompactDateTime(c.latest_order_at)}</td><td>${c.open_tickets}</td><td>${c.repeat_customer?'<span class="badge badge-channel">Repeat</span>':''} ${c.delayed_order?'<span class="badge badge-flag-stale">Delayed</span>':''} ${c.unresolved_complaint?'<span class="badge badge-open">Open issue</span>':''}</td><td><button class="btn btn-secondary btn-sm customer-detail-btn" data-phone="${escapeHtml(c.phone)}">View</button></td></tr>`).join('')}</tbody></table></div><div class="pagination"><button id="customer-prev" class="btn btn-secondary btn-sm" ${data.page<=1?'disabled':''}>Previous</button><span>Page ${data.page} of ${Math.max(1,data.pages)} · ${data.total} customers</span><button id="customer-next" class="btn btn-secondary btn-sm" ${data.page>=data.pages?'disabled':''}>Next</button></div>` : '<div class="empty-state">No customers match this search.</div>';
  } catch(err) { target.innerHTML=`<div class="inline-feedback error">${escapeHtml(err.message)}</div>`; }
}

async function loadCustomerDetail(phone) {
  const box = document.getElementById('customer-detail'); box.innerHTML='<div class="loading-state">Loading customer profile…</div>';
  try {
    const data=await apiFetch(`/api/customers/${encodeURIComponent(phone)}`); const p=data.profile;
    box.innerHTML=`<div class="customer-detail"><div class="section-heading"><div><h2>${escapeHtml(p.name)}</h2><p class="section-sub mono">${escapeHtml(p.phone)}</p></div><button id="close-customer-detail" class="btn btn-ghost btn-sm">Close</button></div><div class="detail-metrics"><span>${p.total_orders} orders</span><span>${formatInr(p.total_spend)} total spend</span><span>${p.open_tickets} open tickets</span>${p.repeat_customer?'<span class="badge badge-channel">Repeat customer</span>':''}</div><h3>Order history</h3>${renderOrdersTable(data.orders)}<h3>Support history</h3>${data.tickets.length?`<div class="table-wrap"><table><thead><tr><th>Ticket</th><th>Date</th><th>Channel</th><th>Message</th><th>Status</th><th>Saved reply</th></tr></thead><tbody>${data.tickets.map(t=>`<tr><td>${escapeHtml(t.ticket_id)}</td><td>${formatDateTime(t.created_at)}</td><td>${escapeHtml(t.channel)}</td><td>${escapeHtml(t.message)}</td><td>${renderStatusBadge(t.status)}</td><td>${escapeHtml(t.sent_reply||'—')}</td></tr>`).join('')}</tbody></table></div>`:'<div class="empty-state">No support tickets found.</div>'}</div>`;
  } catch(err) { box.innerHTML=`<div class="inline-feedback error">${escapeHtml(err.message)}</div>`; }
}

async function loadAnalytics() {
  try {
    const view=renderAnalytics(await apiFetch('/api/analytics'));
    document.getElementById('analytics-kpis').innerHTML=view.kpis;
    document.getElementById('analytics-orders-chart').innerHTML=view.orders;
    document.getElementById('analytics-tickets-chart').innerHTML=view.ticketStatus;
    document.getElementById('analytics-ticket-volume').innerHTML=view.ticketVolume;
    document.getElementById('analytics-ticket-categories').innerHTML=view.ticketCategories;
    document.getElementById('ai-evaluation').innerHTML=view.evaluation;
  } catch(err) { showToast(`Analytics failed: ${err.message}`,'error'); }
}

async function loadKnowledgeBase() {
  try {
    const q=document.getElementById('kb-search').value; const category=document.getElementById('kb-category').value;
    const data=await apiFetch(`/api/knowledge-base?q=${encodeURIComponent(q)}&category=${encodeURIComponent(category)}`);
    const selector=document.getElementById('kb-category'); const selected=selector.value;
    if(selector.options.length===1 && data.categories.length) selector.innerHTML='<option value="">All categories</option>'+data.categories.map(c=>`<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`).join('');
    if(selected && [...selector.options].some(o=>o.value===selected)) selector.value=selected;
    document.getElementById('kb-entry-list').innerHTML=renderKnowledgeEntries(data.entries);
  } catch(err){document.getElementById('kb-entry-list').innerHTML=`<div class="inline-feedback error">${escapeHtml(err.message)}</div>`;}
}

function appendChatMessage(role, text, sources = [], payload = null) {
  const box=document.getElementById('chat-messages'); box.querySelector('.chat-welcome')?.remove();
  const article=document.createElement('article'); article.className=`chat-message ${role}`;
  const body=document.createElement('div');
  if (role === 'assistant') {
    const parts = String(text).split(/\b(DB\d{3,})\b/g);
    for (const part of parts) {
      if (/^DB\d{3,}$/.test(part)) {
        const link = document.createElement('button'); link.type = 'button'; link.className = 'order-detail-btn mono'; link.dataset.orderId = part; link.textContent = part; body.append(link);
      } else body.append(document.createTextNode(part));
    }
  } else body.textContent=text;
  article.append(body);
  if (role === 'assistant') {
    const actions = document.createElement('div');
    actions.className = 'chat-message-actions';
    audioAssistant.addListenControl(actions, text);
    article.append(actions);
  }
  if(role==='assistant' && payload) {
    const source=document.createElement('div'); source.className='chat-source';
    const title=document.createElement('strong'); title.textContent=payload.relevance_label || (sources.length?'Relevant sources retrieved':'No relevant source'); source.append(title);
    if(sources.length) { const list=document.createElement('div'); list.innerHTML=sources.map(s=>`<details><summary>${escapeHtml(s.id)} · ${escapeHtml(s.title)}</summary><p>${escapeHtml(s.excerpt)}</p></details>`).join(''); source.append(list); }
    const actions=document.createElement('div'); actions.className='chat-feedback';
    for(const [label,helpful] of [['Helpful',true],['Not helpful',false]]) { const btn=document.createElement('button'); btn.type='button'; btn.textContent=label; btn.addEventListener('click',async()=>{btn.disabled=true;try{await apiFetch('/api/brew-buddy/feedback',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({question:payload.question,answer:text,helpful,retrieved_ids:payload.retrieved_ids||[]})});showToast('Feedback saved. It is used for analytics only.');}catch(e){showToast(e.message,'error');btn.disabled=false;}});actions.append(btn); }
    source.append(actions);article.append(source);
  }
  box.append(article);box.scrollTop=box.scrollHeight;
  if (role === 'assistant' && audioAssistant.autoRead) audioAssistant.speak(text);
}

async function askBrewBuddy(question) {
  const q=String(question||'').trim(); if(!q)return;
  document.querySelector('.chat-welcome')?.remove(); appendChatMessage('user',q);
  const box=document.getElementById('chat-messages'); const wait=document.createElement('div');wait.className='chat-message assistant';wait.textContent='Brew Buddy is checking the knowledge base…';box.append(wait);box.scrollTop=box.scrollHeight;
  const button=document.getElementById('chat-send');button.disabled=true;
  try { const data=await apiFetch('/api/brew-buddy/answer',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({question:q})});wait.remove();appendChatMessage('assistant',data.answer,data.sources,{...data,question:q}); }
  catch(err){wait.textContent=`I couldn’t complete that request: ${err.message}. Check the server configuration and try again.`;}
  finally{button.disabled=false;}
}

async function openOrderDetail(orderId) {
  const data = await apiFetch(`/api/orders/search?q=${encodeURIComponent(orderId)}`);
  const order = data.orders.find((item) => item.order_id === orderId);
  if (!order) throw new Error('Order not found.');
  const ticketData = await apiFetch('/api/tickets?status=all');
  const ticket = ticketData.tickets.find((item) => item.customer_phone === order.customer_phone && item.status === 'open');
  const replyWorkflow = ticket ? `<section class="order-reply-workflow"><h3>Suggested reply</h3><p class="section-sub">Draft from the latest open support ticket. Review and edit it in the Support Inbox before saving.</p><textarea id="order-reply-draft" aria-label="Editable suggested reply">${escapeHtml(ticket.suggestedReply)}</textarea><div class="reply-tools"><button type="button" class="btn btn-secondary btn-sm" data-copy-order-reply>Copy reply</button><button type="button" class="btn btn-primary btn-sm" data-open-ticket="${escapeHtml(ticket.ticket_id)}">Open ticket to review</button></div></section>` : '<section class="order-reply-workflow"><h3>Support follow-up</h3><p class="section-sub">There is no open ticket for this customer. Their order details are ready if they contact support.</p><button type="button" class="btn btn-secondary btn-sm" data-go-page="inbox">Open Support Inbox</button></section>';
  document.getElementById('order-detail-content').innerHTML = `<div class="section-heading"><div><span class="eyebrow">Order details</span><h2>${escapeHtml(order.order_id)}</h2></div><button class="btn btn-ghost btn-sm" data-close-order>Close</button></div><div class="detail-metrics"><span>${renderStatusBadge(order.status)}</span><span>${formatInr(order.total)}</span><span>${escapeHtml(order.items)}</span></div><div class="order-detail-grid"><div><span class="eyebrow">Customer</span><strong>${escapeHtml(order.customer_name)}</strong><span class="mono">${escapeHtml(order.customer_phone)}</span></div><div><span class="eyebrow">Courier</span><strong>${escapeHtml(order.courier || 'Not assigned')}</strong><span class="eyebrow">Tracking Number (AWB)</span><span class="mono">${escapeHtml(order.awb || 'Not recorded')}</span></div><div><span class="eyebrow">Delivery location</span><strong>Pincode ${escapeHtml(order.pincode)}</strong></div><div><span class="eyebrow">Order created</span><strong>${formatDateTime(order.created_at)}</strong></div></div><h3>Recorded order timeline</h3><ol class="order-timeline"><li><strong>Order placed</strong><span>${formatDateTime(order.created_at)}</span></li><li><strong>Current status: ${escapeHtml(order.status)}</strong><span>Current status from the order record; shipment event timestamps are not available.</span></li></ol>${replyWorkflow}`;
  document.getElementById('order-detail-dialog').showModal();
}

function setupEventHandlers() {
  const navToggle = document.getElementById('mobile-nav-toggle');
  navToggle.addEventListener('click', () => {
    const expanded = navToggle.getAttribute('aria-expanded') === 'true';
    navToggle.setAttribute('aria-expanded', String(!expanded));
    navToggle.setAttribute('aria-label', expanded ? 'Open navigation' : 'Close navigation');
    document.querySelector('.topbar').classList.toggle('nav-open', !expanded);
  });
  document.querySelectorAll('.nav-link[data-page]').forEach((btn) => btn.addEventListener('click', () => {
    document.querySelector('.topbar').classList.remove('nav-open');
    navToggle.setAttribute('aria-expanded', 'false');
    navToggle.setAttribute('aria-label', 'Open navigation');
  }));
  document.getElementById('logout-btn').addEventListener('click', async () => {
    audioAssistant.stopAll();
    try { await fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin' }); }
    finally { window.location.replace('/login.html'); }
  });
  fetch('/api/auth/session', { credentials: 'same-origin' }).then((res) => res.json()).then(({ authenticated, user }) => {
    if (!authenticated) return window.location.replace('/login.html');
    const label = document.getElementById('session-user');
    label.textContent = user.displayName;
    label.title = user.role === 'admin' ? 'Administrator' : 'Support Agent';
  }).catch(() => window.location.replace('/login.html'));

  document.querySelectorAll('.nav-link[data-page]').forEach(btn=>btn.addEventListener('click',()=>activatePage(btn.dataset.page)));
  const searchInput = document.getElementById('search-input');

  document.getElementById('orders-status').addEventListener('change',()=>{orderPage=1;loadOrderPage();});
  document.getElementById('orders-delayed').addEventListener('change',()=>{orderPage=1;loadOrderPage();});
  document.getElementById('orders-prev').addEventListener('click',()=>{orderPage=Math.max(1,orderPage-1);loadOrderPage();});
  document.getElementById('orders-next').addEventListener('click',()=>{orderPage++;loadOrderPage();});
  document.getElementById('customer-search-form').addEventListener('submit',e=>{e.preventDefault();customerPage=1;loadCustomers();});
  document.getElementById('customer-search').addEventListener('input',()=>{customerPage=1;loadCustomers();});
  document.getElementById('kb-search-form').addEventListener('submit',e=>{e.preventDefault();loadKnowledgeBase();});
  document.getElementById('kb-category').addEventListener('change',loadKnowledgeBase);
  document.getElementById('chat-form').addEventListener('submit',e=>{e.preventDefault();const input=document.getElementById('chat-question');const q=input.value;input.value='';askBrewBuddy(q);});
  document.getElementById('clear-chat').addEventListener('click',()=>{audioAssistant.stopAll();document.getElementById('chat-messages').innerHTML='<div class="chat-welcome"><strong>How can I help?</strong><span>Ask about brewing, storage, products, caffeine, or order support.</span><div class="suggested-questions"><button class="chip-btn" data-question="How do I make cold brew at home?">Cold brew recipe</button><button class="chip-btn" data-question="How long does cold brew last after opening?">Storage</button><button class="chip-btn" data-question="What is the caffeine in one bottle?">Caffeine</button></div></div>';});

  document.getElementById('search-form').addEventListener('submit', (e) => {
    e.preventDefault();
    runSearch(searchInput.value);
  });

  searchInput.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && searchInput.value) {
      document.getElementById('clear-search-btn').click();
    }
  });

  document.getElementById('clear-search-btn').addEventListener('click', () => {
    searchInput.value = '';
    document.getElementById('search-results').hidden = true;
    document.getElementById('clear-search-btn').hidden = true;
    setInlineFeedback(document.getElementById('search-feedback'), '');
    searchInput.focus();
  });

  document.querySelectorAll('.chip-btn[data-search]').forEach((btn) => {
    btn.addEventListener('click', () => runSearch(btn.dataset.search));
  });

  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  document.getElementById('ticket-status-filter').addEventListener('change', loadTickets);

  document.getElementById('refresh-all-btn').addEventListener('click', async () => {
    const btn = document.getElementById('refresh-all-btn');
    btn.disabled = true;
    try {
      if (currentPage === 'overview') { await loadOverview(); await loadFlagsAndHealth(); }
      else if (currentPage === 'orders') await loadOrderPage();
      else if (currentPage === 'customers') await loadCustomers();
      else if (currentPage === 'inbox') await refreshDashboard();
      else if (currentPage === 'analytics') await loadAnalytics();
      else if (currentPage === 'knowledge-base') await loadKnowledgeBase();
      showToast('Data refreshed.', 'success');
    } catch (err) {
      showToast(`Refresh failed: ${err.message}`, 'error');
    } finally {
      btn.disabled = false;
    }
  });

  // Delegated handlers for jump links, inspect customer, reset suggested reply, and send reply
  document.body.addEventListener('click', async (e) => {
    const pageLink=e.target.closest('.nav-link[data-page]');
    if(pageLink)return;
    const pageAction=e.target.closest('[data-go-page]');
    if(pageAction){const drawer=document.getElementById('order-detail-dialog');if(drawer.open)drawer.close();activatePage(pageAction.dataset.goPage);return;}
    const question=e.target.closest('[data-question]');
    if(question){document.getElementById('chat-question').value=question.dataset.question;activatePage('brew-buddy');document.getElementById('chat-question').focus();return;}
    const customerPageButton=e.target.closest('.customer-detail-btn');
    if(customerPageButton){await loadCustomerDetail(customerPageButton.dataset.phone);return;}
    const orderDetailButton=e.target.closest('.order-detail-btn');
    if(orderDetailButton){try{await openOrderDetail(orderDetailButton.dataset.orderId);}catch(err){showToast(err.message,'error');}return;}
    if(e.target.closest('[data-copy-order-reply]')){try{await navigator.clipboard.writeText(document.getElementById('order-reply-draft').value);showToast('Reply copied. Review it in the Support Inbox before saving.');}catch{showToast('Clipboard access is unavailable in this browser.','error');}return;}
    const openTicket=e.target.closest('[data-open-ticket]');
    if(openTicket){const ticketId=openTicket.dataset.openTicket;document.getElementById('order-detail-dialog').close();document.getElementById('ticket-status-filter').value='open';activatePage('inbox');switchTab('tickets');await loadTickets();document.querySelector(`[data-ticket-id="${CSS.escape(ticketId)}"]`)?.scrollIntoView({behavior:'smooth',block:'center'});return;}
    if(e.target.closest('[data-close-order]')){document.getElementById('order-detail-dialog').close();return;}
    if(e.target.closest('#customer-next')){customerPage++;loadCustomers();return;}
    if(e.target.closest('#customer-prev')){customerPage=Math.max(1,customerPage-1);loadCustomers();return;}
    if(e.target.closest('#close-customer-detail')){document.getElementById('customer-detail').innerHTML='';return;}
    const historyButton=e.target.closest('.reply-history-btn');
    if(historyButton){const history=document.querySelector(`[data-history-for="${CSS.escape(historyButton.dataset.ticketId)}"]`);if(!history.hidden){history.hidden=true;historyButton.textContent='View reply history';return;}history.hidden=false;history.innerHTML='<div class="loading-state">Loading saved replies…</div>';try{const result=await apiFetch(`/api/tickets/${encodeURIComponent(historyButton.dataset.ticketId)}/replies`);history.innerHTML=result.replies.length?result.replies.map(r=>`<div class="saved-reply-note"><strong>${formatDateTime(r.created_at)} · ${escapeHtml(r.status_after)}</strong><p>${escapeHtml(r.reply_text)}</p></div>`).join(''):'<p class="muted">No saved reply history.</p>';historyButton.textContent='Hide reply history';}catch(err){history.innerHTML=`<div class="inline-feedback error">${escapeHtml(err.message)}</div>`;}return;}
    const generateButton=e.target.closest('.generate-reply-btn');
    if(generateButton){const card=generateButton.closest('.ticket-card');const t=card.dataset;const textarea=card.querySelector('textarea');const ticketId=t.ticketId;generateButton.disabled=true;const label=generateButton.textContent;generateButton.textContent='Generating…';try{const tickets=await apiFetch('/api/tickets?status=all');const ticket=tickets.tickets.find(x=>x.ticket_id===ticketId);if(!ticket)throw new Error('Ticket is no longer available.');const order=ticket.latestOrder;const orderContext=order?`Known latest order facts: ID ${order.order_id}; status ${order.status}; items ${order.items}; created ${order.created_at}; courier ${order.courier||'not assigned'}; AWB ${order.awb||'not assigned'}; pincode ${order.pincode}.`:'No matching order was found.';const prompt=`Customer message: ${ticket.message}\n${orderContext}\nDraft one concise, polite, customer-facing reply using only these facts and relevant Daily Brew knowledge.`;const result=await apiFetch('/api/brew-buddy/answer',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({question:prompt,mode:'ticket_reply'})});textarea.value=result.answer;const sources=card.querySelector('.draft-sources');sources.innerHTML=result.sources.length?`Sources: ${result.sources.map(s=>`${escapeHtml(s.id)} · ${escapeHtml(s.title)}`).join(' · ')}`:escapeHtml(result.relevance_label);sources.hidden=false;showToast('AI suggestion generated. Review and edit before sending.');}catch(err){showToast(`Could not generate suggestion: ${err.message}`,'error');}finally{generateButton.disabled=false;generateButton.textContent=label;}return;}
    const copyButton=e.target.closest('.copy-reply-btn');
    if(copyButton){const card=copyButton.closest('.ticket-card');try{await navigator.clipboard.writeText(card.querySelector('textarea').value);showToast('Reply copied to clipboard.');}catch{showToast('Clipboard access is unavailable in this browser.','error');}return;}
    const jumpTrigger = e.target.closest('[data-jump-tab]');
    if (jumpTrigger) {
      const tab = jumpTrigger.dataset.jumpTab;
      if (tab === 'stale') { activatePage('orders'); document.getElementById('orders-status').value='all'; document.getElementById('orders-delayed').checked=true; orderPage=1; loadOrderPage(); }
      else { activatePage('inbox'); switchTab(tab); }
      document.getElementById(tab === 'stale' ? 'orders-page' : 'workspace-tabs').scrollIntoView({ behavior: 'smooth' });
      return;
    }

    const inspectBtn = e.target.closest('.inspect-customer-btn');
    if (inspectBtn) {
      await runSearch(inspectBtn.dataset.phone);
      document.getElementById('search-section').scrollIntoView({ behavior: 'smooth' });
      return;
    }

    const resetBtn = e.target.closest('.reset-reply-btn');
    if (resetBtn) {
      const card = resetBtn.closest('.ticket-card');
      const textarea = card.querySelector('textarea');
      textarea.value = card.dataset.suggestedReply || '';
      const feedbackEl = card.querySelector('.ticket-feedback');
      setInlineFeedback(feedbackEl, 'Restored the suggested reply template.', 'success');
      textarea.focus();
      return;
    }

    const sendBtn = e.target.closest('.send-reply-btn');
    if (sendBtn) {
      const card = sendBtn.closest('.ticket-card');
      const ticketId = card.dataset.ticketId;
      const textarea = card.querySelector('textarea');
      const replyText = textarea.value;
      const statusAfter = card.querySelector('.status-after').value;
      const feedbackEl = card.querySelector('.ticket-feedback');

      if (!replyText.trim()) {
        setInlineFeedback(feedbackEl, 'Please enter a reply before sending.', 'error');
        textarea.focus();
        return;
      }

      setInlineFeedback(feedbackEl, '');
      sendBtn.disabled = true;
      const originalLabel = sendBtn.textContent;
      sendBtn.textContent = 'Sending...';

      try {
        await apiFetch(`/api/tickets/${encodeURIComponent(ticketId)}/reply`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ replyText, statusAfter }),
        });
        showToast(
          `Saved reply for ${ticketId} and left it ${statusAfter}.`,
          'success'
        );
        await refreshDashboard();
      } catch (err) {
        setInlineFeedback(feedbackEl, err.message, 'error');
        showToast(err.message, 'error');
        sendBtn.disabled = false;
        sendBtn.textContent = originalLabel;
      }
    }
  });
}

setupEventHandlers();
window.addEventListener('beforeunload', () => audioAssistant.destroy(), { once: true });
activatePage('overview');
