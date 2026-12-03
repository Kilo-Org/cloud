import type { MintRequest, MintResult } from '@kilocode/sts-contracts';
import { UTS_GRANTS_LIVE_PATH, type GrantPair } from '@kilocode/uts-contracts';
import { describe, expect, it, vi } from 'vitest';

import {
  deliverableRows,
  pairKey,
  perPassLiveness,
  utsGrantLiveness,
  type GrantLiveness,
} from './delivery-grants';

const LIVE_SID = '0b0e7c1e-4a5c-4f43-9a51-5b3c8f6f0a11';
const DEAD_SID = '6a8f8e43-1d2f-4c84-9f62-0d6c4c1b2e33';

function mintBinding(issued: boolean) {
  return {
    mintTokens: vi.fn(
      async (request: MintRequest): Promise<MintResult> => ({
        status: 'ok',
        tokens: request.tokens.map(({ audience, scope }) =>
          issued
            ? {
                status: 'issued' as const,
                audience,
                scope,
                token: 'minted.uts.token',
                jti: 'jti-grants',
                expiresAt: Math.floor(Date.now() / 1000) + 300,
              }
            : { status: 'denied' as const, audience, scope, reason: 'unknown_scope' as const }
        ),
      })
    ),
    getBundle: vi.fn(),
  };
}

/** A UTS stand-in that answers `answer(pairs)` and records each request. */
function utsFetcher(answer: (pairs: GrantPair[]) => Response) {
  const requests: { url: string; authorization: string | null; pairs: GrantPair[] }[] = [];
  const fetcher = {
    fetch: vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const body = (await request.json()) as { pairs: GrantPair[] };
      requests.push({
        url: request.url,
        authorization: request.headers.get('authorization'),
        pairs: body.pairs,
      });
      return answer(body.pairs);
    }),
  };
  return { fetcher: fetcher as unknown as Fetcher, requests };
}

const liveOnly = (pairs: GrantPair[]) =>
  Response.json({ live: pairs.filter(pair => pair.sid === LIVE_SID) });

const ctx = { waitUntil: vi.fn() };

function rows() {
  return [
    { token: 'legacy', userId: 'user-a', utsSid: null },
    { token: 'live', userId: 'user-a', utsSid: LIVE_SID },
    { token: 'dead', userId: 'user-a', utsSid: DEAD_SID },
    { token: 'foreign', userId: 'user-b', utsSid: LIVE_SID },
  ];
}

describe('delivery grant liveness', () => {
  it('sends to null rows and to stamped rows whose exact pair UTS answers live', async () => {
    const { fetcher, requests } = utsFetcher(pairs =>
      Response.json({
        live: pairs.filter(pair => pair.sid === LIVE_SID && pair.user_id === 'user-a'),
      })
    );
    const liveness = utsGrantLiveness({ STS: mintBinding(true), UTS: fetcher }, ctx);

    const kept = await deliverableRows(rows(), liveness);

    expect(kept.map(row => row.token)).toEqual(['legacy', 'live']);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toBe(`https://uts${UTS_GRANTS_LIVE_PATH}`);
    expect(requests[0]?.authorization).toBe('Bearer minted.uts.token');
    expect(requests[0]?.pairs).toEqual([
      { user_id: 'user-a', sid: LIVE_SID },
      { user_id: 'user-a', sid: DEAD_SID },
      { user_id: 'user-b', sid: LIVE_SID },
    ]);
  });

  it('asks nothing when no row is stamped', async () => {
    const { fetcher, requests } = utsFetcher(liveOnly);
    const kept = await deliverableRows(
      [{ token: 'legacy', userId: 'user-a', utsSid: null }],
      utsGrantLiveness({ STS: mintBinding(true), UTS: fetcher }, ctx)
    );
    expect(kept.map(row => row.token)).toEqual(['legacy']);
    expect(requests).toEqual([]);
  });

  it.each([
    ['UTS unbound', () => ({ STS: mintBinding(true), UTS: undefined })],
    ['STS refused', () => ({ STS: mintBinding(false), UTS: utsFetcher(liveOnly).fetcher })],
    ['a 503', () => ({ STS: mintBinding(true), UTS: utsFetcher(() => new Response(null, { status: 503 })).fetcher })],
    ['a malformed answer', () => ({ STS: mintBinding(true), UTS: utsFetcher(() => Response.json({ live: 'x' })).fetcher })],
    [
      'an answer naming an unasked pair',
      () => ({
        STS: mintBinding(true),
        UTS: utsFetcher(() =>
          Response.json({ live: [{ user_id: 'user-z', sid: LIVE_SID }] })
        ).fetcher,
      }),
    ],
    [
      'a thrown fetch',
      () => ({
        STS: mintBinding(true),
        UTS: {
          fetch: async () => {
            throw new Error('down');
          },
        } as unknown as Fetcher,
      }),
    ],
  ])('skips every stamped row and still sends null rows on %s', async (_label, envOf) => {
    const kept = await deliverableRows(rows(), utsGrantLiveness(envOf(), ctx));
    expect(kept.map(row => row.token)).toEqual(['legacy']);
  });

  it('skips a malformed sid and the pairs past the bound without asking about them', async () => {
    const ask = vi.fn<GrantLiveness>(async pairs => new Set(pairs.map(p => pairKey(p.user_id, p.sid))));
    const many = Array.from({ length: 201 }, (_, index) => ({
      token: `t${index}`,
      userId: `user-${index}`,
      utsSid: LIVE_SID,
    }));
    const kept = await deliverableRows(
      [...many, { token: 'bad', userId: 'user-a', utsSid: 'not-a-uuid' }],
      ask
    );
    expect(ask.mock.calls[0]?.[0]).toHaveLength(200);
    expect(kept.map(row => row.token)).not.toContain('t200');
    expect(kept.map(row => row.token)).not.toContain('bad');
    expect(kept).toHaveLength(200);
  });

  it('reuses an answered pair within one pass and asks again after an outage', async () => {
    let up = false;
    const ask = vi.fn<GrantLiveness>(async pairs =>
      up ? new Set(pairs.filter(p => p.sid === LIVE_SID).map(p => pairKey(p.user_id, p.sid))) : null
    );
    const pass = perPassLiveness(ask);
    const pair = { user_id: 'user-a', sid: LIVE_SID };

    expect(await pass([pair])).toBeNull();
    up = true;
    expect(await pass([pair])).toEqual(new Set([pairKey('user-a', LIVE_SID)]));
    expect(await pass([pair])).toEqual(new Set([pairKey('user-a', LIVE_SID)]));
    expect(ask).toHaveBeenCalledTimes(2);
  });
});
