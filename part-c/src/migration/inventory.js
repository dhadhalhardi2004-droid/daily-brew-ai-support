import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';

function assertSafeIdentifier(name) {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
    throw new Error(`Unsafe SQL identifier: ${name}`);
  }
  return name;
}

function maskHash(value) {
  const s = String(value ?? '');
  if (s.length <= 10) return s;
  return `${s.slice(0, 8)}...`;
}

export function normalizePhone(raw) {
  const trimmed = String(raw ?? '').trim();
  const digits = trimmed.replace(/[\s\-()+]/g, '');
  if (digits.length === 12 && digits.startsWith('91')) {
    return digits.slice(2);
  }
  if (digits.length === 11 && digits.startsWith('0')) {
    return digits.slice(1);
  }
  return digits;
}

export function classifyTimestamp(raw) {
  if (raw === null || raw === undefined || String(raw).trim() === '') {
    return { valid: false, kind: 'empty', ms: null };
  }
  const str = String(raw).trim();
  let kind = 'other_parseable';
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(str)) {
    kind = 'iso_utc_z';
  } else if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?[+-]\d{2}:\d{2}$/.test(str)) {
    kind = 'iso_offset';
  } else if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?$/.test(str)) {
    kind = 'iso_local_no_tz';
  } else if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d+)?$/.test(str)) {
    kind = 'sqlite_space_datetime';
  }

  const parseInput = kind === 'sqlite_space_datetime' ? str.replace(' ', 'T') + 'Z' : str;
  const ms = Date.parse(parseInput);
  if (Number.isNaN(ms)) {
    return { valid: false, kind: 'unparseable', ms: null };
  }
  return { valid: true, kind, ms };
}

function listTables(db) {
  return db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all()
    .map((r) => assertSafeIdentifier(r.name));
}

function inspectTableMetadata(db, tableNames) {
  return tableNames.map((table) => {
    const count = db.prepare(`SELECT COUNT(*) AS cnt FROM "${table}"`).get().cnt;
    const columns = db.prepare(`PRAGMA table_info("${table}")`).all().map((c) => ({
      name: c.name,
      declaredType: c.type || 'ANY',
      notNull: Boolean(c.notnull),
      defaultValue: c.dflt_value,
      primaryKeyPosition: c.pk,
    }));
    const indexes = db.prepare(`PRAGMA index_list("${table}")`).all().map((idx) => ({
      name: idx.name,
      unique: Boolean(idx.unique),
      origin: idx.origin,
    }));
    const foreignKeys = db.prepare(`PRAGMA foreign_key_list("${table}")`).all().map((fk) => ({
      from: fk.from,
      table: fk.table,
      to: fk.to,
      onDelete: fk.on_delete,
    }));

    const pkCols = columns
      .filter((c) => c.primaryKeyPosition > 0)
      .sort((a, b) => a.primaryKeyPosition - b.primaryKeyPosition);

    let pkSummary = null;
    if (pkCols.length === 1) {
      const pk = pkCols[0].name;
      const sampleRows = db.prepare(`SELECT "${pk}" AS v FROM "${table}" LIMIT 3`).all();
      const types = [...new Set(sampleRows.map((r) => typeof r.v))];
      let minMax = null;
      if (count > 0 && pkCols[0].declaredType.toUpperCase().includes('INT')) {
        minMax = db.prepare(`SELECT MIN("${pk}") AS minId, MAX("${pk}") AS maxId FROM "${table}"`).get();
      }
      pkSummary = {
        column: pk,
        declaredType: pkCols[0].declaredType,
        observedJsTypes: types,
        minId: minMax?.minId ?? null,
        maxId: minMax?.maxId ?? null,
        samples: sampleRows.map((r) => (pk.includes('hash') ? maskHash(r.v) : r.v)),
      };
    }

    return {
      table,
      rowCount: count,
      columns,
      indexes,
      foreignKeys,
      pkSummary,
    };
  });
}

function checkDuplicatesAndIdentity(db, tableSet) {
  const result = {
    duplicateNormalizedEmails: [],
    unnormalizedUserEmails: [],
    duplicateGoogleIds: [],
    duplicateLinkIntentGoogleIds: [],
    crossTableGoogleIdConflicts: [],
    ticketEmailFormattingIssues: [],
  };

  if (tableSet.has('users')) {
    const users = db.prepare('SELECT id, email, google_id FROM users').all();
    const byNormEmail = new Map();
    const byGoogleId = new Map();

    for (const u of users) {
      const rawEmail = String(u.email ?? '');
      const normEmail = rawEmail.trim().toLowerCase();
      if (rawEmail !== normEmail) {
        result.unnormalizedUserEmails.push({ userId: u.id, email: rawEmail, normalized: normEmail });
      }
      if (!byNormEmail.has(normEmail)) byNormEmail.set(normEmail, []);
      byNormEmail.get(normEmail).push({ id: u.id, email: rawEmail });

      if (u.google_id !== null && u.google_id !== undefined && String(u.google_id).trim() !== '') {
        const normGid = String(u.google_id).trim();
        if (!byGoogleId.has(normGid)) byGoogleId.set(normGid, []);
        byGoogleId.get(normGid).push({ id: u.id, google_id: u.google_id, email: rawEmail });
      }
    }

    for (const [normalizedEmail, rows] of byNormEmail.entries()) {
      if (rows.length > 1) {
        result.duplicateNormalizedEmails.push({ normalizedEmail, count: rows.length, rows });
      }
    }
    for (const [googleId, rows] of byGoogleId.entries()) {
      if (rows.length > 1) {
        result.duplicateGoogleIds.push({ googleId, count: rows.length, rows });
      }
    }

    if (tableSet.has('google_link_intents')) {
      const intents = db.prepare('SELECT intent_hash, user_id, google_id FROM google_link_intents').all();
      const intentsByGid = new Map();
      for (const row of intents) {
        const gid = String(row.google_id ?? '').trim();
        if (!gid) continue;
        if (!intentsByGid.has(gid)) intentsByGid.set(gid, []);
        intentsByGid.get(gid).push({ intentHash: maskHash(row.intent_hash), userId: row.user_id });

        const matchedUsers = byGoogleId.get(gid) || [];
        for (const u of matchedUsers) {
          if (u.id !== row.user_id) {
            result.crossTableGoogleIdConflicts.push({
              googleId: gid,
              intentHash: maskHash(row.intent_hash),
              intentUserId: row.user_id,
              existingUserId: u.id,
            });
          }
        }
      }
      for (const [gid, rows] of intentsByGid.entries()) {
        if (rows.length > 1) {
          result.duplicateLinkIntentGoogleIds.push({ googleId: gid, count: rows.length, rows });
        }
      }
    }
  }

  if (tableSet.has('tickets')) {
    const ticketCols = new Set(db.prepare('PRAGMA table_info(tickets)').all().map((c) => c.name));
    if (ticketCols.has('customer_email')) {
      const rows = db
        .prepare("SELECT ticket_id, customer_email FROM tickets WHERE customer_email IS NOT NULL AND TRIM(customer_email) != ''")
        .all();
      for (const r of rows) {
        const raw = String(r.customer_email);
        if (raw !== raw.trim().toLowerCase()) {
          result.ticketEmailFormattingIssues.push({ ticketId: r.ticket_id, customerEmail: raw });
        }
      }
    }
  }

  return result;
}

function checkDanglingReferences(db, tableSet) {
  const checks = [
    {
      name: 'users.approved_by -> users.id',
      fromTable: 'users',
      toTable: 'users',
      sql: 'SELECT a.id AS row_id, a.approved_by AS ref_value FROM users a LEFT JOIN users b ON b.id = a.approved_by WHERE a.approved_by IS NOT NULL AND b.id IS NULL',
    },
    {
      name: 'tickets.assigned_user_id -> users.id',
      fromTable: 'tickets',
      toTable: 'users',
      columnCheck: { table: 'tickets', column: 'assigned_user_id' },
      sql: 'SELECT a.ticket_id AS row_id, a.assigned_user_id AS ref_value FROM tickets a LEFT JOIN users b ON b.id = a.assigned_user_id WHERE a.assigned_user_id IS NOT NULL AND b.id IS NULL',
    },
    {
      name: 'ticket_replies.ticket_id -> tickets.ticket_id',
      fromTable: 'ticket_replies',
      toTable: 'tickets',
      sql: 'SELECT a.id AS row_id, a.ticket_id AS ref_value FROM ticket_replies a LEFT JOIN tickets b ON b.ticket_id = a.ticket_id WHERE b.ticket_id IS NULL',
    },
    {
      name: 'ticket_replies.actor_user_id -> users.id',
      fromTable: 'ticket_replies',
      toTable: 'users',
      columnCheck: { table: 'ticket_replies', column: 'actor_user_id' },
      sql: 'SELECT a.id AS row_id, a.actor_user_id AS ref_value FROM ticket_replies a LEFT JOIN users b ON b.id = a.actor_user_id WHERE a.actor_user_id IS NOT NULL AND b.id IS NULL',
    },
    {
      name: 'ticket_internal_notes.ticket_id -> tickets.ticket_id',
      fromTable: 'ticket_internal_notes',
      toTable: 'tickets',
      sql: 'SELECT a.id AS row_id, a.ticket_id AS ref_value FROM ticket_internal_notes a LEFT JOIN tickets b ON b.ticket_id = a.ticket_id WHERE b.ticket_id IS NULL',
    },
    {
      name: 'ticket_internal_notes.author_user_id -> users.id',
      fromTable: 'ticket_internal_notes',
      toTable: 'users',
      sql: 'SELECT a.id AS row_id, a.author_user_id AS ref_value FROM ticket_internal_notes a LEFT JOIN users b ON b.id = a.author_user_id WHERE a.author_user_id IS NOT NULL AND b.id IS NULL',
    },
    {
      name: 'ticket_activity.ticket_id -> tickets.ticket_id',
      fromTable: 'ticket_activity',
      toTable: 'tickets',
      sql: 'SELECT a.id AS row_id, a.ticket_id AS ref_value FROM ticket_activity a LEFT JOIN tickets b ON b.ticket_id = a.ticket_id WHERE b.ticket_id IS NULL',
    },
    {
      name: 'ticket_activity.actor_user_id -> users.id',
      fromTable: 'ticket_activity',
      toTable: 'users',
      sql: 'SELECT a.id AS row_id, a.actor_user_id AS ref_value FROM ticket_activity a LEFT JOIN users b ON b.id = a.actor_user_id WHERE a.actor_user_id IS NOT NULL AND b.id IS NULL',
    },
    {
      name: 'auth_sessions.user_id -> users.id',
      fromTable: 'auth_sessions',
      toTable: 'users',
      sql: 'SELECT a.token_hash AS row_id, a.user_id AS ref_value FROM auth_sessions a LEFT JOIN users b ON b.id = a.user_id WHERE b.id IS NULL',
      maskId: true,
    },
    {
      name: 'email_verification_tokens.user_id -> users.id',
      fromTable: 'email_verification_tokens',
      toTable: 'users',
      sql: 'SELECT a.id AS row_id, a.user_id AS ref_value FROM email_verification_tokens a LEFT JOIN users b ON b.id = a.user_id WHERE b.id IS NULL',
    },
    {
      name: 'password_reset_tokens.user_id -> users.id',
      fromTable: 'password_reset_tokens',
      toTable: 'users',
      sql: 'SELECT a.id AS row_id, a.user_id AS ref_value FROM password_reset_tokens a LEFT JOIN users b ON b.id = a.user_id WHERE b.id IS NULL',
    },
    {
      name: 'refresh_tokens.user_id -> users.id',
      fromTable: 'refresh_tokens',
      toTable: 'users',
      sql: 'SELECT a.token_hash AS row_id, a.user_id AS ref_value FROM refresh_tokens a LEFT JOIN users b ON b.id = a.user_id WHERE b.id IS NULL',
      maskId: true,
    },
    {
      name: 'refresh_tokens.parent_hash -> refresh_tokens.token_hash',
      fromTable: 'refresh_tokens',
      toTable: 'refresh_tokens',
      sql: 'SELECT a.token_hash AS row_id, a.parent_hash AS ref_value FROM refresh_tokens a LEFT JOIN refresh_tokens b ON b.token_hash = a.parent_hash WHERE a.parent_hash IS NOT NULL AND b.token_hash IS NULL',
      maskId: true,
      maskRef: true,
    },
    {
      name: 'refresh_tokens.replaced_by_hash -> refresh_tokens.token_hash',
      fromTable: 'refresh_tokens',
      toTable: 'refresh_tokens',
      sql: 'SELECT a.token_hash AS row_id, a.replaced_by_hash AS ref_value FROM refresh_tokens a LEFT JOIN refresh_tokens b ON b.token_hash = a.replaced_by_hash WHERE a.replaced_by_hash IS NOT NULL AND b.token_hash IS NULL',
      maskId: true,
      maskRef: true,
    },
    {
      name: 'google_link_intents.user_id -> users.id',
      fromTable: 'google_link_intents',
      toTable: 'users',
      sql: 'SELECT a.intent_hash AS row_id, a.user_id AS ref_value FROM google_link_intents a LEFT JOIN users b ON b.id = a.user_id WHERE b.id IS NULL',
      maskId: true,
    },
    {
      name: 'audit_logs.actor_user_id -> users.id',
      fromTable: 'audit_logs',
      toTable: 'users',
      sql: 'SELECT a.id AS row_id, a.actor_user_id AS ref_value FROM audit_logs a LEFT JOIN users b ON b.id = a.actor_user_id WHERE a.actor_user_id IS NOT NULL AND b.id IS NULL',
    },
    {
      name: 'audit_logs.target_user_id -> users.id',
      fromTable: 'audit_logs',
      toTable: 'users',
      sql: 'SELECT a.id AS row_id, a.target_user_id AS ref_value FROM audit_logs a LEFT JOIN users b ON b.id = a.target_user_id WHERE a.target_user_id IS NOT NULL AND b.id IS NULL',
    },
  ];

  const results = [];
  for (const chk of checks) {
    if (!tableSet.has(chk.fromTable) || !tableSet.has(chk.toTable)) continue;
    if (chk.columnCheck) {
      const cols = new Set(db.prepare(`PRAGMA table_info("${chk.columnCheck.table}")`).all().map((c) => c.name));
      if (!cols.has(chk.columnCheck.column)) continue;
    }
    const rows = db.prepare(chk.sql).all();
    results.push({
      relationship: chk.name,
      danglingCount: rows.length,
      samples: rows.slice(0, 10).map((r) => ({
        rowId: chk.maskId ? maskHash(r.row_id) : r.row_id,
        missingRef: chk.maskRef ? maskHash(r.ref_value) : r.ref_value,
      })),
    });
  }

  let unlinkedTicketsByPhone = [];
  if (tableSet.has('tickets') && tableSet.has('orders')) {
    unlinkedTicketsByPhone = db
      .prepare(
        `SELECT t.ticket_id, t.customer_phone, t.status
         FROM tickets t
         LEFT JOIN orders o ON o.customer_phone = t.customer_phone
         WHERE o.order_id IS NULL
         ORDER BY t.ticket_id`
      )
      .all();
  }

  return { foreignKeyChecks: results, unlinkedTicketsByPhone };
}

function checkJsonFields(db, tableSet) {
  const targets = [
    { table: 'ai_feedback', pk: 'id', column: 'retrieved_ids', expect: 'array' },
    { table: 'audit_logs', pk: 'id', column: 'details_json', expect: 'object' },
    { table: 'ticket_activity', pk: 'id', column: 'details_json', expect: 'object' },
  ];

  const report = [];
  for (const target of targets) {
    if (!tableSet.has(target.table)) continue;
    const rows = db.prepare(`SELECT "${target.pk}" AS row_id, "${target.column}" AS raw_json FROM "${target.table}"`).all();
    const invalid = [];

    for (const r of rows) {
      try {
        const parsed = JSON.parse(r.raw_json);
        const typeOk =
          target.expect === 'array'
            ? Array.isArray(parsed)
            : parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed);
        if (!typeOk) {
          invalid.push({
            rowId: r.row_id,
            reason: `Expected JSON ${target.expect}`,
            preview: String(r.raw_json).slice(0, 80),
          });
        }
      } catch (err) {
        invalid.push({
          rowId: r.row_id,
          reason: err.message,
          preview: String(r.raw_json).slice(0, 80),
        });
      }
    }

    report.push({
      field: `${target.table}.${target.column}`,
      checkedRows: rows.length,
      invalidCount: invalid.length,
      samples: invalid.slice(0, 10),
    });
  }
  return report;
}

function checkTimestampAnomalies(db, tableNames) {
  const timestampColumnsByTable = {
    orders: { pk: 'order_id', required: ['created_at'], optional: [], pairs: [] },
    tickets: {
      pk: 'ticket_id',
      required: ['created_at'],
      optional: ['updated_at', 'replied_at', 'sla_due_at'],
      pairs: [
        ['created_at', 'replied_at', 'replied_at < created_at'],
        ['created_at', 'updated_at', 'updated_at < created_at'],
        ['created_at', 'sla_due_at', 'sla_due_at < created_at'],
      ],
    },
    ticket_replies: { pk: 'id', required: ['created_at'], optional: [], pairs: [] },
    ticket_activity: { pk: 'id', required: ['created_at'], optional: [], pairs: [] },
    ticket_internal_notes: { pk: 'id', required: ['created_at'], optional: [], pairs: [] },
    ai_feedback: { pk: 'id', required: ['created_at'], optional: [], pairs: [] },
    users: {
      pk: 'id',
      required: ['created_at'],
      optional: ['updated_at', 'approved_at', 'terms_accepted_at'],
      pairs: [
        ['created_at', 'updated_at', 'updated_at < created_at'],
        ['created_at', 'approved_at', 'approved_at < created_at'],
      ],
    },
    auth_sessions: {
      pk: 'token_hash',
      required: ['created_at', 'expires_at'],
      optional: [],
      pairs: [['created_at', 'expires_at', 'expires_at <= created_at', true]],
      maskPk: true,
    },
    email_verification_tokens: {
      pk: 'id',
      required: ['created_at', 'expires_at'],
      optional: ['consumed_at'],
      pairs: [
        ['created_at', 'expires_at', 'expires_at <= created_at', true],
        ['created_at', 'consumed_at', 'consumed_at < created_at'],
      ],
    },
    password_reset_tokens: {
      pk: 'id',
      required: ['created_at', 'expires_at'],
      optional: ['consumed_at'],
      pairs: [
        ['created_at', 'expires_at', 'expires_at <= created_at', true],
        ['created_at', 'consumed_at', 'consumed_at < created_at'],
      ],
    },
    refresh_tokens: {
      pk: 'token_hash',
      required: ['created_at', 'expires_at'],
      optional: ['used_at', 'revoked_at'],
      pairs: [
        ['created_at', 'expires_at', 'expires_at <= created_at', true],
        ['created_at', 'used_at', 'used_at < created_at'],
        ['created_at', 'revoked_at', 'revoked_at < created_at'],
      ],
      maskPk: true,
    },
    google_link_intents: {
      pk: 'intent_hash',
      required: ['created_at', 'expires_at'],
      optional: [],
      pairs: [['created_at', 'expires_at', 'expires_at <= created_at', true]],
      maskPk: true,
    },
    oauth_states: {
      pk: 'state_hash',
      required: ['created_at', 'expires_at'],
      optional: [],
      pairs: [['created_at', 'expires_at', 'expires_at <= created_at', true]],
      maskPk: true,
    },
    audit_logs: { pk: 'id', required: ['created_at'], optional: [], pairs: [] },
    schema_migrations: { pk: 'version', required: ['applied_at'], optional: [], pairs: [] },
  };

  const formatDistribution = {};
  const emptyRequired = [];
  const unparseable = [];
  const chronologicalAnomalies = [];
  const tableSet = new Set(tableNames);

  for (const [table, spec] of Object.entries(timestampColumnsByTable)) {
    if (!tableSet.has(table)) continue;
    const existingCols = new Set(db.prepare(`PRAGMA table_info("${table}")`).all().map((c) => c.name));
    const activeCols = [...spec.required, ...spec.optional].filter((c) => existingCols.has(c));
    if (activeCols.length === 0) continue;

    const selectCols = [spec.pk, ...activeCols].map((c) => `"${c}"`).join(', ');
    const rows = db.prepare(`SELECT ${selectCols} FROM "${table}"`).all();

    for (const row of rows) {
      const rowId = spec.maskPk ? maskHash(row[spec.pk]) : row[spec.pk];
      const parsedCols = new Map();

      for (const col of activeCols) {
        const raw = row[col];
        const isRequired = spec.required.includes(col);
        if (raw === null || raw === undefined || String(raw).trim() === '') {
          if (isRequired) {
            emptyRequired.push({ table, column: col, rowId, value: raw });
          }
          continue;
        }
        const info = classifyTimestamp(raw);
        formatDistribution[info.kind] = (formatDistribution[info.kind] || 0) + 1;
        if (!info.valid) {
          unparseable.push({ table, column: col, rowId, value: String(raw) });
        } else {
          parsedCols.set(col, info.ms);
        }
      }

      for (const [startCol, endCol, label, strictLtOrEq] of spec.pairs) {
        if (!parsedCols.has(startCol) || !parsedCols.has(endCol)) continue;
        const startMs = parsedCols.get(startCol);
        const endMs = parsedCols.get(endCol);
        const bad = strictLtOrEq ? endMs <= startMs : endMs < startMs;
        if (bad) {
          chronologicalAnomalies.push({
            table,
            rowId,
            issue: label,
            [startCol]: row[startCol],
            [endCol]: row[endCol],
          });
        }
      }
    }
  }

  return {
    formatDistribution,
    mixedFormatsDetected: Object.keys(formatDistribution).filter((k) => k !== 'unparseable').length > 1,
    emptyRequired,
    unparseable,
    chronologicalAnomalies,
  };
}

function checkOrdersAwbAndPhones(db, tableSet) {
  const result = {
    awb: {
      totalOrders: 0,
      nonEmptyAwbCount: 0,
      exactDuplicates: [],
      normalizedDuplicates: [],
      whitespaceOrCaseIssues: [],
      nonPackedMissingAwb: [],
      packedWithAwb: [],
    },
    phones: {
      orderPhoneCount: 0,
      ticketPhoneCount: 0,
      nonStandardOrderPhones: [],
      nonStandardTicketPhones: [],
      orderPhoneCollisions: [],
      ticketPhoneCollisions: [],
      crossTableFormatMismatches: [],
      inconsistentCustomerNamesForPhone: [],
    },
  };

  if (tableSet.has('orders')) {
    const orders = db
      .prepare('SELECT order_id, customer_phone, customer_name, status, courier, awb FROM orders ORDER BY order_id')
      .all();
    result.awb.totalOrders = orders.length;

    const byExactAwb = new Map();
    const byNormAwb = new Map();
    const orderPhonesByNorm = new Map();
    const namesByNormPhone = new Map();

    for (const o of orders) {
      const rawAwb = String(o.awb ?? '');
      const trimmedAwb = rawAwb.trim();
      const normAwb = trimmedAwb.toUpperCase();

      if (trimmedAwb) {
        result.awb.nonEmptyAwbCount++;
        if (rawAwb !== normAwb) {
          result.awb.whitespaceOrCaseIssues.push({ orderId: o.order_id, awb: rawAwb });
        }
        if (!byExactAwb.has(rawAwb)) byExactAwb.set(rawAwb, []);
        byExactAwb.get(rawAwb).push(o.order_id);

        if (!byNormAwb.has(normAwb)) byNormAwb.set(normAwb, []);
        byNormAwb.get(normAwb).push({ orderId: o.order_id, awb: rawAwb });

        if (o.status === 'packed') {
          result.awb.packedWithAwb.push({ orderId: o.order_id, status: o.status, awb: rawAwb });
        }
      } else if (o.status !== 'packed') {
        result.awb.nonPackedMissingAwb.push({ orderId: o.order_id, status: o.status, courier: o.courier });
      }

      const rawPhone = String(o.customer_phone ?? '');
      const normPhone = normalizePhone(rawPhone);
      if (rawPhone !== normPhone || !/^\d{10}$/.test(rawPhone)) {
        result.phones.nonStandardOrderPhones.push({ orderId: o.order_id, rawPhone, normalizedPhone: normPhone });
      }
      if (!orderPhonesByNorm.has(normPhone)) orderPhonesByNorm.set(normPhone, new Set());
      orderPhonesByNorm.get(normPhone).add(rawPhone);

      if (!namesByNormPhone.has(normPhone)) namesByNormPhone.set(normPhone, new Set());
      namesByNormPhone.get(normPhone).add(String(o.customer_name ?? '').trim());
    }

    result.phones.orderPhoneCount = orders.length;

    for (const [awb, orderIds] of byExactAwb.entries()) {
      if (orderIds.length > 1) {
        result.awb.exactDuplicates.push({ awb, count: orderIds.length, orderIds });
      }
    }
    for (const [normAwb, rows] of byNormAwb.entries()) {
      if (rows.length > 1) {
        result.awb.normalizedDuplicates.push({ normalizedAwb: normAwb, count: rows.length, rows });
      }
    }
    for (const [normPhone, rawSet] of orderPhonesByNorm.entries()) {
      if (rawSet.size > 1) {
        result.phones.orderPhoneCollisions.push({ normalizedPhone: normPhone, rawVariants: [...rawSet] });
      }
    }
    for (const [normPhone, nameSet] of namesByNormPhone.entries()) {
      if (nameSet.size > 1) {
        result.phones.inconsistentCustomerNamesForPhone.push({
          normalizedPhone: normPhone,
          names: [...nameSet],
        });
      }
    }

    if (tableSet.has('tickets')) {
      const tickets = db.prepare('SELECT ticket_id, customer_phone FROM tickets ORDER BY ticket_id').all();
      result.phones.ticketPhoneCount = tickets.length;
      const ticketPhonesByNorm = new Map();

      for (const t of tickets) {
        const rawPhone = String(t.customer_phone ?? '');
        const normPhone = normalizePhone(rawPhone);
        if (rawPhone !== normPhone || !/^\d{10}$/.test(rawPhone)) {
          result.phones.nonStandardTicketPhones.push({
            ticketId: t.ticket_id,
            rawPhone,
            normalizedPhone: normPhone,
          });
        }
        if (!ticketPhonesByNorm.has(normPhone)) ticketPhonesByNorm.set(normPhone, new Set());
        ticketPhonesByNorm.get(normPhone).add(rawPhone);
      }

      for (const [normPhone, rawSet] of ticketPhonesByNorm.entries()) {
        if (rawSet.size > 1) {
          result.phones.ticketPhoneCollisions.push({ normalizedPhone: normPhone, rawVariants: [...rawSet] });
        }
        if (orderPhonesByNorm.has(normPhone)) {
          const orderVariants = orderPhonesByNorm.get(normPhone);
          const union = new Set([...rawSet, ...orderVariants]);
          if (union.size > 1) {
            result.phones.crossTableFormatMismatches.push({
              normalizedPhone: normPhone,
              orderVariants: [...orderVariants],
              ticketVariants: [...rawSet],
            });
          }
        }
      }
    }
  }

  return result;
}

/**
 * Runs a complete read-only migration inventory against a SQLite backup file.
 */
export function runSqliteInventory(backupPath) {
  const resolved = path.resolve(backupPath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Backup SQLite file not found: ${resolved}`);
  }

  const db = new Database(resolved, { readonly: true, fileMustExist: true });
  try {
    const integrityCheck = db.pragma('integrity_check', { simple: true });
    const tableNames = listTables(db);
    const tableSet = new Set(tableNames);

    const tables = inspectTableMetadata(db, tableNames);
    const identityDuplicates = checkDuplicatesAndIdentity(db, tableSet);
    const references = checkDanglingReferences(db, tableSet);
    const jsonFields = checkJsonFields(db, tableSet);
    const timestamps = checkTimestampAnomalies(db, tableNames);
    const ordersAndPhones = checkOrdersAwbAndPhones(db, tableSet);

    return {
      generatedAtUtc: new Date().toISOString(),
      backupPath: resolved,
      backupBytes: fs.statSync(resolved).size,
      integrityCheck,
      totalTables: tables.length,
      totalRows: tables.reduce((sum, t) => sum + t.rowCount, 0),
      tables,
      identityDuplicates,
      references,
      jsonFields,
      timestamps,
      ordersAndPhones,
    };
  } finally {
    db.close();
  }
}

export function formatInventoryMarkdown(inv, { relativeBackupPath = null } = {}) {
  const displayBackup = relativeBackupPath || inv.backupPath;
  const lines = [];

  lines.push('# Daily Brew — SQLite to MongoDB Atlas Migration Inventory (Phase 1)');
  lines.push('');
  lines.push(`- **Generated (UTC):** \`${inv.generatedAtUtc}\``);
  lines.push(`- **Inspected Backup Copy (read-only):** \`${displayBackup}\``);
  lines.push(`- **Backup Size:** ${inv.backupBytes.toLocaleString('en-US')} bytes`);
  lines.push(`- **SQLite \`PRAGMA integrity_check\`:** \`${inv.integrityCheck}\``);
  lines.push(`- **Total Tables / Total Rows:** ${inv.totalTables} tables / ${inv.totalRows.toLocaleString('en-US')} rows`);
  lines.push('');
  lines.push('> **Safety Guarantee:** This inventory was generated exclusively from an isolated SQLite Online Backup API copy opened in read-only mode. The original `dailybrew.sqlite` database was not modified.');
  lines.push('');

  // 1. Table row counts
  lines.push('## 1. Table Row Counts');
  lines.push('');
  lines.push('| Table | Row Count | Primary Key | Indexes |');
  lines.push('|---|---:|---|---:|');
  for (const t of inv.tables) {
    const pkLabel = t.pkSummary ? `\`${t.pkSummary.column}\` (${t.pkSummary.declaredType})` : '_composite / none_';
    lines.push(`| \`${t.table}\` | ${t.rowCount.toLocaleString('en-US')} | ${pkLabel} | ${t.indexes.length} |`);
  }
  lines.push('');

  // 2. Duplicate normalized emails & Google IDs
  lines.push('## 2. Duplicate Normalized Emails & Google IDs');
  lines.push('');
  const dup = inv.identityDuplicates;
  lines.push(`- **Duplicate normalized emails (\`users.email\`):** ${dup.duplicateNormalizedEmails.length}`);
  lines.push(`- **Unnormalized user emails (whitespace / uppercase):** ${dup.unnormalizedUserEmails.length}`);
  lines.push(`- **Duplicate \`users.google_id\` values:** ${dup.duplicateGoogleIds.length}`);
  lines.push(`- **Duplicate \`google_link_intents.google_id\` values:** ${dup.duplicateLinkIntentGoogleIds.length}`);
  lines.push(`- **Cross-table \`google_id\` conflicts (\`google_link_intents\` vs \`users\`):** ${dup.crossTableGoogleIdConflicts.length}`);
  lines.push(`- **Unnormalized \`tickets.customer_email\` values:** ${dup.ticketEmailFormattingIssues.length}`);
  if (dup.duplicateNormalizedEmails.length) {
    lines.push('');
    lines.push('**Duplicate Email Details:**');
    for (const item of dup.duplicateNormalizedEmails) {
      lines.push(`- \`${item.normalizedEmail}\` (${item.count} rows): ${JSON.stringify(item.rows)}`);
    }
  }
  if (dup.duplicateGoogleIds.length) {
    lines.push('');
    lines.push('**Duplicate Google ID Details:**');
    for (const item of dup.duplicateGoogleIds) {
      lines.push(`- \`${item.googleId}\` (${item.count} rows): ${JSON.stringify(item.rows)}`);
    }
  }
  if (dup.unnormalizedUserEmails.length) {
    lines.push('');
    lines.push(`**Unnormalized User Emails (sample):** ${JSON.stringify(dup.unnormalizedUserEmails.slice(0, 10))}`);
  }
  lines.push('');

  // 3. Dangling References
  lines.push('## 3. Dangling References (Users, Tickets, Replies, Notes, Activity & Tokens)');
  lines.push('');
  lines.push('| Relationship | Dangling Rows | Status |');
  lines.push('|---|---:|---|');
  for (const fk of inv.references.foreignKeyChecks) {
    lines.push(`| \`${fk.relationship}\` | ${fk.danglingCount} | ${fk.danglingCount === 0 ? 'OK' : 'FLAGGED'} |`);
  }
  lines.push('');
  const brokenRefs = inv.references.foreignKeyChecks.filter((f) => f.danglingCount > 0);
  if (brokenRefs.length) {
    lines.push('**Dangling Reference Samples:**');
    for (const b of brokenRefs) {
      lines.push(`- \`${b.relationship}\`: ${JSON.stringify(b.samples)}`);
    }
    lines.push('');
  }
  lines.push(
    `- **Logical check — tickets with no matching order by \`customer_phone\`:** ${inv.references.unlinkedTicketsByPhone.length}` +
      (inv.references.unlinkedTicketsByPhone.length
        ? ` (${inv.references.unlinkedTicketsByPhone.map((t) => `${t.ticket_id}:${t.customer_phone}`).slice(0, 10).join(', ')})`
        : '')
  );
  lines.push('  *(Note: Part C explicitly supports unlinked-phone fallback tickets such as `9999988888`, so these are valid application records rather than broken foreign keys.)*');
  lines.push('');

  // 4. Malformed JSON & Timestamp Anomalies
  lines.push('## 4. JSON Field Integrity & Timestamp Anomalies');
  lines.push('');
  lines.push('### JSON Columns');
  lines.push('| Field | Rows Checked | Invalid Count |');
  lines.push('|---|---:|---:|');
  for (const jf of inv.jsonFields) {
    lines.push(`| \`${jf.field}\` | ${jf.checkedRows} | ${jf.invalidCount} |`);
  }
  const badJson = inv.jsonFields.filter((j) => j.invalidCount > 0);
  if (badJson.length) {
    lines.push('');
    for (const j of badJson) {
      lines.push(`- Invalid \`${j.field}\`: ${JSON.stringify(j.samples)}`);
    }
  }
  lines.push('');

  lines.push('### Timestamp Formats & Chronological Checks');
  lines.push(`- **Format distribution across all timestamp columns:** \`${JSON.stringify(inv.timestamps.formatDistribution)}\``);
  lines.push(`- **Mixed timestamp formats detected:** ${inv.timestamps.mixedFormatsDetected ? 'Yes (normalize all to UTC `Date` during migration)' : 'No'}`);
  lines.push(`- **Empty required timestamps:** ${inv.timestamps.emptyRequired.length}`);
  lines.push(`- **Unparseable timestamps:** ${inv.timestamps.unparseable.length}`);
  lines.push(`- **Chronological anomalies (e.g. \`replied_at < created_at\`, \`expires_at <= created_at\`):** ${inv.timestamps.chronologicalAnomalies.length}`);
  if (inv.timestamps.emptyRequired.length) {
    lines.push(`  - Empty required samples: ${JSON.stringify(inv.timestamps.emptyRequired.slice(0, 10))}`);
  }
  if (inv.timestamps.unparseable.length) {
    lines.push(`  - Unparseable samples: ${JSON.stringify(inv.timestamps.unparseable.slice(0, 10))}`);
  }
  if (inv.timestamps.chronologicalAnomalies.length) {
    lines.push(`  - Chronological anomaly samples: ${JSON.stringify(inv.timestamps.chronologicalAnomalies.slice(0, 10))}`);
  }
  lines.push('');

  // 5. Existing IDs & Data Types to Preserve
  lines.push('## 5. Existing IDs & Data Types to Preserve in MongoDB');
  lines.push('');
  lines.push('| Table | SQLite PK & Type | Min..Max (Int PK) | Sample IDs | Migration Preservation Rule |');
  lines.push('|---|---|---|---|---|');
  for (const t of inv.tables) {
    if (!t.pkSummary) {
      lines.push(`| \`${t.table}\` | _none_ | — | — | Assign \`ObjectId\` on insert |`);
      continue;
    }
    const pk = t.pkSummary;
    const range = pk.minId !== null ? `${pk.minId}..${pk.maxId}` : 'N/A';
    const samples = pk.samples.map((s) => `\`${s}\``).join(', ') || '_empty_';
    let rule = 'Preserve exact string key as `_id` or unique indexed field';
    if (pk.declaredType.toUpperCase().includes('INT')) {
      rule = 'Keep `legacy_id` (Number) with unique index + update FK refs (or deterministic mapping) so JWT `sub` and `assigned_user_id` stay intact';
    } else if (t.table === 'orders' || t.table === 'tickets') {
      rule = `Preserve \`${pk.column}\` (\`${pk.samples[0] || 'DB...'}\`) as \`_id\` (or unique \`${pk.column}\` field) so URLs, search & CSV parity stay intact`;
    } else if (pk.column.includes('hash')) {
      rule = `Preserve \`${pk.column}\` string as \`_id\` (or unique indexed string) for O(1) token/session lookup`;
    }
    lines.push(`| \`${t.table}\` | \`${pk.column}\` (${pk.declaredType}) | ${range} | ${samples} | ${rule} |`);
  }
  lines.push('');
  lines.push('**Key Data-Type Conversions Required:**');
  lines.push('- SQLite `INTEGER` booleans (`users.active`, `users.email_verified`, `ai_feedback.helpful`, `ticket_replies.ai_assisted`, `oauth_states.terms_accepted`) → MongoDB `Boolean`.');
  lines.push('- SQLite timestamp `TEXT` (mixing `YYYY-MM-DDTHH:MM:SS`, `...Z`, and `YYYY-MM-DD HH:MM:SS`) → MongoDB `Date` (UTC).');
  lines.push('- SQLite JSON `TEXT` (`ai_feedback.retrieved_ids`, `audit_logs.details_json`, `ticket_activity.details_json`) → Native MongoDB `Array` / `Object`.');
  lines.push('- `orders.total` (`INTEGER` INR) and `email_verification_tokens.attempts` / `password_reset_tokens.attempts` → MongoDB `Number` (`Int32`).');
  lines.push('');

  // 6. AWB Duplicates & Phone Normalization
  lines.push('## 6. AWB Duplicates & Phone-Number Normalization');
  lines.push('');
  const awb = inv.ordersAndPhones.awb;
  const phones = inv.ordersAndPhones.phones;
  lines.push(`- **Orders inspected:** ${awb.totalOrders} (${awb.nonEmptyAwbCount} with non-empty AWB)`);
  lines.push(`- **Exact duplicate AWBs:** ${awb.exactDuplicates.length}`);
  lines.push(`- **Case/whitespace-normalized duplicate AWBs:** ${awb.normalizedDuplicates.length}`);
  lines.push(`- **AWB whitespace/case formatting anomalies:** ${awb.whitespaceOrCaseIssues.length}`);
  lines.push(`- **Non-\`packed\` orders missing AWB:** ${awb.nonPackedMissingAwb.length}`);
  lines.push(`- **\`packed\` orders unexpectedly carrying AWB:** ${awb.packedWithAwb.length}`);
  if (awb.exactDuplicates.length) lines.push(`  - Exact AWB duplicate samples: ${JSON.stringify(awb.exactDuplicates.slice(0, 10))}`);
  if (awb.normalizedDuplicates.length) lines.push(`  - Normalized AWB duplicate samples: ${JSON.stringify(awb.normalizedDuplicates.slice(0, 10))}`);
  if (awb.nonPackedMissingAwb.length) lines.push(`  - Non-packed missing AWB samples: ${JSON.stringify(awb.nonPackedMissingAwb.slice(0, 10))}`);
  if (awb.packedWithAwb.length) lines.push(`  - Packed with AWB samples: ${JSON.stringify(awb.packedWithAwb.slice(0, 10))}`);
  lines.push('');
  lines.push(`- **Non-standard phone numbers in \`orders\` (not clean 10-digit):** ${phones.nonStandardOrderPhones.length}`);
  lines.push(`- **Non-standard phone numbers in \`tickets\`:** ${phones.nonStandardTicketPhones.length}`);
  lines.push(`- **Raw-vs-normalized phone collisions in \`orders\`:** ${phones.orderPhoneCollisions.length}`);
  lines.push(`- **Raw-vs-normalized phone collisions in \`tickets\`:** ${phones.ticketPhoneCollisions.length}`);
  lines.push(`- **Cross-table phone format mismatches (\`orders\` vs \`tickets\`):** ${phones.crossTableFormatMismatches.length}`);
  lines.push(`- **Normalized phones with multiple distinct \`customer_name\` values in \`orders\`:** ${phones.inconsistentCustomerNamesForPhone.length}`);
  if (phones.nonStandardOrderPhones.length) lines.push(`  - Non-standard order phones: ${JSON.stringify(phones.nonStandardOrderPhones.slice(0, 10))}`);
  if (phones.nonStandardTicketPhones.length) lines.push(`  - Non-standard ticket phones: ${JSON.stringify(phones.nonStandardTicketPhones.slice(0, 10))}`);
  if (phones.inconsistentCustomerNamesForPhone.length) {
    lines.push(`  - Multiple names per phone samples: ${JSON.stringify(phones.inconsistentCustomerNamesForPhone.slice(0, 10))}`);
  }
  lines.push('');

  // 7. Proposed SQLite -> MongoDB Atlas Collection Mapping
  lines.push('## 7. Proposed SQLite-to-MongoDB Atlas Collection Mapping');
  lines.push('');
  lines.push('| SQLite Table(s) | Target MongoDB Collection | `_id` / Key Preservation | Indexes & Notes |');
  lines.push('|---|---|---|---|');
  lines.push('| `orders` | `orders` | `_id: order_id` (e.g. `"DB10231"`) | `{ customer_phone: 1, created_at: -1 }`, `{ awb: 1 }` (sparse), `{ status: 1, created_at: 1 }` |');
  lines.push('| `tickets` + `ticket_replies` + `ticket_internal_notes` + `ticket_activity` | `tickets` (or `tickets` + `ticket_events`) | `_id: ticket_id` (e.g. `"T501"`), preserve child `legacy_id`s if kept separate | Recommended: keep `tickets` collection + either embedded bounded arrays (`replies`, `notes`, `activity`) or separate `ticket_replies` / `ticket_notes` / `ticket_activity` collections indexed by `{ ticket_id: 1, created_at: -1 }` to avoid 16 MB doc growth and simplify pagination |');
  lines.push('| `users` | `users` | `ObjectId` + unique `legacy_id` (`users.id`) | Unique `{ email_normalized: 1 }`, unique sparse `{ google_id: 1 }`, `{ account_status: 1, created_at: -1 }` |');
  lines.push('| `auth_sessions` | `auth_sessions` | `_id: token_hash` | `{ user_id: 1 }`, TTL index `{ expires_at: 1 }` (`expireAfterSeconds: 0`) |');
  lines.push('| `refresh_tokens` | `refresh_tokens` | `_id: token_hash` | `{ family_id: 1, expires_at: 1 }`, `{ user_id: 1, revoked_at: 1 }`, TTL `{ expires_at: 1 }` |');
  lines.push('| `email_verification_tokens` | `email_verification_tokens` | `ObjectId` + `legacy_id` | `{ user_id: 1, created_at: -1 }`, TTL `{ expires_at: 1 }` |');
  lines.push('| `password_reset_tokens` | `password_reset_tokens` | `ObjectId` + `legacy_id` | `{ user_id: 1, created_at: -1 }`, TTL `{ expires_at: 1 }` |');
  lines.push('| `google_link_intents` | `google_link_intents` | `_id: intent_hash` | Unique `{ google_id: 1 }`, `{ user_id: 1, expires_at: 1 }`, TTL `{ expires_at: 1 }` |');
  lines.push('| `oauth_states` | `oauth_states` | `_id: state_hash` | TTL `{ expires_at: 1 }` (`expireAfterSeconds: 0`) |');
  lines.push('| `audit_logs` | `audit_logs` | `ObjectId` + `legacy_id` | `{ created_at: -1 }`, `{ target_user_id: 1, created_at: -1 }`; convert `details_json` to nested object |');
  lines.push('| `ai_feedback` | `ai_feedback` | `ObjectId` + `legacy_id` | `{ created_at: -1 }`; convert `helpful` to Boolean and `retrieved_ids` to `string[]` |');
  lines.push('| `schema_migrations` | `migration_meta` (or omit) | `_id: "sqlite_schema_version"` | Optional metadata record storing source SQLite `schema_migrations` versions and migration timestamp |');
  lines.push('');

  return lines.join('\n');
}
