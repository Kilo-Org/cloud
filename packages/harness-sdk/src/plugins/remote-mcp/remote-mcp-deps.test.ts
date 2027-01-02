import { Effect } from 'effect';
import { beforeAll, describe, expect, it } from 'vitest';
import { remoteMcpClient, type RemoteMcpClientDeps } from './index.js';
import {
  deps,
  readingFile,
  run,
  serve,
  serverFor,
  token,
  type Seen,
} from './remote-mcp-fixture.js';

/**
 * A caller may hand in a class instance as its deps. Its methods are inherited,
 * so losing the instance loses the methods and their state.
 */

const fixture: { url: string; seen: Seen } = { url: '', seen: { authorization: [] } };

const classToken = 'class-token';

const classDeps = () => {
  const fetchReceivers: unknown[] = [];
  const tokenReceivers: unknown[] = [];
  const base = deps();
  class ClassDeps implements RemoteMcpClientDeps {
    fetch(url: string | URL, init?: Parameters<typeof base.fetch>[1]): Promise<Response> {
      fetchReceivers.push(this);
      return base.fetch(url, init);
    }
    token(this: unknown) {
      tokenReceivers.push(this);
      return Effect.succeed(classToken);
    }
  }
  return { client: new ClassDeps(), fetchReceivers, tokenReceivers };
};

describe('class-based client deps', () => {
  beforeAll(async () => {
    const served = await serve(readingFile);
    fixture.url = served.url;
    fixture.seen = served.seen;
  });

  it('keeps the instance as receiver for transport and credential methods', async () => {
    fixture.seen.authorization.length = 0;
    const { client, fetchReceivers, tokenReceivers } = classDeps();
    const offered = await run(remoteMcpClient(serverFor('work', fixture.url, token), client).tools);
    expect(offered).toHaveLength(1);
    expect(
      fixture.seen.authorization.some(
        header => header !== undefined && header.endsWith(` ${classToken}`)
      )
    ).toBe(true);
    expect(tokenReceivers).toEqual([client]);
    expect(fetchReceivers.length).toBeGreaterThan(0);
    expect(fetchReceivers.every(receiver => receiver === client)).toBe(true);
  });

  it('keeps the instance as receiver for a tool call', async () => {
    fixture.seen.authorization.length = 0;
    const { client, fetchReceivers, tokenReceivers } = classDeps();
    const answered = await run(
      remoteMcpClient(serverFor('work', fixture.url, token), client).call('read-file', {
        path: 'notes.txt',
      })
    );
    expect(answered.text).toBe('read notes.txt');
    expect(tokenReceivers).toEqual([client]);
    expect(fetchReceivers.length).toBeGreaterThan(0);
    expect(fetchReceivers.every(receiver => receiver === client)).toBe(true);
  });
});
