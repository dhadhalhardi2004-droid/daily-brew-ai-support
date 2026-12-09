import { escapeHtml, formatCompactDateTime, formatInr } from './ui-utils.js';

function orderStatus(status) {
  const safe = escapeHtml(status);
  return `<span class="badge badge-${safe}">${escapeHtml(status).replace(/\b\w/g, (letter) => letter.toUpperCase())}</span>`;
}

export function renderRecentOrders(orders = []) {
  if (!orders.length) return '<div class="empty-state">No orders have been recorded yet.</div>';
  return `<div class="recent-order-list">${orders.slice(0, 5).map((order) => `<div class="recent-order-row">
    <div class="recent-order-main"><button type="button" class="order-detail-btn mono" data-order-id="${escapeHtml(order.order_id)}">${escapeHtml(order.order_id)}</button><span class="recent-order-customer">${escapeHtml(order.customer_name)}</span></div>
    <div class="recent-order-meta"><span>${orderStatus(order.status)}</span><span class="recent-order-courier">${escapeHtml(order.courier || 'Courier not assigned')}</span><time>${formatCompactDateTime(order.created_at)}</time><strong>${formatInr(order.total)}</strong></div>
  </div>`).join('')}</div>`;
}

export function renderRecentTickets(tickets = []) {
  if (!tickets.length) return '<div class="empty-state">No support tickets have been recorded yet.</div>';
  return `<div class="recent-ticket-list">${tickets.slice(0, 5).map((ticket) => `<div class="recent-ticket-row">
    <div class="recent-ticket-copy"><div class="recent-ticket-top"><strong class="ticket-id-badge">${escapeHtml(ticket.ticket_id)}</strong><span class="recent-ticket-customer">${escapeHtml(ticket.customer_name || ticket.customer_phone)}</span>${ticket.latest_order_id ? `<button type="button" class="order-detail-btn mono recent-order-tag" data-order-id="${escapeHtml(ticket.latest_order_id)}">${escapeHtml(ticket.latest_order_id)}</button>` : ''}</div>
      <p title="${escapeHtml(ticket.message)}">${escapeHtml(ticket.message)}</p></div><div class="recent-ticket-meta">${orderStatus(ticket.status)}<time>${formatCompactDateTime(ticket.created_at)}</time></div>
  </div>`).join('')}</div>`;
}
