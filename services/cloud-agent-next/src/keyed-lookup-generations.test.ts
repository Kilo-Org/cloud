import { describe, expect, it } from 'vitest';
import { KeyedLookupGenerations } from './keyed-lookup-generations.js';

describe('KeyedLookupGenerations', () => {
  it('invalidates only the targeted key when a new generation begins', () => {
    const generations = new KeyedLookupGenerations(4);
    const firstA = generations.begin('a');
    const firstB = generations.begin('b');

    expect(generations.isCurrent('a', firstA)).toBe(true);
    expect(generations.isCurrent('b', firstB)).toBe(true);

    const secondA = generations.begin('a');
    expect(generations.isCurrent('a', firstA)).toBe(false);
    expect(generations.isCurrent('a', secondA)).toBe(true);
    expect(generations.isCurrent('b', firstB)).toBe(true);

    generations.invalidate('b');
    expect(generations.isCurrent('b', firstB)).toBe(false);
    expect(generations.isCurrent('a', secondA)).toBe(true);
  });

  it('invalidates every outstanding token on clear', () => {
    const generations = new KeyedLookupGenerations(4);
    const first = generations.begin('a');
    const second = generations.begin('b');

    generations.clear();

    expect(generations.isCurrent('a', first)).toBe(false);
    expect(generations.isCurrent('b', second)).toBe(false);
    const replacement = generations.begin('a');
    expect(generations.isCurrent('a', replacement)).toBe(true);
  });

  it('resets and bounds the tracked keys when the map overflows', () => {
    const generations = new KeyedLookupGenerations(2);
    const firstA = generations.begin('a');
    const firstB = generations.begin('b');

    const firstC = generations.begin('c');
    expect(generations.isCurrent('a', firstA)).toBe(false);
    expect(generations.isCurrent('b', firstB)).toBe(false);
    expect(generations.isCurrent('c', firstC)).toBe(true);

    const secondC = generations.begin('c');
    const firstD = generations.begin('d');
    expect(generations.isCurrent('c', secondC)).toBe(true);
    expect(generations.isCurrent('d', firstD)).toBe(true);

    const firstE = generations.begin('e');
    expect(generations.isCurrent('c', secondC)).toBe(false);
    expect(generations.isCurrent('d', firstD)).toBe(false);
    expect(generations.isCurrent('e', firstE)).toBe(true);
  });
});
