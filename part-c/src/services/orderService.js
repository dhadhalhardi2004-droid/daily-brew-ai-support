const MS_PER_DAY = 24 * 60 * 60 * 1000;

export function normalizePhoneQuery(input) {
  const digits = String(input || '').replace(/[\s\-()+]/g, '');
  if (digits.length === 12 && digits.startsWith('91')) {
    return digits.slice(2);
  }
  return digits;
}

export function computeOrderAgeDays(createdAt, referenceDate = new Date()) {
  const createdMs = Date.parse(createdAt);
  if (Number.isNaN(createdMs)) return 0;
  const diff = referenceDate.getTime() - createdMs;
  return Number((diff / MS_PER_DAY).toFixed(1));
}

export function isStaleShipment(order, referenceDate = new Date(), staleDays = 7) {
  if (!order || order.status !== 'shipped') return false;
  const createdMs = Date.parse(order.created_at);
  if (Number.isNaN(createdMs)) return false;
  return referenceDate.getTime() - createdMs > staleDays * MS_PER_DAY;
}

export function enrichOrder(order, referenceDate = new Date(), staleDays = 7) {
  const daysSinceCreated = computeOrderAgeDays(order.created_at, referenceDate);
  const stale = isStaleShipment(order, referenceDate, staleDays);
  return {
    ...order,
    days_since_created: daysSinceCreated,
    is_stale_shipment: stale,
  };
}

/**
 * Looks up by order_id, AWB, or phone number, and returns ALL orders
 * belonging to that customer sorted newest first (created_at DESC).
 */
export function searchOrders(db, rawQuery, { referenceDate = new Date(), staleDays = 7 } = {}) {
  const q = String(rawQuery || '').trim();
  if (!q) {
    const err = new Error('Search query "q" is required.');
    err.statusCode = 400;
    throw err;
  }
  if (q.length > 64) {
    const err = new Error('Search query is too long.');
    err.statusCode = 400;
    throw err;
  }

  let matchedBy = null;
  let matchedOrderId = null;
  let customerPhone = null;

  // 1. Try order_id match
  const byOrderId = db
    .prepare('SELECT order_id, customer_phone FROM orders WHERE UPPER(order_id) = UPPER(?) LIMIT 1')
    .get(q);

  if (byOrderId) {
    matchedBy = 'order_id';
    matchedOrderId = byOrderId.order_id;
    customerPhone = byOrderId.customer_phone;
  }

  // 2. Try AWB match
  if (!customerPhone) {
    const byAwb = db
      .prepare("SELECT order_id, customer_phone FROM orders WHERE awb != '' AND UPPER(awb) = UPPER(?) LIMIT 1")
      .get(q);
    if (byAwb) {
      matchedBy = 'awb';
      matchedOrderId = byAwb.order_id;
      customerPhone = byAwb.customer_phone;
    }
  }

  // 3. Try customer phone match
  if (!customerPhone) {
    const normalizedPhone = normalizePhoneQuery(q);
    if (/^\d{7,15}$/.test(normalizedPhone)) {
      const byPhone = db
        .prepare('SELECT customer_phone FROM orders WHERE customer_phone = ? LIMIT 1')
        .get(normalizedPhone);
      if (byPhone) {
        matchedBy = 'phone';
        customerPhone = byPhone.customer_phone;
      }
    }
  }

  if (!customerPhone) {
    return {
      query: q,
      found: false,
      matchedBy: null,
      matchedOrderId: null,
      customer: null,
      orders: [],
    };
  }

  const rawOrders = db
    .prepare('SELECT * FROM orders WHERE customer_phone = ? ORDER BY created_at DESC')
    .all(customerPhone);

  const orders = rawOrders.map((o) => enrichOrder(o, referenceDate, staleDays));

  const openTicketRow = db
    .prepare("SELECT COUNT(*) AS cnt FROM tickets WHERE customer_phone = ? AND status = 'open'")
    .get(customerPhone);
  const openTicketCount = openTicketRow?.cnt ?? 0;

  return {
    query: q,
    found: true,
    matchedBy,
    matchedOrderId,
    customer: {
      phone: customerPhone,
      name: orders[0]?.customer_name || 'Unknown',
      totalOrders: orders.length,
      openTicketCount,
      multipleOpenTickets: openTicketCount > 1,
    },
    orders,
  };
}

export function getStaleShipments(db, { referenceDate = new Date(), staleDays = 7 } = {}) {
  const cutoffIso = new Date(referenceDate.getTime() - staleDays * MS_PER_DAY).toISOString().slice(0, 19);
  const rows = db
    .prepare("SELECT * FROM orders WHERE status = 'shipped' AND created_at < ? ORDER BY created_at ASC")
    .all(cutoffIso);

  return rows.map((o) => enrichOrder(o, referenceDate, staleDays));
}
