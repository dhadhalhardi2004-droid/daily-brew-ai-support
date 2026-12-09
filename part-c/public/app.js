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
            <strong class="mono">${escapeHtml(o.order_id)}</strong>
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
          <button type="button" class="btn btn-ghost btn-sm reset-reply-btn">Reset to suggested</button>
        </div>
        <textarea id="reply-${escapeHtml(ticket.ticket_id)}">${escapeHtml(initialTextareaValue)}</textarea>
        <div class="inline-feedback ticket-feedback" hidden></div>
        ${savedNotice}
        <div class="reply-actions">
          <label class="resolve-check">
            <input type="checkbox" class="resolve-checkbox" ${ticket.status === 'open' ? 'checked' : ''} />
            Mark ticket as resolved on send
          </label>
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

function setupEventHandlers() {
  const searchInput = document.getElementById('search-input');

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

  document.querySelectorAll('.chip-btn').forEach((btn) => {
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
      const markResolved = card.querySelector('.resolve-checkbox').checked;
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
          body: JSON.stringify({ replyText, markResolved }),
        });
        showToast(
          `Saved reply for ${ticketId}${markResolved ? ' and marked ticket resolved.' : '.'}`,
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
refreshDashboard().catch((err) => {
  showToast(`Failed to load dashboard: ${err.message}`, 'error');
});
