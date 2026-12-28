import { expect, it, vi } from 'vitest';
import type * as UtsContracts from '@kilocode/uts-contracts';
import {
  KILO_API_MCP_CALL_SCOPE,
  KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
  KILO_API_MCP_READ_SCOPE,
  UTS_EXCHANGE_MIN_SUBJECT_SECONDS,
} from '@kilocode/uts-contracts';

vi.mock('@kilocode/uts-contracts', async importOriginal => {
  const actual = await importOriginal<typeof UtsContracts>();
  return { ...actual, UTS_EXCHANGE_MIN_SUBJECT_SECONDS: 45 };
});
import {
  createKiloApiAuthorizer,
  DELEGATION_TIMEOUT_MS,
  delegatedApiScope,
  type KiloApiDelegationRequest,
  type KiloApiDelegationResult,
} from './delegation';

it('derives the same delegated API scope for exchange requests and verification', () => {
  expect(delegatedApiScope(undefined)).toBe(KILO_API_MCP_READ_SCOPE);
  expect(delegatedApiScope('models.list')).toBe(KILO_API_MCP_CALL_SCOPE);
  expect(delegatedApiScope(undefined, KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE)).toBe(
    KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE
  );
  expect(delegatedApiScope('models.list', KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE)).toBe(
    KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE
  );
});

it.each<KiloApiDelegationResult>([
  { status: 'issued', accessToken: 'stale', expiresInSeconds: 300 },
  { status: 'unavailable', retryAfterSeconds: 60 },
  { status: 'throttled', retryAfterSeconds: 60 },
])('ignores an evicted attempt that settles as $status', async oldResult => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(100_000);
  try {
    const subject = { subjectToken: 'subject', tokenId: 'token', sid: 'sid', expiresAt: 700 };
    const authorizer = createKiloApiAuthorizer();
    const old = Promise.withResolvers<KiloApiDelegationResult>();
    const current = Promise.withResolvers<KiloApiDelegationResult>();
    const stale = authorizer.authorization(subject, () => old.promise);
    const staleRefusal = expect(stale).rejects.toMatchObject({
      refusal: { reason: 'unavailable' },
    });
    clock.mockReturnValue(100_000 + DELEGATION_TIMEOUT_MS + 1);
    const fresh = authorizer.authorization(subject, () => current.promise);
    old.resolve(oldResult);
    await staleRefusal;
    const replacement = vi.fn();
    await expect(authorizer.authorization(subject, replacement)).rejects.toMatchObject({
      refusal: { reason: 'unavailable', retryAfterSeconds: 1 },
    });
    expect(replacement).not.toHaveBeenCalled();
    current.resolve({ status: 'issued', accessToken: 'fresh', expiresInSeconds: 300 });
    await expect(fresh).resolves.toBe('Bearer fresh');
    await expect(authorizer.authorization(subject, replacement)).resolves.toBe('Bearer fresh');
  } finally {
    clock.mockRestore();
  }
});

it('terminates a hung exchange at its deadline without another request and ignores late success', async () => {
  vi.useFakeTimers();
  try {
    vi.setSystemTime(100_000);
    const subject = { subjectToken: 'subject', tokenId: 'token', sid: 'sid', expiresAt: 700 };
    const authorizer = createKiloApiAuthorizer();
    const late = Promise.withResolvers<KiloApiDelegationResult>();
    const ignoresCancellation = vi.fn((_request: KiloApiDelegationRequest) => late.promise);
    const pending = authorizer.authorization(subject, ignoresCancellation);
    const rejected = expect(pending).rejects.toMatchObject({
      refusal: { reason: 'unavailable', retryAfterSeconds: 5 },
    });
    await vi.advanceTimersByTimeAsync(DELEGATION_TIMEOUT_MS);
    await rejected;
    expect(ignoresCancellation.mock.calls[0]?.[0].signal.aborted).toBe(true);

    late.resolve({ status: 'issued', accessToken: 'late', expiresInSeconds: 300 });
    await vi.advanceTimersByTimeAsync(5_000);
    const next = vi.fn(async (): Promise<KiloApiDelegationResult> => ({
      status: 'issued',
      accessToken: 'fresh',
      expiresInSeconds: 300,
    }));
    await expect(authorizer.authorization(subject, next)).resolves.toBe('Bearer fresh');
    expect(next).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

it.each([
  ['accepts a subject at exactly the canonical minimum remaining lifetime', 0, true],
  ['refuses a subject one second below the canonical minimum', 1, false],
] as const)('%s', async (_name, belowMinimum, issued) => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(100_000);
  try {
    const now = Date.now() / 1000;
    const subject = {
      subjectToken: 'subject',
      tokenId: 'token',
      sid: 'sid',
      expiresAt: now + UTS_EXCHANGE_MIN_SUBJECT_SECONDS - belowMinimum,
    };
    expect(UTS_EXCHANGE_MIN_SUBJECT_SECONDS).not.toBe(30);
    const authorizer = createKiloApiAuthorizer();
    const delegation = vi.fn(async (): Promise<KiloApiDelegationResult> => ({
      status: 'issued',
      accessToken: 'fresh',
      expiresInSeconds: 300,
    }));

    if (issued) {
      await expect(authorizer.authorization(subject, delegation)).resolves.toBe('Bearer fresh');
      expect(delegation).toHaveBeenCalledOnce();
    } else {
      await expect(authorizer.authorization(subject, delegation)).rejects.toMatchObject({
        refusal: { reason: 'invalid_grant' },
      });
      expect(delegation).not.toHaveBeenCalled();
    }
  } finally {
    clock.mockRestore();
  }
});

it('keys each invoke target separately and passes it to the exchange', async () => {
  const subject = {
    subjectToken: 'subject',
    tokenId: 'token',
    sid: 'sid',
    expiresAt: Date.now() / 1000 + 600,
  };
  const authorizer = createKiloApiAuthorizer();
  const delegation = vi.fn(
    async (request: KiloApiDelegationRequest): Promise<KiloApiDelegationResult> => ({
      status: 'issued',
      accessToken: request.target ?? 'read',
      expiresInSeconds: 300,
    })
  );

  await expect(authorizer.authorization(subject, delegation, 'models.list')).resolves.toBe(
    'Bearer models.list'
  );
  await expect(authorizer.authorization(subject, delegation, 'models.list')).resolves.toBe(
    'Bearer models.list'
  );
  await expect(authorizer.authorization(subject, delegation, 'user.getMe')).resolves.toBe(
    'Bearer user.getMe'
  );
  await expect(authorizer.authorization(subject, delegation)).resolves.toBe('Bearer read');

  expect(delegation).toHaveBeenCalledTimes(3);
  expect(delegation.mock.calls.map(call => call[0].target)).toEqual([
    'models.list',
    'user.getMe',
    undefined,
  ]);
});
