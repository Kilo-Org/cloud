import { UTS_EMAIL_CHALLENGE_LIFETIME_SECONDS } from '@kilocode/uts-contracts';
import type * as UtsContracts from '@kilocode/uts-contracts';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { openContinuation, sealContinuation } from '../../src/signin/continuation-seal';
import {
  CLEARED_MAILBOX_PROOF,
  issueMailboxProof,
  issueMailboxRecovery,
  openMailboxClaims,
  openMailboxRecovery,
  readMailboxProof,
  readMailboxRecovery,
  sealMailboxClaims,
} from '../../src/signin/email/recovery';

// A distinct lifetime proves recovery cookies, claims and proof deadlines derive from the contract
// constant rather than repeating its current value.
vi.mock('@kilocode/uts-contracts', async importOriginal => {
  const actual = await importOriginal<typeof UtsContracts>();
  return { ...actual, UTS_EMAIL_CHALLENGE_LIFETIME_SECONDS: 900 };
});

const now = Date.parse('2026-01-01T10:00:00.000Z');
const lifetimeMs = UTS_EMAIL_CHALLENGE_LIFETIME_SECONDS * 1000;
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
        `__Host-uts_recovery_${selector}=${sealed}; Path=/; Max-Age=${UTS_EMAIL_CHALLENGE_LIFETIME_SECONDS}; Secure; HttpOnly; SameSite=Lax`
      );
      expect(
        await readMailboxRecovery(request(pair), [selector], key, claims.returnTo)
      ).toMatchObject({
        kind: 'bound',
        selector,
        transfer: { sealed, expiresAt: new Date(now + lifetimeMs) },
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
      expect(await openMailboxRecovery(key, `${sealed}*`)).toBeNull();
      expect(await openContinuation(key, 'kilo-uts-device-continuation', sealed)).toBeNull();
      const malformed = await sealContinuation(key, 'kilo-uts-mailbox-recovery-v1', '{}');
      expect(await openMailboxRecovery(key, malformed)).toBeNull();
      expect(
        await openMailboxRecovery(key, (await issued(new Date(now + 1).toISOString())).sealed)
      ).toBeNull();
      time.mockReturnValue(now + lifetimeMs);
      expect(await openMailboxRecovery(key, sealed)).toBeNull();
    } finally {
      time.mockRestore();
    }
  });
});

describe('mailbox proof', () => {
  const proof = {
    accountId: 'original-account',
    email: 'person@example.com',
    method: 'email_code' as const,
    observedAt: new Date(now).toISOString(),
    returnTo: '/authorize?client_id=fixture',
  };

  async function issuedProof(observedAt = proof.observedAt) {
    const cookie = await issueMailboxProof(key, { ...proof, observedAt });
    if (cookie === null) throw new Error('fixture proof did not seal');
    const pair = cookie.split(';')[0];
    return { cookie, pair, sealed: pair.slice(pair.indexOf('=') + 1) };
  }

  it('rides a cross-site provider callback for ten minutes and clears with the same attributes', async () => {
    const time = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      const { cookie, sealed } = await issuedProof();
      expect(cookie).toBe(
        `__Host-uts_mailbox_proof=${sealed}; Path=/; Max-Age=${UTS_EMAIL_CHALLENGE_LIFETIME_SECONDS}; Secure; HttpOnly; SameSite=None`
      );
      expect(CLEARED_MAILBOX_PROOF).toBe(
        '__Host-uts_mailbox_proof=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=None'
      );
    } finally {
      time.mockRestore();
    }
  });

  it('opens only one cookie for its own return path, purpose and lifetime', async () => {
    const time = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      const { pair, sealed } = await issuedProof();
      const { returnTo, ...claims } = proof;
      expect(await readMailboxProof(request(pair), key, returnTo)).toEqual({
        sealed,
        claims: { ...claims, returnToHash: expect.any(String) },
      });
      const recovery = (await issued()).sealed;
      for (const [header, path] of [
        ['', returnTo],
        [`${pair}; ${pair}`, returnTo],
        [pair, '/authorize?client_id=changed'],
        [`__Host-uts_mailbox_proof=${recovery}`, returnTo],
        [`__Host-uts_mailbox_proof=${sealed}*`, returnTo],
        [`__Host-uts_mailbox_proof=${'A'.repeat(3801)}`, returnTo],
      ] as const)
        expect(await readMailboxProof(request(header), key, path)).toBeNull();
      expect(await readMailboxProof(request(pair), new Uint8Array(32), returnTo)).toBeNull();
      const future = (await issuedProof(new Date(now + 1).toISOString())).pair;
      expect(await readMailboxProof(request(future), key, returnTo)).toBeNull();
      time.mockReturnValue(now + lifetimeMs);
      expect(await readMailboxProof(request(pair), key, returnTo)).toBeNull();
    } finally {
      time.mockRestore();
    }
  });
});

describe('shared mailbox claims', () => {
  const schema = z.strictObject({
    observedAt: z.iso.datetime(),
    value: z.string().min(1),
  });

  it('seals and opens claims with shared shape, size and freshness validation', async () => {
    const time = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      expect(
        await sealMailboxClaims(key, 'kilo-uts-test', schema, {
          observedAt: claims.observedAt,
          value: '',
        })
      ).toBeNull();
      const sealed = await sealMailboxClaims(key, 'kilo-uts-test', schema, {
        observedAt: claims.observedAt,
        value: 'ok',
      });
      if (sealed === null) throw new Error('valid claims did not seal');
      expect(await openMailboxClaims(key, 'kilo-uts-test', schema, sealed)).toEqual({
        observedAt: claims.observedAt,
        value: 'ok',
      });
      expect(await openMailboxClaims(key, 'kilo-uts-test', schema, `${sealed}*`)).toBeNull();
      expect(await openMailboxClaims(key, 'kilo-uts-test', schema, 'A'.repeat(3801))).toBeNull();
      expect(await openMailboxClaims(key, 'other-purpose', schema, sealed)).toBeNull();
      const future = await sealMailboxClaims(key, 'kilo-uts-test', schema, {
        observedAt: new Date(now + 1).toISOString(),
        value: 'future',
      });
      if (future === null) throw new Error('future claims did not seal');
      expect(await openMailboxClaims(key, 'kilo-uts-test', schema, future)).toBeNull();
      time.mockReturnValue(now + lifetimeMs);
      expect(await openMailboxClaims(key, 'kilo-uts-test', schema, sealed)).toBeNull();
    } finally {
      time.mockRestore();
    }
  });
});
