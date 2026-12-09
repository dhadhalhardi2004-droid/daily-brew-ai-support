import { enrichOrder } from './orderService.js';
import { buildSuggestedReply } from './replyTemplates.js';

function getOpenTicketCountsMap(db) {
  const rows = db
    .prepare("SELECT customer_phone, COUNT(*) AS open_count FROM tickets WHERE status = 'open' GROUP BY customer_phone")
    .all();
  const map = new Map();
  for (const r of rows) {
    map.set(r.customer_phone, r.open_count);
  }
  return map;
}

function enrichTicket(db, ticket, openCountsMap, { referenceDate = new Date(), staleDays = 7 } = {}) {
  const latestRaw = db
    .prepare('SELECT * FROM orders WHERE customer_phone = ? ORDER BY created_at DESC LIMIT 1')
    .get(ticket.customer_phone);

  const latestOrder = latestRaw ? enrichOrder(latestRaw, referenceDate, staleDays) : null;
  const openTicketCount = openCountsMap.get(ticket.customer_phone) || 0;
  const staleShipment = Boolean(latestOrder?.is_stale_shipment);
  const multipleOpenTickets = openTicketCount > 1;

  const suggestedReply = buildSuggestedReply({
    customerPhone: ticket.customer_phone,
    latestOrder,
    isStaleShipment: staleShipment,
  });

  return {
    ...ticket,
    latestOrder,
    suggestedReply,
    flags: {
      staleShipment,
      multipleOpenTickets,
      openTicketCount,
      missingOrder: !latestOrder,
    },
  };
}

export function listTickets(db, { status = 'open', referenceDate = new Date(), staleDays = 7 } = {}) {
  const allowed = new Set(['open', 'resolved', 'all']);
  if (!allowed.has(status)) {
    const err = new Error('Invalid status filter. Allowed: open, resolved, all.');
    err.statusCode = 400;
    throw err;
  }

  const rows =
    status === 'all'
      ? db.prepare('SELECT * FROM tickets ORDER BY created_at DESC').all()
      : db.prepare('SELECT * FROM tickets WHERE status = ? ORDER BY created_at DESC').all(status);

  const openCountsMap = getOpenTicketCountsMap(db);
  return rows.map((t) => enrichTicket(db, t, openCountsMap, { referenceDate, staleDays }));
}

export function saveTicketReply(
  db,
  ticketId,
  { replyText, markResolved = true, referenceDate = new Date(), staleDays = 7 } = {}
) {
  const existing = db.prepare('SELECT * FROM tickets WHERE ticket_id = ?').get(ticketId);
  if (!existing) {
    const err = new Error(`Ticket ${ticketId} not found.`);
    err.statusCode = 404;
    throw err;
  }

  const trimmed = typeof replyText === 'string' ? replyText.trim() : '';
  if (!trimmed) {
    const err = new Error('Reply text cannot be empty.');
    err.statusCode = 400;
    throw err;
  }

  const nextStatus = markResolved ? 'resolved' : existing.status;
  const repliedAt = referenceDate.toISOString().slice(0, 19);

  db.prepare(
    'UPDATE tickets SET sent_reply = ?, replied_at = ?, status = ? WHERE ticket_id = ?'
  ).run(trimmed, repliedAt, nextStatus, ticketId);

  const updated = db.prepare('SELECT * FROM tickets WHERE ticket_id = ?').get(ticketId);
  const openCountsMap = getOpenTicketCountsMap(db);
  return enrichTicket(db, updated, openCountsMap, { referenceDate, staleDays });
}

export function getRepeatOpenTicketCustomers(db, { referenceDate = new Date(), staleDays = 7 } = {}) {
  const grouped = db
    .prepare(
      `SELECT customer_phone, COUNT(*) AS open_count, GROUP_CONCAT(ticket_id, ', ') AS ticket_ids
       FROM tickets
       WHERE status = 'open'
       GROUP BY customer_phone
       HAVING COUNT(*) > 1
       ORDER BY open_count DESC, customer_phone ASC`
    )
    .all();

  return grouped.map((row) => {
    const latestRaw = db
      .prepare('SELECT * FROM orders WHERE customer_phone = ? ORDER BY created_at DESC LIMIT 1')
      .get(row.customer_phone);
    return {
      customer_phone: row.customer_phone,
      customer_name: latestRaw?.customer_name || 'Unknown',
      open_count: row.open_count,
      ticket_ids: row.ticket_ids.split(', '),
      latestOrder: latestRaw ? enrichOrder(latestRaw, referenceDate, staleDays) : null,
    };
  });
}
