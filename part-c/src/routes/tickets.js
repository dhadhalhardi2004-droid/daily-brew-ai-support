import { Router } from 'express';
import { listTickets, saveTicketReply, listTicketReplies } from '../services/ticketService.js';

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
      const { replyText, markResolved = true, statusAfter = null } = req.body || {};
      const ticket = saveTicketReply(db, ticketId, {
        replyText,
        markResolved: Boolean(markResolved),
        statusAfter,
        referenceDate: getReferenceDate(),
      });
      res.json({ ok: true, ticket });
    } catch (err) {
      next(err);
    }
  });

  router.get('/:ticketId/replies', (req,res,next)=>{
    try { res.json({replies:listTicketReplies(db,req.params.ticketId)}); } catch(err){next(err);}
  });

  return router;
}
