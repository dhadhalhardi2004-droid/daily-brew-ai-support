import { enrichOrder, normalizePhoneQuery } from '../../services/orderService.js';
import { escapeRegex, toDate, toIso } from './utils.js';

function serializeOrderDoc(doc, referenceDate, staleDays) {
  if (!doc) return null;
  const { _id, ...rest } = doc;
  const normalized = {
    ...rest,
    created_at: toIso(doc.created_at),
  };
  return enrichOrder(normalized, referenceDate, staleDays);
}

export function createMongoOrdersRepository(db) {
  const col = db.collection('orders');

  async function findByPhoneNewestFirst(phone, { referenceDate = new Date(), staleDays = 7 } = {}) {
    const docs = await col.find({ customer_phone: phone }).sort({ created_at: -1 }).toArray();
    return docs.map((d) => serializeOrderDoc(d, referenceDate, staleDays));
  }

  async function searchByIdentifier(rawQuery, { referenceDate = new Date(), staleDays = 7 } = {}) {
    const q = String(rawQuery || '').trim();
    if (!q) {
      throw Object.assign(new Error('Search query "q" is required.'), { statusCode: 400 });
    }
    if (q.length > 64) {
      throw Object.assign(new Error('Search query is too long.'), { statusCode: 400 });
    }

    let matchedBy = null;
    let matchedOrderId = null;
    let customerPhone = null;

    // 1. Exact case-insensitive order_id match
    const byOrderId = await col.findOne(
      { order_id: { $regex: `^${escapeRegex(q)}$`, $options: 'i' } },
      { projection: { order_id: 1, customer_phone: 1 } }
    );
    if (byOrderId) {
      matchedBy = 'order_id';
      matchedOrderId = byOrderId.order_id;
      customerPhone = byOrderId.customer_phone;
    }

    // 2. Exact case-insensitive AWB match
    if (!customerPhone) {
      const byAwb = await col.findOne(
        { awb: { $regex: `^${escapeRegex(q)}$`, $options: 'i' } },
        { projection: { order_id: 1, customer_phone: 1 } }
      );
      if (byAwb) {
        matchedBy = 'awb';
        matchedOrderId = byAwb.order_id;
        customerPhone = byAwb.customer_phone;
      }
    }

    // 3. Normalized phone match
    if (!customerPhone) {
      const normalizedPhone = normalizePhoneQuery(q);
      if (/^\d{7,15}$/.test(normalizedPhone)) {
        const byPhone = await col.findOne(
          { customer_phone: normalizedPhone },
          { projection: { customer_phone: 1 } }
        );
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

    const orders = await findByPhoneNewestFirst(customerPhone, { referenceDate, staleDays });
    const openTicketCount = await db
      .collection('tickets')
      .countDocuments({ customer_phone: customerPhone, status: 'open' });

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

  async function list({ status = 'all', delayed = false, page = 1, limit = 25, referenceDate = new Date(), staleDays = 7 } = {}) {
    if (typeof status !== 'string' || !['all', 'packed', 'shipped', 'delivered', 'returned'].includes(status)) {
      throw Object.assign(new Error('Invalid order status filter.'), { statusCode: 400 });
    }
    const p = Math.max(1, Number.isInteger(+page) ? +page : 1);
    const size = Math.min(100, Math.max(1, Number.isInteger(+limit) ? +limit : 25));

    const filter = {};
    if (status !== 'all') filter.status = status;
    if (delayed) {
      filter.status = 'shipped';
      filter.created_at = { $lt: new Date(referenceDate.getTime() - staleDays * 86400_000) };
    }

    const [total, docs] = await Promise.all([
      col.countDocuments(filter),
      col.find(filter).sort({ created_at: -1 }).skip((p - 1) * size).limit(size).toArray(),
    ]);

    return {
      orders: docs.map((d) => serializeOrderDoc(d, referenceDate, staleDays)),
      page: p,
      limit: size,
      total,
      pages: Math.ceil(total / size),
    };
  }

  async function findStaleShipments({ referenceDate = new Date(), staleDays = 7 } = {}) {
    const cutoff = new Date(referenceDate.getTime() - staleDays * 86400_000);
    const docs = await col
      .find({ status: 'shipped', created_at: { $lt: cutoff } })
      .sort({ created_at: 1 })
      .toArray();
    return docs.map((d) => serializeOrderDoc(d, referenceDate, staleDays));
  }

  async function insert(orderInput, { session = undefined } = {}) {
    const doc = {
      _id: String(orderInput.order_id).trim(),
      order_id: String(orderInput.order_id).trim(),
      customer_phone: normalizePhoneQuery(orderInput.customer_phone),
      customer_name: String(orderInput.customer_name).trim(),
      created_at: toDate(orderInput.created_at),
      status: String(orderInput.status).trim().toLowerCase(),
      courier: String(orderInput.courier || '').trim(),
      awb: String(orderInput.awb || '').trim(),
      pincode: String(orderInput.pincode).trim(),
      items: String(orderInput.items).trim(),
      total: Number(orderInput.total),
    };
    await col.insertOne(doc, { session });
    return serializeOrderDoc(doc, new Date(), 7);
  }

  async function countAll() {
    return col.countDocuments();
  }

  return {
    searchByIdentifier,
    findByPhoneNewestFirst,
    list,
    findStaleShipments,
    insert,
    countAll,
  };
}
