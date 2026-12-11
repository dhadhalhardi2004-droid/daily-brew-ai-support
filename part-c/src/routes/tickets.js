import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { addInternalNote, getTicketActivity, listTickets, saveTicketReply, listTicketReplies, updateTicket } from '../services/ticketService.js';

const STYLES = new Set(['concise', 'empathetic', 'detailed']);
const PRIORITIES = new Set(['low', 'medium', 'high', 'urgent']);
const STATUSES = new Set(['open', 'in_progress', 'pending_customer', 'resolved']);
const DEFAULT_SLA_HOURS = { low: 48, medium: 24, high: 8, urgent: 4 };

function safeMessage(value) {
  return String(value || '').replace(/[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}/g, '[email removed]')
    .replace(/(?:\+?\d[\d\s().-]{7,}\d)/g, '[phone removed]').slice(0, 1600);
}

export function createTicketsRouter(db, { getReferenceDate = () => new Date(), answerUrl = process.env.BREW_BUDDY_URL || 'http://127.0.0.1:3101/answer', internalToken = process.env.BREW_BUDDY_INTERNAL_TOKEN || '', fetchImpl = fetch, slaHours = DEFAULT_SLA_HOURS } = {}) {
  const router = Router();
  const draftLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 30, standardHeaders: 'draft-7', legacyHeaders: false, message: { error: 'Too many AI draft requests. Try again later.' } });

  router.get('/', (req, res, next) => {
    try {
      const status = String(req.query.status || 'open').toLowerCase();
      const priority = String(req.query.priority || 'all').toLowerCase();
      const overdue = req.query.overdue === 'true';
      let assignedUserId = null;
      if (req.query.assignedTo === 'me') assignedUserId = req.user?.id;
      else if (req.query.assignedTo && req.query.assignedTo !== 'all') {
        if (req.user?.role !== 'admin') return res.status(403).json({ error: 'Only administrators can filter another agent’s tickets.' });
        assignedUserId = Number(req.query.assignedTo);
        if (!Number.isSafeInteger(assignedUserId) || assignedUserId <= 0) return res.status(400).json({ error: 'Invalid assigned agent filter.' });
      }
      res.json({ tickets: listTickets(db, { status, priority, assignedUserId, overdue, search: req.query.q, referenceDate: getReferenceDate(), slaHours }) });
    } catch (err) { next(err); }
  });

  router.patch('/:ticketId/workflow', (req, res, next) => {
    try {
      const { status, priority, assignedUserId } = req.body || {};
      if (status !== undefined && !STATUSES.has(status)) return res.status(400).json({ error: 'Invalid ticket status.' });
      if (priority !== undefined && !PRIORITIES.has(priority)) return res.status(400).json({ error: 'Invalid ticket priority.' });
      if (assignedUserId !== undefined) {
        if (!req.user) return res.status(403).json({ error: 'An authenticated agent is required to change assignment.' });
        if (req.user.role !== 'admin' && assignedUserId !== req.user.id) {
          const current = db.prepare('SELECT assigned_user_id FROM tickets WHERE ticket_id=?').get(req.params.ticketId);
          if (assignedUserId !== null || current?.assigned_user_id !== req.user.id) return res.status(403).json({ error: 'Support Agents can assign a ticket only to themselves or release their own assignment.' });
        }
      }
      const ticket = updateTicket(db, req.params.ticketId, { actorId: req.user?.id, status, priority, assignedUserId, referenceDate: getReferenceDate(), slaHours });
      res.json({ ok: true, ticket });
    } catch (err) { next(err); }
  });

  router.post('/:ticketId/internal-notes', (req, res, next) => {
    try {
      if (!req.user) return res.status(403).json({ error: 'An authenticated agent is required to add an internal note.' });
      const note = addInternalNote(db, req.params.ticketId, { noteText: req.body?.noteText, actorId: req.user.id, referenceDate: getReferenceDate() });
      res.status(201).json({ note });
    } catch (err) { next(err); }
  });

  router.get('/:ticketId/activity', (req, res, next) => {
    try { res.json({ events: getTicketActivity(db, req.params.ticketId) }); } catch (err) { next(err); }
  });

  router.post('/:ticketId/ai-draft', draftLimiter, async (req, res, next) => {
    try {
      const style = req.body?.style || 'concise';
      if (!STYLES.has(style)) return res.status(400).json({ error: 'Choose concise, empathetic, or detailed reply style.' });
      const ticket = db.prepare('SELECT * FROM tickets WHERE ticket_id=?').get(req.params.ticketId);
      if (!ticket) return res.status(404).json({ error: 'Ticket not found.' });
      const orderMatch = ticket.message.match(/\bDB\d{4,}\b/i);
      const order = orderMatch
        ? db.prepare('SELECT order_id,status,items,created_at FROM orders WHERE order_id=? COLLATE NOCASE AND customer_phone=?').get(orderMatch[0], ticket.customer_phone)
        : db.prepare('SELECT order_id,status,items,created_at FROM orders WHERE customer_phone=? ORDER BY created_at DESC LIMIT 1').get(ticket.customer_phone);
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
      let upstream;
      try { upstream = await fetchImpl(answerUrl, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-DailyBrew-Internal-Token': internalToken }, body: JSON.stringify({ question, mode: 'ticket_reply' }) }); }
      catch { return res.status(503).json({ error: 'Brew Buddy is unavailable. You can continue with the editable reply template.' }); }
      let result = {}; try { result = await upstream.json(); } catch { /* provider error below */ }
      if (!upstream.ok || typeof result.answer !== 'string' || !result.answer.trim()) return res.status(upstream.status >= 400 && upstream.status < 500 ? upstream.status : 502).json({ error: result.error || 'Brew Buddy could not create a draft. The current reply remains unchanged.' });
      res.json({ answer: result.answer, sources: Array.isArray(result.sources) ? result.sources : [], relevance_label: result.relevance_label || 'Knowledge relevance not available', context: { orderId: order?.order_id || null } });
    } catch (err) { next(err); }
  });

  router.post('/:ticketId/reply', (req, res, next) => {
    try {
      const { replyText, markResolved = true, statusAfter = null, aiAssisted = false } = req.body || {};
      if (typeof aiAssisted !== 'boolean') return res.status(400).json({ error: 'AI-assisted indicator must be boolean.' });
      const ticket = saveTicketReply(db, req.params.ticketId, { replyText, markResolved: Boolean(markResolved), statusAfter, aiAssisted, actorId: req.user?.id, referenceDate: getReferenceDate(), slaHours });
      res.json({ ok: true, ticket });
    } catch (err) { next(err); }
  });

  router.get('/:ticketId/replies', (req, res, next) => {
    try { res.json({ replies: listTicketReplies(db, req.params.ticketId) }); } catch (err) { next(err); }
  });
  return router;
}
