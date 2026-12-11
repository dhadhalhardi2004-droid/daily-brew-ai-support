import { escapeHtml, formatDateTime, formatCompactDateTime, formatInr, renderBars } from './ui-utils.js';
import { updatePageHeader } from './page-config.js';
import { renderRecentOrders, renderRecentTickets } from './overview-view.js';
import { renderOrdersTable } from './orders-view.js';
import { renderAnalytics } from './analytics-view.js';
import { categoryLabel, renderKnowledgeCategories, renderKnowledgeDetail, renderKnowledgeEditor, renderKnowledgeEntries } from './knowledge-base-view.js';
import { AudioAssistant } from './audio-assistant.js';
import { buildOpsBriefing } from './ops-briefing.js';

let audioAssistant = null;
let latestOverviewMetrics = null;
let latestRepeatOpenCustomers = null;
let overviewFlagsReady = false;
let currentUser = null;
let refreshInFlight = null;
let ticketAgents = [];
let kbAllEntries = [];
let kbSelectedCategory = '';

function readCookie(name) {
  return document.cookie.split(';').map((part) => part.trim()).find((part) => part.startsWith(`${name}=`))?.slice(name.length + 1) || '';
}

async function refreshAccessToken() {
  if (!refreshInFlight) {
    refreshInFlight = fetch('/api/auth/refresh', {
      method: 'POST', credentials: 'same-origin', headers: { 'X-CSRF-Token': decodeURIComponent(readCookie('dailybrew_csrf')) },
    }).finally(() => { refreshInFlight = null; });
  }
  const response = await refreshInFlight;
  return response.ok;
}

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
  const send = () => fetch(url, {
    credentials: 'same-origin',
    ...options,
    headers: { ...(options?.headers || {}), 'X-CSRF-Token': decodeURIComponent(readCookie('dailybrew_csrf')) },
  });
  let res = await send();
  const publicAuthEndpoint = ['/api/auth/login', '/api/auth/register', '/api/auth/verify-email', '/api/auth/resend-verification', '/api/auth/forgot-password', '/api/auth/reset-password', '/api/auth/refresh'].includes(url.split('?')[0]);
  if (res.status === 401 && !publicAuthEndpoint) {
    if (await refreshAccessToken()) res = await send();
    else window.location.replace('/login.html');
  }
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

function formatDuration(seconds) {
  const totalMinutes = Math.max(0, Math.floor((Number(seconds) || 0) / 60));
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const minutes = totalMinutes % 60;
  return days ? `${days}d ${hours}h` : hours ? `${hours}h ${minutes}m` : `${minutes}m`;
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
  const assignmentOptions = currentUser?.role === 'admin'
    ? `<option value="">Unassigned</option>${ticketAgents.map((agent) => `<option value="${agent.id}" ${Number(ticket.assigned_user_id) === agent.id ? 'selected' : ''}>${escapeHtml(agent.full_name)}</option>`).join('')}`
    : Number(ticket.assigned_user_id) === Number(currentUser?.id)
      ? `<option value="self" selected>Assigned to me</option><option value="keep">Leave assignment</option><option value="clear">Unassign me</option>`
      : `<option value="keep" selected>${ticket.assigned_user_id ? 'Assigned to another agent' : 'Unassigned'}</option><option value="self">Assign to me</option>`;
  const workflowStatus = ticket.workflow_status || ticket.status;
  const slaText = ticket.sla_overdue ? `Overdue by ${formatDuration(ticket.sla_overdue_seconds)}` : workflowStatus === 'resolved' ? 'SLA stopped · resolved' : `Due in ${formatDuration(ticket.sla_remaining_seconds)}`;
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
            ${renderStatusBadge(ticket.workflow_status || ticket.status)}
            <span class="customer-sub">${formatDateTime(ticket.created_at)}</span>
            <span class="badge badge-priority-${escapeHtml(ticket.priority || 'low')}" title="${escapeHtml(ticket.priority_source === 'agent_set' ? 'Set by an agent' : ticket.priorityReason || 'Rule-based priority')}">${escapeHtml(ticket.priority || 'low')} priority</span>
          </div>
          <div class="ticket-customer-line">
            <strong>${escapeHtml(customerName)}</strong> · <span class="mono">${escapeHtml(ticket.customer_phone)}</span>
          </div>
        </div>
        <div class="ticket-flags">${flagBadges.join('')}</div>
      </div>

      <div class="ticket-context-meta"><span>Created ${formatDateTime(ticket.created_at)}</span><span>Updated ${formatDateTime(ticket.updated_at || ticket.created_at)}</span><span class="${ticket.sla_overdue ? 'badge badge-flag-stale' : 'badge badge-channel'}">SLA: ${escapeHtml(slaText)}</span><span>Target ${formatDateTime(ticket.sla_due_at)}</span></div>
      <div class="ticket-workflow-controls">
        <label>Workflow status<select class="workflow-status"><option value="open" ${workflowStatus==='open'?'selected':''}>Open</option><option value="in_progress" ${workflowStatus==='in_progress'?'selected':''}>In progress</option><option value="pending_customer" ${workflowStatus==='pending_customer'?'selected':''}>Pending customer</option><option value="resolved" ${workflowStatus==='resolved'?'selected':''}>Resolved</option></select></label>
        <label>Priority<select class="workflow-priority">${['low','medium','high','urgent'].map(value=>`<option value="${value}" ${ticket.priority===value?'selected':''}>${value[0].toUpperCase()+value.slice(1)}</option>`).join('')}</select></label>
        <label>Assigned agent<select class="workflow-assignee">${assignmentOptions}</select>${ticket.assigned_agent_name?`<span class="muted">Currently ${escapeHtml(ticket.assigned_agent_name)}</span>`:''}</label>
        <button type="button" class="btn btn-secondary btn-sm save-workflow-btn">Save changes</button>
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
          <div class="reply-tools"><label>Reply style <select class="reply-style"><option value="concise">Concise</option><option value="empathetic">Empathetic</option><option value="detailed">Detailed</option></select></label><button type="button" class="btn btn-secondary btn-sm generate-reply-btn">Generate AI draft</button><button type="button" class="btn btn-ghost btn-sm reset-reply-btn">Reset to template</button></div>
        </div>
        <textarea id="reply-${escapeHtml(ticket.ticket_id)}" data-ai-assisted="false">${escapeHtml(initialTextareaValue)}</textarea>
        <div class="draft-sources muted" hidden></div>
        <div class="inline-feedback ticket-feedback" hidden></div>
        ${savedNotice}
        <button type="button" class="btn btn-ghost btn-sm reply-history-btn" data-ticket-id="${escapeHtml(ticket.ticket_id)}">View reply history</button>
        <div class="reply-history" data-history-for="${escapeHtml(ticket.ticket_id)}" hidden></div>
        <div class="reply-actions">
          <label class="status-after-label">Status after saving <select class="status-after"><option value="open" ${workflowStatus==='open'?'selected':''}>Open</option><option value="in_progress" ${workflowStatus==='in_progress'?'selected':''}>In progress</option><option value="pending_customer" ${workflowStatus==='pending_customer'?'selected':''}>Pending customer</option><option value="resolved" ${workflowStatus==='resolved'?'selected':''}>Resolved</option></select></label>
          <button type="button" class="btn btn-secondary btn-sm copy-reply-btn">Copy reply</button>
          <button type="button" class="btn btn-primary btn-sm send-reply-btn">
            Save Reply
          </button>
        </div>
      </div>
      <section class="ticket-notes"><div class="card-heading"><h3>Internal notes</h3><button type="button" class="btn btn-ghost btn-sm ticket-activity-btn" data-ticket-id="${escapeHtml(ticket.ticket_id)}">Activity history</button></div><form class="ticket-internal-note-form"><label class="sr-only" for="note-${escapeHtml(ticket.ticket_id)}">Add internal note</label><textarea id="note-${escapeHtml(ticket.ticket_id)}" maxlength="5000" placeholder="Add a note for the support team…" required></textarea><button class="btn btn-secondary btn-sm" type="submit">Add note</button></form><div class="ticket-event-list" data-ticket-events="${escapeHtml(ticket.ticket_id)}" hidden></div></section>
    </article>
  `;
}

async function loadTickets() {
  const status = document.getElementById('ticket-status-filter').value;
  const priority = document.getElementById('ticket-priority-filter').value;
  const assignedTo = document.getElementById('ticket-assignee-filter').value;
  const overdue = document.getElementById('ticket-overdue-filter').checked;
  const q = document.getElementById('ticket-search').value.trim();
  const listEl = document.getElementById('tickets-list');
  const noteEl = document.getElementById('tickets-summary-note');
  listEl.innerHTML = '<div class="loading-state">Loading support tickets...</div>';

  try {
    if (currentUser?.role === 'admin') {
      const { users } = await apiFetch('/api/auth/users?status=approved');
      ticketAgents = users.filter((user) => user.role === 'support_agent' && user.email_verified);
      const filter = document.getElementById('ticket-assignee-filter');
      const selected = filter.value;
      filter.innerHTML = `<option value="all">All agents</option><option value="me">Assigned to me</option>${ticketAgents.map((agent) => `<option value="${agent.id}">${escapeHtml(agent.full_name)}</option>`).join('')}`;
      filter.value = [...filter.options].some((option) => option.value === selected) ? selected : 'all';
    }
    const params = new URLSearchParams({ status, priority, assignedTo, overdue: String(overdue), q });
    const data = await apiFetch(`/api/tickets?${params}`);
    noteEl.textContent = `Showing ${data.tickets.length} matching ticket(s). SLA uses configured priority targets and stored timestamps.`;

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
  if (page === 'user-management' && currentUser?.role !== 'admin') {
    showToast('User Management is available to administrators only.', 'error');
    return;
  }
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
  if (page === 'user-management') loadUserManagement();
  if (page === 'settings') loadProfile();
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
    target.innerHTML = data.customers.length ? `<div class="table-wrap customer-table-wrap"><table class="customer-table"><thead><tr><th>Customer</th><th>Phone</th><th>Orders</th><th>Total spend</th><th>Latest order</th><th>Open tickets</th><th>Signals</th><th>Action</th></tr></thead><tbody>${data.customers.map(c=>`<tr><td><strong>${escapeHtml(c.name)}</strong>${c.email?`<div class="muted">${escapeHtml(c.email)}</div>`:`<div class="muted">Email not recorded</div>`}</td><td class="mono">${escapeHtml(c.phone)}</td><td>${c.total_orders}</td><td class="tabular-nums">${formatInr(c.total_spend)}</td><td class="customer-latest-order">${formatCompactDateTime(c.latest_order_at)}</td><td>${c.open_tickets}</td><td>${c.repeat_customer?'<span class="badge badge-channel">Repeat</span>':''} ${c.delayed_order?'<span class="badge badge-flag-stale">Delayed</span>':''} ${c.unresolved_complaint?'<span class="badge badge-open">Open issue</span>':''}</td><td><button class="btn btn-secondary btn-sm customer-detail-btn" data-phone="${escapeHtml(c.phone)}">View</button></td></tr>`).join('')}</tbody></table></div><div class="pagination"><button id="customer-prev" class="btn btn-secondary btn-sm" ${data.page<=1?'disabled':''}>Previous</button><span>Page ${data.page} of ${Math.max(1,data.pages)} · ${data.total} customers</span><button id="customer-next" class="btn btn-secondary btn-sm" ${data.page>=data.pages?'disabled':''}>Next</button></div>` : '<div class="empty-state">No customers match this search.</div>';
  } catch(err) { target.innerHTML=`<div class="inline-feedback error">${escapeHtml(err.message)}</div>`; }
}

async function loadCustomerDetail(phone) {
  const box = document.getElementById('customer-detail'); box.innerHTML='<div class="loading-state">Loading customer profile…</div>';
  try {
    const data=await apiFetch(`/api/customers/${encodeURIComponent(phone)}`); const p=data.profile;
    const latest=p.latest_order?`<div class="customer-fact"><span class="eyebrow">Latest order</span><p><button type="button" class="order-detail-btn mono" data-order-id="${escapeHtml(p.latest_order.order_id)}">${escapeHtml(p.latest_order.order_id)}</button> · ${renderStatusBadge(p.latest_order.status)}</p><span>${formatDateTime(p.latest_order.created_at)}</span></div>`:'<div class="customer-fact"><span class="eyebrow">Latest order</span><p class="muted">No order history recorded.</p></div>';
    const eventRows=data.timeline.slice(0,24).map(event=>`<div class="customer-timeline-item"><strong>${escapeHtml(event.label)}</strong><div class="muted">${formatDateTime(event.occurred_at)}</div>${event.order_id?`<button type="button" class="order-detail-btn mono" data-order-id="${escapeHtml(event.order_id)}">${escapeHtml(event.order_id)}</button>`:''}${event.ticket_id?` <button type="button" class="text-link mono" data-open-ticket="${escapeHtml(event.ticket_id)}">${escapeHtml(event.ticket_id)}</button>`:''}${event.actor_name?` · ${escapeHtml(event.actor_name)}`:''}${event.message?`<p>${escapeHtml(event.message)}</p>`:''}</div>`).join('');
    box.innerHTML=`<div class="customer-detail"><div class="section-heading"><div><span class="eyebrow">Customer 360</span><h2>${escapeHtml(p.name)}</h2><p class="section-sub mono">${escapeHtml(p.phone)}</p></div><button id="close-customer-detail" class="btn btn-ghost btn-sm">Back to customers</button></div><div class="detail-metrics"><span>${p.total_orders} orders</span><span>${formatInr(p.total_spend)} total spend</span><span>${p.open_tickets} open</span><span>${p.resolved_tickets} resolved</span>${p.repeat_customer?'<span class="badge badge-channel">Repeat customer</span>':''}</div><div class="customer-profile-grid"><div class="customer-profile-facts"><div class="customer-fact"><span class="eyebrow">Contact</span><p><strong>${escapeHtml(p.name)}</strong></p><p class="mono">${escapeHtml(p.phone)}</p><p>${p.email?escapeHtml(p.email):'<span class="muted">Email not recorded in available customer records</span>'}</p></div>${latest}<div class="customer-fact"><span class="eyebrow">Recurring topics from recorded tickets</span>${data.recurring_issues.length?data.recurring_issues.map(x=>`<span class="badge badge-channel">${escapeHtml(x.topic)} · ${x.count}</span>`).join(' '):'<p class="muted">No repeated topic detected in ticket text.</p>'}</div></div><div><span class="eyebrow">Customer activity</span><div class="customer-timeline">${eventRows||'<div class="empty-state">No order or support interactions recorded.</div>'}</div></div></div><h3>Order history</h3>${data.orders.length?renderOrdersTable(data.orders):'<div class="empty-state">No orders found for this customer.</div>'}<h3>Support history</h3>${data.tickets.length?`<div class="table-wrap"><table><thead><tr><th>Ticket</th><th>Created · Updated</th><th>Channel</th><th>Message</th><th>Workflow</th><th>Priority</th><th>Reply</th></tr></thead><tbody>${data.tickets.map(t=>`<tr><td><button type="button" class="text-link mono" data-open-ticket="${escapeHtml(t.ticket_id)}">${escapeHtml(t.ticket_id)}</button></td><td>${formatDateTime(t.created_at)}<div class="muted">Updated ${formatDateTime(t.updated_at||t.created_at)}</div></td><td>${escapeHtml(t.channel)}</td><td>${escapeHtml(t.message)}</td><td>${renderStatusBadge(t.workflow_status||t.status)}</td><td>${renderStatusBadge(t.priority||'low')}</td><td>${escapeHtml(t.sent_reply||'—')}</td></tr>`).join('')}</tbody></table></div>`:'<div class="empty-state">No support tickets found.</div>'}<h3>Recent complaints</h3>${data.recent_complaints.length?data.recent_complaints.map(t=>`<div class="customer-fact"><button type="button" class="text-link mono" data-open-ticket="${escapeHtml(t.ticket_id)}">${escapeHtml(t.ticket_id)}</button><span class="muted"> · ${formatDateTime(t.created_at)}</span><p>${escapeHtml(t.message)}</p></div>`).join(''):'<div class="empty-state">No complaints recorded.</div>'}</div>`;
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

async function loadUserManagement() {
  const target = document.getElementById('user-management-list');
  target.innerHTML = '<div class="loading-state">Loading accounts…</div>';
  try {
    const status = document.getElementById('user-status-filter').value;
    const { users } = await apiFetch(`/api/auth/users?status=${encodeURIComponent(status)}`);
    if (!users.length) { target.innerHTML = '<div class="empty-state">No accounts match this status.</div>'; return; }
    target.innerHTML = `<div class="table-wrap"><table class="user-admin-table"><thead><tr><th>Name</th><th>Email</th><th>Role</th><th>Status</th><th>Email verified</th><th>Registered</th><th>Actions</th></tr></thead><tbody>${users.map((user) => {
      const actions = user.account_status === 'pending_approval'
        ? `<button class="btn btn-primary btn-sm" data-user-action="approve" data-user-id="${user.id}">Approve</button><button class="btn btn-secondary btn-sm" data-user-action="reject" data-user-id="${user.id}">Reject</button>`
        : user.account_status === 'pending_verification'
          ? `<button class="btn btn-secondary btn-sm" data-user-action="reject" data-user-id="${user.id}">Reject</button>`
          : user.account_status === 'approved'
            ? `<button class="btn btn-secondary btn-sm" data-user-action="suspend" data-user-id="${user.id}">Suspend</button>`
            : user.account_status === 'suspended'
              ? `<button class="btn btn-primary btn-sm" data-user-action="reactivate" data-user-id="${user.id}">Reactivate</button>` : '—';
      return `<tr><td><strong>${escapeHtml(user.full_name)}</strong></td><td>${escapeHtml(user.email)}</td><td><span class="badge badge-channel">${escapeHtml(user.role === 'admin' ? 'Admin' : 'Support Agent')}</span></td><td><span class="account-status status-${escapeHtml(user.account_status)}">${escapeHtml(user.account_status.replaceAll('_', ' '))}</span></td><td>${user.email_verified ? 'Yes' : 'No'}</td><td>${formatDateTime(user.created_at)}</td><td><div class="user-actions">${actions}</div></td></tr>`;
    }).join('')}</tbody></table></div>`;
  } catch (error) { target.innerHTML = `<div class="inline-feedback error">${escapeHtml(error.message)}</div>`; }
}

async function loadProfile() {
  try {
    const { user } = await apiFetch('/api/auth/profile');
    const nameInput = document.getElementById('profile-name');
    nameInput.value = user.fullName;
    nameInput.dataset.savedValue = user.fullName;
    document.getElementById('profile-email').textContent = user.email;
    document.getElementById('profile-role').textContent = user.role === 'admin' ? 'Admin' : 'Support Agent';
    const status = document.getElementById('profile-status');
    status.textContent = user.accountStatus.replaceAll('_', ' ');
    status.className = `account-status status-${user.accountStatus}`;
    document.getElementById('google-link-description').textContent = user.googleConnected
      ? 'A verified Google identity is connected to this account.'
      : 'No Google account is connected to this account.';
    document.getElementById('google-link-status').textContent = user.googleConnected ? 'Connected' : 'Not connected';
    document.getElementById('google-link-status').classList.toggle('is-ready', user.googleConnected);
    updateProfileSaveState();
    const settings = await apiFetch('/api/settings');
    document.getElementById('workspace-name').textContent = settings.workspace.name;
    document.getElementById('settings-sla-values').innerHTML = Object.entries(settings.slaHours)
      .map(([priority, hours]) => `<div><span>${escapeHtml(priority[0].toUpperCase() + priority.slice(1))}</span><strong>${Number(hours)} hours</strong></div>`).join('');
    document.getElementById('ai-provider-description').textContent = settings.ai.configured
      ? 'The server has a Gemini credential configured. The credential itself is never sent to the browser.'
      : 'Gemini is not configured on the server, so AI responses may be unavailable.';
    document.getElementById('ai-provider-status').textContent = settings.ai.configured ? 'Ready' : 'Not configured';
    document.getElementById('ai-provider-status').classList.toggle('is-ready', settings.ai.configured);
  } catch (error) { showToast(`Settings failed to load: ${error.message}`, 'error'); }
}

function updateProfileSaveState() {
  const input = document.getElementById('profile-name');
  if (!input) return;
  const dirty = input.value.trim() !== (input.dataset.savedValue || '');
  const save = document.getElementById('profile-save');
  const cancel = document.getElementById('profile-cancel');
  save.disabled = !dirty;
  cancel.disabled = !dirty;
  const state = document.getElementById('profile-save-state');
  state.classList.remove('is-error');
  state.textContent = dirty ? 'Unsaved changes' : 'All changes saved';
  state.classList.toggle('is-dirty', dirty);
}

async function loadCurrentSession() {
  let response = await fetch('/api/auth/session', { credentials: 'same-origin' });
  let result = await response.json();
  if (!result.authenticated && await refreshAccessToken()) {
    response = await fetch('/api/auth/session', { credentials: 'same-origin' });
    result = await response.json();
  }
  if (!result.authenticated) { window.location.replace('/login.html'); return; }
  currentUser = result.user;
  document.getElementById('session-user').textContent = result.user.fullName;
  document.getElementById('session-user').title = result.user.role === 'admin' ? 'Administrator' : 'Support Agent';
  document.querySelector('[data-role="admin"]').hidden = result.user.role !== 'admin';
  document.querySelectorAll('[data-settings-admin-link]').forEach((item) => { item.hidden = result.user.role !== 'admin'; });
  document.getElementById('settings-access').hidden = result.user.role !== 'admin';
  document.getElementById('kb-add-article').hidden = result.user.role !== 'admin';
}

async function loadKnowledgeBase() {
  const list = document.getElementById('kb-entry-list');
  list.innerHTML = '<div class="loading-state">Loading knowledge articles…</div>';
  try {
    const q = document.getElementById('kb-search').value.trim();
    const query = `/api/knowledge-base?q=${encodeURIComponent(q)}&category=${encodeURIComponent(kbSelectedCategory)}`;
    const data = await apiFetch(query);
    const all = await apiFetch('/api/knowledge-base');
    kbAllEntries = all.entries;
    const sort = document.getElementById('kb-sort').value;
    const entries = [...data.entries].sort((a, b) => sort === 'category'
      ? categoryLabel(a.topic).localeCompare(categoryLabel(b.topic)) || a.title.localeCompare(b.title)
      : sort === 'updated'
        ? (b.updated_at || '').localeCompare(a.updated_at || '') || a.title.localeCompare(b.title)
        : a.title.localeCompare(b.title));
    document.getElementById('kb-article-count').textContent = all.articleCount.toLocaleString('en-IN');
    document.getElementById('kb-category-count').textContent = all.categoryCount.toLocaleString('en-IN');
    document.getElementById('kb-category-cards').innerHTML = renderKnowledgeCategories(all.categoryStats, kbSelectedCategory);
    document.getElementById('kb-results-summary').textContent = `${entries.length} ${entries.length === 1 ? 'article' : 'articles'}${q ? ` matching “${q}”` : ''}${kbSelectedCategory ? ` in ${categoryLabel(kbSelectedCategory)}` : ''}`;
    document.getElementById('kb-entry-list').innerHTML = renderKnowledgeEntries(entries);
  } catch (err) { list.innerHTML = `<div class="inline-feedback error">Knowledge articles could not be loaded: ${escapeHtml(err.message)}</div>`; }
}

function showKnowledgeArticle(id) {
  const entry = kbAllEntries.find((item) => item.id === id);
  if (!entry) { showToast('This article is no longer available. Refresh the Knowledge Base.', 'error'); return; }
  const related = kbAllEntries.filter((item) => item.topic === entry.topic && item.id !== entry.id).slice(0, 3);
  document.getElementById('kb-article-detail').innerHTML = renderKnowledgeDetail(entry, related, currentUser?.role === 'admin');
  document.getElementById('kb-article-dialog').showModal();
}

function showKnowledgeEditor(entry = null) {
  if (currentUser?.role !== 'admin') { showToast('Only administrators can manage knowledge articles.', 'error'); return; }
  const form = document.getElementById('kb-editor-form');
  form.dataset.articleId = entry?.id || '';
  document.getElementById('kb-editor-content').innerHTML = renderKnowledgeEditor(entry);
  document.getElementById('kb-editor-dialog').showModal();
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
    try { await apiFetch('/api/auth/logout', { method: 'POST' }); }
    finally { window.location.replace('/login.html'); }
  });
  loadCurrentSession().catch(() => window.location.replace('/login.html'));

  document.querySelectorAll('.nav-link[data-page]').forEach(btn=>btn.addEventListener('click',()=>activatePage(btn.dataset.page)));
  const searchInput = document.getElementById('search-input');

  document.getElementById('orders-status').addEventListener('change',()=>{orderPage=1;loadOrderPage();});
  document.getElementById('orders-delayed').addEventListener('change',()=>{orderPage=1;loadOrderPage();});
  document.getElementById('orders-prev').addEventListener('click',()=>{orderPage=Math.max(1,orderPage-1);loadOrderPage();});
  document.getElementById('orders-next').addEventListener('click',()=>{orderPage++;loadOrderPage();});
  document.getElementById('customer-search-form').addEventListener('submit',e=>{e.preventDefault();customerPage=1;loadCustomers();});
  document.getElementById('customer-search').addEventListener('input',()=>{customerPage=1;loadCustomers();});
  document.getElementById('kb-search-form').addEventListener('submit',e=>{e.preventDefault();loadKnowledgeBase();});
  document.getElementById('kb-sort').addEventListener('change',loadKnowledgeBase);
  document.getElementById('kb-add-article').addEventListener('click', () => showKnowledgeEditor());
  document.getElementById('kb-editor-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const submit = form.querySelector('[type="submit"]');
    const feedback = form.querySelector('.kb-editor-feedback');
    const values = new FormData(form);
    const article = {
      title: values.get('title'), topic: values.get('topic'), question: values.get('question'), text: values.get('text'),
      keywords: String(values.get('keywords') || '').split(',').map((word) => word.trim()).filter(Boolean),
    };
    submit.disabled = true;
    submit.textContent = 'Saving…';
    feedback.textContent = '';
    try {
      const id = form.dataset.articleId;
      const result = await apiFetch(id ? `/api/knowledge-base/${encodeURIComponent(id)}` : '/api/knowledge-base', {
        method: id ? 'PUT' : 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(article),
      });
      document.getElementById('kb-editor-dialog').close();
      showToast(id ? 'Article updated and available to Brew Buddy.' : 'Article added and available to Brew Buddy.');
      await loadKnowledgeBase();
      if (id) showKnowledgeArticle(result.article.id);
    } catch (error) { feedback.textContent = error.message; feedback.classList.add('is-error'); }
    finally { submit.disabled = false; submit.textContent = form.dataset.articleId ? 'Save changes' : 'Add article'; }
  });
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

  document.getElementById('ticket-filters').addEventListener('submit', (event) => { event.preventDefault(); loadTickets(); });
  document.body.addEventListener('submit', async (event) => {
    const form = event.target.closest('.ticket-internal-note-form');
    if (!form) return;
    event.preventDefault();
    const card = form.closest('.ticket-card');
    const field = form.querySelector('textarea');
    const button = form.querySelector('button');
    button.disabled = true;
    try {
      const result = await apiFetch(`/api/tickets/${encodeURIComponent(card.dataset.ticketId)}/internal-notes`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ noteText: field.value }),
      });
      field.value = '';
      showToast('Internal note saved for support staff.');
      const list = card.querySelector('.ticket-event-list');
      list.hidden = false;
      list.insertAdjacentHTML('afterbegin', `<div class="ticket-event internal"><strong>Internal note added</strong><span class="muted"> · ${formatDateTime(result.note.created_at)} · ${escapeHtml(result.note.author_name || 'Support staff')}</span><p>${escapeHtml(result.note.note_text)}</p></div>`);
    } catch (error) { showToast(error.message, 'error'); }
    finally { button.disabled = false; }
  });
  document.getElementById('user-status-filter').addEventListener('change', loadUserManagement);
  document.getElementById('users-refresh').addEventListener('click', loadUserManagement);
  document.getElementById('profile-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const save = document.getElementById('profile-save');
    const nameInput = document.getElementById('profile-name');
    if (!nameInput.reportValidity()) return;
    save.disabled = true;
    save.textContent = 'Saving…';
    try {
      const { user } = await apiFetch('/api/auth/profile', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ fullName: nameInput.value }) });
      document.getElementById('session-user').textContent = user.fullName;
      nameInput.value = user.fullName;
      nameInput.dataset.savedValue = user.fullName;
      updateProfileSaveState();
      showToast('Profile updated.');
    } catch (error) {
      const state = document.getElementById('profile-save-state');
      state.textContent = error.message;
      state.classList.add('is-error');
      save.disabled = false;
      document.getElementById('profile-cancel').disabled = false;
      showToast(error.message, 'error');
    } finally { save.textContent = 'Save changes'; }
  });
  document.getElementById('profile-name').addEventListener('input', updateProfileSaveState);
  document.getElementById('profile-cancel').addEventListener('click', () => {
    const input = document.getElementById('profile-name');
    input.value = input.dataset.savedValue || '';
    updateProfileSaveState();
  });
  window.addEventListener('beforeunload', (event) => {
    const input = document.getElementById('profile-name');
    if (input && input.value.trim() !== (input.dataset.savedValue || '')) {
      event.preventDefault();
      event.returnValue = '';
    }
  });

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
      else if (currentPage === 'user-management') await loadUserManagement();
      showToast('Data refreshed.', 'success');
    } catch (err) {
      showToast(`Refresh failed: ${err.message}`, 'error');
    } finally {
      btn.disabled = false;
    }
  });

  // Delegated handlers for jump links, inspect customer, reset suggested reply, and send reply
  document.body.addEventListener('click', async (e) => {
    const categoryButton = e.target.closest('[data-kb-category]');
    if (categoryButton) { kbSelectedCategory = categoryButton.dataset.kbCategory; await loadKnowledgeBase(); return; }
    if (e.target.closest('[data-kb-clear]')) { document.getElementById('kb-search').value = ''; kbSelectedCategory = ''; await loadKnowledgeBase(); return; }
    const kbOpen = e.target.closest('[data-kb-open]');
    if (kbOpen) { showKnowledgeArticle(kbOpen.dataset.kbOpen); return; }
    if (e.target.closest('[data-kb-close]')) { document.getElementById('kb-article-dialog').close(); return; }
    if (e.target.closest('[data-kb-editor-close]')) { document.getElementById('kb-editor-dialog').close(); return; }
    const kbEdit = e.target.closest('[data-kb-edit]');
    if (kbEdit) { const entry = kbAllEntries.find((item) => item.id === kbEdit.dataset.kbEdit); showKnowledgeEditor(entry); return; }
    const kbDelete = e.target.closest('[data-kb-delete]');
    if (kbDelete) {
      const entry = kbAllEntries.find((item) => item.id === kbDelete.dataset.kbDelete);
      if (!entry || !window.confirm(`Delete “${entry.title || entry.id}”? Brew Buddy will no longer use this article.`)) return;
      try {
        await apiFetch(`/api/knowledge-base/${encodeURIComponent(entry.id)}`, { method: 'DELETE' });
        document.getElementById('kb-article-dialog').close();
        showToast('Article deleted. Brew Buddy will use the remaining guidance.');
        await loadKnowledgeBase();
      } catch (error) { showToast(`Could not delete article: ${error.message}`, 'error'); }
      return;
    }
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
    const userAction = e.target.closest('[data-user-action]');
    if (userAction) {
      const action = userAction.dataset.userAction;
      userAction.disabled = true;
      try {
        const result = await apiFetch(`/api/auth/users/${encodeURIComponent(userAction.dataset.userId)}/${action}`, { method: 'POST' });
        showToast(`Account ${result.accountStatus.replaceAll('_', ' ')}.${result.notificationSent === false ? ' Email notification was not sent; check SMTP settings.' : ''}`);
        await loadUserManagement();
      } catch (error) { showToast(error.message, 'error'); userAction.disabled = false; }
      return;
    }
    if(e.target.closest('[data-copy-order-reply]')){try{await navigator.clipboard.writeText(document.getElementById('order-reply-draft').value);showToast('Reply copied. Review it in the Support Inbox before saving.');}catch{showToast('Clipboard access is unavailable in this browser.','error');}return;}
    const openTicket=e.target.closest('[data-open-ticket]');
    if(openTicket){const ticketId=openTicket.dataset.openTicket;const dialog=document.getElementById('order-detail-dialog');if(dialog.open)dialog.close();document.getElementById('ticket-status-filter').value='all';document.getElementById('ticket-search').value=ticketId;activatePage('inbox');switchTab('tickets');await loadTickets();document.querySelector(`[data-ticket-id="${CSS.escape(ticketId)}"]`)?.scrollIntoView({behavior:'smooth',block:'center'});return;}
    if(e.target.closest('[data-close-order]')){document.getElementById('order-detail-dialog').close();return;}
    if(e.target.closest('#customer-next')){customerPage++;loadCustomers();return;}
    if(e.target.closest('#customer-prev')){customerPage=Math.max(1,customerPage-1);loadCustomers();return;}
    if(e.target.closest('#close-customer-detail')){document.getElementById('customer-detail').innerHTML='';return;}
    const historyButton=e.target.closest('.reply-history-btn');
    if(historyButton){const history=document.querySelector(`[data-history-for="${CSS.escape(historyButton.dataset.ticketId)}"]`);if(!history.hidden){history.hidden=true;historyButton.textContent='View reply history';return;}history.hidden=false;history.innerHTML='<div class="loading-state">Loading saved replies…</div>';try{const result=await apiFetch(`/api/tickets/${encodeURIComponent(historyButton.dataset.ticketId)}/replies`);history.innerHTML=result.replies.length?result.replies.map(r=>`<div class="saved-reply-note"><strong>${formatDateTime(r.created_at)} · ${escapeHtml(r.status_after)}</strong><p>${escapeHtml(r.reply_text)}</p></div>`).join(''):'<p class="muted">No saved reply history.</p>';historyButton.textContent='Hide reply history';}catch(err){history.innerHTML=`<div class="inline-feedback error">${escapeHtml(err.message)}</div>`;}return;}
    const workflowButton=e.target.closest('.save-workflow-btn');
    if(workflowButton){const card=workflowButton.closest('.ticket-card');workflowButton.disabled=true;try{const assignment=card.querySelector('.workflow-assignee').value;const payload={status:card.querySelector('.workflow-status').value,priority:card.querySelector('.workflow-priority').value};if(currentUser?.role==='admin')payload.assignedUserId=assignment?Number(assignment):null;else if(assignment==='self')payload.assignedUserId=currentUser.id;else if(assignment==='clear')payload.assignedUserId=null;await apiFetch(`/api/tickets/${encodeURIComponent(card.dataset.ticketId)}/workflow`,{method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)});showToast(`${card.dataset.ticketId} workflow updated.`);await loadTickets();}catch(err){showToast(err.message,'error');workflowButton.disabled=false;}return;}
    const activityButton=e.target.closest('.ticket-activity-btn');
    if(activityButton){const events=document.querySelector(`[data-ticket-events="${CSS.escape(activityButton.dataset.ticketId)}"]`);if(!events.hidden){events.hidden=true;activityButton.textContent='Activity history';return;}events.hidden=false;events.innerHTML='<div class="loading-state">Loading ticket activity…</div>';try{const result=await apiFetch(`/api/tickets/${encodeURIComponent(activityButton.dataset.ticketId)}/activity`);events.innerHTML=result.events.length?result.events.map(event=>`<div class="ticket-event ${event.internal?'internal':''}"><strong>${escapeHtml(event.type.replaceAll('_',' '))}</strong><span class="muted"> · ${formatDateTime(event.created_at)}${event.actor_name?` · ${escapeHtml(event.actor_name)}`:''}${event.ai_assisted?' · AI-assisted':''}</span>${event.message?`<p>${escapeHtml(event.message)}</p>`:''}</div>`).join(''):'<p class="muted">No activity has been recorded.</p>';activityButton.textContent='Hide activity';}catch(err){events.innerHTML=`<div class="inline-feedback error">${escapeHtml(err.message)}</div>`;}return;}
    const generateButton=e.target.closest('.generate-reply-btn');
    if(generateButton){const card=generateButton.closest('.ticket-card');const textarea=card.querySelector('textarea');generateButton.disabled=true;const label=generateButton.textContent;generateButton.textContent='Generating…';try{const result=await apiFetch(`/api/tickets/${encodeURIComponent(card.dataset.ticketId)}/ai-draft`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({style:card.querySelector('.reply-style').value})});textarea.value=result.answer;textarea.dataset.aiAssisted='true';const sources=card.querySelector('.draft-sources');sources.innerHTML=result.sources.length?`Retrieved knowledge: ${result.sources.map(s=>`${escapeHtml(s.id)} · ${escapeHtml(s.title)}`).join(' · ')}`:escapeHtml(result.relevance_label);sources.hidden=false;showToast('AI draft created. Review and edit it before saving.');}catch(err){showToast(`Could not generate draft: ${err.message}`,'error');}finally{generateButton.disabled=false;generateButton.textContent=label;}return;}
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
      textarea.dataset.aiAssisted = 'false';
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
          body: JSON.stringify({ replyText, statusAfter, aiAssisted: textarea.dataset.aiAssisted === 'true' }),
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
