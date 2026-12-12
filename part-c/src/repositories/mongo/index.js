import { createMongoOrdersRepository } from './ordersRepo.js';
import { createMongoTicketRepliesRepository } from './ticketRepliesRepo.js';
import { createMongoTicketNotesRepository } from './ticketNotesRepo.js';
import { createMongoTicketActivityRepository } from './ticketActivityRepo.js';
import { createMongoTicketsRepository } from './ticketsRepo.js';
import { createMongoAuditLogsRepository } from './auditLogsRepo.js';
import { createMongoUsersRepository } from './usersRepo.js';
import { createMongoAuthTokensRepository } from './authTokensRepo.js';
import { createMongoAiFeedbackRepository } from './aiFeedbackRepo.js';
import { createMongoKnowledgeBaseRepository } from './knowledgeBaseRepo.js';
import { createMongoAnalyticsRepository } from './analyticsRepo.js';

/**
 * Instantiates the complete MongoDB repository layer, keeping DB logic separate from Express routes.
 */
export function createMongoRepositories(client, db) {
  const orders = createMongoOrdersRepository(db);
  const ticketReplies = createMongoTicketRepliesRepository(db);
  const ticketNotes = createMongoTicketNotesRepository(db);
  const ticketActivity = createMongoTicketActivityRepository(db);
  const tickets = createMongoTicketsRepository(client, db, {
    ticketRepliesRepo: ticketReplies,
    ticketNotesRepo: ticketNotes,
    ticketActivityRepo: ticketActivity,
  });
  const auditLogs = createMongoAuditLogsRepository(db);
  const users = createMongoUsersRepository(client, db, { auditLogsRepo: auditLogs });
  const authTokens = createMongoAuthTokensRepository(client, db, { auditLogsRepo: auditLogs });
  const aiFeedback = createMongoAiFeedbackRepository(db);
  const knowledgeBase = createMongoKnowledgeBaseRepository(client, db, { auditLogsRepo: auditLogs });
  const analytics = createMongoAnalyticsRepository(db, {
    aiFeedbackRepo: aiFeedback,
    knowledgeBaseRepo: knowledgeBase,
  });

  return {
    backend: 'mongo',
    orders,
    tickets,
    ticketReplies,
    ticketNotes,
    ticketActivity,
    users,
    authTokens,
    auditLogs,
    aiFeedback,
    knowledgeBase,
    analytics,
  };
}
