function formatShortDate(iso) {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return iso;
  return new Date(ms).toLocaleDateString('en-IN', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });
}

/**
 * Builds a status-aware suggested reply without making unsupported promises
 * about refunds, replacements, or specific delivery dates.
 */
export function buildSuggestedReply({ customerPhone, latestOrder, isStaleShipment = false }) {
  if (!latestOrder) {
    return (
      `Hi there, thanks for contacting Daily Brew support! We couldn't find an order linked to ${customerPhone}. ` +
      `Could you please share your order ID (for example, DB10231) or the phone number used at checkout so we can check right away?`
    );
  }

  const name = latestOrder.customer_name || 'there';
  const dateLabel = formatShortDate(latestOrder.created_at);
  const courierLabel = latestOrder.courier || 'our courier partner';
  const awbLabel = latestOrder.awb || 'pending assignment';

  switch (latestOrder.status) {
    case 'packed':
      return (
        `Hi ${name}, thanks for checking in! Your Daily Brew order ${latestOrder.order_id} (${latestOrder.items}) ` +
        `from ${dateLabel} is currently packed and awaiting courier pickup. We'll share your tracking details as soon as it dispatches.`
      );

    case 'shipped':
      if (isStaleShipment) {
        return (
          `Hi ${name}, we're sorry for the delay on your Daily Brew order ${latestOrder.order_id} (${latestOrder.items}). ` +
          `It was shipped via ${courierLabel} (AWB: ${awbLabel}) on ${dateLabel} and is still not marked delivered. ` +
          `Our support team is escalating this with ${courierLabel} right away and will update you as soon as we hear back.`
        );
      }
      return (
        `Hi ${name}, your Daily Brew order ${latestOrder.order_id} (${latestOrder.items}) has been shipped via ` +
        `${courierLabel} (AWB: ${awbLabel}) to pincode ${latestOrder.pincode}. You can track the shipment with AWB ${awbLabel}, ` +
        `and feel free to reply here if you need further assistance.`
      );

    case 'delivered':
      return (
        `Hi ${name}, our records show your Daily Brew order ${latestOrder.order_id} (${latestOrder.items}) was marked ` +
        `delivered via ${courierLabel} (AWB: ${awbLabel}) to pincode ${latestOrder.pincode}. Could you please check with ` +
        `family members, reception, or building security? If it still hasn't reached you, reply here so our team can investigate with ${courierLabel}.`
      );

    case 'returned':
      return (
        `Hi ${name}, your Daily Brew order ${latestOrder.order_id} (${latestOrder.items}) shows as returned via ` +
        `${courierLabel} (AWB: ${awbLabel}). Please reply to confirm your delivery details for pincode ${latestOrder.pincode} ` +
        `and how you would like our support team to assist with the next steps.`
      );

    default:
      return (
        `Hi ${name}, we found your Daily Brew order ${latestOrder.order_id} (status: ${latestOrder.status}). ` +
        `Our support team is reviewing your request and will assist you shortly.`
      );
  }
}
