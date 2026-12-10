import { all } from './db.js';

const STOP = new Set('a an the and or to of in on for is are was it my i me we you how do does can cant cannot not with at from this that be have has what why when where please help issue problem'.split(' '));

export function tokenize(q) {
  return String(q || '').toLowerCase().replace(/[^a-z0-9\s-]/g, ' ').split(/\s+/)
    .filter((w) => w.length > 1 && !STOP.has(w)).slice(0, 12);
}

// Lightweight relevance search: title matches weigh most, then tags, then body.
export function searchKb(query, { limit = 5, includeUnpublished = false } = {}) {
  const words = tokenize(query);
  if (!words.length) return [];
  const articles = all(`SELECT k.id, k.title, k.body, k.tags, k.views, c.name AS category FROM kb_articles k
    LEFT JOIN categories c ON c.id = k.category_id ${includeUnpublished ? '' : 'WHERE k.published = 1'}`);
  const scored = articles.map((a) => {
    const title = a.title.toLowerCase();
    const tags = (a.tags || '').toLowerCase();
    const body = a.body.toLowerCase();
    let score = 0;
    for (const w of words) {
      const stem = w.length > 4 ? w.slice(0, -1) : w;
      if (title.includes(stem)) score += 5;
      if (tags.includes(stem)) score += 3;
      if (body.includes(stem)) score += 1;
    }
    return { ...a, score };
  }).filter((a) => a.score >= 3);
  scored.sort((a, b) => b.score - a.score || b.views - a.views);
  return scored.slice(0, limit).map((a) => ({
    id: a.id, title: a.title, category: a.category, score: a.score,
    excerpt: a.body.replace(/\s+/g, ' ').slice(0, 220),
    body: a.body,
  }));
}
