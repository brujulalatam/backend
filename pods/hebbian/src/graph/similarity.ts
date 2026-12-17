/** Shared TF-IDF and embedding cosine similarity utilities. */

import { pySliceEnd, pySum, pyTypeName } from '@/py';

const STOP_WORDS = new Set([
  'the',
  'is',
  'are',
  'was',
  'were',
  'be',
  'been',
  'being',
  'have',
  'has',
  'had',
  'do',
  'doe',
  'did',
  'will',
  'would',
  'could',
  'should',
  'may',
  'might',
  'shall',
  'can',
  'and',
  'but',
  'or',
  'nor',
  'not',
  'no',
  'so',
  'if',
  'then',
  'than',
  'that',
  'this',
  'these',
  'those',
  'what',
  'which',
  'who',
  'whom',
  'how',
  'when',
  'where',
  'why',
  'of',
  'in',
  'on',
  'at',
  'to',
  'for',
  'with',
  'by',
  'from',
  'into',
  'about',
  'between',
  'through',
  'it',
  'its',
  'an',
  'some',
  'any',
  'all',
  'each',
  'every',
]);

/** Minimal suffix stripping: handles plurals and common endings. */
export function stem(word: string): string {
  if (word.length <= 3) return word;
  if (word.endsWith('ies') && word.length > 4) return `${word.slice(0, -3)}y`;
  if (word.endsWith('es') && word.length > 4) return word.slice(0, -2);
  if (word.endsWith('s') && !word.endsWith('ss') && word.length > 3) return word.slice(0, -1);
  if (word.endsWith('ing') && word.length > 5) return word.slice(0, -3);
  if (word.endsWith('ed') && word.length > 4) return word.slice(0, -2);
  return word;
}

const TOKEN_RE = /[a-z][a-z0-9]+/g;

export function tokenize(text: unknown): string[] {
  if (typeof text !== 'string') throw new TypeError(`'${pyTypeName(text)}' object has no attribute 'lower'`);
  const tokens = text.toLowerCase().match(TOKEN_RE) ?? [];
  return tokens.filter((token) => !STOP_WORDS.has(token)).map(stem);
}

function countTerms(tokens: string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const token of tokens) counts.set(token, (counts.get(token) ?? 0) + 1);
  return counts;
}

/**
 * Returns (id, score) pairs sorted descending by TF-IDF cosine similarity.
 *
 * @param query text to compare against the corpus
 * @param corpus id → text mapping (insertion order matters for ties, as in the Python dict)
 * @param topK max results to return (`None` means all, non-integers raise like Python slicing)
 */
export function tfidfMostSimilar(query: unknown, corpus: Map<string, string>, topK: unknown = 5): Array<[string, number]> {
  if (corpus.size === 0) return [];

  const queryTokens = tokenize(query);
  if (queryTokens.length === 0) return [];

  const allDocs = [...corpus.values(), query as string];
  const nDocs = allDocs.length;

  const df = new Map<string, number>();
  for (const doc of allDocs) {
    for (const term of new Set(tokenize(doc))) df.set(term, (df.get(term) ?? 0) + 1);
  }

  const queryVec = new Map<string, number>();
  for (const [term, count] of countTerms(queryTokens)) {
    const termDf = df.get(term) ?? 0;
    if (termDf < nDocs) queryVec.set(term, (count / queryTokens.length) * Math.log(nDocs / termDf));
  }
  if (queryVec.size === 0) return [];

  const queryNorm = Math.sqrt(pySum([...queryVec.values()].map((value) => value * value)));
  if (queryNorm === 0) return [];

  const results: Array<[string, number]> = [];
  for (const [docId, text] of corpus) {
    const tokens = tokenize(text);
    if (tokens.length === 0) continue;

    const docVec = new Map<string, number>();
    for (const [term, count] of countTerms(tokens)) {
      const termDf = df.get(term) ?? 0;
      if (termDf < nDocs) docVec.set(term, (count / tokens.length) * Math.log(nDocs / termDf));
    }

    const dotProduct = pySum([...docVec].map(([term, value]) => (queryVec.get(term) ?? 0) * value));
    const docNorm = Math.sqrt(pySum([...docVec.values()].map((value) => value * value)));
    if (docNorm === 0) continue;

    const sim = dotProduct / (queryNorm * docNorm);
    if (sim > 0) results.push([docId, sim]);
  }

  results.sort((a, b) => b[1] - a[1]);
  return pySliceEnd(results, topK);
}

/**
 * Returns (id, score) pairs sorted descending by cosine similarity of normalized embeddings.
 */
export function embeddingMostSimilar(
  queryEmbedding: ArrayLike<number>,
  candidates: Map<string, ArrayLike<number>>,
  topK = 5,
): Array<[string, number]> {
  if (candidates.size === 0) return [];

  const ids = [...candidates.keys()];
  const sims = ids.map((id) => {
    const vector = candidates.get(id) as ArrayLike<number>;
    if (vector.length !== queryEmbedding.length) {
      throw new Error(`shapes (${vector.length},) and (${queryEmbedding.length},) not aligned`);
    }
    let total = 0;
    for (let i = 0; i < vector.length; i++) total += vector[i] * queryEmbedding[i];
    return total;
  });

  // np.argsort(sims)[::-1][:top_k]
  const order = ids.map((_, index) => index).sort((a, b) => sims[a] - sims[b]);
  order.reverse();
  return order
    .slice(0, topK)
    .filter((index) => sims[index] > 0)
    .map((index): [string, number] => [ids[index], sims[index]]);
}
