export function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[char]);
}

export function formatDateTime(iso) {
  const time = Date.parse(iso);
  if (Number.isNaN(time)) return escapeHtml(iso);
  return new Date(time).toLocaleString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
}

export function formatCompactDateTime(iso) {
  const time = Date.parse(iso);
  if (Number.isNaN(time)) return escapeHtml(iso);
  return new Date(time).toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }).replace(/\b(am|pm)\b/i, (marker) => marker.toUpperCase());
}

export function formatMonth(value) {
  const match = /^(\d{4})-(\d{2})$/.exec(String(value));
  if (!match) return String(value ?? '');
  return new Date(Number(match[1]), Number(match[2]) - 1, 1).toLocaleDateString('en-IN', { month: 'short', year: 'numeric' });
}

export function formatStatus(value) {
  return String(value ?? '').replace(/\b\w/g, (letter) => letter.toUpperCase());
}

export function formatInr(amount) {
  const value = Number(amount);
  return Number.isFinite(value) ? `₹${value.toLocaleString('en-IN')}` : escapeHtml(amount);
}

export function renderBars(items, key, value, formatter = (n) => Number(n).toLocaleString('en-IN')) {
  if (!items?.length) return '<div class="empty-state">No recorded data for this view yet.</div>';
  const max = Math.max(1, ...items.map((item) => Number(item[value]) || 0));
  return items.map((item) => {
    const rawLabel = item[key];
    const label = key === 'month' ? formatMonth(rawLabel) : key === 'status' ? formatStatus(rawLabel) : rawLabel;
    return `<div class="bar-row"><span>${escapeHtml(label)}</span><div class="bar-track"><div class="bar-fill" style="width:${Math.max(2, (Number(item[value]) || 0) / max * 100)}%"></div></div><span class="bar-value">${escapeHtml(formatter(item[value]))}</span></div>`;
  }).join('');
}
