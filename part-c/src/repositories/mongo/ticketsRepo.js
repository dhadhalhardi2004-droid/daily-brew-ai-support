import { runInTransaction } from '../../mongo/counters.js';
import { enrichOrder } from '../../services/orderService.js';
import { buildSuggestedReply } from '../../services/replyTemplates.js';
import { escapeRegex, toDate, toIso } from './utils.js';

const WORKFLOW_STATUSES = new Set(['open', 'in_progress', 'pending_customer', 'resolved']);
const PRIORITIES = new Set(['low', 'medium', 'high', 'urgent']);
const DEFAULT_SLA_HOURS = { urgent: 4, high: 8, medium: 24, low: 48 };

function serializeTicketDoc(doc) {
  if (!doc) return null;
  const { _id, ...rest } = doc;
  return {
    ...rest,
    created_at: toIso(doc.created_at),
    updated_at: toIso(doc.updated_at),
    replied_at: toIso(doc.replied_at),
    sla_due_at: toIso(doc.sla_due_at),
  };
}

function enrichTicketDoc(ticket, latestOrderRaw, openTicketCount, assignedAgentName, { referenceDate = new Date(), staleDays = 7, slaHours = {} } = {}) {
  const latestOrder = latestOrderRaw
    ? enrichOrder({ ...latestOrderRaw, created_at: toIso(latestOrderRaw.created_at) }, referenceDate, staleDays)
    : null;
  const staleShipment = Boolean(latestOrder?.is_stale_shipment);
  const multipleOpenTickets = openTicketCount > 1;
  const suggestedReply = buildSuggestedReply({
    customerPhone: ticket.customer_phone,
    latestOrder,
    isStaleShipment: staleShipment,
  });

  const urgentLanguage = /\b(safety|injury|fraud|chargeback|legal|urgent|third time|fourth time)\b/i.test(ticket.message);
  const angry = /\b(refund|never got|unacceptable|angry|terrible|worst|complaint|again|not received|charged twice|damaged)\b/i.test(ticket.message);
  const derivedPriority = urgentLanguage
    ? 'urgent'
    : angry || multipleOpenTickets || staleShipment
      ? 'high'
      : latestOrder?.status === 'shipped'
        ? 'medium'
        : 'low';
  const priority = PRIORITIES.has(ticket.priority) ? ticket.priority : derivedPriority;
  const targetHours = Number(slaHours[priority]) || DEFAULT_SLA_HOURS[priority];
  const createdMs = Date.parse(ticket.created_at);
  const slaDueAt = ticket.sla_due_at || new Date(createdMs + targetHours * 3600000).toISOString();
  const remainingSeconds = Math.ceil((Date.parse(slaDueAt) - referenceDate.getTime()) / 1000);
  const wf = ticket.workflow_status || (ticket.status === 'resolved' ? 'resolved' : 'open');

  return {
    ...ticket,
    assigned_agent_name: assignedAgentName ?? ticket.assigned_agent_name ?? null,
    workflow_status: wf,
    priority,
    priority_source: ticket.priority ? 'agent_set' : 'rule_based',
    sla_due_at: slaDueAt,
    sla_overdue: remainingSeconds < 0 && wf !== 'resolved',
    sla_remaining_seconds: wf === 'resolved' ? null : Math.max(0, remainingSeconds),
    sla_overdue_seconds: remainingSeconds < 0 && wf !== 'resolved' ? Math.abs(remainingSeconds) : 0,
    latestOrder,
    suggestedReply,
    priorityReason: urgentLanguage
      ? 'Message contains an urgent safety or risk indicator'
      : angry
        ? 'Customer message contains escalation language'
        : multipleOpenTickets
          ? 'Customer has multiple open tickets'
          : staleShipment
            ? 'Latest order remains shipped beyond 7 days'
            : priority === 'medium'
              ? 'Order is in transit'
              : 'Routine support request',
    flags: {
      staleShipment,
      multipleOpenTickets,
      openTicketCount,
      missingOrder: !latestOrder,
    },
  };
}

export function createMongoTicketsRepository(client, db, { ticketRepliesRepo, ticketNotesRepo, ticketActivityRepo }) {
  const col = db.collection('tickets');
  const ordersCol = db.collection('orders');
  const usersCol = db.collection('users');

  async function getOpenCountsMap() {
    const agg = await col
      .aggregate([
        { $match: { status: 'open' } },
        { $group: { _id: '$customer_phone', count: { $sum: 1 } } },
      ])
      .toArray();
    return new Map(agg.map((r) => [r._id, r.count]));
  }

  async function hydrateTicket(doc, opts = {}) {
    const ticket = serializeTicketDoc(doc);
    const [latestOrderRaw, openTicketCount, assignee] = await Promise.all([
      ordersCol.findOne({ customer_phone: ticket.customer_phone }, { sort: { created_at: -1 } }),
      col.countDocuments({ customer_phone: ticket.customer_phone, status: 'open' }),
      ticket.assigned_user_id
        ? usersCol.findOne({ id: ticket.assigned_user_id }, { projection: { full_name: 1 } })
        : Promise.resolve(null),
    ]);
    return enrichTicketDoc(ticket, latestOrderRaw, openTicketCount, assignee?.full_name || null, opts);
  }

  async function findById(ticketId) {
    const doc = await col.findOne({ ticket_id: ticketId });
    return serializeTicketDoc(doc);
  }

  async function list({ status = 'open', priority = 'all', assignedUserId = null, overdue = false, search = '', referenceDate = new Date(), staleDays = 7, slaHours } = {}) {
    const allowed = new Set(['open', 'in_progress', 'pending_customer', 'resolved', 'all']);
    if (!allowed.has(status)) {
      throw Object.assign(new Error('Invalid ticket status filter.'), { statusCode: 400 });
    }
    if (priority !== 'all' && !PRIORITIES.has(priority)) {
      throw Object.assign(new Error('Invalid priority filter.'), { statusCode: 400 });
    }

    const filter = {};
    if (status === 'open') {
      filter.workflow_status = { $in: ['open', 'in_progress', 'pending_customer'] };
    } else if (status !== 'all') {
      filter.workflow_status = status;
    }
    if (assignedUserId !== null) {
      filter.assigned_user_id = assignedUserId;
    }

    const term = String(search || '').trim().slice(0, 100);
    if (term) {
      const rx = new RegExp(escapeRegex(term), 'i');
      const matchingOrderPhones = await ordersCol
        .find({ order_id: rx }, { projection: { customer_phone: 1 } })
        .toArray();
      const phones = [...new Set(matchingOrderPhones.map((o) => o.customer_phone))];
      filter.$or = [
        { ticket_id: rx },
        { customer_phone: rx },
        { customer_email: rx },
        { message: rx },
        ...(phones.length ? [{ customer_phone: { $in: phones } }] : []),
      ];
    }

    const docs = await col.find(filter).sort({ created_at: -1 }).toArray();
    const openCountsMap = await getOpenCountsMap();

    const phones = [...new Set(docs.map((d) => d.customer_phone))];
    const assigneeIds = [...new Set(docs.map((d) => d.assigned_user_id).filter((x) => x !== null && x !== undefined))];

    const [latestOrdersAgg, assignees] = await Promise.all([
      phones.length
        ? ordersCol
            .aggregate([
              { $match: { customer_phone: { $in: phones } } },
              { $sort: { created_at: -1 } },
              { $group: { _id: '$customer_phone', doc: { $first: '$$ROOT' } } },
            ])
            .toArray()
        : Promise.resolve([]),
      assigneeIds.length
        ? usersCol.find({ id: { $in: assigneeIds } }, { projection: { id: 1, full_name: 1 } }).toArray()
        : Promise.resolve([]),
    ]);

    const latestOrderByPhone = new Map(latestOrdersAgg.map((r) => [r._id, r.doc]));
    const agentNameById = new Map(assignees.map((u) => [u.id, u.full_name]));

    return docs
      .map((doc) => {
        const serialized = serializeTicketDoc(doc);
        return enrichTicketDoc(
          serialized,
          latestOrderByPhone.get(doc.customer_phone) || null,
          openCountsMap.get(doc.customer_phone) || 0,
          doc.assigned_user_id ? agentNameById.get(doc.assigned_user_id) || null : null,
          { referenceDate, staleDays, slaHours }
        );
      })
      .filter((t) => (priority === 'all' || t.priority === priority) && (!overdue || t.sla_overdue));
  }

  async function saveReplyWithActivity(
    ticketId,
    { replyText, markResolved = true, statusAfter = null, aiAssisted = false, actorId = null, referenceDate = new Date(), staleDays = 7, slaHours } = {}
  ) {
    const trimmed = typeof replyText === 'string' ? replyText.trim() : '';
    if (!trimmed) {
      throw Object.assign(new Error('Reply text cannot be empty.'), { statusCode: 400 });
    }
    if (statusAfter !== null && !WORKFLOW_STATUSES.has(statusAfter)) {
      throw Object.assign(
        new Error('Ticket status must be open, in progress, pending customer, or resolved.'),
        { statusCode: 400 }
      );
    }

    const updatedDoc = await runInTransaction(client, async (session) => {
      const existing = await col.findOne({ ticket_id: ticketId }, { session });
      if (!existing) {
        throw Object.assign(new Error(`Ticket ${ticketId} not found.`), { statusCode: 404 });
      }

      const nextWorkflowStatus = statusAfter || (markResolved ? 'resolved' : existing.workflow_status || existing.status);
      const nextStatus = nextWorkflowStatus === 'resolved' ? 'resolved' : 'open';
      const repliedAt = toDate(referenceDate);

      const reply = await ticketRepliesRepo.create(
        {
          ticketId,
          actorUserId: actorId,
          replyText: trimmed,
          statusAfter: nextStatus,
          aiAssisted,
          createdAt: repliedAt,
        },
        { session }
      );

      await col.updateOne(
        { ticket_id: ticketId },
        {
          $set: {
            sent_reply: trimmed,
            replied_at: repliedAt,
            status: nextStatus,
            workflow_status: nextWorkflowStatus,
            updated_at: repliedAt,
          },
        },
        { session }
      );

      await ticketActivityRepo.append(
        {
          ticketId,
          actorUserId: actorId,
          eventType: 'reply_saved',
          details: { aiAssisted: Boolean(aiAssisted), workflowStatus: nextWorkflowStatus, replyId: reply.id },
          createdAt: repliedAt,
        },
        { session }
      );

      const prevWorkflow = existing.workflow_status || existing.status;
      if (prevWorkflow !== nextWorkflowStatus) {
        await ticketActivityRepo.append(
          {
            ticketId,
            actorUserId: actorId,
            eventType: 'status_changed',
            details: { from: prevWorkflow, to: nextWorkflowStatus },
            createdAt: repliedAt,
          },
          { session }
        );
      }

      return col.findOne({ ticket_id: ticketId }, { session });
    });

    return hydrateTicket(updatedDoc, { referenceDate, staleDays, slaHours });
  }

  async function updateWorkflowWithActivity(
    ticketId,
    { actorId = null, status, priority, assignedUserId, referenceDate = new Date(), staleDays = 7, slaHours = {} } = {}
  ) {
    if (status !== undefined && !WORKFLOW_STATUSES.has(status)) {
      throw Object.assign(new Error('Invalid ticket status.'), { statusCode: 400 });
    }
    if (priority !== undefined && !PRIORITIES.has(priority)) {
      throw Object.assign(new Error('Invalid ticket priority.'), { statusCode: 400 });
    }

    const updatedDoc = await runInTransaction(client, async (session) => {
      const existing = await col.findOne({ ticket_id: ticketId }, { session });
      if (!existing) {
        throw Object.assign(new Error(`Ticket ${ticketId} not found.`), { statusCode: 404 });
      }

      let nextAssignee = existing.assigned_user_id ?? null;
      if (assignedUserId !== undefined) {
        if (assignedUserId !== null && (!Number.isSafeInteger(Number(assignedUserId)) || Number(assignedUserId) <= 0)) {
          throw Object.assign(new Error('Invalid assigned agent.'), { statusCode: 400 });
        }
        nextAssignee = assignedUserId === null ? null : Number(assignedUserId);
        if (nextAssignee !== null) {
          const validAgent = await usersCol.findOne(
            { id: nextAssignee, role: 'support_agent', account_status: 'approved', active: true },
            { session, projection: { id: 1 } }
          );
          if (!validAgent) {
            throw Object.assign(new Error('Choose an active Support Agent.'), { statusCode: 400 });
          }
        }
      }

      const stamp = toDate(referenceDate);
      const nextStatus = status ?? existing.workflow_status ?? existing.status;
      const legacyStatus = nextStatus === 'resolved' ? 'resolved' : 'open';
      const nextPriority = priority ?? existing.priority ?? null;
      const duePriority = nextPriority || 'medium';
      const defaultHours = Number(slaHours[duePriority]) || DEFAULT_SLA_HOURS[duePriority];
      const dueAt =
        priority !== undefined
          ? new Date(toDate(existing.created_at).getTime() + defaultHours * 3600000)
          : existing.sla_due_at || null;

      await col.updateOne(
        { ticket_id: ticketId },
        {
          $set: {
            workflow_status: nextStatus,
            status: legacyStatus,
            priority: nextPriority,
            assigned_user_id: nextAssignee,
            sla_due_at: dueAt,
            updated_at: stamp,
          },
        },
        { session }
      );

      const prevStatus = existing.workflow_status || existing.status;
      if (status !== undefined && status !== prevStatus) {
        await ticketActivityRepo.append(
          { ticketId, actorUserId: actorId, eventType: 'status_changed', details: { from: prevStatus, to: status }, createdAt: stamp },
          { session }
        );
      }
      if (priority !== undefined && priority !== existing.priority) {
        await ticketActivityRepo.append(
          { ticketId, actorUserId: actorId, eventType: 'priority_changed', details: { from: existing.priority || null, to: priority }, createdAt: stamp },
          { session }
        );
      }
      if (assignedUserId !== undefined && nextAssignee !== existing.assigned_user_id) {
        await ticketActivityRepo.append(
          {
            ticketId,
            actorUserId: actorId,
            eventType: 'assignment_changed',
            details: { fromUserId: existing.assigned_user_id ?? null, toUserId: nextAssignee },
            createdAt: stamp,
          },
          { session }
        );
      }

      return col.findOne({ ticket_id: ticketId }, { session });
    });

    return hydrateTicket(updatedDoc, { referenceDate, staleDays, slaHours });
  }

  async function addInternalNoteWithActivity(ticketId, { noteText, actorId = null, referenceDate = new Date() } = {}) {
    const text = typeof noteText === 'string' ? noteText.trim() : '';
    if (!text || text.length > 5000) {
      throw Object.assign(new Error('Internal note must contain 1 to 5,000 characters.'), { statusCode: 400 });
    }

    return runInTransaction(client, async (session) => {
      const existing = await col.findOne({ ticket_id: ticketId }, { session, projection: { ticket_id: 1 } });
      if (!existing) {
        throw Object.assign(new Error(`Ticket ${ticketId} not found.`), { statusCode: 404 });
      }
      const stamp = toDate(referenceDate);
      const note = await ticketNotesRepo.create(
        { ticketId, authorUserId: actorId, noteText: text, createdAt: stamp },
        { session }
      );
      await col.updateOne({ ticket_id: ticketId }, { $set: { updated_at: stamp } }, { session });
      await ticketActivityRepo.append(
        { ticketId, actorUserId: actorId, eventType: 'internal_note_added', details: {}, createdAt: stamp },
        { session }
      );
      return note;
    });
  }

  async function getRepeatOpenTicketCustomers({ referenceDate = new Date(), staleDays = 7 } = {}) {
    const grouped = await col
      .aggregate([
        { $match: { status: 'open' } },
        { $sort: { ticket_id: 1 } },
        { $group: { _id: '$customer_phone', open_count: { $sum: 1 }, ticket_ids: { $push: '$ticket_id' } } },
        { $match: { open_count: { $gt: 1 } } },
        { $sort: { open_count: -1, _id: 1 } },
      ])
      .toArray();

    const phones = grouped.map((g) => g._id);
    const latestOrdersAgg = phones.length
      ? await ordersCol
          .aggregate([
            { $match: { customer_phone: { $in: phones } } },
            { $sort: { created_at: -1 } },
            { $group: { _id: '$customer_phone', doc: { $first: '$$ROOT' } } },
          ])
          .toArray()
      : [];
    const latestByPhone = new Map(latestOrdersAgg.map((r) => [r._id, r.doc]));

    return grouped.map((row) => {
      const latestRaw = latestByPhone.get(row._id) || null;
      return {
        customer_phone: row._id,
        customer_name: latestRaw?.customer_name || 'Unknown',
        open_count: row.open_count,
        ticket_ids: row.ticket_ids,
        latestOrder: latestRaw
          ? enrichOrder({ ...latestRaw, created_at: toIso(latestRaw.created_at) }, referenceDate, staleDays)
          : null,
      };
    });
  }

  async function insert(ticketInput, { session = undefined } = {}) {
    const created = toDate(ticketInput.created_at);
    const status = String(ticketInput.status || 'open').trim().toLowerCase();
    const doc = {
      _id: String(ticketInput.ticket_id).trim(),
      ticket_id: String(ticketInput.ticket_id).trim(),
      customer_phone: String(ticketInput.customer_phone).trim(),
      customer_email: ticketInput.customer_email ? String(ticketInput.customer_email).trim().toLowerCase() : null,
      channel: String(ticketInput.channel).trim().toLowerCase(),
      message: String(ticketInput.message).trim(),
      status,
      workflow_status: ticketInput.workflow_status || (status === 'resolved' ? 'resolved' : 'open'),
      priority: ticketInput.priority ?? null,
      assigned_user_id: ticketInput.assigned_user_id ?? null,
      sla_due_at: ticketInput.sla_due_at ? toDate(ticketInput.sla_due_at) : null,
      sent_reply: ticketInput.sent_reply ?? null,
      replied_at: ticketInput.replied_at ? toDate(ticketInput.replied_at) : null,
      created_at: created,
      updated_at: ticketInput.updated_at ? toDate(ticketInput.updated_at) : created,
    };
    await col.insertOne(doc, { session });
    return serializeTicketDoc(doc);
  }

  return {
    findById,
    list,
    insert,
    saveReplyWithActivity,
    updateWorkflowWithActivity,
    addInternalNoteWithActivity,
    getRepeatOpenTicketCustomers,
    listReplies: (ticketId) => ticketRepliesRepo.listByTicketId(ticketId),
    getActivity: (ticketId) => ticketActivityRepo.getCombinedTimeline(ticketId),
  };
}
