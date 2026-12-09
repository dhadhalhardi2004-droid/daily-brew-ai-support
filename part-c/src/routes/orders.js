import { Router } from 'express';
import { searchOrders } from '../services/orderService.js';

export function createOrdersRouter(db, { getReferenceDate = () => new Date() } = {}) {
  const router = Router();

  router.get('/search', (req, res, next) => {
    try {
      const result = searchOrders(db, req.query.q, {
        referenceDate: getReferenceDate(),
      });
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  return router;
}
