import { describe, expect, it } from 'vitest';

import {
  EMPTY_STRING_SET,
  stabilizeSessionIdSet,
  stabilizeStringSet,
} from '@/lib/stable-string-set';

describe('stabilizeStringSet', () => {
  it('reuses the previous set when membership matches regardless of order', () => {
    const previous = new Set(['a', 'b']);
    expect(stabilizeStringSet(previous, new Set(['b', 'a']))).toBe(previous);

    const single = new Set(['a']);
    expect(stabilizeStringSet(single, new Set(['a']))).toBe(single);
  });

  it('reuses the previous empty set and returns a new empty set when none existed', () => {
    const empty = new Set<string>();
    expect(stabilizeStringSet(empty, new Set())).toBe(empty);
    const nextEmpty = new Set<string>();
    expect(stabilizeStringSet(undefined, nextEmpty)).toBe(nextEmpty);
  });

  it('returns the next set when any member is added, removed, or replaced', () => {
    const previous = new Set(['a']);

    const added = new Set(['a', 'b']);
    expect(stabilizeStringSet(previous, added)).toBe(added);

    const replaced = new Set(['b']);
    expect(stabilizeStringSet(previous, replaced)).toBe(replaced);

    const removed = new Set<string>();
    expect(stabilizeStringSet(previous, removed)).toBe(removed);
  });
});

describe('stabilizeSessionIdSet', () => {
  it('reuses previous for identical ids including duplicate input', () => {
    const previous = new Set(['a', 'b']);
    expect(stabilizeSessionIdSet(previous, ['b', 'a'])).toBe(previous);
    expect(stabilizeSessionIdSet(previous, ['a', 'a', 'b'])).toBe(previous);

    const single = new Set(['a']);
    expect(stabilizeSessionIdSet(single, ['a', 'a'])).toBe(single);
  });

  it('returns the shared empty set when ids are empty and previous had members', () => {
    expect(stabilizeSessionIdSet(undefined, [])).toBe(EMPTY_STRING_SET);
    expect(stabilizeSessionIdSet(new Set(['a']), [])).toBe(EMPTY_STRING_SET);
  });

  it('does not miss a departed id when another id is duplicated', () => {
    const previous = new Set(['a', 'b']);
    const next = stabilizeSessionIdSet(previous, ['a', 'a']);
    expect(next).not.toBe(previous);
    expect([...next]).toEqual(['a']);
  });

  it('returns a new set when membership changes', () => {
    const previous = new Set(['a']);
    const next = stabilizeSessionIdSet(previous, ['a', 'b']);
    expect(next).not.toBe(previous);
    expect([...next]).toEqual(['a', 'b']);
  });
});
