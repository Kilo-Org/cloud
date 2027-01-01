import { expect, it } from 'vitest';
import { BlockedScopes } from './decoded-blocked.js';

it('bounds suppressions by evicting the oldest other scope', () => {
  const blocked = new BlockedScopes(2, 100);
  blocked.block('a', 0);
  blocked.block('b', 10);
  blocked.block('c', 20);
  expect(blocked.isBlocked('a', 20)).toBe(false);
  expect(blocked.isBlocked('b', 20)).toBe(true);
  expect(blocked.isBlocked('c', 20)).toBe(true);
});

it('expires suppressions at their deadline and drops them on read', () => {
  const blocked = new BlockedScopes(2, 100);
  blocked.block('a', 5);
  expect(blocked.isBlocked('a', 104)).toBe(true);
  expect(blocked.isBlocked('a', 105)).toBe(false);
});

it('prunes expired suppressions before applying the bound', () => {
  const blocked = new BlockedScopes(1, 100);
  blocked.block('a', 0);
  blocked.block('b', 100);
  expect(blocked.isBlocked('a', 100)).toBe(false);
  expect(blocked.isBlocked('b', 100)).toBe(true);
});
