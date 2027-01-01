import { expect, it } from 'vitest';
import { connectionKey } from './connection-key.js';
import type { RemoteMcpClientDeps } from './deps.js';
import { serverFor, token } from './remote-mcp-fixture.js';

class AccountDeps implements RemoteMcpClientDeps {
  readonly account: string;

  constructor(account: string) {
    this.account = account;
  }

  fetch(): Promise<Response> {
    return Promise.resolve(new Response(this.account));
  }
}

const server = serverFor('work', 'https://example.test/mcp', token);

const keyOf = (deps: RemoteMcpClientDeps): string => connectionKey(server, deps, {});

it('keeps two callers of one class on connections of their own', () => {
  const first = new AccountDeps('first');
  expect(keyOf(first)).toBe(keyOf(first));
  expect(keyOf(first)).not.toBe(keyOf(new AccountDeps('second')));
});

it('shares a connection between fresh objects that carry the same function', () => {
  const fetch = (): Promise<Response> => Promise.resolve(new Response('{}'));
  expect(keyOf({ fetch })).toBe(keyOf({ fetch }));
});

it('keeps callers with different pinned fetchers on connections of their own', () => {
  const fetch = (): Promise<Response> => Promise.resolve(new Response('{}'));
  const first = (): Promise<Response> => Promise.resolve(new Response('{}'));
  const second = (): Promise<Response> => Promise.resolve(new Response('{}'));
  expect(keyOf({ fetch, fetchPinned: first })).not.toBe(keyOf({ fetch, fetchPinned: second }));
  expect(keyOf({ fetch, fetchPinned: first })).toBe(keyOf({ fetch, fetchPinned: first }));
});
