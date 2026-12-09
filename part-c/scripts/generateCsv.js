import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { serializeCsv } from '../src/csv.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DATA_DIR = path.resolve(__dirname, '../data');

// Deterministic PRNG so generated CSVs are reproducible
function createRng(seed = 20261208) {
  let s = seed >>> 0;
  return () => {
    s += 0x6d2b79f5;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick(rng, arr) {
  return arr[Math.floor(rng() * arr.length)];
}

const SEED_ORDERS = [
  {
    order_id: 'DB10231',
    customer_phone: '9876500011',
    customer_name: 'Asha R',
    created_at: '2026-11-20T10:12:00',
    status: 'shipped',
    courier: 'Delhivery',
    awb: 'DL883201',
    pincode: '560034',
    items: 'Cold Brew 6-pack x1',
    total: 540,
  },
  {
    order_id: 'DB10232',
    customer_phone: '9876500022',
    customer_name: 'Rohit K',
    created_at: '2026-11-21T14:40:00',
    status: 'delivered',
    courier: 'BlueDart',
    awb: 'BD772110',
    pincode: '400050',
    items: 'Beans 250g x2',
    total: 798,
  },
  {
    order_id: 'DB10233',
    customer_phone: '9876500011',
    customer_name: 'Asha R',
    created_at: '2026-11-25T09:05:00',
    status: 'packed',
    courier: '',
    awb: '',
    pincode: '560034',
    items: 'Instant Coffee x3',
    total: 747,
  },
  {
    order_id: 'DB10234',
    customer_phone: '9876500033',
    customer_name: 'Meera S',
    created_at: '2026-11-18T18:22:00',
    status: 'returned',
    courier: 'Delhivery',
    awb: 'DL883355',
    pincode: '110017',
    items: 'Cold Brew 6-pack x1',
    total: 540,
  },
];

const SEED_TICKETS = [
  {
    ticket_id: 'T501',
    customer_phone: '9876500011',
    created_at: '2026-11-26T11:00:00',
    channel: 'whatsapp',
    message: 'where is my order??',
    status: 'open',
  },
  {
    ticket_id: 'T502',
    customer_phone: '9876500033',
    created_at: '2026-11-26T12:30:00',
    channel: 'email',
    message: 'I never got my coffee, refund please',
    status: 'open',
  },
];

const FIRST_NAMES = [
  'Aarav', 'Vivaan', 'Aditya', 'Vihaan', 'Arjun', 'Rohan', 'Karan', 'Vikram', 'Siddharth', 'Nikhil',
  'Ananya', 'Diya', 'Priya', 'Sneha', 'Kavya', 'Neha', 'Pooja', 'Riya', 'Tanvi', 'Shreya',
  'Nandini', 'Ishaan', 'Dev', 'Kabir', 'Pranav', 'Manish', 'Varun', 'Aishwarya', 'Swati', 'Richa',
];
const LAST_INITIALS = ['A', 'B', 'C', 'D', 'G', 'J', 'K', 'M', 'N', 'P', 'R', 'S', 'T', 'V'];
const PINCODES = [
  '560034', '560001', '560038', '400050', '400001', '400076',
  '110017', '110001', '122002', '500081', '600001', '411001', '700001', '380015',
];
const COURIERS = [
  { name: 'Delhivery', prefix: 'DL' },
  { name: 'BlueDart', prefix: 'BD' },
  { name: 'Xpressbees', prefix: 'XB' },
  { name: 'Shiprocket', prefix: 'SR' },
];
const CATALOG = [
  { label: 'Cold Brew 6-pack', price: 540 },
  { label: 'Hazelnut Cold Brew 6-pack', price: 570 },
  { label: 'Beans 250g', price: 399 },
  { label: 'Instant Coffee', price: 249 },
];

const TICKET_MESSAGES = [
  'where is my order??',
  'Hi, my cold brew hasn\'t arrived yet. Please share tracking.',
  'Tracking has not updated for days, any update?',
  'Order shows shipped a while ago, when will it reach?',
  'Can someone check my package status?',
  'Status says delivered but I have not received it.',
  'My order was returned to origin, please help.',
  'Where is my coffee pack? Ordered last week.',
];

function pad2(n) {
  return String(n).padStart(2, '0');
}

function formatIsoLocal(ms) {
  const d = new Date(ms);
  return (
    `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}` +
    `T${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`
  );
}

export function generateDatasets({ orderCount = 1000, ticketCount = 90, referenceIso = '2026-12-08T12:00:00' } = {}) {
  const rng = createRng(20261208);
  const refMs = Date.parse(referenceIso);

  // Pool of ~460 customers so many customers have 2-4 orders
  const customers = [
    { phone: '9876500011', name: 'Asha R', pincode: '560034' },
    { phone: '9876500022', name: 'Rohit K', pincode: '400050' },
    { phone: '9876500033', name: 'Meera S', pincode: '110017' },
  ];

  for (let i = 0; i < 457; i++) {
    const phone = String(9876500100 + i);
    const name = `${pick(rng, FIRST_NAMES)} ${pick(rng, LAST_INITIALS)}`;
    const pincode = pick(rng, PINCODES);
    customers.push({ phone, name, pincode });
  }

  const orders = [...SEED_ORDERS];
  let awbSeq = 884000;

  for (let i = SEED_ORDERS.length; i < orderCount; i++) {
    const orderNum = 10231 + i;
    const orderId = `DB${orderNum}`;
    const cust = pick(rng, customers);

    // Spread orders over the last 30 days relative to referenceIso
    const daysAgo = Math.floor(rng() * 30);
    const hoursOffset = Math.floor(rng() * 14) + 8;
    const minsOffset = Math.floor(rng() * 60);
    const createdMs = refMs - daysAgo * 86400_000 + (hoursOffset - 12) * 3600_000 + minsOffset * 60_000;

    // Realistic status distribution tied partly to age, ensuring both stale shipped (>7d) and fresh shipped (<=7d)
    const r = rng();
    let status;
    if (daysAgo <= 2) {
      status = r < 0.55 ? 'packed' : 'shipped';
    } else if (daysAgo <= 7) {
      if (r < 0.15) status = 'packed';
      else if (r < 0.55) status = 'shipped';
      else if (r < 0.94) status = 'delivered';
      else status = 'returned';
    } else {
      // Older orders: mostly delivered, ~12% stuck in shipped (>7d flag!), ~8% returned
      if (r < 0.78) status = 'delivered';
      else if (r < 0.90) status = 'shipped';
      else if (r < 0.96) status = 'returned';
      else status = 'packed';
    }

    let courier = '';
    let awb = '';
    if (status !== 'packed') {
      const c = pick(rng, COURIERS);
      courier = c.name;
      awbSeq += Math.floor(rng() * 9) + 1;
      awb = `${c.prefix}${awbSeq}`;
    }

    const item1 = pick(rng, CATALOG);
    const qty1 = rng() < 0.72 ? 1 : 2;
    let itemsStr = `${item1.label} x${qty1}`;
    let total = item1.price * qty1;

    if (rng() < 0.25) {
      const item2 = pick(rng, CATALOG);
      if (item2.label !== item1.label) {
        itemsStr += `, ${item2.label} x1`;
        total += item2.price;
      }
    }

    orders.push({
      order_id: orderId,
      customer_phone: cust.phone,
      customer_name: cust.name,
      created_at: formatIsoLocal(createdMs),
      status,
      courier,
      awb,
      pincode: cust.pincode,
      items: itemsStr,
      total,
    });
  }

  // Generate tickets preserving T501 & T502 verbatim
  const tickets = [...SEED_TICKETS];

  // Give a subset of customers (including Asha R 9876500011 and several others) multiple open tickets
  const multiTicketPhones = [
    '9876500011', // Asha R -> T501 + one more open ticket
    orders[10].customer_phone,
    orders[25].customer_phone,
    orders[42].customer_phone,
    orders[77].customer_phone,
    orders[105].customer_phone,
  ];

  let nextTicketNum = 503;
  // Add second open ticket for multiTicketPhones
  for (const phone of multiTicketPhones) {
    if (tickets.length >= ticketCount) break;
    const daysAgo = Math.floor(rng() * 4);
    tickets.push({
      ticket_id: `T${nextTicketNum++}`,
      customer_phone: phone,
      created_at: formatIsoLocal(refMs - daysAgo * 86400_000 - Math.floor(rng() * 3600_000)),
      channel: pick(rng, ['whatsapp', 'email', 'chat']),
      message: pick(rng, TICKET_MESSAGES),
      status: 'open',
    });
  }

  // Ensure a few open tickets come from stale-shipped orders so support sees flagged items in the queue
  const staleShippedOrders = orders.filter(
    (o) => o.status === 'shipped' && refMs - Date.parse(o.created_at) > 7 * 86400_000
  );
  for (let i = 0; i < Math.min(10, staleShippedOrders.length) && tickets.length < ticketCount; i++) {
    const o = staleShippedOrders[i];
    tickets.push({
      ticket_id: `T${nextTicketNum++}`,
      customer_phone: o.customer_phone,
      created_at: formatIsoLocal(refMs - Math.floor(rng() * 3) * 86400_000),
      channel: pick(rng, ['whatsapp', 'email']),
      message: `Checking on order ${o.order_id}, it has been shipped for over a week.`,
      status: 'open',
    });
  }

  // Add one realistic open ticket for a phone without matching orders to verify missing-order fallback in UI
  if (tickets.length < ticketCount) {
    tickets.push({
      ticket_id: `T${nextTicketNum++}`,
      customer_phone: '9999988888',
      created_at: formatIsoLocal(refMs - 2 * 3600_000),
      channel: 'whatsapp',
      message: 'Hi I ordered from a different number, where is my order?',
      status: 'open',
    });
  }

  // Fill remaining tickets with mix of open & resolved
  while (tickets.length < ticketCount) {
    const order = pick(rng, orders);
    const daysAgo = Math.floor(rng() * 8);
    const status = rng() < 0.65 ? 'open' : 'resolved';
    tickets.push({
      ticket_id: `T${nextTicketNum++}`,
      customer_phone: order.customer_phone,
      created_at: formatIsoLocal(refMs - daysAgo * 86400_000 - Math.floor(rng() * 14400_000)),
      channel: pick(rng, ['whatsapp', 'email', 'chat', 'phone']),
      message: pick(rng, TICKET_MESSAGES),
      status,
    });
  }

  return { orders, tickets };
}

function main() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const { orders, tickets } = generateDatasets();

  const ordersCsv = serializeCsv(
    ['order_id', 'customer_phone', 'customer_name', 'created_at', 'status', 'courier', 'awb', 'pincode', 'items', 'total'],
    orders
  );
  const ticketsCsv = serializeCsv(
    ['ticket_id', 'customer_phone', 'created_at', 'channel', 'message', 'status'],
    tickets
  );

  const ordersPath = path.join(DATA_DIR, 'orders.csv');
  const ticketsPath = path.join(DATA_DIR, 'tickets.csv');
  fs.writeFileSync(ordersPath, ordersCsv, 'utf-8');
  fs.writeFileSync(ticketsPath, ticketsCsv, 'utf-8');

  console.log(`Generated ${orders.length} orders -> ${ordersPath}`);
  console.log(`Generated ${tickets.length} tickets -> ${ticketsPath}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main();
}
