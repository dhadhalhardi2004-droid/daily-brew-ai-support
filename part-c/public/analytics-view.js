import { escapeHtml, formatInr, renderBars } from './ui-utils.js';

export function renderAnalytics(data) {
  const business = data.business;
  const kpis = [['Revenue',formatInr(business.revenue)],['Average order value',formatInr(business.average_order_value)],['Total tickets',business.total_tickets],['Open tickets',business.open_tickets],['Delayed shipments',business.delayed_shipments],['Repeat customers',business.repeat_customers],['Delivered order share',`${business.delivery_rate_pct}%`],['AI feedback',data.ai.feedback_count]]
    .map(([label,value])=>`<div class="kpi-card"><span class="kpi-label">${escapeHtml(label)}</span><strong class="kpi-value">${escapeHtml(value)}</strong></div>`).join('');
  const labels = { baseline:'Standard AI', optimized:'Smart Retrieval AI' };
  const rows = ['baseline','optimized'].map((version)=>{
    const result=data.ai.results[version];
    const completion=result.successes===15?'Complete':`Partial · ${result.successes}/15 answers`;
    return `<tr><td><strong>${labels[version]}</strong></td><td>${completion}</td><td>${result.failures ?? 0} failed</td><td>${result.avg_input_tokens == null?'—':Math.round(result.avg_input_tokens)}</td><td>${result.avg_output_tokens == null?'—':Math.round(result.avg_output_tokens)}</td><td>${result.cost_per_1000_inr == null?'—':formatInr(result.cost_per_1000_inr)}</td><td>${result.avg_latency_s == null?'—':`${result.avg_latency_s.toFixed(2)} s`}</td><td>${result.bypass_count ?? 0}</td></tr>`;
  }).join('');
  return {
    kpis,
    orders:renderBars(data.orders_by_status,'status','count'),
    ticketStatus:renderBars(data.tickets_by_status,'status','count'),
    ticketVolume:renderBars(data.tickets_by_month,'month','count'),
    ticketCategories:renderBars(data.tickets_by_category,'category','count'),
    evaluation:`<div class="table-wrap"><table class="evaluation-table"><thead><tr><th>Run</th><th>Completion</th><th>Failed calls</th><th>Avg input</th><th>Avg output</th><th>Est. ₹ / 1,000</th><th>Avg latency</th><th>Bypasses</th></tr></thead><tbody>${rows}</tbody></table></div><p class="section-sub">Averages use successful saved records only. Estimated cost uses saved per-question estimates; failed calls are excluded. This is not a full 15-question score unless completion is 15/15.</p>`,
  };
}
