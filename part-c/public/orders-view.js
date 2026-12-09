import { escapeHtml, formatDateTime, formatInr } from './ui-utils.js';

function statusBadge(status) {
  const safe = escapeHtml(status);
  return `<span class="badge badge-${safe}">${safe}</span>`;
}

export function renderOrdersTable(orders, matchedOrderId = null) {
  if (!orders?.length) return '<div class="empty-state"><strong>No orders found</strong>This customer does not have any order records.</div>';
  const rows = orders.map((order) => {
    const matched = matchedOrderId && order.order_id === matchedOrderId;
    const delayed = order.is_stale_shipment ? `<span class="badge badge-flag-stale" title="Shipped over seven days ago without delivery confirmation">Delayed (${escapeHtml(order.days_since_created)}d)</span>` : '';
    const tracking = order.courier || order.awb
      ? `<div><strong>${escapeHtml(order.courier || 'Courier')}</strong></div><div class="mono" aria-label="Tracking Number (AWB)">${escapeHtml(order.awb || 'Pending')}</div>`
      : '<span class="muted">Awaiting pickup</span>';
    return `<tr class="${matched ? 'matched-row' : ''}"><td><button type="button" class="order-detail-btn mono" data-order-id="${escapeHtml(order.order_id)}">${escapeHtml(order.order_id)}</button>${matched ? '<span class="badge badge-channel">Matched</span>' : ''}</td><td>${formatDateTime(order.created_at)}</td><td>${statusBadge(order.status)} ${delayed}</td><td>${tracking}</td><td class="mono">${escapeHtml(order.pincode)}</td><td>${escapeHtml(order.items)}</td><td><strong>${formatInr(order.total)}</strong></td></tr>`;
  }).join('');
  return `<div class="table-wrap"><table><thead><tr><th>Order ID</th><th>Order Date</th><th>Status</th><th>Courier / Tracking Number (AWB)</th><th>Pincode</th><th>Items</th><th>Amount</th></tr></thead><tbody>${rows}</tbody></table></div>`;
}
