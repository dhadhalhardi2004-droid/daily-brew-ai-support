import { escapeHtml, formatDateTime } from './ui-utils.js';

export function categoryLabel(topic = '') {
  return String(topic).split('-').map((word) => word ? `${word[0].toUpperCase()}${word.slice(1)}` : '').join(' ');
}

export function renderKnowledgeCategories(categories = [], selected = '') {
  if (!categories.length) return '<p class="muted">Topics will appear when articles are available.</p>';
  return `<button class="kb-category-card ${selected ? '' : 'selected'}" type="button" data-kb-category="" aria-pressed="${!selected}"><span class="kb-topic-icon" aria-hidden="true">✦</span><span class="kb-topic-copy"><strong>All topics</strong><small>Browse the complete library</small></span><span class="kb-topic-count">${categories.reduce((sum, item) => sum + item.count, 0)}</span></button>${categories.map(({ topic, count }) => `<button class="kb-category-card ${selected === topic ? 'selected' : ''}" type="button" data-kb-category="${escapeHtml(topic)}" aria-pressed="${selected === topic}"><span class="kb-topic-icon" aria-hidden="true">${escapeHtml(topic.slice(0, 1).toUpperCase())}</span><span class="kb-topic-copy"><strong>${escapeHtml(categoryLabel(topic))}</strong><small>${count} ${count === 1 ? 'article' : 'articles'}</small></span><span class="kb-topic-count">${count}</span></button>`).join('')}`;
}

export function renderKnowledgeEntries(entries = []) {
  if (!entries.length) return '<div class="kb-empty-state"><span aria-hidden="true">⌕</span><h3>No articles found</h3><p>Try another search or choose a different topic.</p><button class="btn btn-secondary btn-sm" type="button" data-kb-clear>Clear filters</button></div>';
  return entries.map((entry) => {
    const title = entry.title || entry.text.split(/[.!?]/)[0];
    return `<button class="kb-entry-card" type="button" data-kb-open="${escapeHtml(entry.id)}"><span class="kb-entry-meta"><span class="badge badge-channel">${escapeHtml(categoryLabel(entry.topic))}</span><span class="kb-entry-used">Brew Buddy source</span></span><strong class="kb-entry-title">${escapeHtml(title)}</strong><span class="kb-entry-description">${escapeHtml(entry.text)}</span><span class="kb-entry-footer">${entry.updated_at ? `Updated ${escapeHtml(formatDateTime(entry.updated_at))}` : 'Daily Brew guidance'}<span aria-hidden="true">Read article&nbsp; →</span></span></button>`;
  }).join('');
}

function renderReadableContent(text = '') {
  const lines = String(text).split(/\n+/).map((line) => line.trim()).filter(Boolean);
  const numbered = lines.length > 1 && lines.every((line) => /^\d+[.)]\s+/.test(line));
  if (numbered) return `<ol class="kb-steps">${lines.map((line) => `<li>${escapeHtml(line.replace(/^\d+[.)]\s+/, ''))}</li>`).join('')}</ol>`;
  return lines.map((line) => `<p>${escapeHtml(line)}</p>`).join('') || '<p>No article content is available.</p>';
}

export function renderKnowledgeDetail(entry, related = [], canManage = false) {
  if (!entry) return '<p class="inline-feedback error">This article is no longer available.</p>';
  const title = entry.title || entry.text.split(/[.!?]/)[0];
  return `<header class="kb-detail-header"><button class="kb-close-btn" type="button" data-kb-close aria-label="Close article">×</button><span class="badge badge-channel">${escapeHtml(categoryLabel(entry.topic))}</span><h2>${escapeHtml(title)}</h2>${entry.question ? `<p class="kb-detail-question">${escapeHtml(entry.question)}</p>` : ''}${entry.updated_at ? `<p class="kb-detail-updated">Updated ${escapeHtml(formatDateTime(entry.updated_at))}</p>` : ''}</header><article class="kb-detail-content">${renderReadableContent(entry.text)}</article><div class="kb-source-note"><span aria-hidden="true">✦</span><p>This guidance is available to Brew Buddy when it answers customer questions.</p></div>${related.length ? `<section class="kb-related"><h3>Related articles</h3><div>${related.map((item) => `<button type="button" data-kb-open="${escapeHtml(item.id)}"><span>${escapeHtml(categoryLabel(item.topic))}</span><strong>${escapeHtml(item.title || item.text.split(/[.!?]/)[0])}</strong></button>`).join('')}</div></section>` : ''}<footer class="kb-detail-actions">${canManage ? `<button class="btn btn-secondary btn-sm" type="button" data-kb-edit="${escapeHtml(entry.id)}">Edit article</button><button class="btn btn-danger btn-sm" type="button" data-kb-delete="${escapeHtml(entry.id)}">Delete</button>` : ''}<button class="btn btn-primary btn-sm" type="button" data-kb-close>Done</button></footer>`;
}

export function renderKnowledgeEditor(entry = null) {
  const title = entry?.title || entry?.text?.split(/[.!?]/)[0] || '';
  return `<header class="kb-editor-heading"><div><span class="eyebrow">${entry ? 'Edit guidance' : 'New guidance'}</span><h2>${entry ? 'Update article' : 'Add an article'}</h2><p class="section-sub">Write clear, accurate guidance that can help the team and Brew Buddy.</p></div><button class="kb-close-btn" type="button" data-kb-editor-close aria-label="Close editor">×</button></header><div class="kb-editor-fields"><label>Article title<input name="title" maxlength="120" required value="${escapeHtml(title)}" placeholder="A clear, helpful title"></label><label>Topic<input name="topic" maxlength="40" required value="${escapeHtml(entry?.topic || '')}" placeholder="For example: orders or brewing"><small>Use letters, numbers and hyphens.</small></label><label>Common customer question <span class="muted">(optional)</span><input name="question" maxlength="300" value="${escapeHtml(entry?.question || '')}" placeholder="What might a customer ask?"></label><label>Search keywords <span class="muted">(comma separated)</span><input name="keywords" value="${escapeHtml((entry?.keywords || []).join(', '))}" placeholder="delivery, tracking, order"></label><label class="kb-editor-answer">Answer and guidance<textarea name="text" maxlength="6000" rows="8" required placeholder="Write the approved information clearly. Avoid adding promises that are not backed by company policy.">${escapeHtml(entry?.text || '')}</textarea></label></div><p class="kb-editor-feedback" role="status" aria-live="polite"></p><footer class="kb-detail-actions"><button class="btn btn-secondary btn-sm" type="button" data-kb-editor-close>Cancel</button><button class="btn btn-primary btn-sm" type="submit">${entry ? 'Save changes' : 'Add article'}</button></footer>`;
}
