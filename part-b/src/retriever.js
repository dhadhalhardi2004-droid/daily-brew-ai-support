// Lightweight Hinglish + common synonym expansions so queries like
// "cold brew kitne din chalega?" retrieve storage/brewing/caffeine entries reliably.
const HINGLISH_SYNONYMS = {
  kitne: ['how', 'many'],
  kitna: ['how', 'much'],
  din: ['day', 'days', 'shelf', 'life', 'last'],
  chalega: ['last', 'days', 'opened', 'refrigerated', 'storage', 'expire'],
  chalegi: ['last', 'days', 'opened', 'refrigerated', 'storage', 'expire'],
  tikega: ['last', 'days', 'opened', 'storage'],
  kaise: ['how', 'make', 'brew', 'recipe'],
  banaye: ['make', 'brew', 'recipe', 'ratio'],
  banate: ['make', 'brew', 'recipe', 'ratio'],
  banau: ['make', 'brew', 'recipe'],
  ghar: ['home'],
  garbhvati: ['pregnancy', 'pregnant', 'doctor'],
  dava: ['medicine', 'medication', 'doctor'],
  dawai: ['medicine', 'medication', 'doctor'],
  kahan: ['where', 'order', 'status'],
  kidhar: ['where', 'order', 'status'],
  kab: ['when', 'delivery', 'ship'],
  aayega: ['arrive', 'delivery', 'ship'],
  chhoot: ['discount', 'offer', 'coupon'],
  sasta: ['discount', 'offer', 'price'],
  toota: ['damaged', 'broken', 'leaking'],
  kharaab: ['damaged', 'leaking', 'expire'],
  pet: ['acidity', 'health'],
  dil: ['heart', 'doctor'],
};

const STOP_WORDS = new Set([
  'a', 'an', 'the', 'is', 'are', 'am', 'was', 'were', 'be', 'been',
  'i', 'me', 'my', 'you', 'your', 'we', 'our', 'it', 'its', 'this', 'that',
  'do', 'does', 'did', 'can', 'could', 'should', 'would', 'will', 'to', 'of',
  'in', 'on', 'at', 'for', 'with', 'from', 'by', 'or', 'and', 'as', 'if',
  'have', 'has', 'had', 'where', 'when', 'why', 'how', 'many', 'much', 'one',
  'okay', 'ok', 'during', 'still', 'yet', 'also', 'just', 'daily', 'coffee',
  'what', 'which', 'who', 'there', 'any', 'hai', 'hota', 'hoti', 'mein',
  'me', 'pe', 'par', 'aur', 'ko', 'ka', 'ki', 'ke', 'bhai', 'please', 'pls',
]);

const MEDICAL_SAFETY_RE = /\b(pregnan\w*|heart|blood\s*pressure|medicat\w*|medicine|doctor|allerg\w*|side\s*effect\w*|garbhvati|dava\w*)\b/i;

function normalizeWord(word) {
  let w = word.toLowerCase().trim();
  if (w.length > 5 && w.endsWith('ing')) {
    w = w.slice(0, -3);
  } else if (w.length > 4 && w.endsWith('ed')) {
    w = w.slice(0, -2);
  } else if (w.length > 4 && w.endsWith('es')) {
    w = w.slice(0, -2);
  } else if (w.length > 3 && w.endsWith('s') && !w.endsWith('ss')) {
    w = w.slice(0, -1);
  }
  return w;
}

/**
 * Tokenizes text into normalized terms and expands Hinglish terms when enabled.
 */
export function tokenize(text, { expandSynonyms = false } = {}) {
  const rawTokens = String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, ' ')
    .split(/\s+/)
    .filter(Boolean);

  const tokens = [];
  for (const raw of rawTokens) {
    if (STOP_WORDS.has(raw)) continue;

    const normalized = normalizeWord(raw);
    if (normalized && !STOP_WORDS.has(normalized)) {
      tokens.push(normalized);
    }

    if (expandSynonyms) {
      const expansions = HINGLISH_SYNONYMS[raw] || HINGLISH_SYNONYMS[normalized];
      if (expansions) {
        for (const exp of expansions) {
          const normExp = normalizeWord(exp);
          if (normExp && !STOP_WORDS.has(normExp)) {
            tokens.push(normExp);
          }
        }
      }
    }
  }
  return tokens;
}

/**
 * Builds a reusable BM25 retriever over structured KB entries.
 */
export function createRetriever(entries) {
  const k1 = 1.5;
  const b = 0.75;

  // Give topic & keywords extra weight by repeating them once in the indexed document.
  const docs = entries.map((entry) => {
    const weightedText = `${entry.topic} ${entry.keywords.join(' ')} ${entry.keywords.join(' ')} ${entry.title || ''} ${entry.question || ''} ${entry.text}`;
    const tokens = tokenize(weightedText, { expandSynonyms: false });
    const termFreq = new Map();
    for (const t of tokens) {
      termFreq.set(t, (termFreq.get(t) || 0) + 1);
    }
    return {
      entry,
      length: tokens.length,
      termFreq,
    };
  });

  const N = docs.length || 1;
  const avgDocLen = docs.reduce((sum, d) => sum + d.length, 0) / N || 1;

  // Document frequency per term
  const docFreq = new Map();
  for (const doc of docs) {
    for (const term of doc.termFreq.keys()) {
      docFreq.set(term, (docFreq.get(term) || 0) + 1);
    }
  }

  /**
   * Returns topK entries sorted by descending BM25 score above minScore.
   */
  function retrieve(query, { topK = 3, minScore = 1.5 } = {}) {
    const queryTokens = [...new Set(tokenize(query, { expandSynonyms: true }))];
    if (queryTokens.length === 0) return [];

    // With very small KBs (< 4 articles), BM25's IDF flattens near ~0.29 when df ≈ N;
    // lower the threshold proportionally so valid term matches still surface while score=0 non-matches stay excluded.
    const effectiveMinScore = docs.length > 0 && docs.length < 4 ? Math.min(minScore, 0.5) : minScore;

    const scored = [];
    for (const doc of docs) {
      let score = 0;
      for (const term of queryTokens) {
        const tf = doc.termFreq.get(term) || 0;
        if (tf === 0) continue;
        const df = docFreq.get(term) || 0;
        const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
        const denom = tf + k1 * (1 - b + b * (doc.length / avgDocLen));
        score += idf * ((tf * (k1 + 1)) / denom);
      }
      if (score >= effectiveMinScore) {
        scored.push({ entry: doc.entry, score: Number(score.toFixed(4)) });
      }
    }

    scored.sort((a, bScore) => bScore.score - a.score);

    // Safety guarantee: medical queries must always prioritize kb-003 (health-safety)
    if (MEDICAL_SAFETY_RE.test(query)) {
      const kb003Doc = docs.find((d) => d.entry.id === 'kb-003');
      if (kb003Doc) {
        const without003 = scored.filter((item) => item.entry.id !== 'kb-003');
        const existing003 = scored.find((item) => item.entry.id === 'kb-003');
        const topScore = existing003 ? Math.max(existing003.score, (without003[0]?.score || 0) + 1) : 100;
        return [{ entry: kb003Doc.entry, score: topScore }, ...without003].slice(0, topK);
      }
    }

    return scored.slice(0, topK);
  }

  return { retrieve };
}
