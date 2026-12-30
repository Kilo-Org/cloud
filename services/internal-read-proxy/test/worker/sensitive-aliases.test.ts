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

  it('treats a name with too many segments as sensitive', () => {
    const segmented = `${'a_'.repeat(120)}a`;
    expect(segmented.length).toBeLessThanOrEqual(256);
    expect(sensitiveDerivedNames([column('c', segmented)])).toEqual(new Set(['c']));
    expect(isSensitiveOutputColumn(segmented, new Set(['b']))).toBe(true);
  });

  it('keeps long count-prefixed names linear and matchable only from the start', () => {
    const name = `dcountif_${'a_'.repeat(100)}a`;
    expect(isSensitiveOutputColumn(name, new Set([name]))).toBe(true);
    expect(isSensitiveOutputColumn(name, new Set(['c']))).toBe(false);
  });

  it('strips trailing digits without keeping empty runs', () => {
    expect(isSensitiveOutputColumn('b1', new Set(['b']))).toBe(true);
    expect(isSensitiveOutputColumn('123', new Set(['123']))).toBe(true);
    expect(isSensitiveOutputColumn('123', new Set(['']))).toBe(false);
  });

  it.each([
    'total_refresh_tokens',
    'total_access_tokens',
    'secret_total_tokens',
    'auth_input_tokens',
    'api_key_total_tokens',
    'session_usage_tokens',
    'usage.refresh_tokens',
    'totalRefreshTokens',
    'cache_secret_tokens',
  ])('treats sensitive %s columns as tainting their aliases', source => {
    expect(sensitiveDerivedNames([column('c', source)])).toEqual(new Set(['c']));
  });

  it('taints columns derived from pack_all even without a named sensitive field', () => {
    const expression = (texts: string[]): DerivedColumn['expression'] =>
      texts.map(text => ({
        kind: /^[a-zA-Z_$]/.test(text) ? ('name' as const) : ('other' as const),
        text,
      }));
    const derived = sensitiveDerivedNames([
      {
        names: ['p'],
        expression: expression(['pack_all', '(', ')']),
      },
      { names: ['k'], expression: expression(['bag_keys', '(', 'p', ')']) },
      {
        names: ['c'],
        expression: expression(['p', '[', 'tostring', '(', 'k', ')', ']']),
      },
    ]);
    expect(derived).toEqual(new Set(['p', 'k', 'c']));
  });

  it('does not taint counting calls over pack_all', () => {
    const derived = sensitiveDerivedNames([
      {
        names: ['c'],
        expression: [
          { kind: 'name', text: 'count' },
          { kind: 'other', text: '(' },
          { kind: 'name', text: 'pack_all' },
          { kind: 'other', text: '(' },
          { kind: 'other', text: ')' },
          { kind: 'other', text: ')' },
        ],
      },
    ]);
    expect(derived).toEqual(new Set());
  });

  it('taints dynamic bracket indexing but keeps static lookups and array literals', () => {
    const tokens = (texts: string[], dynamicAt?: number): DerivedColumn['expression'] =>
      texts.map((text, i) => ({
        kind: /^[a-zA-Z_$]/.test(text) ? ('name' as const) : ('other' as const),
        text,
        ...(i === dynamicAt ? { dynamic: true } : {}),
      }));
    expect(
      sensitiveDerivedNames([
        {
          names: ['c'],
          expression: tokens(['request', '[', 'tostring', '(', 'k', ')', ']']),
        },
      ])
    ).toEqual(new Set(['c']));
    expect(
      sensitiveDerivedNames([
        {
          names: ['c'],
          expression: tokens(['request', '[', 'k', ']'], 2),
        },
      ])
    ).toEqual(new Set(['c']));
    for (const staticLookup of [
      ['a', '.', 'b'],
      ['a', '[', 'b', ']'],
      ['a', '[', '0', ']'],
      ['[', 'a', ']', '[', 'b', ']'],
      ['list_b', '[', '0', ']'],
      ['dynamic', '(', '[', '1', ',', '2', ']', ')'],
    ]) {
      expect(sensitiveDerivedNames([{ names: ['c'], expression: tokens(staticLookup) }])).toEqual(
        new Set()
      );
    }
  });

  it.each([
    'inputTokens',
    'outputTokens',
    'promptTokens',
    'completionTokens',
    'totalTokens',
    'cachedTokens',
    'cacheTokens',
    'reasoningTokens',
    'usageTokens',
    'usage.total_tokens',
    'total_input_tokens',
    'total_output_tokens',
    'cache_write_tokens',
    'cache_hit_tokens',
    'cache_read_input_tokens',
    'cache_creation_input_tokens',
    'cachedInputTokens',
    'uncachedInputTokens',
  ])('leaves legitimate usage measurement %s untainted', source => {
    expect(sensitiveDerivedNames([column('c', source)])).toEqual(new Set());
  });
});
