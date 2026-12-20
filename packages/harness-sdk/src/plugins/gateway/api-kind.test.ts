import { expect, it } from 'vitest';
import { apiKinds, type ApiKind } from '../../core/catalog.js';
import { pickKind } from './api-kind.js';

it('picks every canonical API kind when it is the only one offered', () => {
  for (const kind of apiKinds) {
    expect(pickKind([kind])).toBe(kind);
  }
});

it('prefers messages over responses over chat_completions', () => {
  expect(pickKind([...apiKinds])).toBe('messages');
  expect(pickKind(['chat_completions', 'responses'])).toBe('responses');
  expect(pickKind(['chat_completions'])).toBe('chat_completions');
});

it('ranks regardless of the order the catalog reports the kinds in', () => {
  const reversed: readonly ApiKind[] = [...apiKinds].reverse();
  expect(pickKind(reversed)).toBe('messages');
  expect(pickKind(reversed.filter(kind => kind !== 'messages'))).toBe('responses');
});

it('returns undefined when the model speaks no known kind', () => {
  expect(pickKind([])).toBeUndefined();
});
