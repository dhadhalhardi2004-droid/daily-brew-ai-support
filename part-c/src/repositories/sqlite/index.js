import { searchOrders, getStaleShipments } from '../../services/orderService.js';
import {
  addInternalNote,
  getRepeatOpenTicketCustomers,
  getTicketActivity,
  listTicketReplies,
  listTickets,
  saveTicketReply,
  updateTicket,
} from '../../services/ticketService.js';
import { getAnalytics, getCustomer, getOverview, listCustomers, listOrders } from '../../services/intelligenceService.js';
import {
  createKnowledgeArticle,
  deleteKnowledgeArticle,
  searchKnowledgeArticles,
  updateKnowledgeArticle,
} from '../../services/knowledgeBaseService.js';

/**
 * Wraps the existing better-sqlite3 services behind the unified async repository contract
 * so SQLite and MongoDB backends share identical signatures without breaking SQLite behavior.
 */
export function createSqliteRepositories(db, { kbDirectory } = {}) {
  return {
    backend: 'sqlite',
    orders: {
      searchByIdentifier: async (q, opts) => searchOrders(db, q, opts),
      findByPhoneNewestFirst: async (phone, opts) => (searchOrders(db, phone, opts).orders || []),
      list: async (opts) => listOrders(db, opts),
      findStaleShipments: async (opts) => getStaleShipments(db, opts),
      countAll: async () => db.prepare('SELECT COUNT(*) AS cnt FROM orders').get().cnt,
    },
    tickets: {
      findById: async (ticketId) => db.prepare('SELECT * FROM tickets WHERE ticket_id = ?').get(ticketId) || null,
      list: async (opts) => listTickets(db, opts),
      saveReplyWithActivity: async (ticketId, opts) => saveTicketReply(db, ticketId, opts),
      updateWorkflowWithActivity: async (ticketId, opts) => updateTicket(db, ticketId, opts),
      addInternalNoteWithActivity: async (ticketId, opts) => addInternalNote(db, ticketId, opts),
      getRepeatOpenTicketCustomers: async (opts) => getRepeatOpenTicketCustomers(db, opts),
      listReplies: async (ticketId) => listTicketReplies(db, ticketId),
      getActivity: async (ticketId) => getTicketActivity(db, ticketId),
    },
    ticketReplies: {
      listByTicketId: async (ticketId) => listTicketReplies(db, ticketId),
    },
    ticketNotes: {
      listByTicketId: async (ticketId) =>
        db
          .prepare(
            'SELECT n.id, n.ticket_id, n.note_text, n.created_at, u.full_name AS author_name FROM ticket_internal_notes n LEFT JOIN users u ON u.id = n.author_user_id WHERE n.ticket_id = ? ORDER BY n.created_at DESC, n.id DESC'
          )
          .all(ticketId),
    },
    ticketActivity: {
      getCombinedTimeline: async (ticketId) => getTicketActivity(db, ticketId),
    },
    users: {
      findById: async (id) => db.prepare('SELECT * FROM users WHERE id = ?').get(Number(id)) || null,
      findByEmail: async (email) =>
        db.prepare('SELECT * FROM users WHERE email = ?').get(String(email || '').trim().toLowerCase()) || null,
      findByGoogleId: async (gid) => (gid ? db.prepare('SELECT * FROM users WHERE google_id = ?').get(gid) || null : null),
      list: async ({ status = 'all', limit = 500 } = {}) =>
        status === 'all'
          ? db
              .prepare(
                'SELECT id, full_name, email, role, account_status, email_verified, created_at, approved_at FROM users ORDER BY created_at DESC LIMIT ?'
              )
              .all(limit)
          : db
              .prepare(
                'SELECT id, full_name, email, role, account_status, email_verified, created_at, approved_at FROM users WHERE account_status = ? ORDER BY created_at DESC LIMIT ?'
              )
              .all(status, limit),
    },
    auditLogs: {
      append: async ({ actorUserId = null, targetUserId = null, eventType, ipAddress = null, details = {}, createdAt = new Date() }) => {
        const stamp = createdAt instanceof Date ? createdAt.toISOString() : String(createdAt);
        const res = db
          .prepare(
            'INSERT INTO audit_logs (actor_user_id, target_user_id, event_type, ip_address, details_json, created_at) VALUES (?, ?, ?, ?, ?, ?)'
          )
          .run(actorUserId, targetUserId, eventType, ipAddress, JSON.stringify(details || {}), stamp);
        return { id: Number(res.lastInsertRowid), event_type: eventType, created_at: stamp };
      },
      listRecent: async ({ limit = 100 } = {}) =>
        db.prepare('SELECT * FROM audit_logs ORDER BY created_at DESC, id DESC LIMIT ?').all(limit),
    },
    aiFeedback: {
      create: async ({ question, answer, helpful, retrievedIds = [], createdAt = new Date() }) => {
        const stamp = (createdAt instanceof Date ? createdAt : new Date(createdAt)).toISOString().slice(0, 19);
        const res = db
          .prepare('INSERT INTO ai_feedback (question, answer, helpful, retrieved_ids, created_at) VALUES (?, ?, ?, ?, ?)')
          .run(question.trim(), answer.trim(), helpful ? 1 : 0, JSON.stringify(retrievedIds), stamp);
        return { ok: true, id: Number(res.lastInsertRowid) };
      },
      getSummary: async () => {
        const row = db.prepare('SELECT COUNT(*) AS total, SUM(helpful = 1) AS helpful FROM ai_feedback').get();
        return { total: row?.total || 0, helpful: row?.helpful || 0 };
      },
    },
    knowledgeBase: {
      listActive: async () => searchKnowledgeArticles({ directory: kbDirectory }),
      search: async (opts) => searchKnowledgeArticles({ directory: kbDirectory, ...opts }),
      create: async (input) => createKnowledgeArticle(kbDirectory, input),
      update: async (id, input) => updateKnowledgeArticle(kbDirectory, id, input),
      archiveDelete: async (id) => deleteKnowledgeArticle(kbDirectory, id),
    },
    analytics: {
      getHealthCounts: async () => ({
        orders: db.prepare('SELECT COUNT(*) AS cnt FROM orders').get().cnt,
        tickets: db.prepare('SELECT COUNT(*) AS cnt FROM tickets').get().cnt,
        openTickets: db.prepare("SELECT COUNT(*) AS cnt FROM tickets WHERE status = 'open'").get().cnt,
      }),
      getOverview: async (opts) => getOverview(db, opts),
      listCustomers: async (opts) => listCustomers(db, opts),
      getCustomerProfile: async (phone) => getCustomer(db, phone),
      getAnalytics: async (opts) => getAnalytics(db, opts),
    },
  };
}
