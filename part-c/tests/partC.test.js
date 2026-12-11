import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { openDatabase } from '../src/db.js';
import { seedDatabase } from '../scripts/seedDb.js';
import { createApp } from '../src/app.js';
import { parseCsv } from '../src/csv.js';
import { buildSuggestedReply } from '../src/services/replyTemplates.js';
import { getOverview, listOrders, listCustomers, getCustomer, getAnalytics, searchKnowledgeBase } from '../src/services/intelligenceService.js';
import { addInternalNote, getTicketActivity, listTicketReplies, listTickets, saveTicketReply, updateTicket } from '../src/services/ticketService.js';

const REF_DATE = new Date('2026-12-08T12:00:00');

function createTestContext() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dailybrew-partc-'));
  const dbPath = path.join(tmpDir, 'test.sqlite');
  const seedInfo = seedDatabase({ dbPath });
  const db = openDatabase(dbPath);
  const app = createApp(db, { getReferenceDate: () => REF_DATE, authDisabledForTests: true });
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

      // Search values are treated as data, never as SQL syntax.
      const injectionRes = await fetch(`${baseUrl}/api/orders/search?q=${encodeURIComponent("' OR 1=1 --")}`);
      assert.equal(injectionRes.status, 200);
      const injectionBody = await injectionRes.json();
      assert.equal(injectionBody.found, false);
      assert.deepEqual(injectionBody.orders, []);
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
      assert.ok(homeHtml.includes('Customer Support &amp; Intelligence'));

      const healthRes = await fetch(`${baseUrl}/api/health`);
      assert.equal(healthRes.status, 200);
      const healthBody = await healthRes.json();
      assert.equal(healthBody.ok, true);
      assert.equal(healthBody.counts.orders, 1000);

      const overview=await (await fetch(`${baseUrl}/api/overview`)).json();
      assert.equal(overview.metrics.total_orders,1000);
      assert.equal(overview.metrics.revenue,ctx.db.prepare('SELECT SUM(total) n FROM orders').get().n);
      const page=await (await fetch(`${baseUrl}/api/orders?page=1&limit=7&status=delivered`)).json();
      assert.equal(page.orders.length,7); assert.ok(page.orders.every(o=>o.status==='delivered'));
      const customers=await (await fetch(`${baseUrl}/api/customers?q=DB10231`)).json();
      assert.ok(customers.customers.some(c=>c.phone==='9876500011'));
      const profile=await (await fetch(`${baseUrl}/api/customers/9876500011`)).json();
      assert.equal(profile.profile.total_orders,customers.customers.find(c=>c.phone==='9876500011').total_orders);
      const kb=await (await fetch(`${baseUrl}/api/knowledge-base?q=caffeine`)).json();
      assert.ok(kb.entries.some(e=>e.id==='kb-005'));
      const badFeedback=await fetch(`${baseUrl}/api/brew-buddy/feedback`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({question:'x',answer:'y',helpful:'yes'})});
      assert.equal(badFeedback.status,400);
      const feedback=await fetch(`${baseUrl}/api/brew-buddy/feedback`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({question:'How to brew?',answer:'Use cold water.',helpful:true,retrieved_ids:['kb-002']})});
      assert.equal(feedback.status,201);
      const aiMetrics=await (await fetch(`${baseUrl}/api/analytics`)).json();
      assert.equal(aiMetrics.ai.feedback_count,1);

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
      const history=await (await fetch(`${baseUrl}/api/tickets/T501/replies`)).json();
      assert.equal(history.replies.length,2);
      const reopen=await fetch(`${baseUrl}/api/tickets/T501/reply`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({replyText:'Reopen for follow-up',statusAfter:'open'})});
      assert.equal((await reopen.json()).ticket.status,'open');
      const invalidStatus=await fetch(`${baseUrl}/api/tickets/T501/reply`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({replyText:'Bad status',statusAfter:'pending'})});
      assert.equal(invalidStatus.status,400);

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

test('Overview, paginated order filters, and real database metrics return consistent records', () => {
  const ctx=createTestContext();
  try {
    const overview=getOverview(ctx.db,{referenceDate:REF_DATE});
    assert.equal(overview.metrics.total_orders,1000);
    assert.equal(overview.metrics.revenue,ctx.db.prepare('SELECT SUM(total) n FROM orders').get().n);
    assert.equal(overview.metrics.open_tickets,ctx.db.prepare("SELECT COUNT(*) n FROM tickets WHERE status='open'").get().n);
    assert.ok(overview.orders_by_status.reduce((n,x)=>n+x.count,0)===1000);
    assert.equal(overview.recent_orders.length,5);
    assert.equal(overview.recent_tickets.length,5);
    assert.ok(overview.recent_tickets.every((ticket)=>ticket.customer_phone && ticket.ticket_id));
    const first=listOrders(ctx.db,{page:1,limit:10,referenceDate:REF_DATE});
    assert.equal(first.orders.length,10); assert.equal(first.total,1000); assert.ok(first.orders[0].created_at>=first.orders[1].created_at);
    const second=listOrders(ctx.db,{page:2,limit:10,referenceDate:REF_DATE}); assert.notEqual(first.orders[0].order_id,second.orders[0].order_id);
    const delivered=listOrders(ctx.db,{status:'delivered',limit:100,referenceDate:REF_DATE}); assert.ok(delivered.orders.every(o=>o.status==='delivered'));
    const delayed=listOrders(ctx.db,{delayed:true,referenceDate:REF_DATE}); assert.ok(delayed.orders.every(o=>o.status==='shipped'&&o.is_stale_shipment));
  } finally {ctx.db.close();fs.rmSync(ctx.tmpDir,{recursive:true,force:true});}
});

test('Customer aggregation, profile history, and search use actual orders and tickets', () => {
  const ctx=createTestContext();
  try {
    const found=listCustomers(ctx.db,{q:'DB10231',referenceDate:REF_DATE});
    assert.ok(found.customers.some(c=>c.phone==='9876500011'));
    const customer=found.customers.find(c=>c.phone==='9876500011');
    assert.ok(customer.total_orders>=2); assert.ok(customer.repeat_customer);
    const profile=getCustomer(ctx.db,'+91 9876500011');
    assert.equal(profile.profile.phone,'9876500011');
    assert.equal(profile.orders[0].order_id,ctx.db.prepare('SELECT order_id FROM orders WHERE customer_phone=? ORDER BY created_at DESC LIMIT 1').get('9876500011').order_id);
    assert.ok(profile.tickets.some(t=>t.ticket_id==='T501'));
    assert.ok(profile.timeline.some((event)=>event.order_id==='DB10231'));
    assert.ok(profile.timeline.some((event)=>event.ticket_id==='T501'));
    assert.equal(profile.profile.email,null);
    ctx.db.prepare('UPDATE tickets SET customer_email=? WHERE ticket_id=?').run('asha@example.test','T501');
    assert.equal(getCustomer(ctx.db,'9876500011').profile.email,'asha@example.test');
    assert.ok(listCustomers(ctx.db,{q:'asha@example.test'}).customers.some((c)=>c.phone==='9876500011'));
    const ticketOnly=getCustomer(ctx.db,'9999988888');
    assert.equal(ticketOnly.profile.total_orders,0);
    assert.equal(ticketOnly.profile.total_tickets,1);
    const duplicateNamePhone='9123456789';
    ctx.db.prepare(`INSERT INTO orders(order_id,customer_phone,customer_name,created_at,status,courier,awb,pincode,items,total) VALUES('DBDUP001',?,'Asha R','2026-12-07T00:00:00','packed','','','400001','Beans x1',1)`).run(duplicateNamePhone);
    assert.equal(getCustomer(ctx.db,duplicateNamePhone).profile.total_orders,1);
    assert.notEqual(getCustomer(ctx.db,'9876500011').profile.total_spend,getCustomer(ctx.db,duplicateNamePhone).profile.total_spend);
    assert.equal(getCustomer(ctx.db,'9999999999'),null);
  } finally {ctx.db.close();fs.rmSync(ctx.tmpDir,{recursive:true,force:true});}
});

test('Analytics reports saved evaluation completion accurately and knowledge search stays linked to JSON KB', () => {
  const ctx=createTestContext();
  try {
    const analytics=getAnalytics(ctx.db,{referenceDate:REF_DATE});
    assert.equal(analytics.business.total_orders,1000);
    assert.equal(analytics.tickets_by_status.reduce((n,x)=>n+x.count,0),ctx.db.prepare('SELECT COUNT(*) n FROM tickets').get().n);
    assert.equal(analytics.tickets_by_category.reduce((n,x)=>n+x.count,0),ctx.db.prepare('SELECT COUNT(*) n FROM tickets').get().n);
    assert.ok(analytics.business.delivery_rate_pct>=0 && analytics.business.delivery_rate_pct<=100);
    for(const version of ['baseline','optimized']) assert.ok(analytics.ai.results[version].recorded<=15 && analytics.ai.results[version].successes<=analytics.ai.results[version].recorded);
    const entries=searchKnowledgeBase(ctx.db,{q:'caffeine'});
    assert.ok(entries.length>0); assert.ok(entries.every(e=>e.used_by_brew_buddy&&e.text.toLowerCase().includes('caffeine')));
    assert.equal(searchKnowledgeBase(ctx.db,{category:'nonexistent'}).length,0);
  } finally {ctx.db.close();fs.rmSync(ctx.tmpDir,{recursive:true,force:true});}
});

test('Ticket rule priority is transparent and reply history persists each edit', () => {
  const ctx=createTestContext();
  try {
    const ticket=listTickets(ctx.db,{status:'open',referenceDate:REF_DATE}).find(t=>t.ticket_id==='T501');
    assert.equal(ticket.priority,'high'); assert.match(ticket.priorityReason,/multiple open|escalation|shipped/i);
    assert.equal(Date.parse(ticket.sla_due_at),Date.parse(ticket.created_at)+8*60*60*1000);
    saveTicketReply(ctx.db,'T501',{replyText:'First draft saved',markResolved:false,referenceDate:REF_DATE});
    saveTicketReply(ctx.db,'T501',{replyText:'Final reply sent',markResolved:true,referenceDate:new Date('2026-12-09T12:00:00')});
    const history=listTicketReplies(ctx.db,'T501');
    assert.equal(history.length,2); assert.equal(history[0].reply_text,'Final reply sent'); assert.equal(history[0].status_after,'resolved');
  } finally {ctx.db.close();fs.rmSync(ctx.tmpDir,{recursive:true,force:true});}
});

test('Ticket workflow supports priority, assignment, four statuses, internal notes, activity, and overdue SLA', () => {
  const ctx=createTestContext();
  try {
    const stamp='2026-12-08T00:00:00.000Z';
    const agent=ctx.db.prepare(`INSERT INTO users(email,display_name,full_name,password_hash,role,created_at,updated_at,account_status,email_verified,active)
      VALUES('agent@dailybrew.test','Agent','Agent','hash','support_agent',?,?,'approved',1,1)`).run(stamp,stamp);
    const ticket=updateTicket(ctx.db,'T502',{actorId:Number(agent.lastInsertRowid),status:'in_progress',priority:'urgent',assignedUserId:Number(agent.lastInsertRowid),referenceDate:REF_DATE,slaHours:{urgent:4}});
    assert.equal(ticket.workflow_status,'in_progress');
    assert.equal(ticket.priority,'urgent');
    assert.equal(ticket.assigned_user_id,Number(agent.lastInsertRowid));
    assert.equal(ticket.sla_overdue,true);
    const note=addInternalNote(ctx.db,'T502',{noteText:'Check the order record before replying.',actorId:Number(agent.lastInsertRowid),referenceDate:REF_DATE});
    assert.equal(note.author_name,'Agent');
    saveTicketReply(ctx.db,'T502',{replyText:'We are checking the recorded order status.',statusAfter:'pending_customer',aiAssisted:true,actorId:Number(agent.lastInsertRowid),referenceDate:REF_DATE});
    const updated=updateTicket(ctx.db,'T502',{status:'resolved',referenceDate:REF_DATE});
    assert.equal(updated.status,'resolved');
    assert.equal(updated.workflow_status,'resolved');
    const activity=getTicketActivity(ctx.db,'T502');
    assert.ok(activity.some((event)=>event.type==='assignment_changed'));
    assert.ok(activity.some((event)=>event.type==='status_changed'));
    assert.ok(activity.some((event)=>event.internal&&event.message===note.note_text));
    assert.equal(listTicketReplies(ctx.db,'T502')[0].ai_assisted,true);
    assert.equal(listTickets(ctx.db,{status:'all',overdue:true,referenceDate:REF_DATE}).some((item)=>item.ticket_id==='T502'),false);
  } finally {ctx.db.close();fs.rmSync(ctx.tmpDir,{recursive:true,force:true});}
});

test('ticket workflow migration preserves legacy ticket rows and adds only operational metadata', (t) => {
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'daily-brew-ticket-migration-'));
  const filename=path.join(directory,'legacy.sqlite');
  t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
  const legacy=new Database(filename);
  legacy.exec(`CREATE TABLE tickets(ticket_id TEXT PRIMARY KEY,customer_phone TEXT NOT NULL,created_at TEXT NOT NULL,channel TEXT NOT NULL,message TEXT NOT NULL,status TEXT NOT NULL,sent_reply TEXT,replied_at TEXT);
    INSERT INTO tickets(ticket_id,customer_phone,created_at,channel,message,status) VALUES('TLEGACY1','9876500111','2026-12-01T10:00:00','email','Still waiting','open');
    INSERT INTO tickets(ticket_id,customer_phone,created_at,channel,message,status) VALUES('TLEGACY2','9876500222','2026-12-02T10:00:00','email','Done','resolved');`);
  legacy.close();
  const db=openDatabase(filename);
  t.after(()=>db.close());
  const rows=db.prepare('SELECT ticket_id,customer_phone,message,status,workflow_status,sla_due_at FROM tickets ORDER BY ticket_id').all();
  assert.equal(rows.length,2);
  assert.deepEqual(rows.map((row)=>[row.ticket_id,row.message,row.status,row.workflow_status]),[
    ['TLEGACY1','Still waiting','open','open'],['TLEGACY2','Done','resolved','resolved'],
  ]);
  assert.ok(rows.every((row)=>row.sla_due_at===null));
  assert.equal(db.prepare('SELECT COUNT(*) n FROM ticket_activity WHERE event_type=?').get('ticket_created').n,2);
  assert.ok(db.prepare('SELECT 1 FROM schema_migrations WHERE version=3').get());
});

test('AI ticket drafts send only one sanitized ticket and relevant order context and never save automatically', async () => {
  const ctx=createTestContext();
  try {
    let sentBody;
    let aiUnavailable=false;
    const app=createApp(ctx.db,{
      getReferenceDate:()=>REF_DATE,
      authDisabledForTests:true,
      ticketOptions:{
        answerUrl:'http://ai.test/answer',
        fetchImpl:async(_url,options)=>{
          if(aiUnavailable) throw new Error('test provider unavailable');
          sentBody=JSON.parse(options.body);
          return {ok:true,status:200,json:async()=>({answer:'I can see your order is shipped. Please allow us to check the latest carrier update.',sources:[{id:'kb-006',title:'Delivery tracking'}],relevance_label:'Strong KB match'})};
        },
      },
    });
    await withServer(app,async(baseUrl)=>{
      const response=await fetch(`${baseUrl}/api/tickets/T501/ai-draft`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({style:'empathetic'})});
      assert.equal(response.status,200);
      const result=await response.json();
      assert.equal(result.sources[0].id,'kb-006');
      const relatedOrder=ctx.db.prepare('SELECT order_id FROM orders WHERE customer_phone=? ORDER BY created_at DESC LIMIT 1').get('9876500011').order_id;
      assert.ok(sentBody.question.includes(relatedOrder));
      assert.doesNotMatch(sentBody.question,/9876500011/);
      assert.equal(ctx.db.prepare('SELECT COUNT(*) n FROM ticket_replies WHERE ticket_id=?').get('T501').n,0);
      const missing=await fetch(`${baseUrl}/api/tickets/T519/ai-draft`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({style:'detailed'})});
      assert.equal(missing.status,200);
      assert.match(sentBody.question,/No matching order facts/);
      const invalid=await fetch(`${baseUrl}/api/tickets/T501/ai-draft`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({style:'casual'})});
      assert.equal(invalid.status,400);
      aiUnavailable=true;
      const failure=await fetch(`${baseUrl}/api/tickets/T501/ai-draft`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({style:'concise'})});
      assert.equal(failure.status,503);
      assert.match((await failure.json()).error,/unavailable/i);
      assert.equal(ctx.db.prepare('SELECT COUNT(*) n FROM ticket_replies WHERE ticket_id=?').get('T501').n,0);
    });
  } finally {ctx.db.close();fs.rmSync(ctx.tmpDir,{recursive:true,force:true});}
});
