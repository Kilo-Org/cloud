import {
  STS_UTS_GRANTS_LIVE_READ,
  type MintRequest,
  type MintResult,
} from '@kilocode/sts-contracts';
import { UTS_ENDPOINTS, UTS_GRANTS_LIVE_PATH, type GrantPair } from '@kilocode/uts-contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { deliverableRows, pairKey, utsGrantLiveness, type GrantLiveness } from './delivery-grants';

const LIVE_SID = '0b0e7c1e-4a5c-4f43-9a51-5b3c8f6f0a11';
const DEAD_SID = '6a8f8e43-1d2f-4c84-9f62-0d6c4c1b2e33';

function mintBinding(issued: boolean) {
  return {
    mintTokens: vi.fn(async (request: MintRequest): Promise<MintResult> => ({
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
    })),
    getBundle: vi.fn(),
  };
}

/** A UTS stand-in on the global fetch that answers `answer(pairs)` and records each request. */
function utsAnswers(answer: (pairs: GrantPair[]) => Response) {
  const requests: {
    url: string;
    authorization: string | null;
    pairs: GrantPair[];
    held?: boolean;
  }[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    const body = (await request.json()) as { pairs: GrantPair[]; held?: boolean };
    requests.push({
      url: request.url,
      authorization: request.headers.get('authorization'),
      pairs: body.pairs,
      held: body.held,
    });
    return answer(body.pairs);
  });
  return requests;
}

afterEach(() => {
  vi.restoreAllMocks();
});

const liveOnly = (pairs: GrantPair[]) =>
  Response.json({ live: pairs.filter(pair => pair.sid === LIVE_SID) });

const ctx = { waitUntil: vi.fn() };

function grantEnv(issued = true, workerEnv = 'production') {
  return {
    STS: mintBinding(issued),
    STS_BROKER_CALLER_HMAC_KEY: 'synthetic-notifications-test-broker-key',
    WORKER_ENV: workerEnv,
  };
}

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
    const requests = utsAnswers(pairs =>
      Response.json({
        live: pairs.filter(pair => pair.sid === LIVE_SID && pair.user_id === 'user-a'),
        held: [],
      })
    );
    const liveness = utsGrantLiveness(grantEnv(), ctx);

    const kept = await deliverableRows(rows(), liveness);

    expect(kept.rows.map(row => row.token)).toEqual(['legacy', 'live']);
    // A complete answer is never unknown, even for the pairs it left out.
    expect(kept.unknown).toBe(false);
    expect(kept.held).toBe(false);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toBe(`${UTS_ENDPOINTS.production.issuer}${UTS_GRANTS_LIVE_PATH}`);
    expect(requests[0]?.authorization).toBe('Bearer minted.uts.token');
    expect(STS_UTS_GRANTS_LIVE_READ).toEqual({ audience: 'uts', scope: 'uts:grants.live.read' });
    // The dispatch asks for the hold separation so a masked grant is never sent a wake.
    expect(requests[0]?.held).toBe(true);
    expect(requests[0]?.pairs).toEqual([
      { user_id: 'user-a', sid: LIVE_SID },
      { user_id: 'user-a', sid: DEAD_SID },
      { user_id: 'user-b', sid: LIVE_SID },
    ]);
  });

  it('asks nothing when no row is stamped', async () => {
    const requests = utsAnswers(liveOnly);
    const kept = await deliverableRows(
      [{ token: 'legacy', userId: 'user-a', utsSid: null }],
      utsGrantLiveness(grantEnv(), ctx)
    );
    expect(kept).toEqual({
      rows: [{ token: 'legacy', userId: 'user-a', utsSid: null }],
      unknown: false,
      held: false,
    });
    expect(requests).toEqual([]);
  });

  it.each<
    [string, { workerEnv?: string; issued?: boolean; answer: (pairs: GrantPair[]) => Response }]
  >([
    ['an unsupported environment, which asks nowhere', { workerEnv: 'preview', answer: liveOnly }],
    ['STS refused', { issued: false, answer: liveOnly }],
    ['a 503', { answer: () => new Response(null, { status: 503 }) }],
    ['a malformed answer', { answer: () => Response.json({ live: 'x' }) }],
    [
      'an answer naming an unasked pair',
      { answer: () => Response.json({ live: [{ user_id: 'user-z', sid: LIVE_SID }] }) },
    ],
    [
      'a thrown fetch',
      {
        answer: () => {
          throw new Error('down');
        },
      },
    ],
  ])('skips every stamped row and still sends null rows on %s', async (_label, setup) => {
    utsAnswers(setup.answer);
    const liveness = utsGrantLiveness(grantEnv(setup.issued, setup.workerEnv), ctx);
    const kept = await deliverableRows(rows(), liveness);
    expect(kept.rows.map(row => row.token)).toEqual(['legacy']);
    // An unsupported environment can never answer; every other failure may pass, so a later
    // attempt may send.
    expect(kept.unknown).toBe(setup.workerEnv !== 'preview');
    expect(kept.held).toBe(false);
  });

  it('skips a malformed sid and the pairs past the bound without asking about them', async () => {
    const ask = vi.fn<GrantLiveness>(async pairs => ({
      live: new Set(pairs.map(p => pairKey(p.user_id, p.sid))),
      held: new Set<string>(),
      heldReported: true,
    }));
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
    expect(kept.rows.map(row => row.token)).not.toContain('t200');
    expect(kept.rows.map(row => row.token)).not.toContain('bad');
    expect(kept.rows).toHaveLength(200);
    expect(kept.unknown).toBe(false);
    expect(kept.held).toBe(false);
  });

  it('retries once without held against a UTS of an earlier release, leaving rows retryable', async () => {
    const bodies: { pairs: GrantPair[]; held?: boolean }[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const body = (await new Request(input, init).json()) as {
        pairs: GrantPair[];
        held?: boolean;
      };
      bodies.push(body);
      // A UTS of an earlier release parses `{ pairs }` strictly: the unknown field is a 400,
      // and it has no idea that a grant may be masked.
      if (body.held !== undefined) {
        return Response.json({ error: 'invalid_request' }, { status: 400 });
      }
      return Response.json({
        live: body.pairs.filter(pair => pair.sid === LIVE_SID && pair.user_id === 'user-a'),
      });
    });
    const liveness = utsGrantLiveness(grantEnv(), ctx);

    const kept = await deliverableRows(rows(), liveness);

    expect(bodies).toHaveLength(2);
    expect(bodies[0]?.held).toBe(true);
    expect(bodies[1]).toHaveProperty('pairs');
    expect(Object.hasOwn(bodies[1]!, 'held')).toBe(false);
    expect(bodies[1]?.pairs).toEqual(bodies[0]?.pairs);
    // The live row still delivers; the answer names no holds, so a skipped stamped row cannot be
    // told from an ended one and stays retryable rather than being retired.
    expect(kept.rows.map(row => row.token)).toEqual(['legacy', 'live']);
    expect(kept.unknown).toBe(true);
    expect(kept.held).toBe(false);
  });

  it('asks nothing and keeps nothing when every stamped row has a malformed sid', async () => {
    const ask = vi.fn<GrantLiveness>(async () => ({
      live: new Set<string>(),
      held: new Set<string>(),
      heldReported: true,
    }));
    const kept = await deliverableRows(
      [{ token: 'bad', userId: 'user-a', utsSid: 'not-a-uuid' }],
      ask
    );
    expect(ask).not.toHaveBeenCalled();
    expect(kept).toEqual({ rows: [], unknown: false, held: false });
  });

  it('keeps only the legacy row of a malformed stamped row and a legacy row', async () => {
    const ask = vi.fn<GrantLiveness>(async () => ({
      live: new Set<string>(),
      held: new Set<string>(),
      heldReported: true,
    }));
    const legacy = { token: 'legacy', userId: 'user-a', utsSid: null };
    const kept = await deliverableRows(
      [{ token: 'bad', userId: 'user-a', utsSid: 'not-a-uuid' }, legacy],
      ask
    );
    expect(ask).not.toHaveBeenCalled();
    expect(kept).toEqual({ rows: [legacy], unknown: false, held: false });
  });

  it('clears the UTS request timer after the answer settles', async () => {
    const timerIds: Array<ReturnType<typeof setTimeout>> = [];
    const realSetTimeout = globalThis.setTimeout;
    vi.spyOn(globalThis, 'setTimeout').mockImplementation((handler, ms, ...args) => {
      const id = realSetTimeout(handler, ms, ...args);
      if (ms === 5_000) timerIds.push(id);
      return id;
    });
    const clear = vi.spyOn(globalThis, 'clearTimeout');
    utsAnswers(pairs =>
      Response.json({
        live: pairs.filter(pair => pair.sid === LIVE_SID && pair.user_id === 'user-a'),
      })
    );
    const liveness = utsGrantLiveness(grantEnv(), ctx);

    const kept = await deliverableRows(rows(), liveness);

    expect(kept.rows.map(row => row.token)).toEqual(['legacy', 'live']);
    expect(timerIds.length).toBeGreaterThan(0);
    for (const id of timerIds) {
      expect(clear).toHaveBeenCalledWith(id);
    }
  });

  it('cancels a non-200 answer body so a discarded answer does not keep its timer', async () => {
    const cancelled: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('unavailable'));
            },
            cancel() {
              cancelled.push('uts');
            },
          }),
          { status: 503 }
        )
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const liveness = utsGrantLiveness(grantEnv(), ctx);

    const kept = await deliverableRows(rows(), liveness);

    expect(kept.rows.map(row => row.token)).toEqual(['legacy']);
    expect(cancelled).toEqual(['uts']);
    expect(warn).toHaveBeenCalledWith('delivery_grants_unavailable', {
      reason: 'status',
      status: 503,
    });
  });

  it('skips a held grant and reports it, and retries when a producer omits held', async () => {
    let heldReported = true;
    utsAnswers(pairs =>
      Response.json({
        live: pairs.filter(pair => pair.sid === LIVE_SID),
        ...(heldReported ? { held: pairs.filter(pair => pair.sid === DEAD_SID) } : {}),
      })
    );
    const liveness = utsGrantLiveness(grantEnv(), ctx);
    const listed = [
      { token: 'legacy', userId: 'user-a', utsSid: null },
      { token: 'live', userId: 'user-a', utsSid: LIVE_SID },
      { token: 'held', userId: 'user-a', utsSid: DEAD_SID },
    ];
    const kept = await deliverableRows(listed, liveness);
    expect(kept.rows.map(row => row.token)).toEqual(['legacy', 'live']);
    // The held row is skipped without being reported unknown, so nothing is retired.
    expect(kept.held).toBe(true);
    expect(kept.unknown).toBe(false);
    // An earlier producer omits `held` even though this caller asked: a skipped stamped row
    // cannot be told from an ended one, so the caller retries instead of recording it terminal.
    heldReported = false;
    const older = await deliverableRows(listed, liveness);
    expect(older.rows.map(row => row.token)).toEqual(['legacy', 'live']);
    expect(older.unknown).toBe(true);
    expect(older.held).toBe(false);
  });
});
