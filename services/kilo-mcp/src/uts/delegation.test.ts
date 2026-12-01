import { expect, it, vi } from 'vitest';
import {
  createKiloApiAuthorizer,
  DELEGATION_TIMEOUT_MS,
  type KiloApiDelegationResult,
} from './delegation';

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
    const staleRefusal = expect(stale).rejects.toMatchObject({ data: { retryable: true } });
    clock.mockReturnValue(100_000 + DELEGATION_TIMEOUT_MS + 1);
    const fresh = authorizer.authorization(subject, () => current.promise);
    old.resolve(oldResult);
    await staleRefusal;
    const replacement = vi.fn();
    await expect(authorizer.authorization(subject, replacement)).rejects.toMatchObject({
      data: { retryable: true, retryAfterSeconds: 1 },
    });
    expect(replacement).not.toHaveBeenCalled();
    current.resolve({ status: 'issued', accessToken: 'fresh', expiresInSeconds: 300 });
    await expect(fresh).resolves.toBe('Bearer fresh');
    await expect(authorizer.authorization(subject, replacement)).resolves.toBe('Bearer fresh');
  } finally {
    clock.mockRestore();
  }
});
