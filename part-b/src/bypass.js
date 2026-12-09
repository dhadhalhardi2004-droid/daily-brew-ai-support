/**
 * Safe deterministic bypass for order-status / "where is my order" inquiries.
 * Saves 100% of LLM tokens on order-tracking queries by applying kb-004 directly.
 */

const EXCLUDE_POLICY_OR_DAMAGE = [
  /\b(leaking|leak|damaged|broken|wrong item|refund|return|cancel|address|shipping fee|cod|cash on delivery)\b/i,
  /\bhow long does (shipping|delivery) take\b/i,
];

const ORDER_STATUS_PATTERNS = [
  /\bwhere\s+is\s+my\s+order\b/i,
  /\border\s+(?:still\s+)?(?:hasn't|has not|not)\s+arrived\b/i,
  /\border\s+status\b/i,
  /\bcheck\s+(?:my\s+)?order\b/i,
  /\btrack\s+(?:my\s+)?order\b/i,
  /\bdelivery\s+status\b/i,
  /\bnot\s+delivered\s+yet\b/i,
  /\b(mera\s+order|order\s+kab\s+aayega|order\s+kahan)\b/i,
  /\bDB\d{3,}\b/i,
];

export function detectOrderStatusBypass(question) {
  const q = String(question || '').trim();
  if (!q) return { matched: false };

  // Do not bypass if the user is asking about damaged items, cancellations, or general policies
  if (EXCLUDE_POLICY_OR_DAMAGE.some((re) => re.test(q))) {
    return { matched: false };
  }

  const isOrderQuery = ORDER_STATUS_PATTERNS.some((re) => re.test(q));
  if (!isOrderQuery) {
    return { matched: false };
  }

  const orderIdMatch = q.match(/\b(DB\d{3,})\b/i);
  const orderId = orderIdMatch ? orderIdMatch[1].toUpperCase() : null;
  const isAngry = /\b(ridiculous|worst|nobody|terrible|pathetic|useless|scam|angry)\b/i.test(q) || q.includes('!!');

  const prefix = isAngry
    ? "I'm sorry to hear about the delay and frustration with your order. "
    : '';

  const answer = orderId
    ? `${prefix}I can see you are checking on order ${orderId}. Orders normally ship in 1–2 business days and take 3–7 business days to deliver depending on pin code. I'm handing your request over to our support team right away so they can share the latest tracking update for ${orderId}.`
    : `${prefix}Orders normally ship in 1–2 business days and take 3–7 business days to deliver depending on pin code. Could you please share your order number (for example, DB10231)? I'll hand this over to our support team right away to check your order status.`;

  return {
    matched: true,
    orderId,
    answer,
  };
}
