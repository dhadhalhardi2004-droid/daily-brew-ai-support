import { Router } from 'express';
import { getStaleShipments } from '../services/orderService.js';
import { getRepeatOpenTicketCustomers } from '../services/ticketService.js';

export function createFlagsRouter(db, { getReferenceDate = () => new Date() } = {}) {
  const router = Router();

  router.get('/', (req, res, next) => {
    try {
      const parsedDays = req.query.days !== undefined ? Number(req.query.days) : 7;
      if (!Number.isFinite(parsedDays) || parsedDays < 0) {
        const err = new Error('Query parameter "days" must be a non-negative number.');
        err.statusCode = 400;
        throw err;
      }
      const referenceDate = getReferenceDate();
      const staleShipments = getStaleShipments(db, { referenceDate, staleDays: parsedDays });
      const repeatOpenTicketCustomers = getRepeatOpenTicketCustomers(db, {
        referenceDate,
        staleDays: parsedDays,
      });

      res.json({
        staleDaysThreshold: parsedDays,
        counts: {
          staleShipments: staleShipments.length,
          repeatOpenTicketCustomers: repeatOpenTicketCustomers.length,
        },
        staleShipments,
        repeatOpenTicketCustomers,
      });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
