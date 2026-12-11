import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseCsv } from '../src/csv.js';
import { openDatabase, DEFAULT_DB_PATH } from '../src/db.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DATA_DIR = path.resolve(__dirname, '../data');

export function seedDatabase({
  dbPath = DEFAULT_DB_PATH,
  ordersCsvPath = path.join(DATA_DIR, 'orders.csv'),
  ticketsCsvPath = path.join(DATA_DIR, 'tickets.csv'),
} = {}) {
  const ordersRaw = fs.readFileSync(ordersCsvPath, 'utf-8');
  const ticketsRaw = fs.readFileSync(ticketsCsvPath, 'utf-8');

  const orders = parseCsv(ordersRaw);
  const tickets = parseCsv(ticketsRaw);

  const db = openDatabase(dbPath);

  const insertOrder = db.prepare(`
    INSERT OR IGNORE INTO orders (order_id, customer_phone, customer_name, created_at, status, courier, awb, pincode, items, total)
    VALUES (@order_id, @customer_phone, @customer_name, @created_at, @status, @courier, @awb, @pincode, @items, @total)
  `);

  const insertTicket = db.prepare(`
    INSERT OR IGNORE INTO tickets (ticket_id, customer_phone, created_at, channel, message, status, workflow_status, updated_at, sla_due_at)
    VALUES (@ticket_id, @customer_phone, @created_at, @channel, @message, @status, @status, @created_at, NULL)
  `);
  const insertTicketCreated = db.prepare(`INSERT INTO ticket_activity(ticket_id,event_type,details_json,created_at)
    VALUES(?, 'ticket_created', '{}', ?) `);

  const seedTx = db.transaction(() => {
    let ordersAdded = 0;
    let ticketsAdded = 0;

    for (const o of orders) {
      ordersAdded += insertOrder.run({
        order_id: o.order_id.trim(),
        customer_phone: o.customer_phone.trim(),
        customer_name: o.customer_name.trim(),
        created_at: o.created_at.trim(),
        status: o.status.trim().toLowerCase(),
        courier: (o.courier || '').trim(),
        awb: (o.awb || '').trim(),
        pincode: o.pincode.trim(),
        items: o.items.trim(),
        total: Number(o.total),
      }).changes;
    }

    for (const t of tickets) {
      const result = insertTicket.run({
        ticket_id: t.ticket_id.trim(),
        customer_phone: t.customer_phone.trim(),
        created_at: t.created_at.trim(),
        channel: t.channel.trim().toLowerCase(),
        message: t.message.trim(),
        status: t.status.trim().toLowerCase(),
      });
      ticketsAdded += result.changes;
      if (result.changes) insertTicketCreated.run(t.ticket_id.trim(), t.created_at.trim());
    }
    return { ordersAdded, ticketsAdded };
  });

  const imported = seedTx();
  db.close();

  return { ordersImported: imported.ordersAdded, ticketsImported: imported.ticketsAdded };
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const summary = seedDatabase();
  console.log(`Seeded SQLite database (${DEFAULT_DB_PATH}):`, summary);
}
