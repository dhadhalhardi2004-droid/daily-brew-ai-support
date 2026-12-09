function spokenCount(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) throw new TypeError('A live dashboard count is required for the audio briefing.');
  return number.toLocaleString('en-IN');
}

export function buildOpsBriefing(metrics, repeatOpenCustomers) {
  if (!metrics || !Number.isFinite(Number(metrics.revenue))) throw new TypeError('Live dashboard metrics are required for the audio briefing.');
  const revenue = Number(metrics.revenue).toLocaleString('en-IN');
  return `Good day. Daily Brew currently has ${spokenCount(metrics.total_orders)} total orders generating rupees ${revenue} in revenue. ${spokenCount(metrics.delivered)} orders are delivered and ${spokenCount(metrics.in_transit)} are in transit. For support attention, there are ${spokenCount(metrics.open_tickets)} open tickets, ${spokenCount(metrics.delayed_shipments)} delayed shipments over seven days, and ${spokenCount(repeatOpenCustomers)} customers with multiple open tickets.`;
}
