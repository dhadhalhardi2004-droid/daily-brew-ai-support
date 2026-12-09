function escapeHtml(val) {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatDateTime(iso) {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return escapeHtml(iso);
  return new Date(ms).toLocaleString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function formatInr(amount) {
  const n = Number(amount);
  if (!Number.isFinite(n)) return escapeHtml(amount);
  return `₹${n.toLocaleString('en-IN')}`;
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
  const res = await fetch(url, options);
  let data = {};
  try {
    data = await res.json();
  } catch {
    data = {};
  }
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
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

function renderOrdersTable(orders, matchedOrderId = null) {
  if (!orders.length) {
    return `
      <div class="empty-state">
        <strong>No orders found</strong>
        This customer does not have any orders in the database.
      </div>
    `;
  }

  const rows = orders
    .map((o) => {
      const isMatched = matchedOrderId && o.order_id === matchedOrderId;
      const highlight = isMatched ? 'matched-row' : '';
      const matchedPill = isMatched ? '<span class="badge badge-channel">Matched</span>' : '';
      const staleBadge = o.is_stale_shipment
        ? `<span class="badge badge-flag-stale" title="Shipped over 7 days ago without delivery">Delayed (${escapeHtml(o.days_since_created)}d)</span>`
        : '';

      const tracking =
        o.courier || o.awb
          ? `<div><strong>${escapeHtml(o.courier || 'Courier')}</strong></div><div class="mono">${escapeHtml(o.awb || 'AWB pending')}</div>`
          : '<span class="muted">Awaiting pickup</span>';

      return `
        <tr class="${highlight}">
          <td>
            <button type="button" class="order-detail-btn mono" data-order-id="${escapeHtml(o.order_id)}">${escapeHtml(o.order_id)}</button>
            ${matchedPill}
          </td>
          <td>${formatDateTime(o.created_at)}</td>
          <td>${renderStatusBadge(o.status)} ${staleBadge}</td>
          <td>${tracking}</td>
          <td class="mono">${escapeHtml(o.pincode)}</td>
          <td>${escapeHtml(o.items)}</td>
          <td><strong>${formatInr(o.total)}</strong></td>
        </tr>
      `;
    })
    .join('');

  return `
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Order ID</th>
            <th>Order Date</th>
            <th>Status</th>
            <th>Tracking</th>
            <th>Pincode</th>
            <th>Items</th>
            <th>Amount</th>
          </tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
  `;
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
            <strong>Latest Order: <span class="mono">${escapeHtml(ticket.latestOrder.order_id)}</span></strong>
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
  const [health, flags] = await Promise.all([
    apiFetch('/api/health'),
    apiFetch('/api/flags?days=7'),
  ]);

  document.getElementById('stat-orders').textContent = Number(health.counts.orders).toLocaleString('en-IN');
  document.getElementById('stat-open-tickets').textContent = health.counts.openTickets;
  document.getElementById('stat-stale').textContent = flags.counts.staleShipments;
  document.getElementById('stat-repeat').textContent = flags.counts.repeatOpenTicketCustomers;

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

function drawBars(items, key, value, formatter = (x) => Number(x).toLocaleString('en-IN')) {
  if (!items?.length) return '<div class="empty-state">No recorded data for this view yet.</div>';
  const max = Math.max(1, ...items.map((x) => Number(x[value]) || 0));
  return items.map((x) => `<div class="bar-row"><span>${escapeHtml(x[key])}</span><div class="bar-track"><div class="bar-fill" style="width:${Math.max(2,(Number(x[value])||0)/max*100)}%"></div></div><span class="bar-value">${escapeHtml(formatter(x[value]))}</span></div>`).join('');
}

function activatePage(page) {
  document.querySelectorAll('[data-page-content]').forEach((el) => { el.hidden = el.dataset.pageContent !== page; });
  document.querySelectorAll('.nav-link[data-page]').forEach((el) => el.classList.toggle('active', el.dataset.page === page));
  if (page === 'overview') loadOverview();
  if (page === 'orders') loadOrderPage();
  if (page === 'customers') loadCustomers();
  if (page === 'analytics') loadAnalytics();
  if (page === 'knowledge-base') loadKnowledgeBase();
  if (page === 'inbox') loadTickets();
}

async function loadOverview() {
  try {
    const data = await apiFetch('/api/overview');
    const m = data.metrics;
    document.getElementById('stat-orders').textContent = Number(m.total_orders).toLocaleString('en-IN');
    document.getElementById('stat-open-tickets').textContent = Number(m.open_tickets).toLocaleString('en-IN');
    document.getElementById('stat-stale').textContent = Number(m.delayed_shipments).toLocaleString('en-IN');
    document.getElementById('stat-revenue').textContent = formatInr(m.revenue);
    document.getElementById('stat-delivered').textContent = Number(m.delivered||0).toLocaleString('en-IN');
    document.getElementById('stat-in-transit').textContent = Number(m.in_transit||0).toLocaleString('en-IN');
    document.getElementById('overview-status-chart').innerHTML = drawBars(data.orders_by_status,'status','count');
    document.getElementById('overview-revenue-chart').innerHTML = drawBars(data.revenue_by_month,'month','amount',formatInr);
    document.getElementById('recent-orders').innerHTML = renderOrdersTable(data.recent_orders);
    document.getElementById('recent-tickets').innerHTML = data.recent_tickets.length ? `<div class="activity-list">${data.recent_tickets.map(t=>`<div class="activity-row"><strong>${escapeHtml(t.ticket_id)}</strong><span>${escapeHtml(t.message)}</span>${renderStatusBadge(t.status)}</div>`).join('')}</div>` : '<div class="empty-state">No ticket activity yet.</div>';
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
    target.innerHTML = data.customers.length ? `<div class="table-wrap"><table><thead><tr><th>Customer</th><th>Phone</th><th>Orders</th><th>Total spend</th><th>Latest order</th><th>Open tickets</th><th>Signals</th><th></th></tr></thead><tbody>${data.customers.map(c=>`<tr><td><strong>${escapeHtml(c.name)}</strong></td><td class="mono">${escapeHtml(c.phone)}</td><td>${c.total_orders}</td><td>${formatInr(c.total_spend)}</td><td>${formatDateTime(c.latest_order_at)}</td><td>${c.open_tickets}</td><td>${c.repeat_customer?'<span class="badge badge-channel">Repeat</span>':''} ${c.delayed_order?'<span class="badge badge-flag-stale">Delayed</span>':''} ${c.unresolved_complaint?'<span class="badge badge-open">Open issue</span>':''}</td><td><button class="btn btn-secondary btn-sm customer-detail-btn" data-phone="${escapeHtml(c.phone)}">View</button></td></tr>`).join('')}</tbody></table></div><div class="pagination"><button id="customer-prev" class="btn btn-secondary btn-sm" ${data.page<=1?'disabled':''}>Previous</button><span>Page ${data.page} of ${Math.max(1,data.pages)} · ${data.total} customers</span><button id="customer-next" class="btn btn-secondary btn-sm" ${data.page>=data.pages?'disabled':''}>Next</button></div>` : '<div class="empty-state">No customers match this search.</div>';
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
    const a=await apiFetch('/api/analytics'); const b=a.business;
    document.getElementById('analytics-kpis').innerHTML=[['Revenue',formatInr(b.revenue)],['Average order value',formatInr(b.average_order_value)],['Total tickets',b.total_tickets],['Open tickets',b.open_tickets],['Delayed shipments',b.delayed_shipments],['Repeat customers',b.repeat_customers],['Delivered order share',`${b.delivery_rate_pct}%`],['AI feedback',a.ai.feedback_count]].map(([k,v])=>`<div class="kpi-card"><span class="kpi-label">${escapeHtml(k)}</span><strong class="kpi-value">${escapeHtml(v)}</strong></div>`).join('');
    document.getElementById('analytics-orders-chart').innerHTML=drawBars(a.orders_by_status,'status','count');
    document.getElementById('analytics-tickets-chart').innerHTML=drawBars(a.tickets_by_status,'status','count');
    document.getElementById('analytics-ticket-volume').innerHTML=drawBars(a.tickets_by_month,'month','count');
    document.getElementById('analytics-ticket-categories').innerHTML=drawBars(a.tickets_by_category,'category','count');
    const rows=['baseline','optimized'].map(version=>{const x=a.ai.results[version];const state=x.successes===15?'Complete':`Partial · ${x.successes}/15 answers`;return `<tr><td><strong>${escapeHtml(version)}</strong></td><td>${state}</td><td>${x.failures} failed</td><td>${x.avg_input_tokens===null?'—':Math.round(x.avg_input_tokens)}</td><td>${x.avg_output_tokens===null?'—':Math.round(x.avg_output_tokens)}</td><td>${x.cost_per_1000_inr===null?'—':formatInr(x.cost_per_1000_inr)}</td><td>${x.avg_latency_s===null?'—':`${x.avg_latency_s.toFixed(2)} s`}</td><td>${x.bypass_count}</td></tr>`}).join('');
    document.getElementById('ai-evaluation').innerHTML=`<div class="table-wrap"><table class="evaluation-table"><thead><tr><th>Run</th><th>Completion</th><th>Failed calls</th><th>Avg input</th><th>Avg output</th><th>Est. ₹ / 1,000</th><th>Avg latency</th><th>Bypasses</th></tr></thead><tbody>${rows}</tbody></table></div><p class="section-sub">Averages use successful saved records only. Estimated cost uses saved per-question estimates; failed calls are excluded. This is not a full 15-question score unless completion is 15/15.</p>`;
  } catch(err) { showToast(`Analytics failed: ${err.message}`,'error'); }
}

async function loadKnowledgeBase() {
  try {
    const q=document.getElementById('kb-search').value; const category=document.getElementById('kb-category').value;
    const data=await apiFetch(`/api/knowledge-base?q=${encodeURIComponent(q)}&category=${encodeURIComponent(category)}`);
    const selector=document.getElementById('kb-category'); const selected=selector.value;
    if(selector.options.length===1 && data.categories.length) selector.innerHTML='<option value="">All categories</option>'+data.categories.map(c=>`<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`).join('');
    if(selected && [...selector.options].some(o=>o.value===selected)) selector.value=selected;
    document.getElementById('kb-entry-list').innerHTML=data.entries.length?data.entries.map(e=>`<article class="kb-entry"><div class="ticket-meta-top"><strong>${escapeHtml(e.id)}</strong><span class="badge badge-channel">${escapeHtml(e.topic)}</span><span class="badge badge-open">Used by Brew Buddy</span></div><h3>${escapeHtml(e.title)}</h3><p>${escapeHtml(e.text)}</p></article>`).join(''):'<div class="empty-state">No entries match this search.</div>';
  } catch(err){document.getElementById('kb-entry-list').innerHTML=`<div class="inline-feedback error">${escapeHtml(err.message)}</div>`;}
}

function appendChatMessage(role, text, sources = [], payload = null) {
  const box=document.getElementById('chat-messages'); box.querySelector('.chat-welcome')?.remove();
  const article=document.createElement('article'); article.className=`chat-message ${role}`;
  const body=document.createElement('div'); body.textContent=text; article.append(body);
  if(role==='assistant' && payload) {
    const source=document.createElement('div'); source.className='chat-source';
    const title=document.createElement('strong'); title.textContent=payload.relevance_label || (sources.length?'Relevant sources retrieved':'No relevant source'); source.append(title);
    if(sources.length) { const list=document.createElement('div'); list.innerHTML=sources.map(s=>`<details><summary>${escapeHtml(s.id)} · ${escapeHtml(s.title)}</summary><p>${escapeHtml(s.excerpt)}</p></details>`).join(''); source.append(list); }
    const actions=document.createElement('div'); actions.className='chat-feedback';
    for(const [label,helpful] of [['Helpful',true],['Not helpful',false]]) { const btn=document.createElement('button'); btn.type='button'; btn.textContent=label; btn.addEventListener('click',async()=>{btn.disabled=true;try{await apiFetch('/api/brew-buddy/feedback',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({question:payload.question,answer:text,helpful,retrieved_ids:payload.retrieved_ids||[]})});showToast('Feedback saved. It is used for analytics only.');}catch(e){showToast(e.message,'error');btn.disabled=false;}});actions.append(btn); }
    source.append(actions);article.append(source);
  }
  box.append(article);box.scrollTop=box.scrollHeight;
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

function setupEventHandlers() {
  document.querySelectorAll('.nav-link[data-page]').forEach(btn=>btn.addEventListener('click',()=>activatePage(btn.dataset.page)));
  const searchInput = document.getElementById('search-input');

  document.getElementById('refresh-overview').addEventListener('click',loadOverview);
  document.getElementById('orders-status').addEventListener('change',()=>{orderPage=1;loadOrderPage();});
  document.getElementById('orders-delayed').addEventListener('change',()=>{orderPage=1;loadOrderPage();});
  document.getElementById('orders-prev').addEventListener('click',()=>{orderPage=Math.max(1,orderPage-1);loadOrderPage();});
  document.getElementById('orders-next').addEventListener('click',()=>{orderPage++;loadOrderPage();});
  document.getElementById('customer-search-form').addEventListener('submit',e=>{e.preventDefault();customerPage=1;loadCustomers();});
  document.getElementById('customer-search').addEventListener('input',()=>{customerPage=1;loadCustomers();});
  document.getElementById('refresh-analytics').addEventListener('click',loadAnalytics);
  document.getElementById('kb-search-form').addEventListener('submit',e=>{e.preventDefault();loadKnowledgeBase();});
  document.getElementById('kb-category').addEventListener('change',loadKnowledgeBase);
  document.getElementById('chat-form').addEventListener('submit',e=>{e.preventDefault();const input=document.getElementById('chat-question');const q=input.value;input.value='';askBrewBuddy(q);});
  document.getElementById('clear-chat').addEventListener('click',()=>{document.getElementById('chat-messages').innerHTML='<div class="chat-welcome"><strong>How can I help?</strong><span>Ask about brewing, storage, products, caffeine, or order support.</span><div class="suggested-questions"><button class="chip-btn" data-question="How do I make cold brew at home?">Cold brew recipe</button><button class="chip-btn" data-question="How long does cold brew last after opening?">Storage</button><button class="chip-btn" data-question="What is the caffeine in one bottle?">Caffeine</button></div></div>';});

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
      await refreshDashboard();
      showToast('Dashboard refreshed.', 'success');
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
    const question=e.target.closest('[data-question]');
    if(question){document.getElementById('chat-question').value=question.dataset.question;activatePage('brew-buddy');document.getElementById('chat-question').focus();return;}
    const customerPageButton=e.target.closest('.customer-detail-btn');
    if(customerPageButton){await loadCustomerDetail(customerPageButton.dataset.phone);return;}
    const orderDetailButton=e.target.closest('.order-detail-btn');
    if(orderDetailButton){try{const data=await apiFetch(`/api/orders/search?q=${encodeURIComponent(orderDetailButton.dataset.orderId)}`);const order=data.orders.find(o=>o.order_id===orderDetailButton.dataset.orderId);if(!order)throw new Error('Order not found.');const dialog=document.getElementById('order-detail-dialog');document.getElementById('order-detail-content').innerHTML=`<div class="section-heading"><div><span class="eyebrow">Order detail</span><h2>${escapeHtml(order.order_id)}</h2></div><button class="btn btn-ghost btn-sm" data-close-order>Close</button></div><div class="detail-metrics"><span>${renderStatusBadge(order.status)}</span><span>${formatInr(order.total)}</span><span>${escapeHtml(order.items)}</span></div><div class="order-detail-grid"><div><span class="eyebrow">Customer</span><strong>${escapeHtml(order.customer_name)}</strong><span class="mono">${escapeHtml(order.customer_phone)}</span></div><div><span class="eyebrow">Courier / AWB</span><strong>${escapeHtml(order.courier||'Not assigned')}</strong><span class="mono">${escapeHtml(order.awb||'No AWB recorded')}</span></div><div><span class="eyebrow">Delivery location</span><strong>Pincode ${escapeHtml(order.pincode)}</strong></div><div><span class="eyebrow">Order created</span><strong>${formatDateTime(order.created_at)}</strong></div></div><h3>Recorded order timeline</h3><ol class="order-timeline"><li><strong>Order placed</strong><span>${formatDateTime(order.created_at)}</span></li><li><strong>Current status: ${escapeHtml(order.status)}</strong><span>Current status from the order record; shipment event timestamps are not available.</span></li></ol>`;dialog.showModal();}catch(err){showToast(err.message,'error');}return;}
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
      switchTab(jumpTrigger.dataset.jumpTab);
      if (jumpTrigger.tagName !== 'A') {
        document.getElementById('workspace-tabs').scrollIntoView({ behavior: 'smooth' });
      }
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
activatePage('overview');
refreshDashboard().catch((err) => {
  showToast(`Failed to load dashboard: ${err.message}`, 'error');
});
