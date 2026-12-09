import { Router } from 'express';
import { listTickets, saveTicketReply } from '../services/ticketService.js';

export function createTicketsRouter(db, { getReferenceDate = () => new Date() } = {}) {
  const router = Router();

  router.get('/', (req, res, next) => {
    try {
      const status = String(req.query.status || 'open').toLowerCase();
      const tickets = listTickets(db, {
        status,
        referenceDate: getReferenceDate(),
      });
      res.json({ tickets });
    } catch (err) {
      next(err);
    }
  });

  router.post('/:ticketId/reply', (req, res, next) => {
    try {
      const { ticketId } = req.params;
      const { replyText, markResolved = true } = req.body || {};
      const ticket = saveTicketReply(db, ticketId, {
        replyText,
        markResolved: Boolean(markResolved),
        referenceDate: getReferenceDate(),
      });
      res.json({ ok: true, ticket });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
