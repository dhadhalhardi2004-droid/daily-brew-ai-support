import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { enrichOrder, normalizePhoneQuery } from '../../services/orderService.js';
import { escapeRegex, toIso } from './utils.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(HERE, '../../../..');
const DAY_MS = 24 * 60 * 60 * 1000;

export function createMongoAnalyticsRepository(db, { aiFeedbackRepo, knowledgeBaseRepo }) {
  const ordersCol = db.collection('orders');
  const ticketsCol = db.collection('tickets');
  const repliesCol = db.collection('ticket_replies');
  const notesCol = db.collection('ticket_internal_notes');
  const activityCol = db.collection('ticket_activity');
  const usersCol = db.collection('users');

  async function getHealthCounts() {
    const [orders, tickets, openTickets] = await Promise.all([
      ordersCol.countDocuments(),
      ticketsCol.countDocuments(),
      ticketsCol.countDocuments({ status: 'open' }),
    ]);
    return { orders, tickets, openTickets };
  }

  async function getOverview({ referenceDate = new Date() } = {}) {
    const cutoff = new Date(referenceDate.getTime() - 7 * DAY_MS);

    const [orderStatsAgg, openTickets, delayedShipments, byStatusAgg, revenueByMonthAgg, recentOrdersDocs, recentTicketsDocs] =
      await Promise.all([
        ordersCol
          .aggregate([
            {
              $group: {
                _id: null,
                total_orders: { $sum: 1 },
                revenue: { $sum: '$total' },
                delivered: { $sum: { $cond: [{ $eq: ['$status', 'delivered'] }, 1, 0] } },
                in_transit: { $sum: { $cond: [{ $eq: ['$status', 'shipped'] }, 1, 0] } },
              },
            },
          ])
          .toArray(),
        ticketsCol.countDocuments({ status: 'open' }),
        ordersCol.countDocuments({ status: 'shipped', created_at: { $lt: cutoff } }),
        ordersCol.aggregate([{ $group: { _id: '$status', count: { $sum: 1 } } }, { $sort: { _id: 1 } }]).toArray(),
        ordersCol
          .aggregate([
            {
              $group: {
                _id: { $dateToString: { format: '%Y-%m', date: '$created_at', timezone: '+05:30' } },
                amount: { $sum: '$total' },
              },
            },
            { $sort: { _id: -1 } },
            { $limit: 6 },
          ])
          .toArray(),
        ordersCol.find({}).sort({ created_at: -1 }).limit(5).toArray(),
        ticketsCol.find({}).sort({ created_at: -1 }).limit(5).toArray(),
      ]);

    const orderStats = orderStatsAgg[0] || { total_orders: 0, revenue: 0, delivered: 0, in_transit: 0 };
    const ticketPhones = [...new Set(recentTicketsDocs.map((t) => t.customer_phone))];
    const latestOrdersAgg = ticketPhones.length
      ? await ordersCol
          .aggregate([
            { $match: { customer_phone: { $in: ticketPhones } } },
            { $sort: { created_at: -1 } },
            { $group: { _id: '$customer_phone', order_id: { $first: '$order_id' }, customer_name: { $first: '$customer_name' } } },
          ])
          .toArray()
      : [];
    const latestByPhone = new Map(latestOrdersAgg.map((r) => [r._id, r]));

    return {
      metrics: {
        total_orders: orderStats.total_orders,
        revenue: orderStats.revenue,
        delivered: orderStats.delivered,
        in_transit: orderStats.in_transit,
        open_tickets: openTickets,
        delayed_shipments: delayedShipments,
        average_order_value: orderStats.total_orders ? Math.round(orderStats.revenue / orderStats.total_orders) : 0,
      },
      orders_by_status: byStatusAgg.map((r) => ({ status: r._id, count: r.count })),
      revenue_by_month: revenueByMonthAgg.reverse().map((r) => ({ month: r._id, amount: r.amount })),
      recent_orders: recentOrdersDocs.map((o) => enrichOrder({ ...o, _id: undefined, created_at: toIso(o.created_at) }, referenceDate)),
      recent_tickets: recentTicketsDocs.map((t) => {
        const latest = latestByPhone.get(t.customer_phone);
        return {
          ...t,
          _id: undefined,
          created_at: toIso(t.created_at),
          updated_at: toIso(t.updated_at),
          replied_at: toIso(t.replied_at),
          sla_due_at: toIso(t.sla_due_at),
          latest_order_id: latest?.order_id || null,
          customer_name: latest?.customer_name || null,
        };
      }),
    };
  }

  async function listCustomers({ q = '', page = 1, limit = 25, referenceDate = new Date() } = {}) {
    const query = String(q).trim().slice(0, 100);
    const size = Math.min(100, Math.max(1, +limit || 25));
    const p = Math.max(1, +page || 1);
    const cutoff = new Date(referenceDate.getTime() - 7 * DAY_MS);

    const [ordersAll, ticketsAll] = await Promise.all([
      ordersCol.find({}).sort({ created_at: -1 }).toArray(),
      ticketsCol.find({}).sort({ created_at: -1 }).toArray(),
    ]);

    const byPhone = new Map();
    for (const o of ordersAll) {
      if (!byPhone.has(o.customer_phone)) {
        byPhone.set(o.customer_phone, {
          phone: o.customer_phone,
          name: o.customer_name,
          email: null,
          total_orders: 0,
          total_spend: 0,
          latest_order_at: toIso(o.created_at),
          open_tickets: 0,
          latest_order_id: o.order_id,
          latest_order_status: o.status,
          delayed_order: false,
          orderIds: [],
        });
      }
      const entry = byPhone.get(o.customer_phone);
      entry.total_orders++;
      entry.total_spend += Number(o.total);
      entry.orderIds.push(o.order_id);
      if (o.status === 'shipped' && o.created_at < cutoff) {
        entry.delayed_order = true;
      }
    }

    for (const t of ticketsAll) {
      if (!byPhone.has(t.customer_phone)) {
        byPhone.set(t.customer_phone, {
          phone: t.customer_phone,
          name: 'Name unavailable',
          email: t.customer_email || null,
          total_orders: 0,
          total_spend: 0,
          latest_order_at: null,
          open_tickets: 0,
          latest_order_id: null,
          latest_order_status: null,
          delayed_order: false,
          orderIds: [],
        });
      }
      const entry = byPhone.get(t.customer_phone);
      if (!entry.email && t.customer_email) entry.email = t.customer_email;
      if (t.status === 'open') entry.open_tickets++;
    }

    const rx = query ? new RegExp(escapeRegex(query), 'i') : null;
    const filtered = [...byPhone.values()]
      .filter((c) => {
        if (!rx) return true;
        return (
          rx.test(c.phone) ||
          rx.test(c.name) ||
          (c.email && rx.test(c.email)) ||
          c.orderIds.some((id) => rx.test(id))
        );
      })
      .sort((a, b) => String(b.latest_order_at || '').localeCompare(String(a.latest_order_at || '')));

    const total = filtered.length;
    const customers = filtered.slice((p - 1) * size, p * size).map(({ orderIds, ...c }) => ({
      ...c,
      repeat_customer: c.total_orders > 1,
      unresolved_complaint: c.open_tickets > 0,
    }));

    return { customers, page: p, limit: size, total, pages: Math.ceil(total / size) };
  }

  async function getCustomerProfile(phoneInput) {
    const phone = normalizePhoneQuery(phoneInput);
    if (!/^\d{7,15}$/.test(phone)) {
      throw Object.assign(new Error('A valid customer phone is required.'), { statusCode: 400 });
    }

    const [ordersDocs, ticketsDocs] = await Promise.all([
      ordersCol.find({ customer_phone: phone }).sort({ created_at: -1 }).toArray(),
      ticketsCol.find({ customer_phone: phone }).sort({ created_at: -1 }).toArray(),
    ]);

    if (!ordersDocs.length && !ticketsDocs.length) return null;

    const ticketIds = ticketsDocs.map((t) => t.ticket_id);
    const [repliesDocs, notesDocs, activityDocs] = ticketIds.length
      ? await Promise.all([
          repliesCol.find({ ticket_id: { $in: ticketIds } }).toArray(),
          notesCol.find({ ticket_id: { $in: ticketIds } }).toArray(),
          activityCol.find({ ticket_id: { $in: ticketIds }, event_type: { $ne: 'reply_saved' } }).toArray(),
        ])
      : [[], [], []];

    const actorIds = new Set(repliesDocs.map((r) => r.actor_user_id).filter(Boolean));
    const actors = actorIds.size
      ? await usersCol.find({ id: { $in: [...actorIds] } }, { projection: { id: 1, full_name: 1 } }).toArray()
      : [];
    const nameById = new Map(actors.map((u) => [u.id, u.full_name]));

    const orders = ordersDocs.map((o) => ({ ...o, _id: undefined, created_at: toIso(o.created_at) }));
    const tickets = ticketsDocs.map((t) => ({
      ...t,
      _id: undefined,
      created_at: toIso(t.created_at),
      updated_at: toIso(t.updated_at),
      replied_at: toIso(t.replied_at),
      sla_due_at: toIso(t.sla_due_at),
    }));

    const timeline = [
      ...orders.map((o) => ({
        type: 'order_placed',
        occurred_at: o.created_at,
        label: `Order ${o.order_id} placed`,
        order_id: o.order_id,
        status: o.status,
      })),
      ...tickets.map((t) => ({
        type: 'ticket_created',
        occurred_at: t.created_at,
        label: `Ticket ${t.ticket_id} created`,
        ticket_id: t.ticket_id,
        status: t.workflow_status || t.status,
        message: t.message,
      })),
      ...repliesDocs.map((r) => ({
        type: 'reply',
        occurred_at: toIso(r.created_at),
        label: `Reply added to ${r.ticket_id}`,
        ticket_id: r.ticket_id,
        message: r.reply_text,
        actor_name: r.actor_user_id ? (nameById.get(r.actor_user_id) || null) : null,
        ai_assisted: Boolean(r.ai_assisted),
      })),
      ...notesDocs.map((n) => ({
        type: 'internal_note',
        occurred_at: toIso(n.created_at),
        label: `Internal note added to ${n.ticket_id}`,
        ticket_id: n.ticket_id,
        message: n.note_text,
      })),
      ...activityDocs.map((a) => ({
        type: a.event_type,
        occurred_at: toIso(a.created_at),
        label: `Ticket ${a.event_type.replaceAll('_', ' ')}`,
        ticket_id: a.ticket_id,
        details: a.details || {},
      })),
    ].sort((a, b) => String(b.occurred_at).localeCompare(String(a.occurred_at)));

    const orderTotal = orders.reduce((n, o) => n + Number(o.total), 0);
    const email = tickets.find((t) => t.customer_email)?.customer_email || null;
    const openTickets = tickets.filter((t) => (t.workflow_status || t.status) !== 'resolved').length;

    return {
      profile: {
        name: orders[0]?.customer_name || 'Name unavailable',
        email,
        phone,
        total_orders: orders.length,
        total_spend: orderTotal,
        latest_order: orders[0] || null,
        repeat_customer: orders.length > 1,
        open_tickets: openTickets,
        resolved_tickets: tickets.length - openTickets,
        total_tickets: tickets.length,
      },
      orders,
      tickets,
      timeline,
      recent_complaints: tickets.slice(0, 5).map((t) => ({
        ticket_id: t.ticket_id,
        created_at: t.created_at,
        message: t.message,
        status: t.workflow_status || t.status,
      })),
      recurring_issues: [],
    };
  }

  async function getAnalytics({ referenceDate = new Date() } = {}) {
    const [overview, ticketCountsAgg, ticketVolumeAgg, allTicketMessages, feedback, activeKb] = await Promise.all([
      getOverview({ referenceDate }),
      ticketsCol.aggregate([{ $group: { _id: '$status', count: { $sum: 1 } } }]).toArray(),
      ticketsCol
        .aggregate([
          { $group: { _id: { $dateToString: { format: '%Y-%m', date: '$created_at', timezone: '+05:30' } }, count: { $sum: 1 } } },
          { $sort: { _id: -1 } },
          { $limit: 6 },
        ])
        .toArray(),
      ticketsCol.find({}, { projection: { message: 1 } }).toArray(),
      aiFeedbackRepo.getSummary(),
      knowledgeBaseRepo.listActive(),
    ]);

    const repeatCustomerAgg = await ordersCol
      .aggregate([
        { $group: { _id: '$customer_phone', count: { $sum: 1 } } },
        { $match: { count: { $gt: 1 } } },
        { $count: 'n' },
      ])
      .toArray();

    const categoryCounts = new Map();
    for (const t of allTicketMessages) {
      const m = String(t.message || '').toLowerCase();
      let category = 'General';
      if (m.includes('ship') || m.includes('order') || m.includes('deliver')) category = 'Order & delivery';
      else if (m.includes('refund') || m.includes('return') || m.includes('leak') || m.includes('damage')) category = 'Issue & complaint';
      else if (m.includes('coffee') || m.includes('brew') || m.includes('caffeine')) category = 'Product & brewing';
      categoryCounts.set(category, (categoryCounts.get(category) || 0) + 1);
    }
    const ticketsByCategory = [...categoryCounts.entries()]
      .map(([category, count]) => ({ category, count }))
      .sort((a, b) => b.count - a.count);

    const results = {};
    for (const version of ['baseline', 'optimized']) {
      const file = path.join(ROOT_DIR, 'part-b', 'results', `results_${version}.json`);
      let rows = [];
      try {
        rows = JSON.parse(fs.readFileSync(file, 'utf8'));
      } catch {
        rows = [];
      }
      const success = rows.filter((r) => !r.failed && r.answer);
      const avg = (key) =>
        success.length ? success.reduce((s, r) => s + (Number(r[key]) || 0), 0) / success.length : null;
      results[version] = {
        total_questions: 15,
        recorded: rows.length,
        successes: success.length,
        failures: rows.filter((r) => r.failed || r.error).length,
        completion_pct: Math.round((success.length / 15) * 100),
        avg_input_tokens: avg('input_tokens'),
        avg_output_tokens: avg('output_tokens'),
        avg_latency_s: avg('latency_s'),
        avg_cost_inr: avg('cost_inr'),
        cost_per_1000_inr: avg('cost_inr') == null ? null : avg('cost_inr') * 1000,
        bypass_count: success.filter((r) => r.bypassed).length,
      };
    }

    const total = overview.metrics.total_orders;
    const totalTickets = ticketCountsAgg.reduce((n, t) => n + t.count, 0);
    const deliveryRate = total ? Number(((overview.metrics.delivered / total) * 100).toFixed(1)) : 0;

    return {
      business: {
        ...overview.metrics,
        average_order_value: total ? Math.round(overview.metrics.revenue / total) : 0,
        repeat_customers: repeatCustomerAgg[0]?.n || 0,
        total_tickets: totalTickets,
        delivery_rate_pct: deliveryRate,
      },
      orders_by_status: overview.orders_by_status,
      revenue_by_month: overview.revenue_by_month,
      tickets_by_status: ticketCountsAgg.map((r) => ({ status: r._id, count: r.count })),
      tickets_by_month: ticketVolumeAgg.reverse().map((r) => ({ month: r._id, count: r.count })),
      tickets_by_category: ticketsByCategory,
      ai: {
        results,
        feedback_count: feedback.total || 0,
        helpful_feedback_count: feedback.helpful || 0,
      },
      knowledge_articles_count: activeKb.length,
    };
  }

  return { getHealthCounts, getOverview, listCustomers, getCustomerProfile, getAnalytics };
}
