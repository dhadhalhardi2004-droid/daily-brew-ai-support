import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { requireRole } from './auth.js';

const STYLES = new Set(['concise', 'empathetic', 'detailed']);

function safeMessage(value) {
  return String(value || '')
    .replace(/[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}/g, '[email removed]')
    .replace(/(?:\+?\d[\d\s().-]{7,}\d)/g, '[phone removed]')
    .slice(0, 1600);
}

/**
 * Mounts async Part C API routes backed by MongoDB repositories.
 * Preserves exact JSON response contracts, RBAC, and privacy boundaries.
 */
export function createMongoApiRouter(
  repositories,
  {
    getReferenceDate = () => new Date(),
    slaHours = {},
    answerUrl = process.env.BREW_BUDDY_URL || 'http://127.0.0.1:3101/answer',
    internalToken = process.env.BREW_BUDDY_INTERNAL_TOKEN || '',
    fetchImpl = fetch,
    brewBuddyAnswerFn = null,
    onKbMutated = null,
    rateLimitStoreFactory = null,
    authDisabledForTests = false,
  } = {}
) {
  const router = Router();
  const draftStore = typeof rateLimitStoreFactory === 'function' ? rateLimitStoreFactory('tickets:draft:') : undefined;
  const draftLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 30,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { error: 'Too many AI draft requests. Try again later.' },
    ...(draftStore ? { store: draftStore } : {}),
  });

  async function invokeBrewBuddy(question, mode) {
    if (typeof brewBuddyAnswerFn === 'function') {
      return brewBuddyAnswerFn({ question, mode });
    }
    let upstream;
    try {
      upstream = await fetchImpl(answerUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-DailyBrew-Internal-Token': internalToken },
        body: JSON.stringify({ question, mode }),
      });
    } catch {
      const err = new Error(
        mode === 'ticket_reply'
          ? 'Brew Buddy is unavailable. You can continue with the editable reply template.'
          : 'Brew Buddy service is unavailable. Start the application with npm start and check the service status.'
      );
      err.statusCode = 503;
      throw err;
    }
    let result = {};
    try {
      result = await upstream.json();
    } catch {
      /* handled below */
    }
    if (!upstream.ok || (mode === 'ticket_reply' && (typeof result.answer !== 'string' || !result.answer.trim()))) {
      const err = new Error(result.error || 'Brew Buddy service request failed.');
      err.statusCode = upstream.status >= 400 && upstream.status < 500 ? upstream.status : 502;
      throw err;
    }
    return result;
  }

  router.get('/health', async (_req, res) => {
    const counts = await repositories.analytics.getHealthCounts();
    res.json({ ok: true, backend: 'mongo', counts });
  });

  router.get('/orders/search', async (req, res) => {
    const result = await repositories.orders.searchByIdentifier(req.query.q, {
      referenceDate: getReferenceDate(),
    });
    res.json(result);
  });

  router.get('/flags', async (req, res) => {
    const parsedDays = req.query.days !== undefined ? Number(req.query.days) : 7;
    if (!Number.isFinite(parsedDays) || parsedDays < 0) {
      throw Object.assign(new Error('Query parameter "days" must be a non-negative number.'), { statusCode: 400 });
    }
    const referenceDate = getReferenceDate();
    const [staleShipments, repeatOpenTicketCustomers] = await Promise.all([
      repositories.orders.findStaleShipments({ referenceDate, staleDays: parsedDays }),
      repositories.tickets.getRepeatOpenTicketCustomers({ referenceDate, staleDays: parsedDays }),
    ]);

    res.json({
      staleDaysThreshold: parsedDays,
      counts: {
        staleShipments: staleShipments.length,
        repeatOpenTicketCustomers: repeatOpenTicketCustomers.length,
      },
      staleShipments,
      repeatOpenTicketCustomers,
    });
  });

  router.get('/tickets', async (req, res) => {
    const status = String(req.query.status || 'open').toLowerCase();
    const priority = String(req.query.priority || 'all').toLowerCase();
    const overdue = req.query.overdue === 'true';

    let assignedUserId = null;
    if (req.query.assignedTo === 'me') {
      assignedUserId = req.user?.id ?? null;
    } else if (req.query.assignedTo && req.query.assignedTo !== 'all') {
      if (req.user?.role !== 'admin') {
        return res.status(403).json({ error: 'Only administrators can filter another agent’s tickets.' });
      }
      assignedUserId = Number(req.query.assignedTo);
      if (!Number.isSafeInteger(assignedUserId) || assignedUserId <= 0) {
        return res.status(400).json({ error: 'Invalid assigned agent filter.' });
      }
    }

    const tickets = await repositories.tickets.list({
      status,
      priority,
      assignedUserId,
      overdue,
      search: req.query.q,
      referenceDate: getReferenceDate(),
      slaHours,
    });
    res.json({ tickets });
  });

  router.patch('/tickets/:ticketId/workflow', async (req, res) => {
    const { status, priority, assignedUserId } = req.body || {};
    if (assignedUserId !== undefined) {
      if (!req.user) {
        return res.status(403).json({ error: 'An authenticated agent is required to change assignment.' });
      }
      if (req.user.role !== 'admin' && assignedUserId !== req.user.id) {
        const current = await repositories.tickets.findById(req.params.ticketId);
        if (assignedUserId !== null || current?.assigned_user_id !== req.user.id) {
          return res.status(403).json({
            error: 'Support Agents can assign a ticket only to themselves or release their own assignment.',
          });
        }
      }
    }
    const ticket = await repositories.tickets.updateWorkflowWithActivity(req.params.ticketId, {
      actorId: req.user?.id ?? null,
      status,
      priority,
      assignedUserId,
      referenceDate: getReferenceDate(),
      slaHours,
    });
    res.json({ ok: true, ticket });
  });

  router.post('/tickets/:ticketId/internal-notes', async (req, res) => {
    if (!req.user && !authDisabledForTests) {
      return res.status(403).json({ error: 'An authenticated agent is required to add an internal note.' });
    }
    const note = await repositories.tickets.addInternalNoteWithActivity(req.params.ticketId, {
      noteText: req.body?.noteText,
      actorId: req.user?.id ?? null,
      referenceDate: getReferenceDate(),
    });
    res.status(201).json({ note });
  });

  router.get('/tickets/:ticketId/activity', async (req, res) => {
    const ticket = await repositories.tickets.findById(req.params.ticketId);
    if (!ticket) return res.status(404).json({ error: `Ticket ${req.params.ticketId} not found.` });
    const events = await repositories.tickets.getActivity(req.params.ticketId);
    res.json({ events });
  });

  router.post('/tickets/:ticketId/ai-draft', draftLimiter, async (req, res) => {
    const style = req.body?.style || 'concise';
    if (!STYLES.has(style)) {
      return res.status(400).json({ error: 'Choose concise, empathetic, or detailed reply style.' });
    }
    const ticket = await repositories.tickets.findById(req.params.ticketId);
    if (!ticket) return res.status(404).json({ error: 'Ticket not found.' });

    const customerOrders = await repositories.orders.findByPhoneNewestFirst(ticket.customer_phone);
    const orderMatch = ticket.message.match(/\bDB\d{4,}\b/i);
    // Strict customer ownership check: only match order IDs belonging to ticket.customer_phone
    const order = orderMatch
      ? customerOrders.find((o) => o.order_id.toUpperCase() === orderMatch[0].toUpperCase()) || null
      : customerOrders[0] || null;

    const message = safeMessage(ticket.message);
    const context = order
      ? `Relevant order facts from the support record: order ${order.order_id}; recorded status ${order.status}; items ${order.items}; order date ${order.created_at}.`
      : 'No matching order facts are available in the support records.';
    const styleInstructions = {
      concise: 'Use 1 to 3 short sentences.',
      empathetic: 'Acknowledge the concern warmly, then give a concise factual next step.',
      detailed: 'Give a clear, considerate explanation and practical next step without adding unsupported claims.',
    }[style];
    const question = `Draft a customer-facing support reply for Daily Brew. ${styleInstructions} Use only the ticket and order facts below plus relevant retrieved knowledge. Do not promise refunds, replacements, compensation, shipping outcomes, or delivery dates. Say when information is unavailable.\nCustomer message: ${message}\n${context}`;

    const result = await invokeBrewBuddy(question, 'ticket_reply');
    res.json({
      answer: result.answer,
      sources: Array.isArray(result.sources) ? result.sources : [],
      relevance_label: result.relevance_label || 'Knowledge relevance not available',
      context: { orderId: order?.order_id || null },
    });
  });

  router.post('/tickets/:ticketId/reply', async (req, res) => {
    const { replyText, markResolved = true, statusAfter = null, aiAssisted = false } = req.body || {};
    if (typeof aiAssisted !== 'boolean') {
      return res.status(400).json({ error: 'AI-assisted indicator must be boolean.' });
    }
    const ticket = await repositories.tickets.saveReplyWithActivity(req.params.ticketId, {
      replyText,
      markResolved: Boolean(markResolved),
      statusAfter,
      aiAssisted,
      actorId: req.user?.id ?? null,
      referenceDate: getReferenceDate(),
      slaHours,
    });
    res.json({ ok: true, ticket });
  });

  router.get('/tickets/:ticketId/replies', async (req, res) => {
    const ticket = await repositories.tickets.findById(req.params.ticketId);
    if (!ticket) return res.status(404).json({ error: `Ticket ${req.params.ticketId} not found.` });
    const replies = await repositories.tickets.listReplies(req.params.ticketId);
    res.json({ replies });
  });

  router.get('/overview', async (_req, res) => {
    res.json(await repositories.analytics.getOverview({ referenceDate: getReferenceDate() }));
  });

  router.get('/orders', async (req, res) => {
    res.json(
      await repositories.orders.list({
        status: req.query.status || 'all',
        delayed: req.query.delayed === 'true',
        page: req.query.page,
        limit: req.query.limit,
        referenceDate: getReferenceDate(),
      })
    );
  });

  router.get('/customers', async (req, res) => {
    res.json(
      await repositories.analytics.listCustomers({
        q: req.query.q,
        page: req.query.page,
        limit: req.query.limit,
        referenceDate: getReferenceDate(),
      })
    );
  });

  router.get('/customers/:phone', async (req, res) => {
    const result = await repositories.analytics.getCustomerProfile(req.params.phone);
    if (!result) return res.status(404).json({ error: 'Customer not found.' });
    res.json(result);
  });

  router.get('/analytics', async (_req, res) => {
    res.json(await repositories.analytics.getAnalytics({ referenceDate: getReferenceDate() }));
  });

  router.get('/knowledge-base', async (req, res) => {
    const [all, entries] = await Promise.all([
      repositories.knowledgeBase.listActive(),
      repositories.knowledgeBase.search({ q: req.query.q, category: req.query.category }),
    ]);
    const categoryStats = [...new Set(all.map((e) => e.topic))]
      .sort()
      .map((topic) => ({ topic, count: all.filter((e) => e.topic === topic).length }));
    res.json({
      entries,
      categories: categoryStats.map((item) => item.topic),
      categoryStats,
      articleCount: all.length,
      categoryCount: categoryStats.length,
    });
  });

  router.post('/knowledge-base', requireRole('admin'), async (req, res) => {
    const article = await repositories.knowledgeBase.create(req.body, {
      actorId: req.user.id,
      ipAddress: req.ip,
      now: getReferenceDate(),
    });
    if (typeof onKbMutated === 'function') await onKbMutated(article.id);
    res.status(201).json({ article });
  });

  router.put('/knowledge-base/:id', requireRole('admin'), async (req, res) => {
    const article = await repositories.knowledgeBase.update(req.params.id, req.body, {
      actorId: req.user.id,
      ipAddress: req.ip,
      now: getReferenceDate(),
    });
    if (!article) return res.status(404).json({ error: 'Article not found.' });
    if (typeof onKbMutated === 'function') await onKbMutated(article.id);
    res.json({ article });
  });

  router.delete('/knowledge-base/:id', requireRole('admin'), async (req, res) => {
    const deleted = await repositories.knowledgeBase.archiveDelete(req.params.id, {
      actorId: req.user.id,
      ipAddress: req.ip,
      now: getReferenceDate(),
    });
    if (!deleted) return res.status(404).json({ error: 'Article not found.' });
    if (typeof onKbMutated === 'function') await onKbMutated(req.params.id);
    res.status(204).end();
  });

  router.post('/brew-buddy/answer', async (req, res) => {
    const question = typeof req.body?.question === 'string' ? req.body.question.trim() : '';
    const mode = req.body?.mode === 'ticket_reply' ? 'ticket_reply' : 'customer';
    if (!question || question.length > 1000) {
      return res.status(400).json({ error: 'Question must be between 1 and 1,000 characters.' });
    }
    const result = await invokeBrewBuddy(question, mode);
    res.json(result);
  });

  router.post('/brew-buddy/feedback', async (req, res) => {
    const { question, answer, helpful, retrieved_ids = [] } = req.body || {};
    const result = await repositories.aiFeedback.create({
      question,
      answer,
      helpful,
      retrievedIds: retrieved_ids,
      createdAt: getReferenceDate(),
    });
    res.status(201).json(result);
  });

  return router;
}
