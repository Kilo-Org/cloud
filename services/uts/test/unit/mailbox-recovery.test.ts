import { describe, expect, it, vi } from 'vitest';
import { openContinuation, sealContinuation } from '../../src/signin/continuation-seal';
import {
  issueMailboxRecovery,
  openMailboxRecovery,
  readMailboxRecovery,
} from '../../src/signin/email/recovery';

const now = Date.parse('2026-01-01T10:00:00.000Z');
const key = new Uint8Array(32).fill(1);
const claims = {
  accountId: 'original-account',
  provider: 'linkedin' as const,
  subject: 'original-provider-subject',
  observedAt: new Date(now).toISOString(),
  stateHash: new Uint8Array(32).fill(2),
  binderHash: new Uint8Array(32).fill(3),
  returnTo: '/authorize?client_id=fixture',
};

async function issued(observedAt = claims.observedAt) {
  const recovery = await issueMailboxRecovery(key, { ...claims, observedAt });
  if (!recovery) throw new Error('fixture claims did not seal');
  const pair = recovery.cookie.split(';')[0];
  return { ...recovery, pair, sealed: pair.slice(pair.indexOf('=') + 1) };
}

const request = (cookie: string) =>
  new Request('https://issuer.example/signin/email/start', {
    headers: { Cookie: cookie },
  });

describe('mailbox recovery', () => {
  it('accepts only the original return path and one matching cookie and form selector', async () => {
    const time = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      const { cookie, selector, pair, sealed } = await issued();
      expect(cookie).toBe(
        `__Host-uts_recovery_${selector}=${sealed}; Path=/; Max-Age=600; Secure; HttpOnly; SameSite=Lax`
      );
      expect(
        await readMailboxRecovery(request(pair), [selector], key, claims.returnTo)
      ).toMatchObject({
        kind: 'bound',
        selector,
        transfer: { sealed, expiresAt: new Date(now + 600_000) },
      });
      expect(await readMailboxRecovery(request(pair), [], key, claims.returnTo)).toEqual({
        kind: 'ordinary',
      });
      for (const [header, values, path] of [
        ['', [selector], claims.returnTo],
        [pair, [selector, selector], claims.returnTo],
        [`${pair}; ${pair}`, [selector], claims.returnTo],
        [pair, [selector], '/authorize?client_id=changed'],
      ] as const) {
        expect(await readMailboxRecovery(request(header), values, key, path)).toEqual({
          kind: 'invalid',
        });
      }
    } finally {
      time.mockRestore();
    }
  });

  it('rejects altered, rotated, wrong-purpose, malformed, expired and future claims', async () => {
    const time = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      const { sealed } = await issued();
      expect(await openMailboxRecovery(key, sealed)).toMatchObject({
        accountId: claims.accountId,
        provider: claims.provider,
        subject: claims.subject,
      });
      expect(
        await openMailboxRecovery(key, `${sealed.startsWith('A') ? 'B' : 'A'}${sealed.slice(1)}`)
      ).toBeNull();
      expect(await openMailboxRecovery(new Uint8Array(32), sealed)).toBeNull();
      expect(await openContinuation(key, 'kilo-uts-device-continuation', sealed)).toBeNull();
      const malformed = await sealContinuation(key, 'kilo-uts-mailbox-recovery-v1', '{}');
      expect(await openMailboxRecovery(key, malformed)).toBeNull();
      expect(
        await openMailboxRecovery(key, (await issued(new Date(now + 1).toISOString())).sealed)
      ).toBeNull();
      time.mockReturnValue(now + 600_000);
      expect(await openMailboxRecovery(key, sealed)).toBeNull();
    } finally {
      time.mockRestore();
    }
  });
});
