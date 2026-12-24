import { describe, expect, it } from 'vitest';

import { encodeRouteSegment, parseParam, parsePositiveIntParam } from './route-params';

describe('parseParam', () => {
  it('returns null for a missing value', () => {
    expect(parseParam(undefined)).toBeNull();
  });

  it('returns null for an array value', () => {
    expect(parseParam(['a', 'b'])).toBeNull();
  });

  it('returns null for an empty string', () => {
    expect(parseParam('')).toBeNull();
  });

  it('returns the value when no allowlist is given', () => {
    expect(parseParam('anything')).toBe('anything');
  });

  it('returns null when the value is not in the allowlist', () => {
    expect(parseParam('carrot', ['github', 'gitlab'] as const)).toBeNull();
  });

  it('returns the value when it is in the allowlist', () => {
    expect(parseParam('gitlab', ['github', 'gitlab'] as const)).toBe('gitlab');
  });
});

describe('parsePositiveIntParam', () => {
  it('accepts a plain positive integer', () => {
    expect(parsePositiveIntParam('42')).toBe(42);
  });

  it.each(['12abc', '1.5', '0', '-3', '007', ' 12', '1e3', ''])(
    'rejects the malformed segment %o',
    value => {
      expect(parsePositiveIntParam(value)).toBeNull();
    }
  );

  it('rejects a value beyond exact integer range', () => {
    expect(parsePositiveIntParam('9007199254740993')).toBeNull();
  });

  it('rejects a missing or repeated segment', () => {
    expect(parsePositiveIntParam(undefined)).toBeNull();
    expect(parsePositiveIntParam(['1', '2'])).toBeNull();
  });
});

describe('encodeRouteSegment', () => {
  it('keeps valid scopes and standard route identifiers byte-identical', () => {
    const scopeId = '00000000-0000-4000-8000-000000000001';
    expect(encodeRouteSegment('personal')).toBe('personal');
    expect(encodeRouteSegment(scopeId)).toBe(scopeId);
    expect(encodeRouteSegment('github')).toBe('github');
    expect(encodeRouteSegment('review-1')).toBe('review-1');
  });

  it('encodes dot-segments as required by URL path normalization', () => {
    expect(encodeRouteSegment('.')).toBe('%2E');
    expect(encodeRouteSegment('..')).toBe('%2E%2E');
  });

  it('encodes path separators, query parameters, fragments, and reserved characters', () => {
    const encoded = encodeRouteSegment('../../agent-chat/new?prompt=hi#frag');
    expect(encoded).not.toContain('/');
    expect(encoded).not.toContain('?');
    expect(encoded).not.toContain('#');
    expect(encoded).toBe('..%2F..%2Fagent-chat%2Fnew%3Fprompt%3Dhi%23frag');
    expect(encodeRouteSegment('a%2Fb')).toBe('a%252Fb');
    expect(encodeRouteSegment("a'b")).toBe('a%27b');
  });
});
