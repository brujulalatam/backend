/**
 * TF-IDF and embedding cosine similarity. Port of `research_agent.hebbian.similarity`.
 */
const STOP_WORDS = new Set([
  'the', 'is', 'are', 'was', 'were', 'be', 'been', 'being', 'have', 'has', 'had', 'do', 'doe', 'did', 'will',
  'would', 'could', 'should', 'may', 'might', 'shall', 'can', 'and', 'but', 'or', 'nor', 'not', 'no', 'so', 'if',
  'then', 'than', 'that', 'this', 'these', 'those', 'what', 'which', 'who', 'whom', 'how', 'when', 'where', 'why',
  'of', 'in', 'on', 'at', 'to', 'for', 'with', 'by', 'from', 'into', 'about', 'between', 'through', 'it', 'its',
  'an', 'some', 'any', 'all', 'each', 'every',
]);

/** Minimal suffix stripping: plurals and common endings. */
export function stem(word: string): string {
  if (word.length <= 3) return word;
  if (word.endsWith('ies') && word.length > 4) return `${word.slice(0, -3)}y`;
  if (word.endsWith('es') && word.length > 4) return word.slice(0, -2);
  if (word.endsWith('s') && !word.endsWith('ss') && word.length > 3) return word.slice(0, -1);
  if (word.endsWith('ing') && word.length > 5) return word.slice(0, -3);
  if (word.endsWith('ed') && word.length > 4) return word.slice(0, -2);
  return word;
}

export function tokenize(text: string): string[] {
  const tokens = text.toLowerCase().match(/[a-z][a-z0-9]+/g) ?? [];
  return tokens.filter((t) => !STOP_WORDS.has(t)).map(stem);
}

function counts(tokens: string[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const t of tokens) out.set(t, (out.get(t) ?? 0) + 1);
  return out;
}

/** `[id, score]` pairs sorted by descending TF-IDF cosine similarity. */
export function tfidfMostSimilar(query: string, corpus: Map<string, string>, topK = 5): [string, number][] {
  if (!corpus.size) return [];
  const queryTokens = tokenize(query);
  if (!queryTokens.length) return [];
  const allDocs = [...corpus.values(), query];
  const nDocs = allDocs.length;
  const df = new Map<string, number>();
  for (const doc of allDocs) for (const term of new Set(tokenize(doc))) df.set(term, (df.get(term) ?? 0) + 1);

  const vector = (tokens: string[]) => {
    const vec = new Map<string, number>();
    for (const [term, count] of counts(tokens)) {
      const d = df.get(term) ?? 0;
      if (d < nDocs) vec.set(term, (count / tokens.length) * Math.log(nDocs / d));
    }
    return vec;
  };
  const norm = (vec: Map<string, number>) => Math.sqrt([...vec.values()].reduce((s, v) => s + v * v, 0));

  const queryVec = vector(queryTokens);
  if (!queryVec.size) return [];
  const queryNorm = norm(queryVec);
  if (queryNorm === 0) return [];

  const results: [string, number][] = [];
  for (const [docId, text] of corpus) {
    const tokens = tokenize(text);
    if (!tokens.length) continue;
    const docVec = vector(tokens);
    let dot = 0;
    for (const [term, v] of docVec) dot += (queryVec.get(term) ?? 0) * v;
    const docNorm = norm(docVec);
    if (docNorm === 0) continue;
    const sim = dot / (queryNorm * docNorm);
    if (sim > 0) results.push([docId, sim]);
  }
  results.sort((a, b) => b[1] - a[1]);
  return results.slice(0, topK);
}

/** `[id, score]` pairs by descending dot product of normalised embeddings. */
export function embeddingMostSimilar(
  queryEmbedding: Float32Array,
  candidates: Map<string, Float32Array>,
  topK = 5,
): [string, number][] {
  if (!candidates.size) return [];
  const scored: [string, number][] = [];
  for (const [id, vec] of candidates) {
    let dot = 0;
    for (let i = 0; i < vec.length; i++) dot += (vec[i] ?? 0) * (queryEmbedding[i] ?? 0);
    scored.push([id, dot]);
  }
  scored.sort((a, b) => b[1] - a[1]);
  return scored.slice(0, topK).filter(([, s]) => s > 0);
}
