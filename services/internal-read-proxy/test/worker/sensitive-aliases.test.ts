import { describe, expect, it } from 'vitest';
import {
  isSensitiveOutputColumn,
  sensitiveDerivedNames,
  type DerivedColumn,
} from '../../src/sensitive-aliases';

const column = (name: string, source: string): DerivedColumn => ({
  names: [name],
  expression: [{ kind: 'name', text: source }],
});

describe('sensitive aliases', () => {
  it.each([
    ['b', 'b', true],
    ['b', 'b1', true],
    ['b', 'max_b', true],
    ['b', 'make_set_b', true],
    ['b', 'lower(b)', true],
    ['x.y', 'max_x.y', true],
    ['x.y', 'x', true],
    ['x-y', 'make_set_x-y', true],
    ['set_b', 'make_set_b', true],
    ['b', 'blob', false],
    ['b', 'max_blob', false],
    ['x.y', 'x.z', false],
    ['b', 'count_b', false],
    ['b', 'dcount_b', false],
    ['count_b', 'count_b', true],
    ['count_b', 'count_b1', true],
    ['count_x', 'count_x.y', true],
  ])('derived %s makes output %s sensitive: %s', (derived, output, expected) => {
    expect(isSensitiveOutputColumn(output, new Set([derived]))).toBe(expected);
  });

  it('follows a long chain in any declaration order without rescanning it', () => {
    const length = 5_000;
    const chain = Array.from({ length }, (_, i) => column(`c${i}x`, `c${i + 1}x`));
    const derived = sensitiveDerivedNames([...chain, column(`c${length}x`, 'password')]);
    expect(derived.size).toBe(length + 1);
    expect(derived.has('c0x')).toBe(true);
  });

  it('follows a deeply dotted name without building every prefix', () => {
    // Every prefix of this name together would be tens of gigabytes.
    const dotted = Array.from({ length: 200_000 }, () => 'a').join('.');
    const derived = sensitiveDerivedNames([column('c', 'a.a'), column(dotted, 'password')]);
    expect(derived.size).toBe(2);
    expect(derived.has('c')).toBe(true);
  });

  it('treats a name too long to judge as sensitive', () => {
    const long = 'a_'.repeat(200);
    expect(sensitiveDerivedNames([column('c', long)])).toEqual(new Set(['c']));
    expect(isSensitiveOutputColumn(long, new Set(['b']))).toBe(true);
  });
});
