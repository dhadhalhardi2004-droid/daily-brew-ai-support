import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { enrichOrder, normalizePhoneQuery } from './orderService.js';
import { searchKnowledgeArticles } from './knowledgeBaseService.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../../..');
const day = 24 * 60 * 60 * 1000;

export function getOverview(db, { referenceDate = new Date() } = {}) {
  const orders = db.prepare(`SELECT COUNT(*) total_orders, COALESCE(SUM(total),0) revenue,
    COALESCE(SUM(status='delivered'),0) delivered, COALESCE(SUM(status='shipped'),0) in_transit FROM orders`).get();
  const openTickets = db.prepare("SELECT COUNT(*) n FROM tickets WHERE status='open'").get().n;
  const delayed = db.prepare("SELECT COUNT(*) n FROM orders WHERE status='shipped' AND created_at < ?")
    .get(new Date(referenceDate.getTime() - 7 * day).toISOString().slice(0,19)).n;
  const status = db.prepare('SELECT status, COUNT(*) count FROM orders GROUP BY status ORDER BY status').all();
  const revenue = db.prepare(`SELECT substr(created_at,1,7) month, SUM(total) amount FROM orders
    GROUP BY substr(created_at,1,7) ORDER BY month DESC LIMIT 6`).all().reverse();
  const recentOrders = db.prepare('SELECT * FROM orders ORDER BY created_at DESC LIMIT 5').all()
    .map((o) => enrichOrder(o, referenceDate));
  const recentTickets = db.prepare(`SELECT t.*, o.order_id latest_order_id,
    o.customer_name FROM tickets t LEFT JOIN orders o ON o.order_id=(
      SELECT o2.order_id FROM orders o2 WHERE o2.customer_phone=t.customer_phone
      ORDER BY o2.created_at DESC LIMIT 1
    ) ORDER BY t.created_at DESC LIMIT 5`).all();
  return { metrics: { ...orders, open_tickets: openTickets, delayed_shipments: delayed,
    average_order_value: orders.total_orders ? Math.round(orders.revenue / orders.total_orders) : 0 },
    orders_by_status: status, revenue_by_month: revenue, recent_orders: recentOrders, recent_tickets: recentTickets };
}

export function listOrders(db, { status = 'all', delayed = false, page = 1, limit = 25, referenceDate = new Date() } = {}) {
  if (typeof status !== 'string' || !['all','packed','shipped','delivered','returned'].includes(status)) throw Object.assign(new Error('Invalid order status filter.'), { statusCode: 400 });
  const p = Math.max(1, Number.isInteger(+page) ? +page : 1);
  const size = Math.min(100, Math.max(1, Number.isInteger(+limit) ? +limit : 25));
  const clauses = [];
  const params = [];
  if (status !== 'all') { clauses.push('status = ?'); params.push(status); }
  if (delayed) { clauses.push("status = 'shipped' AND created_at < ?"); params.push(new Date(referenceDate.getTime() - 7 * day).toISOString().slice(0,19)); }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const total = db.prepare(`SELECT COUNT(*) n FROM orders ${where}`).get(...params).n;
  const rows = db.prepare(`SELECT * FROM orders ${where} ORDER BY created_at DESC LIMIT ? OFFSET ?`).all(...params, size, (p - 1) * size);
  return { orders: rows.map((o) => enrichOrder(o, referenceDate)), page: p, limit: size, total, pages: Math.ceil(total / size) };
}

export function listCustomers(db, { q = '', page = 1, limit = 25, referenceDate = new Date() } = {}) {
  const query = String(q).trim().slice(0, 100);
  const size = Math.min(100, Math.max(1, +limit || 25));
  const p = Math.max(1, +page || 1);
  const needle = `%${query}%`;
  const where = query ? 'WHERE c.customer_phone LIKE ? OR c.customer_name LIKE ? OR COALESCE((SELECT tx.customer_email FROM tickets tx WHERE tx.customer_phone=c.customer_phone AND tx.customer_email IS NOT NULL ORDER BY tx.created_at DESC LIMIT 1), \'\') LIKE ? OR EXISTS (SELECT 1 FROM orders ox WHERE ox.customer_phone=c.customer_phone AND ox.order_id LIKE ?)' : '';
  const params = query ? [needle, needle, needle, needle] : [];
  const rows = db.prepare(`SELECT c.customer_phone phone, c.customer_name name,
    (SELECT tx.customer_email FROM tickets tx WHERE tx.customer_phone=c.customer_phone AND tx.customer_email IS NOT NULL ORDER BY tx.created_at DESC LIMIT 1) email,
    (SELECT COUNT(*) FROM orders ox WHERE ox.customer_phone=c.customer_phone) total_orders,
    COALESCE((SELECT SUM(ox.total) FROM orders ox WHERE ox.customer_phone=c.customer_phone),0) total_spend,
    (SELECT MAX(ox.created_at) FROM orders ox WHERE ox.customer_phone=c.customer_phone) latest_order_at,
    (SELECT COUNT(*) FROM tickets t WHERE t.customer_phone=c.customer_phone AND t.status='open') open_tickets,
    (SELECT o2.order_id FROM orders o2 WHERE o2.customer_phone=c.customer_phone ORDER BY o2.created_at DESC LIMIT 1) latest_order_id,
    (SELECT o2.status FROM orders o2 WHERE o2.customer_phone=c.customer_phone ORDER BY o2.created_at DESC LIMIT 1) latest_order_status,
    EXISTS(SELECT 1 FROM orders od WHERE od.customer_phone=c.customer_phone AND od.status='shipped' AND od.created_at < ?) delayed_order
    FROM (SELECT customer_phone, COALESCE((SELECT o.customer_name FROM orders o WHERE o.customer_phone=ids.customer_phone ORDER BY o.created_at DESC LIMIT 1), 'Name unavailable') customer_name
      FROM (SELECT customer_phone FROM orders UNION SELECT customer_phone FROM tickets) ids) c
    ${where} ORDER BY latest_order_at DESC LIMIT ? OFFSET ?`).all(new Date(referenceDate.getTime()-7*day).toISOString().slice(0,19), ...params, size, (p-1)*size);
  const total = db.prepare(`SELECT COUNT(*) n FROM (SELECT customer_phone, MAX(customer_name) customer_name FROM orders GROUP BY customer_phone) c ${where}`).get(...params).n;
  return { customers: rows.map((x) => ({...x, total_spend: Number(x.total_spend), repeat_customer: x.total_orders > 1, delayed_order: Boolean(x.delayed_order), unresolved_complaint: x.open_tickets > 0 })), page:p, limit:size, total, pages:Math.ceil(total/size) };
}

export function getCustomer(db, phoneInput) {
  const phone = normalizePhoneQuery(phoneInput);
  if (!/^\d{7,15}$/.test(phone)) throw Object.assign(new Error('A valid customer phone is required.'), { statusCode:400 });
  const orders = db.prepare('SELECT * FROM orders WHERE customer_phone=? ORDER BY created_at DESC').all(phone);
  const hasTickets = Boolean(db.prepare('SELECT 1 FROM tickets WHERE customer_phone=? LIMIT 1').get(phone));
  if (!orders.length && !hasTickets) return null;
  const tickets = db.prepare(`SELECT ticket_id, customer_phone, customer_email, created_at, updated_at, channel, message, status,
    workflow_status, priority, assigned_user_id, sla_due_at, sent_reply, replied_at FROM tickets WHERE customer_phone=? ORDER BY created_at DESC`).all(phone);
  const orderTotal = orders.reduce((n,o)=>n + Number(o.total),0);
  const timeline = [
    ...orders.map((o) => ({ type: 'order_placed', occurred_at: o.created_at, label: `Order ${o.order_id} placed`, order_id: o.order_id, status: o.status })),
    ...tickets.map((t) => ({ type: 'ticket_created', occurred_at: t.created_at, label: `Ticket ${t.ticket_id} created`, ticket_id: t.ticket_id, status: t.workflow_status || t.status, message: t.message })),
    ...db.prepare(`SELECT r.ticket_id, r.reply_text, r.created_at, r.ai_assisted, u.full_name actor_name FROM ticket_replies r JOIN tickets t ON t.ticket_id=r.ticket_id LEFT JOIN users u ON u.id=r.actor_user_id WHERE t.customer_phone=?`).all(phone)
      .map((r) => ({ type: 'reply', occurred_at: r.created_at, label: `Reply added to ${r.ticket_id}`, ticket_id: r.ticket_id, message: r.reply_text, actor_name: r.actor_name, ai_assisted: Boolean(r.ai_assisted) })),
    ...db.prepare(`SELECT n.ticket_id, n.note_text, n.created_at FROM ticket_internal_notes n JOIN tickets t ON t.ticket_id=n.ticket_id WHERE t.customer_phone=?`).all(phone)
      .map((n) => ({ type: 'internal_note', occurred_at: n.created_at, label: `Internal note added to ${n.ticket_id}`, ticket_id: n.ticket_id, message: n.note_text })),
    ...db.prepare(`SELECT a.ticket_id, a.event_type, a.details_json, a.created_at FROM ticket_activity a JOIN tickets t ON t.ticket_id=a.ticket_id WHERE t.customer_phone=? AND a.event_type!='reply_saved'`).all(phone)
      .map((a) => ({ type: a.event_type, occurred_at: a.created_at, label: `Ticket ${a.event_type.replaceAll('_', ' ')}`, ticket_id: a.ticket_id, details: JSON.parse(a.details_json || '{}') })),
  ].sort((a, b) => String(b.occurred_at).localeCompare(String(a.occurred_at)));
  const issueTerms = { delivery: /deliver|shipment|courier|tracking|awb/i, product: /coffee|brew|taste|grind|product/i, billing: /payment|charged|refund|bill/i, quality: /damaged|leak|broken|quality/i };
  const issueCounts = Object.entries(issueTerms).map(([topic, matcher]) => ({ topic, count: tickets.filter((ticket) => matcher.test(ticket.message)).length }))
    .filter((item) => item.count > 0).sort((a, b) => b.count - a.count);
  const email = tickets.find((ticket) => ticket.customer_email)?.customer_email || null;
  const openTickets = tickets.filter((ticket) => (ticket.workflow_status || ticket.status) !== 'resolved').length;
  return { profile:{name:orders[0]?.customer_name || 'Name unavailable', email, phone, total_orders:orders.length, total_spend:orderTotal, latest_order:orders[0] || null, repeat_customer:orders.length>1, open_tickets:openTickets, resolved_tickets:tickets.length-openTickets, total_tickets:tickets.length}, orders, tickets, timeline, recent_complaints:tickets.slice(0,5).map((t)=>({ticket_id:t.ticket_id, created_at:t.created_at, message:t.message, status:t.workflow_status||t.status})), recurring_issues:issueCounts };
}

export function getAnalytics(db, { referenceDate = new Date() } = {}) {
  const overview = getOverview(db,{referenceDate});
  const total = db.prepare('SELECT COUNT(*) n FROM orders').get().n;
  const ticketCounts = db.prepare('SELECT status, COUNT(*) count FROM tickets GROUP BY status').all();
  const ticketVolume = db.prepare(`SELECT substr(created_at,1,7) month, COUNT(*) count FROM tickets
    GROUP BY substr(created_at,1,7) ORDER BY month DESC LIMIT 6`).all().reverse();
  const ticketCategories = db.prepare(`SELECT CASE
    WHEN lower(message) LIKE '%ship%' OR lower(message) LIKE '%order%' OR lower(message) LIKE '%deliver%' THEN 'Order & delivery'
    WHEN lower(message) LIKE '%refund%' OR lower(message) LIKE '%return%' OR lower(message) LIKE '%leak%' OR lower(message) LIKE '%damage%' THEN 'Issue & complaint'
    WHEN lower(message) LIKE '%coffee%' OR lower(message) LIKE '%brew%' OR lower(message) LIKE '%caffeine%' THEN 'Product & brewing'
    ELSE 'General' END category, COUNT(*) count FROM tickets GROUP BY category ORDER BY count DESC`).all();
  const repeatCustomers = db.prepare("SELECT COUNT(*) n FROM (SELECT customer_phone FROM orders GROUP BY customer_phone HAVING COUNT(*)>1)").get().n;
  const feedback = db.prepare('SELECT COUNT(*) total, SUM(helpful=1) helpful FROM ai_feedback').get();
  const results = {};
  for (const version of ['baseline','optimized']) {
    const file = path.join(ROOT,'part-b','results',`results_${version}.json`);
    let rows = [];
    try { rows = JSON.parse(fs.readFileSync(file,'utf8')); } catch {}
    const success = rows.filter(r => !r.failed && r.answer);
    const avg = key => success.length ? success.reduce((s,r)=>s+(Number(r[key])||0),0)/success.length : null;
    results[version] = { total_questions:15, recorded:rows.length, successes:success.length, failures:rows.filter(r=>r.failed||r.error).length,
      completion_pct:Math.round(success.length/15*100), avg_input_tokens:avg('input_tokens'), avg_output_tokens:avg('output_tokens'), avg_latency_s:avg('latency_s'), avg_cost_inr:avg('cost_inr'),
      cost_per_1000_inr:avg('cost_inr') == null ? null : avg('cost_inr')*1000,
      bypass_count:success.filter(r=>r.bypassed).length };
  }
  const deliveryRate=total ? Number((overview.metrics.delivered/total*100).toFixed(1)) : 0;
  return { business:{...overview.metrics, average_order_value:total ? Math.round(overview.metrics.revenue/total) : 0, repeat_customers:repeatCustomers, total_tickets:ticketCounts.reduce((n,t)=>n+t.count,0), delivery_rate_pct:deliveryRate},
    orders_by_status:overview.orders_by_status, revenue_by_month:overview.revenue_by_month, tickets_by_status:ticketCounts, tickets_by_month:ticketVolume, tickets_by_category:ticketCategories,
    ai:{results, feedback_count:feedback.total||0, helpful_feedback_count:feedback.helpful||0} };
}

export function searchKnowledgeBase(_db, options = {}) { return searchKnowledgeArticles(options); }
