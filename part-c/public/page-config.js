export const PAGE_META = {
  overview: ['Overview', 'A clear view of orders, customer questions, and items that may need attention.'],
  orders: ['Orders', 'Find orders, check their current status, and review delivery details.'],
  customers: ['Customers', 'Search customer history, recent orders, and open support questions.'],
  inbox: ['Support Inbox', 'Review customer messages, order context, and suggested replies.'],
  'brew-buddy': ['Brew Buddy AI', 'Get answers grounded in Daily Brew guidance, with sources shown for review.'],
  analytics: ['Analytics', 'Explore actual order, revenue, support, and assistant performance data.'],
  'knowledge-base': ['Knowledge Base', 'Find helpful answers and manage the information that powers Brew Buddy.'],
  settings: ['Settings', 'Review workspace configuration and its current operating boundaries.'],
  'user-management': ['User Management', 'Review access requests and manage authorized workspace accounts.'],
};

export function updatePageHeader(page) {
  const [title, subtitle] = PAGE_META[page] || PAGE_META.overview;
  document.getElementById('page-title').textContent = title;
  document.getElementById('page-subtitle').textContent = subtitle;
  const refresh = document.getElementById('refresh-all-btn');
  refresh.hidden = page === 'settings' || page === 'brew-buddy';
  document.getElementById('ops-briefing-btn').hidden = page !== 'overview';
}
