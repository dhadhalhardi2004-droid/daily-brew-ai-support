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

const WORKFLOW_STATUSES = new Set(['open', 'in_progress', 'pending_customer', 'resolved']);
const PRIORITIES = new Set(['low', 'medium', 'high', 'urgent']);

function appendActivity(db, ticketId, actorId, eventType, details, stamp) {
  db.prepare('INSERT INTO ticket_activity(ticket_id,actor_user_id,event_type,details_json,created_at) VALUES(?,?,?,?,?)')
    .run(ticketId, actorId || null, eventType, JSON.stringify(details || {}), stamp);
}

function enrichTicket(db, ticket, openCountsMap, { referenceDate = new Date(), staleDays = 7, slaHours = {} } = {}) {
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
  const urgentLanguage = /\b(safety|injury|fraud|chargeback|legal|urgent|third time|fourth time)\b/i.test(ticket.message);
  const angry = /\b(refund|never got|unacceptable|angry|terrible|worst|complaint|again|not received|charged twice|damaged)\b/i.test(ticket.message);
  const derivedPriority = urgentLanguage ? 'urgent' : angry || multipleOpenTickets || staleShipment ? 'high' : latestOrder?.status === 'shipped' ? 'medium' : 'low';
  const priority = PRIORITIES.has(ticket.priority) ? ticket.priority : derivedPriority;
  const targetHours = Number(slaHours[priority]) || ({ urgent: 4, high: 8, medium: 24, low: 48 })[priority];
  const slaDueAt = ticket.sla_due_at || new Date(new Date(ticket.created_at).getTime() + targetHours * 3600000).toISOString();
  const remainingSeconds = Math.ceil((Date.parse(slaDueAt) - referenceDate.getTime()) / 1000);

  return {
    ...ticket,
    workflow_status: ticket.workflow_status || (ticket.status === 'resolved' ? 'resolved' : 'open'),
    priority,
    priority_source: ticket.priority ? 'agent_set' : 'rule_based',
    sla_due_at: slaDueAt,
    sla_overdue: remainingSeconds < 0 && (ticket.workflow_status || ticket.status) !== 'resolved',
    sla_remaining_seconds: (ticket.workflow_status || ticket.status) === 'resolved' ? null : Math.max(0, remainingSeconds),
    sla_overdue_seconds: remainingSeconds < 0 && (ticket.workflow_status || ticket.status) !== 'resolved' ? Math.abs(remainingSeconds) : 0,
    latestOrder,
    suggestedReply,
    priorityReason: urgentLanguage ? 'Message contains an urgent safety or risk indicator' : angry ? 'Customer message contains escalation language' : multipleOpenTickets ? 'Customer has multiple open tickets' : staleShipment ? 'Latest order remains shipped beyond 7 days' : priority === 'medium' ? 'Order is in transit' : 'Routine support request',
    flags: {
      staleShipment,
      multipleOpenTickets,
      openTicketCount,
      missingOrder: !latestOrder,
    },
  };
}

export function listTickets(db, { status = 'open', priority = 'all', assignedUserId = null, overdue = false, search = '', referenceDate = new Date(), staleDays = 7, slaHours } = {}) {
  const allowed = new Set(['open', 'in_progress', 'pending_customer', 'resolved', 'all']);
  if (!allowed.has(status)) throw Object.assign(new Error('Invalid ticket status filter.'), { statusCode: 400 });
  if (priority !== 'all' && !PRIORITIES.has(priority)) throw Object.assign(new Error('Invalid priority filter.'), { statusCode: 400 });
  const clauses = [];
  const params = [];
  if (status === 'open') { clauses.push("workflow_status IN ('open','in_progress','pending_customer')"); }
  else if (status !== 'all') { clauses.push('workflow_status = ?'); params.push(status); }
  if (assignedUserId !== null) { clauses.push('assigned_user_id = ?'); params.push(assignedUserId); }
  const term = String(search || '').trim().slice(0, 100);
  if (term) {
    const like = `%${term}%`;
    clauses.push(`(ticket_id LIKE ? OR customer_phone LIKE ? OR COALESCE(customer_email,'') LIKE ? OR message LIKE ?
      OR EXISTS (SELECT 1 FROM orders so WHERE so.customer_phone=tickets.customer_phone AND so.order_id LIKE ?))`);
    params.push(like, like, like, like, like);
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const rows = db.prepare(`SELECT t.*, u.full_name AS assigned_agent_name FROM tickets t
    LEFT JOIN users u ON u.id=t.assigned_user_id ${where} ORDER BY t.created_at DESC`).all(...params);
  const openCountsMap = getOpenTicketCountsMap(db);
  return rows.map((t) => enrichTicket(db, t, openCountsMap, { referenceDate, staleDays, slaHours }))
    .filter((ticket) => (priority === 'all' || ticket.priority === priority) && (!overdue || ticket.sla_overdue));
}

export function saveTicketReply(
  db,
  ticketId,
  { replyText, markResolved = true, statusAfter = null, aiAssisted = false, actorId = null, referenceDate = new Date(), staleDays = 7, slaHours } = {}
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

  if (statusAfter !== null && !WORKFLOW_STATUSES.has(statusAfter)) {
    const err = new Error('Ticket status must be open, in progress, pending customer, or resolved.'); err.statusCode=400; throw err;
  }
  const nextWorkflowStatus = statusAfter || (markResolved ? 'resolved' : (existing.workflow_status || existing.status));
  const nextStatus = nextWorkflowStatus === 'resolved' ? 'resolved' : 'open';
  const repliedAt = referenceDate.toISOString();

  const persist = db.transaction(() => {
    const reply = db.prepare('INSERT INTO ticket_replies(ticket_id,actor_user_id,reply_text,created_at,status_after,ai_assisted) VALUES(?,?,?,?,?,?)')
      .run(ticketId, actorId || null, trimmed, repliedAt, nextStatus, aiAssisted ? 1 : 0);
    db.prepare('UPDATE tickets SET sent_reply = ?, replied_at = ?, status = ?, workflow_status = ?, updated_at = ? WHERE ticket_id = ?')
      .run(trimmed, repliedAt, nextStatus, nextWorkflowStatus, repliedAt, ticketId);
    appendActivity(db, ticketId, actorId, 'reply_saved', { aiAssisted: Boolean(aiAssisted), workflowStatus: nextWorkflowStatus, replyId: Number(reply.lastInsertRowid) }, repliedAt);
    if ((existing.workflow_status || existing.status) !== nextWorkflowStatus) {
      appendActivity(db, ticketId, actorId, 'status_changed', { from: existing.workflow_status || existing.status, to: nextWorkflowStatus }, repliedAt);
    }
  });
  persist();

  const updated = db.prepare('SELECT * FROM tickets WHERE ticket_id = ?').get(ticketId);
  const openCountsMap = getOpenTicketCountsMap(db);
  return enrichTicket(db, updated, openCountsMap, { referenceDate, staleDays, slaHours });
}

export function updateTicket(db, ticketId, { actorId = null, status, priority, assignedUserId, referenceDate = new Date(), slaHours = {} } = {}) {
  const existing = db.prepare('SELECT * FROM tickets WHERE ticket_id=?').get(ticketId);
  if (!existing) throw Object.assign(new Error(`Ticket ${ticketId} not found.`), { statusCode: 404 });
  if (status !== undefined && !WORKFLOW_STATUSES.has(status)) throw Object.assign(new Error('Invalid ticket status.'), { statusCode: 400 });
  if (priority !== undefined && !PRIORITIES.has(priority)) throw Object.assign(new Error('Invalid ticket priority.'), { statusCode: 400 });
  const stamp = referenceDate.toISOString();
  const nextStatus = status ?? existing.workflow_status ?? existing.status;
  const legacyStatus = nextStatus === 'resolved' ? 'resolved' : 'open';
  const nextPriority = priority ?? existing.priority;
  let nextAssignee = existing.assigned_user_id;
  if (assignedUserId !== undefined) {
    if (assignedUserId !== null && (!Number.isSafeInteger(Number(assignedUserId)) || Number(assignedUserId) <= 0)) throw Object.assign(new Error('Invalid assigned agent.'), { statusCode: 400 });
    nextAssignee = assignedUserId === null ? null : Number(assignedUserId);
    if (nextAssignee !== null && !db.prepare("SELECT 1 FROM users WHERE id=? AND role='support_agent' AND account_status='approved' AND active=1").get(nextAssignee)) {
      throw Object.assign(new Error('Choose an active Support Agent.'), { statusCode: 400 });
    }
  }
  const duePriority = nextPriority || 'medium';
  const defaultHours = Number(slaHours[duePriority]) || ({ urgent: 4, high: 8, medium: 24, low: 48 })[duePriority];
  const dueAt = priority !== undefined ? new Date(new Date(existing.created_at).getTime() + defaultHours * 3600000).toISOString() : existing.sla_due_at;
  db.transaction(() => {
    db.prepare(`UPDATE tickets SET workflow_status=?,status=?,priority=?,assigned_user_id=?,sla_due_at=?,updated_at=? WHERE ticket_id=?`)
      .run(nextStatus, legacyStatus, nextPriority, nextAssignee, dueAt, stamp, ticketId);
    if (status !== undefined && status !== (existing.workflow_status || existing.status)) appendActivity(db, ticketId, actorId, 'status_changed', { from: existing.workflow_status || existing.status, to: status }, stamp);
    if (priority !== undefined && priority !== existing.priority) appendActivity(db, ticketId, actorId, 'priority_changed', { from: existing.priority, to: priority }, stamp);
    if (assignedUserId !== undefined && nextAssignee !== existing.assigned_user_id) appendActivity(db, ticketId, actorId, 'assignment_changed', { fromUserId: existing.assigned_user_id, toUserId: nextAssignee }, stamp);
  })();
  const updated = db.prepare('SELECT t.*, u.full_name AS assigned_agent_name FROM tickets t LEFT JOIN users u ON u.id=t.assigned_user_id WHERE ticket_id=?').get(ticketId);
  return enrichTicket(db, updated, getOpenTicketCountsMap(db), { referenceDate, slaHours });
}

export function addInternalNote(db, ticketId, { noteText, actorId = null, referenceDate = new Date() } = {}) {
  if (!db.prepare('SELECT 1 FROM tickets WHERE ticket_id=?').get(ticketId)) throw Object.assign(new Error(`Ticket ${ticketId} not found.`), { statusCode: 404 });
  const text = typeof noteText === 'string' ? noteText.trim() : '';
  if (!text || text.length > 5000) throw Object.assign(new Error('Internal note must contain 1 to 5,000 characters.'), { statusCode: 400 });
  const stamp = referenceDate.toISOString();
  db.transaction(() => {
    db.prepare('INSERT INTO ticket_internal_notes(ticket_id,author_user_id,note_text,created_at) VALUES(?,?,?,?)').run(ticketId, actorId || null, text, stamp);
    db.prepare('UPDATE tickets SET updated_at=? WHERE ticket_id=?').run(stamp, ticketId);
    appendActivity(db, ticketId, actorId, 'internal_note_added', {}, stamp);
  })();
  return db.prepare('SELECT n.id,n.ticket_id,n.note_text,n.created_at,u.full_name AS author_name FROM ticket_internal_notes n LEFT JOIN users u ON u.id=n.author_user_id WHERE n.ticket_id=? ORDER BY n.id DESC LIMIT 1').get(ticketId);
}

export function getTicketActivity(db, ticketId) {
  if (!db.prepare('SELECT 1 FROM tickets WHERE ticket_id=?').get(ticketId)) throw Object.assign(new Error(`Ticket ${ticketId} not found.`), { statusCode: 404 });
  const events = [
    ...db.prepare(`SELECT a.id,a.event_type,a.details_json,a.created_at,u.full_name actor_name FROM ticket_activity a LEFT JOIN users u ON u.id=a.actor_user_id WHERE a.ticket_id=? AND a.event_type!='reply_saved'`).all(ticketId)
      .map((e) => ({ id: `a${e.id}`, type: e.event_type, created_at: e.created_at, actor_name: e.actor_name, details: JSON.parse(e.details_json || '{}') })),
    ...db.prepare(`SELECT r.id,r.reply_text,r.created_at,r.ai_assisted,u.full_name actor_name FROM ticket_replies r LEFT JOIN users u ON u.id=r.actor_user_id WHERE r.ticket_id=?`).all(ticketId)
      .map((e) => ({ id: `r${e.id}`, type: 'reply_saved', created_at: e.created_at, actor_name: e.actor_name, message: e.reply_text, ai_assisted: Boolean(e.ai_assisted) })),
    ...db.prepare(`SELECT n.id,n.note_text,n.created_at,u.full_name actor_name FROM ticket_internal_notes n LEFT JOIN users u ON u.id=n.author_user_id WHERE n.ticket_id=?`).all(ticketId)
      .map((e) => ({ id: `n${e.id}`, type: 'internal_note_added', created_at: e.created_at, actor_name: e.actor_name, message: e.note_text, internal: true })),
  ];
  return events.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)) || String(b.id).localeCompare(String(a.id)));
}

export function listTicketReplies(db, ticketId) {
  const exists = db.prepare('SELECT 1 FROM tickets WHERE ticket_id=?').get(ticketId);
  if (!exists) throw Object.assign(new Error(`Ticket ${ticketId} not found.`), { statusCode:404 });
  return db.prepare('SELECT r.id,r.ticket_id,r.reply_text,r.created_at,r.status_after,r.ai_assisted,u.full_name AS actor_name FROM ticket_replies r LEFT JOIN users u ON u.id=r.actor_user_id WHERE r.ticket_id=? ORDER BY r.created_at DESC,r.id DESC').all(ticketId)
    .map((reply) => ({ ...reply, ai_assisted: Boolean(reply.ai_assisted) }));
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
