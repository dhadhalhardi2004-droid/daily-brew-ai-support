import { escapeHtml } from './ui-utils.js';

export function renderKnowledgeEntries(entries = []) {
  if (!entries.length) return '<div class="empty-state">No entries match this search.</div>';
  return entries.map((entry)=>`<article class="kb-entry"><div class="ticket-meta-top"><strong>${escapeHtml(entry.id)}</strong><span class="badge badge-channel">${escapeHtml(entry.topic)}</span><span class="badge badge-open">Used by Brew Buddy</span></div><h3>${escapeHtml(entry.title)}</h3><p>${escapeHtml(entry.text)}</p></article>`).join('');
}
