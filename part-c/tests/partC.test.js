import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase } from '../src/db.js';
import { seedDatabase } from '../scripts/seedDb.js';
import { createApp } from '../src/app.js';
import { parseCsv } from '../src/csv.js';
import { buildSuggestedReply } from '../src/services/replyTemplates.js';

const REF_DATE = new Date('2026-12-08T12:00:00');

function createTestContext() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dailybrew-partc-'));
  const dbPath = path.join(tmpDir, 'test.sqlite');
  const seedInfo = seedDatabase({ dbPath });
  const db = openDatabase(dbPath);
  const app = createApp(db, { getReferenceDate: () => REF_DATE });
  return { tmpDir, dbPath, seedInfo, db, app };
}

async function withServer(app, fn) {
  // Bind to loopback explicitly; unrestricted interface binding is unavailable
  // in some sandboxed test runners and is unnecessary for local API tests.
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    await fn(baseUrl);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('CSV parsing handles quoted commas and seeding preserves sample rows + creates indexes', () => {
  const parsed = parseCsv(
    'id,items,total\nDB1,"Cold Brew 6-pack x1, Beans x1",939\nDB2,"Instant ""Gold"" x2",498\n'
  );
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].items, 'Cold Brew 6-pack x1, Beans x1');
  assert.equal(parsed[1].items, 'Instant "Gold" x2');

  const ctx = createTestContext();
  try {
    assert.equal(ctx.seedInfo.ordersImported, 1000);
    assert.ok(ctx.seedInfo.ticketsImported >= 2);

    const db10231 = ctx.db.prepare('SELECT * FROM orders WHERE order_id = ?').get('DB10231');
    assert.equal(db10231.customer_name, 'Asha R');
    assert.equal(db10231.status, 'shipped');
    assert.equal(db10231.awb, 'DL883201');

    const db10233 = ctx.db.prepare('SELECT * FROM orders WHERE order_id = ?').get('DB10233');
    assert.equal(db10233.status, 'packed');
    assert.equal(db10233.awb, '');

    const t501 = ctx.db.prepare('SELECT * FROM tickets WHERE ticket_id = ?').get('T501');
    assert.equal(t501.customer_phone, '9876500011');
    assert.equal(t501.channel, 'whatsapp');

    const indexes = ctx.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_%'")
      .all()
      .map((r) => r.name);
    assert.ok(indexes.includes('idx_orders_phone_created'));
    assert.ok(indexes.includes('idx_orders_awb'));
    assert.ok(indexes.includes('idx_tickets_phone_status'));
  } finally {
    ctx.db.close();
    fs.rmSync(ctx.tmpDir, { recursive: true, force: true });
  }
});

test('Search works by phone, order ID, and AWB and returns all customer orders newest first', async () => {
  const ctx = createTestContext();
  try {
    await withServer(ctx.app, async (baseUrl) => {
      // 1. Phone lookup (+91 prefix normalization)
      const phoneRes = await fetch(`${baseUrl}/api/orders/search?q=${encodeURIComponent('+91 9876500011')}`);
      assert.equal(phoneRes.status, 200);
      const phoneBody = await phoneRes.json();
      assert.equal(phoneBody.found, true);
      assert.equal(phoneBody.matchedBy, 'phone');
      assert.ok(phoneBody.orders.length >= 2);

      // Verify newest-first ordering
      for (let i = 1; i < phoneBody.orders.length; i++) {
        assert.ok(
          phoneBody.orders[i - 1].created_at >= phoneBody.orders[i].created_at,
          'Orders must be sorted newest first'
        );
      }

      // 2. Order ID lookup (case-insensitive) -> still returns ALL orders for Asha R
      const idRes = await fetch(`${baseUrl}/api/orders/search?q=db10231`);
      const idBody = await idRes.json();
      assert.equal(idBody.found, true);
      assert.equal(idBody.matchedBy, 'order_id');
      assert.equal(idBody.matchedOrderId, 'DB10231');
      assert.equal(idBody.orders.length, phoneBody.orders.length);

      // 3. AWB lookup -> resolves Meera S (DB10234) and all her orders
      const awbRes = await fetch(`${baseUrl}/api/orders/search?q=dl883355`);
      const awbBody = await awbRes.json();
      assert.equal(awbBody.found, true);
      assert.equal(awbBody.matchedBy, 'awb');
      assert.equal(awbBody.matchedOrderId, 'DB10234');
      assert.ok(awbBody.orders.some((o) => o.order_id === 'DB10234'));

      // 4. Unknown query returns found: false cleanly
      const missRes = await fetch(`${baseUrl}/api/orders/search?q=DB999999`);
      assert.equal(missRes.status, 200);
      const missBody = await missRes.json();
      assert.equal(missBody.found, false);
      assert.deepEqual(missBody.orders, []);
    });
  } finally {
    ctx.db.close();
    fs.rmSync(ctx.tmpDir, { recursive: true, force: true });
  }
});

test('Suggested replies cover all 4 order statuses and missing-order fallback without unsupported promises', () => {
  const baseOrder = {
    order_id: 'DB90001',
    customer_name: 'Kiran M',
    created_at: '2026-12-06T10:00:00',
    courier: 'Delhivery',
    awb: 'DL123456',
    pincode: '560034',
    items: 'Cold Brew 6-pack x1',
  };

  const packed = buildSuggestedReply({
    customerPhone: '9876500001',
    latestOrder: { ...baseOrder, status: 'packed', courier: '', awb: '' },
  });
  assert.ok(packed.includes('packed'));
  assert.ok(packed.includes('DB90001'));

  const shippedFresh = buildSuggestedReply({
    customerPhone: '9876500001',
    latestOrder: { ...baseOrder, status: 'shipped' },
    isStaleShipment: false,
  });
  assert.ok(shippedFresh.includes('Delhivery') && shippedFresh.includes('DL123456'));

  const shippedStale = buildSuggestedReply({
    customerPhone: '9876500001',
    latestOrder: { ...baseOrder, status: 'shipped', created_at: '2026-11-20T10:00:00' },
    isStaleShipment: true,
  });
  assert.ok(shippedStale.toLowerCase().includes('escalating'));

  const delivered = buildSuggestedReply({
    customerPhone: '9876500001',
    latestOrder: { ...baseOrder, status: 'delivered' },
  });
  assert.ok(delivered.includes('delivered') && delivered.includes('560034'));

  const returned = buildSuggestedReply({
    customerPhone: '9876500001',
    latestOrder: { ...baseOrder, status: 'returned' },
  });
  assert.ok(returned.includes('returned'));

  const missing = buildSuggestedReply({
    customerPhone: '9999988888',
    latestOrder: null,
  });
  assert.ok(missing.includes('9999988888') && missing.toLowerCase().includes('order id'));

  // Ensure no unsupported refund/replacement/date promises
  for (const text of [packed, shippedFresh, shippedStale, delivered, returned, missing]) {
    assert.equal(/\bfree replacement\b/i.test(text), false);
    assert.equal(/\brefund within\b/i.test(text), false);
  }
});

test('Flags detect delayed shipments (>7 days) and customers with >1 open ticket', async () => {
  const ctx = createTestContext();
  try {
    // Insert controlled edge cases: one 2-day-old shipped order (NOT flagged) and one 10-day-old delivered order (NOT flagged)
    ctx.db
      .prepare(
        `INSERT INTO orders (order_id, customer_phone, customer_name, created_at, status, courier, awb, pincode, items, total)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run('DB99901', '9000000001', 'Fresh Ship', '2026-12-06T10:00:00', 'shipped', 'BlueDart', 'BD99901', '560001', 'Beans 250g x1', 399);

    ctx.db
      .prepare(
        `INSERT INTO orders (order_id, customer_phone, customer_name, created_at, status, courier, awb, pincode, items, total)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run('DB99902', '9000000002', 'Old Delivered', '2026-11-15T10:00:00', 'delivered', 'Delhivery', 'DL99902', '560001', 'Beans 250g x1', 399);

    await withServer(ctx.app, async (baseUrl) => {
      const res = await fetch(`${baseUrl}/api/flags?days=7`);
      assert.equal(res.status, 200);
      const flags = await res.json();

      const staleIds = new Set(flags.staleShipments.map((o) => o.order_id));
      assert.ok(staleIds.has('DB10231'), 'DB10231 (Nov 20 shipped) must be flagged as >7 days');
      assert.equal(staleIds.has('DB99901'), false, '2-day-old shipped order must NOT be flagged');
      assert.equal(staleIds.has('DB99902'), false, 'Delivered order must NOT be flagged');
      assert.equal(staleIds.has('DB10233'), false, 'Packed order must NOT be flagged');
      assert.equal(staleIds.has('DB10234'), false, 'Returned order must NOT be flagged');

      const repeatPhones = new Set(flags.repeatOpenTicketCustomers.map((c) => c.customer_phone));
      assert.ok(repeatPhones.has('9876500011'), 'Customer with >1 open ticket must be flagged');
      assert.ok(flags.repeatOpenTicketCustomers.every((c) => c.open_count > 1));
    });
  } finally {
    ctx.db.close();
    fs.rmSync(ctx.tmpDir, { recursive: true, force: true });
  }
});

test('Ticket list includes missing-order fallback and reply endpoint edits/persists/resolves + validates errors', async () => {
  const ctx = createTestContext();
  try {
    await withServer(ctx.app, async (baseUrl) => {
      // Verify dashboard HTML & health endpoint are served cleanly
      const homeRes = await fetch(`${baseUrl}/`);
      assert.equal(homeRes.status, 200);
      const homeHtml = await homeRes.text();
      assert.ok(homeHtml.includes('Daily Brew Support Desk'));

      const healthRes = await fetch(`${baseUrl}/api/health`);
      assert.equal(healthRes.status, 200);
      const healthBody = await healthRes.json();
      assert.equal(healthBody.ok, true);
      assert.equal(healthBody.counts.orders, 1000);

      // Check open tickets include missing-order ticket T... for 9999988888
      const listRes = await fetch(`${baseUrl}/api/tickets?status=open`);
      assert.equal(listRes.status, 200);
      const listBody = await listRes.json();
      const missingOrderTicket = listBody.tickets.find((t) => t.customer_phone === '9999988888');
      assert.ok(missingOrderTicket, 'Expected missing-order fallback ticket');
      assert.equal(missingOrderTicket.flags.missingOrder, true);
      assert.ok(missingOrderTicket.suggestedReply.includes('9999988888'));

      // Edit and save reply on T501 without resolving first
      const editRes = await fetch(`${baseUrl}/api/tickets/T501/reply`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          replyText: 'Edited draft: Hi Asha, checking DB10233 with our team now.',
          markResolved: false,
        }),
      });
      assert.equal(editRes.status, 200);
      const editBody = await editRes.json();
      assert.equal(editBody.ticket.status, 'open');
      assert.equal(editBody.ticket.sent_reply, 'Edited draft: Hi Asha, checking DB10233 with our team now.');

      // Now send final reply and resolve T501
      const resolveRes = await fetch(`${baseUrl}/api/tickets/T501/reply`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          replyText: 'Hi Asha, your order update has been shared.',
          markResolved: true,
        }),
      });
      assert.equal(resolveRes.status, 200);
      const resolveBody = await resolveRes.json();
      assert.equal(resolveBody.ticket.status, 'resolved');
      assert.ok(resolveBody.ticket.replied_at);

      // Verify persistence in DB via /api/tickets?status=resolved
      const resolvedList = await (await fetch(`${baseUrl}/api/tickets?status=resolved`)).json();
      const savedT501 = resolvedList.tickets.find((t) => t.ticket_id === 'T501');
      assert.equal(savedT501.sent_reply, 'Hi Asha, your order update has been shared.');

      // Error handling checks
      const emptySearch = await fetch(`${baseUrl}/api/orders/search?q=`);
      assert.equal(emptySearch.status, 400);

      const badStatus = await fetch(`${baseUrl}/api/tickets?status=invalid`);
      assert.equal(badStatus.status, 400);

      const badDays = await fetch(`${baseUrl}/api/flags?days=-5`);
      assert.equal(badDays.status, 400);

      const emptyReply = await fetch(`${baseUrl}/api/tickets/T502/reply`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ replyText: '   ' }),
      });
      assert.equal(emptyReply.status, 400);

      const unknownTicket = await fetch(`${baseUrl}/api/tickets/T99999/reply`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ replyText: 'Hello' }),
      });
      assert.equal(unknownTicket.status, 404);
    });
  } finally {
    ctx.db.close();
    fs.rmSync(ctx.tmpDir, { recursive: true, force: true });
  }
});
