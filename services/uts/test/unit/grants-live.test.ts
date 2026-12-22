import { UTS_GRANTS_LIVE_PATH, type GrantPair } from '@kilocode/uts-contracts';
import { describe, expect, it, vi } from 'vitest';
import { IdentityStoreError, type UtsDb } from '../../src/db/client';
import {
  GRANTS_LIVE_DEADLINE_MS,
  MAX_GRANTS_LIVE_BODY_BYTES,
  type GrantsLiveDeps,
  handleGrantsLiveRequest,
  readGrantsLive,
} from '../../src/grants/live';
import type { ServiceTokenVerifier } from '../../src/subjects/service-tokens';

/**
 * `POST /internal/grants/live` over a stub STS check and a stub read: who may ask, the exact-pairs
 * answer, the bound, and the fail-closed answers while the store is unbound or down. test/db runs
 * the statement itself.
 */

const ISSUER = 'http://localhost:8800';
// RFC 4122 example/test UUIDs; both include hex letters so case preservation is exercised.
const SID = '123e4567-e89b-12d3-a456-426614174000';
const OTHER_SID = '123e4567-e89b-12d3-a456-426614174001';

/** Uppercases only the first hex letter so both cases are present. */
function mixedCase(uuid: string): string {
  return uuid.replace(/[a-f]/, char => char.toUpperCase());
}

/** The bearer a test sends: `<workload> <scope>`; the stub check reads it back. */
const tokens: ServiceTokenVerifier = async (authorization, scope) => {
  if (authorization === null) return { status: 'missing' };
  const [workload, granted] = authorization.replace(/^Bearer /, '').split(' ');
  if (granted === undefined) return { status: 'invalid' };
  if (granted !== scope) return { status: 'insufficient_scope' };
  return { status: 'verified', workload };
};

function post(body: unknown, workload = 'notifications', method = 'POST'): Request {
  return new Request(`${ISSUER}${UTS_GRANTS_LIVE_PATH}`, {
    method,
    headers: { Authorization: `Bearer ${workload} uts:grants.live.read` },
    body: method === 'POST' ? JSON.stringify(body) : undefined,
  });
}

async function call(request: Request, deps: GrantsLiveDeps): Promise<Response> {
  const response = await handleGrantsLiveRequest(request, new URL(request.url).pathname, deps);
  if (response === null) throw new Error('not the grant liveness route');
  return response;
}

function storeError(failure: 'retryable' | 'permanent') {
  return new IdentityStoreError(failure, {
    sqlState: failure === 'retryable' ? '08006' : '42501',
    constraint: undefined,
    table: undefined,
    systemCode: undefined,
  });
}

const PAIRS: GrantPair[] = [
  { user_id: 'user-a', sid: SID },
  { user_id: 'user-b', sid: OTHER_SID },
];

type GrantsLiveRow = {
  user_id: string;
  sid: string;
  accountActive: boolean;
  accountHeld: boolean;
};

function grantsDb(rows: GrantsLiveRow[]): UtsDb {
  const builder = {
    from: () => builder,
    innerJoin: () => builder,
    where: () => builder,
    then<Result = unknown>(
      onFulfilled?: (value: unknown) => Result,
      onRejected?: (reason: unknown) => unknown
    ) {
      return Promise.resolve(rows).then(onFulfilled, onRejected);
    },
  };
  return { selectDistinct: () => builder } as unknown as UtsDb;
}

describe('POST /internal/grants/live', () => {
  it('rejects a valid JSON body over the contract-derived cap before the liveness read', async () => {
    const request = new Request(post({ pairs: PAIRS }), {
      body: JSON.stringify({ pairs: PAIRS }) + ' '.repeat(MAX_GRANTS_LIVE_BODY_BYTES),
    });
    const read = vi.fn(async () => ({ live: [], held: [] }));
    const response = await call(request, { serviceTokens: tokens, read });
    expect(response.status).toBe(400);
    expect(read).not.toHaveBeenCalled();
  });
  it('projects matched rows back to every exact asked sid casing without duplicates', async () => {
    const upper = SID.toUpperCase();
    const mixed = mixedCase(SID);
    const otherUpper = OTHER_SID.toUpperCase();
    const otherMixed = mixedCase(OTHER_SID);
    const db = grantsDb([
      { user_id: 'user-a', sid: SID, accountActive: true, accountHeld: false },
      { user_id: 'user-b', sid: OTHER_SID, accountActive: false, accountHeld: true },
    ]);

    const answer = await readGrantsLive(db, [
      { user_id: 'user-a', sid: upper },
      { user_id: 'user-a', sid: mixed },
      { user_id: 'user-a', sid: upper },
      { user_id: 'user-b', sid: otherUpper },
      { user_id: 'user-b', sid: otherMixed },
      { user_id: 'user-b', sid: otherUpper },
    ]);

    expect(answer).toEqual({
      live: [
        { user_id: 'user-a', sid: upper },
        { user_id: 'user-a', sid: mixed },
      ],
      held: [
        { user_id: 'user-b', sid: otherUpper },
        { user_id: 'user-b', sid: otherMixed },
      ],
    });
    const returned = [...answer.live, ...answer.held];
    expect(new Set(returned).size).toBe(returned.length);
  });

  it('keeps user_id matching case-sensitive when projecting rows back', async () => {
    const db = grantsDb([{ user_id: 'user-a', sid: SID, accountActive: true, accountHeld: false }]);
    expect(await readGrantsLive(db, [{ user_id: 'USER-A', sid: SID.toUpperCase() }])).toEqual({
      live: [],
      held: [],
    });
  });

  it('answers exact asked sid casing through POST /internal/grants/live', async () => {
    const upper = SID.toUpperCase();
    const otherMixed = mixedCase(OTHER_SID);
    const db = grantsDb([
      { user_id: 'user-a', sid: SID, accountActive: true, accountHeld: false },
      { user_id: 'user-b', sid: OTHER_SID, accountActive: false, accountHeld: true },
    ]);
    const pairs: GrantPair[] = [
      { user_id: 'user-a', sid: upper },
      { user_id: 'user-b', sid: otherMixed },
    ];
    const response = await call(post({ pairs, held: true }), {
      serviceTokens: tokens,
      read: asked => readGrantsLive(db, asked),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      live: [{ user_id: 'user-a', sid: upper }],
      held: [{ user_id: 'user-b', sid: otherMixed }],
    });
  });

  it('answers a maximum 200-pair batch with multi-byte subjects', async () => {
    // 255 characters per subject (the contract max), each a 3-byte UTF-8 character, so the
    // body is well over the old 64 KiB cap while still a valid maximum batch.
    const pairs: GrantPair[] = Array.from({ length: 200 }, (_, index) => ({
      user_id: '€'.repeat(254) + String(index % 10),
      sid: SID,
    }));
    const read = vi.fn(async (asked: readonly GrantPair[]) => ({ live: [...asked], held: [] }));
    const response = await call(post({ pairs }), { serviceTokens: tokens, read });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ live: pairs });
    expect(read).toHaveBeenCalledWith(pairs);
  });
  it('answers a maximum 200-pair batch with fully escaped subjects', async () => {
    const subject = '€'.repeat(255);
    const pairs = Array.from({ length: 200 }, () => ({ user_id: subject, sid: SID }));
    const request = new Request(post(null), {
      body: JSON.stringify({ pairs }).replaceAll('€', '\\u20ac'),
    });
    const read = vi.fn(async (asked: readonly GrantPair[]) => ({ live: [...asked], held: [] }));
    const response = await call(request, { serviceTokens: tokens, read });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ live: pairs });
    expect(read).toHaveBeenCalledWith(pairs);
  });

  it('answers the live subset for notifications and the web app', async () => {
    const read = vi.fn(async (pairs: readonly GrantPair[]) => ({
      live: [pairs[0]!],
      held: [],
    }));
    for (const workload of ['notifications', 'web']) {
      const response = await call(post({ pairs: PAIRS }, workload), {
        serviceTokens: tokens,
        read,
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ live: [PAIRS[0]] });
    }
    expect(read).toHaveBeenCalledWith(PAIRS);
  });

  it('separates held grants for a caller that asks, and keeps them live for the web app', async () => {
    const read = vi.fn(async (pairs: readonly GrantPair[]) => ({
      live: [pairs[0]!],
      held: [pairs[1]!],
    }));
    const asked = await call(post({ pairs: PAIRS, held: true }), {
      serviceTokens: tokens,
      read,
    });
    expect(asked.status).toBe(200);
    expect(await asked.json()).toEqual({ live: [PAIRS[0]], held: [PAIRS[1]] });
    expect(read).toHaveBeenLastCalledWith(PAIRS);
    // The web app did not ask, and a hold clears on its own: a masked grant stays live for it so
    // registration ownership never changes hands during the hold.
    const web = await call(post({ pairs: PAIRS }, 'web'), { serviceTokens: tokens, read });
    expect(web.status).toBe(200);
    expect(await web.json()).toEqual({ live: [PAIRS[0], PAIRS[1]] });
  });

  it('answers a retryable 503 rather than a held grant to an earlier notifications caller', async () => {
    const heldRead = vi.fn(async (pairs: readonly GrantPair[]) => ({
      live: [pairs[0]!],
      held: [pairs[1]!],
    }));
    // An earlier notifications release sends no `held` and delivers every pair in `live`, so a
    // masked grant handed to it would push content during a prepared hold. The batch is retried
    // instead, and nothing is retired.
    const held = await call(post({ pairs: PAIRS }), { serviceTokens: tokens, read: heldRead });
    expect(held.status).toBe(503);
    expect(held.headers.get('Retry-After')).toBe('2');
    expect(await held.json()).toEqual({ error: 'temporarily_unavailable' });
    // No masked grant in the batch: the same caller answers the live subset, as before.
    const plainRead = vi.fn(async (pairs: readonly GrantPair[]) => ({
      live: [pairs[0]!],
      held: [],
    }));
    const plain = await call(post({ pairs: PAIRS }), { serviceTokens: tokens, read: plainRead });
    expect(plain.status).toBe(200);
    expect(await plain.json()).toEqual({ live: [PAIRS[0]] });
  });

  it('refuses another workload, another scope and no credential before any read', async () => {
    const read = vi.fn(async () => ({ live: [], held: [] }));
    expect(
      (await call(post({ pairs: PAIRS }, 'cloud-agent'), { serviceTokens: tokens, read })).status
    ).toBe(403);
    const other = new Request(`${ISSUER}${UTS_GRANTS_LIVE_PATH}`, {
      method: 'POST',
      headers: { Authorization: 'Bearer notifications uts:accounts.read' },
      body: JSON.stringify({ pairs: PAIRS }),
    });
    expect((await call(other, { serviceTokens: tokens, read })).status).toBe(403);
    const anonymous = new Request(`${ISSUER}${UTS_GRANTS_LIVE_PATH}`, {
      method: 'POST',
      body: JSON.stringify({ pairs: PAIRS }),
    });
    expect((await call(anonymous, { serviceTokens: tokens, read })).status).toBe(401);
    expect(read).not.toHaveBeenCalled();
  });

  it('refuses an empty, oversized, malformed or listing request', async () => {
    const read = vi.fn(async () => ({ live: [], held: [] }));
    const many = Array.from({ length: 201 }, () => ({ user_id: 'user-a', sid: SID }));
    for (const body of [
      { pairs: [] },
      { pairs: many },
      { pairs: [{ user_id: 'user-a', sid: 'not-a-uuid' }] },
      { pairs: [{ user_id: 'user-a' }] },
      { user_id: 'user-a' },
      { pairs: PAIRS, extra: true },
      { pairs: PAIRS, held: 'yes' },
    ]) {
      expect((await call(post(body), { serviceTokens: tokens, read })).status).toBe(400);
    }
    expect(read).not.toHaveBeenCalled();
  });

  it('fails closed while the store is unbound or down, never answering no live grant', async () => {
    expect((await call(post({ pairs: PAIRS }), { serviceTokens: tokens, read: null })).status).toBe(
      503
    );
    const down = await call(post({ pairs: PAIRS }), {
      serviceTokens: tokens,
      read: async () => {
        throw storeError('retryable');
      },
    });
    expect(down.status).toBe(503);
    expect(down.headers.get('Retry-After')).toBe('2');
    const broken = await call(post({ pairs: PAIRS }), {
      serviceTokens: tokens,
      read: async () => {
        throw storeError('permanent');
      },
    });
    expect(broken.status).toBe(500);
  });

  it('answers 503 with Retry-After by its deadline when the read never settles', async () => {
    const started = Date.now();
    const stalled = await call(post({ pairs: PAIRS }), {
      serviceTokens: tokens,
      read: () => new Promise<never>(() => undefined),
    });
    expect(stalled.status).toBe(503);
    expect(stalled.headers.get('Retry-After')).toBe('2');
    expect(Date.now() - started).toBeLessThan(GRANTS_LIVE_DEADLINE_MS + 1000);
  });

  it('leaves another path alone and takes POST only', async () => {
    expect(
      await handleGrantsLiveRequest(post({}), '/internal/accounts/check', {
        serviceTokens: tokens,
        read: null,
      })
    ).toBeNull();
    expect(
      (await call(post(undefined, 'notifications', 'GET'), { serviceTokens: tokens, read: null }))
        .status
    ).toBe(405);
  });
});
