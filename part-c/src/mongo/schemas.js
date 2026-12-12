export const COLLECTION_NAMES = Object.freeze([
  'orders',
  'tickets',
  'ticket_replies',
  'ticket_internal_notes',
  'ticket_activity',
  'users',
  'auth_sessions',
  'refresh_tokens',
  'email_verification_tokens',
  'password_reset_tokens',
  'google_link_intents',
  'oauth_states',
  'audit_logs',
  'ai_feedback',
  'knowledge_articles',
  'rate_limits',
  'counters',
  'migration_meta',
]);

export const COLLECTION_VALIDATORS = {
  orders: {
    $jsonSchema: {
      bsonType: 'object',
      required: ['_id', 'order_id', 'customer_phone', 'customer_name', 'created_at', 'status', 'courier', 'awb', 'pincode', 'items', 'total'],
      properties: {
        _id: { bsonType: 'string' },
        order_id: { bsonType: 'string' },
        customer_phone: { bsonType: 'string' },
        customer_name: { bsonType: 'string' },
        created_at: { bsonType: 'date' },
        status: { enum: ['packed', 'shipped', 'delivered', 'returned'] },
        courier: { bsonType: 'string' },
        awb: { bsonType: 'string' },
        pincode: { bsonType: 'string' },
        items: { bsonType: 'string' },
        total: { bsonType: ['int', 'long', 'double'], minimum: 0 },
      },
    },
  },
  tickets: {
    $jsonSchema: {
      bsonType: 'object',
      required: ['_id', 'ticket_id', 'customer_phone', 'channel', 'message', 'status', 'workflow_status', 'created_at', 'updated_at'],
      properties: {
        _id: { bsonType: 'string' },
        ticket_id: { bsonType: 'string' },
        customer_phone: { bsonType: 'string' },
        customer_email: { bsonType: ['string', 'null'] },
        channel: { enum: ['whatsapp', 'email', 'chat', 'phone'] },
        message: { bsonType: 'string' },
        status: { enum: ['open', 'resolved'] },
        workflow_status: { enum: ['open', 'in_progress', 'pending_customer', 'resolved'] },
        priority: { enum: [null, 'low', 'medium', 'high', 'urgent'] },
        assigned_user_id: { bsonType: ['int', 'long', 'null'] },
        sla_due_at: { bsonType: ['date', 'null'] },
        sent_reply: { bsonType: ['string', 'null'] },
        replied_at: { bsonType: ['date', 'null'] },
        created_at: { bsonType: 'date' },
        updated_at: { bsonType: 'date' },
      },
    },
  },
  ticket_replies: {
    $jsonSchema: {
      bsonType: 'object',
      required: ['id', 'ticket_id', 'reply_text', 'status_after', 'ai_assisted', 'created_at'],
      properties: {
        id: { bsonType: ['int', 'long'], minimum: 1 },
        ticket_id: { bsonType: 'string' },
        actor_user_id: { bsonType: ['int', 'long', 'null'] },
        reply_text: { bsonType: 'string' },
        status_after: { enum: ['open', 'resolved'] },
        ai_assisted: { bsonType: 'bool' },
        created_at: { bsonType: 'date' },
      },
    },
  },
  ticket_internal_notes: {
    $jsonSchema: {
      bsonType: 'object',
      required: ['id', 'ticket_id', 'note_text', 'created_at'],
      properties: {
        id: { bsonType: ['int', 'long'], minimum: 1 },
        ticket_id: { bsonType: 'string' },
        author_user_id: { bsonType: ['int', 'long', 'null'] },
        note_text: { bsonType: 'string' },
        created_at: { bsonType: 'date' },
      },
    },
  },
  ticket_activity: {
    $jsonSchema: {
      bsonType: 'object',
      required: ['id', 'ticket_id', 'event_type', 'details', 'created_at'],
      properties: {
        id: { bsonType: ['int', 'long'], minimum: 1 },
        ticket_id: { bsonType: 'string' },
        actor_user_id: { bsonType: ['int', 'long', 'null'] },
        event_type: { bsonType: 'string' },
        details: { bsonType: 'object' },
        created_at: { bsonType: 'date' },
      },
    },
  },
  users: {
    $jsonSchema: {
      bsonType: 'object',
      required: ['id', 'email', 'display_name', 'full_name', 'password_hash', 'role', 'active', 'account_status', 'email_verified', 'created_at', 'updated_at'],
      properties: {
        id: { bsonType: ['int', 'long'], minimum: 1 },
        email: { bsonType: 'string' },
        display_name: { bsonType: 'string' },
        full_name: { bsonType: 'string' },
        password_hash: { bsonType: 'string' },
        google_id: { bsonType: ['string', 'null'] },
        role: { enum: ['admin', 'support_agent'] },
        active: { bsonType: 'bool' },
        account_status: { enum: ['pending_verification', 'pending_approval', 'approved', 'rejected', 'suspended'] },
        email_verified: { bsonType: 'bool' },
        approved_by: { bsonType: ['int', 'long', 'null'] },
        approved_at: { bsonType: ['date', 'null'] },
        terms_accepted_at: { bsonType: ['date', 'null'] },
        created_at: { bsonType: 'date' },
        updated_at: { bsonType: 'date' },
      },
    },
  },
  auth_sessions: {
    $jsonSchema: {
      bsonType: 'object',
      required: ['_id', 'token_hash', 'user_id', 'expires_at', 'created_at'],
      properties: {
        _id: { bsonType: 'string' },
        token_hash: { bsonType: 'string' },
        user_id: { bsonType: ['int', 'long'] },
        expires_at: { bsonType: 'date' },
        created_at: { bsonType: 'date' },
      },
    },
  },
  refresh_tokens: {
    $jsonSchema: {
      bsonType: 'object',
      required: ['_id', 'token_hash', 'user_id', 'family_id', 'expires_at', 'created_at'],
      properties: {
        _id: { bsonType: 'string' },
        token_hash: { bsonType: 'string' },
        user_id: { bsonType: ['int', 'long'] },
        family_id: { bsonType: 'string' },
        parent_hash: { bsonType: ['string', 'null'] },
        replaced_by_hash: { bsonType: ['string', 'null'] },
        used_at: { bsonType: ['date', 'null'] },
        revoked_at: { bsonType: ['date', 'null'] },
        expires_at: { bsonType: 'date' },
        created_at: { bsonType: 'date' },
      },
    },
  },
  email_verification_tokens: {
    $jsonSchema: {
      bsonType: 'object',
      required: ['id', 'user_id', 'token_hash', 'attempts', 'expires_at', 'created_at'],
      properties: {
        id: { bsonType: ['int', 'long'], minimum: 1 },
        user_id: { bsonType: ['int', 'long'] },
        token_hash: { bsonType: 'string' },
        attempts: { bsonType: ['int', 'long'], minimum: 0 },
        expires_at: { bsonType: 'date' },
        created_at: { bsonType: 'date' },
        consumed_at: { bsonType: ['date', 'null'] },
      },
    },
  },
  password_reset_tokens: {
    $jsonSchema: {
      bsonType: 'object',
      required: ['id', 'user_id', 'token_hash', 'attempts', 'expires_at', 'created_at'],
      properties: {
        id: { bsonType: ['int', 'long'], minimum: 1 },
        user_id: { bsonType: ['int', 'long'] },
        token_hash: { bsonType: 'string' },
        attempts: { bsonType: ['int', 'long'], minimum: 0 },
        expires_at: { bsonType: 'date' },
        created_at: { bsonType: 'date' },
        consumed_at: { bsonType: ['date', 'null'] },
      },
    },
  },
  google_link_intents: {
    $jsonSchema: {
      bsonType: 'object',
      required: ['_id', 'intent_hash', 'user_id', 'google_id', 'provider_email', 'attempts', 'expires_at', 'created_at'],
      properties: {
        _id: { bsonType: 'string' },
        intent_hash: { bsonType: 'string' },
        user_id: { bsonType: ['int', 'long'] },
        google_id: { bsonType: 'string' },
        provider_email: { bsonType: 'string' },
        attempts: { bsonType: ['int', 'long'], minimum: 0 },
        expires_at: { bsonType: 'date' },
        created_at: { bsonType: 'date' },
      },
    },
  },
  oauth_states: {
    $jsonSchema: {
      bsonType: 'object',
      required: ['_id', 'state_hash', 'nonce_hash', 'terms_accepted', 'expires_at', 'created_at'],
      properties: {
        _id: { bsonType: 'string' },
        state_hash: { bsonType: 'string' },
        nonce_hash: { bsonType: 'string' },
        terms_accepted: { bsonType: 'bool' },
        expires_at: { bsonType: 'date' },
        created_at: { bsonType: 'date' },
      },
    },
  },
  audit_logs: {
    $jsonSchema: {
      bsonType: 'object',
      required: ['id', 'event_type', 'details', 'created_at'],
      properties: {
        id: { bsonType: ['int', 'long'], minimum: 1 },
        actor_user_id: { bsonType: ['int', 'long', 'null'] },
        target_user_id: { bsonType: ['int', 'long', 'null'] },
        event_type: { bsonType: 'string' },
        ip_address: { bsonType: ['string', 'null'] },
        details: { bsonType: 'object' },
        created_at: { bsonType: 'date' },
      },
    },
  },
  ai_feedback: {
    $jsonSchema: {
      bsonType: 'object',
      required: ['id', 'question', 'answer', 'helpful', 'retrieved_ids', 'created_at'],
      properties: {
        id: { bsonType: ['int', 'long'], minimum: 1 },
        question: { bsonType: 'string' },
        answer: { bsonType: 'string' },
        helpful: { bsonType: 'bool' },
        retrieved_ids: { bsonType: 'array', items: { bsonType: 'string' } },
        created_at: { bsonType: 'date' },
      },
    },
  },
  knowledge_articles: {
    $jsonSchema: {
      bsonType: 'object',
      required: ['_id', 'id', 'topic', 'title', 'keywords', 'text', 'status', 'created_at', 'updated_at'],
      properties: {
        _id: { bsonType: 'string' },
        id: { bsonType: 'string' },
        topic: { bsonType: 'string' },
        title: { bsonType: 'string' },
        question: { bsonType: 'string' },
        keywords: { bsonType: 'array', items: { bsonType: 'string' } },
        text: { bsonType: 'string' },
        status: { enum: ['active', 'archived'] },
        archived_at: { bsonType: ['date', 'null'] },
        created_at: { bsonType: 'date' },
        updated_at: { bsonType: 'date' },
      },
    },
  },
  counters: {
    $jsonSchema: {
      bsonType: 'object',
      required: ['_id', 'seq'],
      properties: {
        _id: { bsonType: 'string' },
        seq: { bsonType: ['int', 'long'], minimum: 0 },
      },
    },
  },
  rate_limits: {
    $jsonSchema: {
      bsonType: 'object',
      required: ['_id', 'totalHits', 'resetTime'],
      properties: {
        _id: { bsonType: 'string' },
        totalHits: { bsonType: ['int', 'long', 'double'], minimum: 0 },
        resetTime: { bsonType: 'date' },
      },
    },
  },
  migration_meta: {
    $jsonSchema: {
      bsonType: 'object',
      required: ['_id', 'data_version', 'migrated_at'],
      properties: {
        _id: { bsonType: 'string' },
        data_version: { bsonType: ['int', 'long'] },
        migrated_at: { bsonType: 'date' },
      },
    },
  },
};

export const COLLECTION_INDEXES = {
  orders: [
    { key: { customer_phone: 1, created_at: -1 }, options: { name: 'idx_orders_phone_created' } },
    {
      key: { awb: 1 },
      options: { name: 'idx_orders_awb', partialFilterExpression: { awb: { $gt: '' } } },
    },
    { key: { status: 1, created_at: 1 }, options: { name: 'idx_orders_status_date' } },
    { key: { created_at: -1 }, options: { name: 'idx_orders_created_desc' } },
  ],
  tickets: [
    { key: { customer_phone: 1, status: 1 }, options: { name: 'idx_tickets_phone_status' } },
    { key: { status: 1, created_at: -1 }, options: { name: 'idx_tickets_status_date' } },
    { key: { workflow_status: 1, updated_at: -1 }, options: { name: 'idx_tickets_workflow_updated' } },
    { key: { priority: 1, sla_due_at: 1 }, options: { name: 'idx_tickets_priority_due' } },
    { key: { assigned_user_id: 1, workflow_status: 1 }, options: { name: 'idx_tickets_assigned_status' } },
    {
      key: { customer_email: 1 },
      options: {
        name: 'idx_tickets_customer_email',
        partialFilterExpression: { customer_email: { $type: 'string' } },
      },
    },
  ],
  ticket_replies: [
    { key: { id: 1 }, options: { name: 'idx_ticket_replies_id_uniq', unique: true } },
    { key: { ticket_id: 1, created_at: -1, id: -1 }, options: { name: 'idx_ticket_replies_ticket_date' } },
  ],
  ticket_internal_notes: [
    { key: { id: 1 }, options: { name: 'idx_ticket_notes_id_uniq', unique: true } },
    { key: { ticket_id: 1, created_at: -1, id: -1 }, options: { name: 'idx_ticket_notes_ticket_date' } },
  ],
  ticket_activity: [
    { key: { id: 1 }, options: { name: 'idx_ticket_activity_id_uniq', unique: true } },
    { key: { ticket_id: 1, created_at: -1, id: -1 }, options: { name: 'idx_ticket_activity_ticket_date' } },
  ],
  users: [
    { key: { id: 1 }, options: { name: 'idx_users_id_uniq', unique: true } },
    { key: { email: 1 }, options: { name: 'idx_users_email_uniq', unique: true } },
    {
      key: { google_id: 1 },
      options: {
        name: 'idx_users_google_id_uniq',
        unique: true,
        partialFilterExpression: { google_id: { $type: 'string' } },
      },
    },
    { key: { account_status: 1, created_at: -1 }, options: { name: 'idx_users_status_created' } },
  ],
  auth_sessions: [
    { key: { user_id: 1 }, options: { name: 'idx_auth_sessions_user' } },
    { key: { expires_at: 1 }, options: { name: 'idx_auth_sessions_ttl', expireAfterSeconds: 0 } },
  ],
  refresh_tokens: [
    { key: { family_id: 1, expires_at: 1 }, options: { name: 'idx_refresh_family' } },
    { key: { user_id: 1, revoked_at: 1 }, options: { name: 'idx_refresh_user' } },
    { key: { expires_at: 1 }, options: { name: 'idx_refresh_tokens_ttl', expireAfterSeconds: 604800 } },
  ],
  email_verification_tokens: [
    { key: { id: 1 }, options: { name: 'idx_email_tokens_id_uniq', unique: true } },
    { key: { user_id: 1, created_at: -1 }, options: { name: 'idx_email_tokens_user_created' } },
    { key: { expires_at: 1 }, options: { name: 'idx_email_tokens_ttl', expireAfterSeconds: 604800 } },
  ],
  password_reset_tokens: [
    { key: { id: 1 }, options: { name: 'idx_password_reset_id_uniq', unique: true } },
    { key: { user_id: 1, created_at: -1 }, options: { name: 'idx_password_reset_user_created' } },
    { key: { expires_at: 1 }, options: { name: 'idx_password_reset_ttl', expireAfterSeconds: 604800 } },
  ],
  google_link_intents: [
    { key: { google_id: 1 }, options: { name: 'idx_google_link_gid_uniq', unique: true } },
    { key: { user_id: 1, expires_at: 1 }, options: { name: 'idx_google_link_user_expiry' } },
    { key: { expires_at: 1 }, options: { name: 'idx_google_link_ttl', expireAfterSeconds: 3600 } },
  ],
  oauth_states: [
    { key: { expires_at: 1 }, options: { name: 'idx_oauth_states_ttl', expireAfterSeconds: 3600 } },
  ],
  audit_logs: [
    { key: { id: 1 }, options: { name: 'idx_audit_id_uniq', unique: true } },
    { key: { created_at: -1 }, options: { name: 'idx_audit_created' } },
    { key: { target_user_id: 1, created_at: -1 }, options: { name: 'idx_audit_target' } },
  ],
  ai_feedback: [
    { key: { id: 1 }, options: { name: 'idx_ai_feedback_id_uniq', unique: true } },
    { key: { created_at: -1 }, options: { name: 'idx_ai_feedback_created' } },
  ],
  knowledge_articles: [
    { key: { status: 1, topic: 1, _id: 1 }, options: { name: 'idx_kb_status_topic' } },
  ],
  rate_limits: [
    { key: { resetTime: 1 }, options: { name: 'idx_rate_limits_ttl', expireAfterSeconds: 0 } },
  ],
  counters: [],
  migration_meta: [],
};

/**
 * Idempotently creates all 18 collections with schema validators and indexes.
 * When includeTtl is false, TTL indexes (expireAfterSeconds !== undefined) are deferred
 * so migration verification cannot race with background TTL expiration of historical rows.
 */
export async function ensureCollectionsAndIndexes(db, { includeTtl = true } = {}) {
  const existing = new Set(
    (await db.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name)
  );

  for (const name of COLLECTION_NAMES) {
    const validator = COLLECTION_VALIDATORS[name];
    if (!existing.has(name)) {
      const options = validator
        ? {
            validator,
            validationLevel: 'moderate',
            validationAction: 'error',
          }
        : undefined;
      await db.createCollection(name, options);
    } else if (validator) {
      await db.command({
        collMod: name,
        validator,
        validationLevel: 'moderate',
        validationAction: 'error',
      });
    }

    const indexSpecs = (COLLECTION_INDEXES[name] || []).filter(
      (spec) => includeTtl || spec.options?.expireAfterSeconds === undefined
    );
    if (indexSpecs.length > 0) {
      await db.collection(name).createIndexes(
        indexSpecs.map((spec) => ({ key: spec.key, ...spec.options }))
      );
    }
  }
}
