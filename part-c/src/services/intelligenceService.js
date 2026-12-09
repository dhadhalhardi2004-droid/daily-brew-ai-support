import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { enrichOrder, normalizePhoneQuery } from './orderService.js';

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
  const where = query ? 'WHERE c.customer_phone LIKE ? OR c.customer_name LIKE ? OR EXISTS (SELECT 1 FROM orders ox WHERE ox.customer_phone=c.customer_phone AND ox.order_id LIKE ?)' : '';
  const params = query ? [needle, needle, needle] : [];
  const rows = db.prepare(`SELECT c.customer_phone phone, c.customer_name name,
    (SELECT COUNT(*) FROM orders ox WHERE ox.customer_phone=c.customer_phone) total_orders,
    COALESCE((SELECT SUM(ox.total) FROM orders ox WHERE ox.customer_phone=c.customer_phone),0) total_spend,
    (SELECT MAX(ox.created_at) FROM orders ox WHERE ox.customer_phone=c.customer_phone) latest_order_at,
    (SELECT COUNT(*) FROM tickets t WHERE t.customer_phone=c.customer_phone AND t.status='open') open_tickets,
    (SELECT o2.order_id FROM orders o2 WHERE o2.customer_phone=c.customer_phone ORDER BY o2.created_at DESC LIMIT 1) latest_order_id,
    (SELECT o2.status FROM orders o2 WHERE o2.customer_phone=c.customer_phone ORDER BY o2.created_at DESC LIMIT 1) latest_order_status,
    EXISTS(SELECT 1 FROM orders od WHERE od.customer_phone=c.customer_phone AND od.status='shipped' AND od.created_at < ?) delayed_order
    FROM (SELECT customer_phone, MAX(customer_name) customer_name FROM orders GROUP BY customer_phone) c
    ${where} ORDER BY latest_order_at DESC LIMIT ? OFFSET ?`).all(new Date(referenceDate.getTime()-7*day).toISOString().slice(0,19), ...params, size, (p-1)*size);
  const total = db.prepare(`SELECT COUNT(*) n FROM (SELECT customer_phone, MAX(customer_name) customer_name FROM orders GROUP BY customer_phone) c ${where}`).get(...params).n;
  return { customers: rows.map((x) => ({...x, total_spend: Number(x.total_spend), repeat_customer: x.total_orders > 1, delayed_order: Boolean(x.delayed_order), unresolved_complaint: x.open_tickets > 0 })), page:p, limit:size, total, pages:Math.ceil(total/size) };
}

export function getCustomer(db, phoneInput) {
  const phone = normalizePhoneQuery(phoneInput);
  if (!/^\d{7,15}$/.test(phone)) throw Object.assign(new Error('A valid customer phone is required.'), { statusCode:400 });
  const orders = db.prepare('SELECT * FROM orders WHERE customer_phone=? ORDER BY created_at DESC').all(phone);
  if (!orders.length) return null;
  const tickets = db.prepare('SELECT ticket_id, customer_phone, created_at, channel, message, status, sent_reply, replied_at FROM tickets WHERE customer_phone=? ORDER BY created_at DESC').all(phone);
  const orderTotal = orders.reduce((n,o)=>n + Number(o.total),0);
  return { profile:{name:orders[0].customer_name, phone, total_orders:orders.length, total_spend:orderTotal, repeat_customer:orders.length>1, open_tickets:tickets.filter(t=>t.status==='open').length}, orders, tickets };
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

export function searchKnowledgeBase(db, { q = '', category = '' } = {}) {
  const dir = path.join(ROOT,'kb');
  const entries = fs.readdirSync(dir).filter(f=>f.endsWith('.json')).sort().map(f=>JSON.parse(fs.readFileSync(path.join(dir,f),'utf8')));
  const query = String(q).toLowerCase().trim(); const cat = String(category).toLowerCase().trim();
  return entries.filter(e=>(!cat || e.topic.toLowerCase()===cat) && (!query || `${e.id} ${e.topic} ${e.keywords?.join(' ')} ${e.text}`.toLowerCase().includes(query)))
    .map(({id,topic,keywords=[],text})=>({id,topic,keywords,text,title:text.split(/[.!?]/)[0].slice(0,96),used_by_brew_buddy:true}));
}
