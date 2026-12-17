import { describe, expect, it } from 'vitest';

import { embeddingMostSimilar, stem, tfidfMostSimilar, tokenize } from '@/graph/similarity';

describe('similarity', () => {
  it('stems plurals and common endings', () => {
    expect(stem('libraries')).toBe('library');
    expect(stem('boxes')).toBe('box');
    expect(stem('cats')).toBe('cat');
    expect(stem('glass')).toBe('glass');
    expect(stem('running')).toBe('runn');
    expect(stem('jumped')).toBe('jump');
    expect(stem('is')).toBe('is');
  });

  it('tokenizes lowercase alphanumerics without stop words', () => {
    expect(tokenize('The Rust compiler is checking 2 borrows!')).toEqual(['rust', 'compiler', 'check', 'borrow']);
    expect(() => tokenize(5)).toThrow("'int' object has no attribute 'lower'");
  });

  it('ranks documents by TF-IDF cosine similarity', () => {
    const corpus = new Map([
      ['rust', 'Rust is a systems programming language'],
      ['tokyo', 'Tokyo is the capital of Japan'],
      ['python', 'Python is a programming language'],
    ]);
    const results = tfidfMostSimilar('systems programming', corpus, 5);
    expect(results[0][0]).toBe('rust');
    expect(results.map(([id]) => id)).not.toContain('tokyo');
    expect(results.every(([, score]) => score > 0 && score <= 1)).toBe(true);
  });

  it('returns nothing for empty inputs and honours top_k like Python slicing', () => {
    const corpus = new Map([
      ['a', 'alpha beta'],
      ['b', 'alpha gamma'],
      ['c', 'delta'],
    ]);
    expect(tfidfMostSimilar('alpha', new Map(), 5)).toEqual([]);
    expect(tfidfMostSimilar('the of and', corpus, 5)).toEqual([]);
    expect(tfidfMostSimilar('beta gamma', corpus, 1)).toHaveLength(1);
    expect(tfidfMostSimilar('beta gamma', corpus, null)).toHaveLength(2);
    expect(() => tfidfMostSimilar('beta', corpus, 1.5)).toThrow('slice indices must be integers');
  });

  it('ranks embeddings by cosine similarity and drops non-positive scores', () => {
    const candidates = new Map<string, number[]>([
      ['x', [1, 0]],
      ['y', [0.6, 0.8]],
      ['z', [-1, 0]],
    ]);
    expect(embeddingMostSimilar([1, 0], candidates, 5)).toEqual([
      ['x', 1],
      ['y', 0.6],
    ]);
  });
});
