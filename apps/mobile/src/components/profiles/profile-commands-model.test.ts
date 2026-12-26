import { describe, expect, it } from 'vitest';

import {
  commandRowA11yLabel,
  nonBlankCommands,
  sameCommands,
} from '@/components/profiles/profile-commands-model';

describe('command list payloads', () => {
  it('drops the blank draft rows from what the server stores', () => {
    expect(nonBlankCommands(['a', '  ', '', 'b '])).toEqual(['a', 'b ']);
  });

  it('compares lists by length and order', () => {
    expect(sameCommands(['a', 'b'], ['a', 'b'])).toBe(true);
    expect(sameCommands(['a', 'b'], ['b', 'a'])).toBe(false);
    expect(sameCommands(['a'], ['a', 'b'])).toBe(false);
  });
});

describe('commandRowA11yLabel', () => {
  it('labels a row with its 1-based position and the list length', () => {
    expect(commandRowA11yLabel(0, 1)).toBe('1 / 1');
    expect(commandRowA11yLabel(2, 3)).toBe('3 / 3');
  });
});
