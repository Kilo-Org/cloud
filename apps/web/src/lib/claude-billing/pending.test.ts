import { afterEach, beforeEach, expect, jest, test } from '@jest/globals';
import { createHash } from 'node:crypto';
import { jwtDecrypt } from 'jose';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import type * as Pending from './pending';

const mockGet = jest.fn<() => { value: string } | undefined>();
const mockSet = jest.fn<(name: string, value: string, options: object) => void>();
jest.mock('next/headers', () => ({ cookies: async () => ({ get: mockGet, set: mockSet }) }));

const { CLAUDE_BILLING_PENDING_COOKIE, consumeClaudeBillingPending, saveClaudeBillingPending } =
  jest.requireActual<typeof Pending>('./pending');

const originalEnv = process.env;
const originalRead = globalThis.__kilocodeServerSecretRead;
const envSigner = '  pending-env-fixture  ';
const pending: Pending.ClaudeBillingPending = {
  kiloUserId: 'fixture-user',
  owner: { kind: 'personal', kiloUserId: 'fixture-user' },
  returnPath: '/profile',
  state: 'fixture-state',
  codeVerifier: 'fixture-verifier',
  userProfileId: 'fixture-profile',
  connectionVersion: 'fixture-version',
};

beforeEach(() => {
  process.env = { ...originalEnv, NEXTAUTH_SECRET: envSigner };
  globalThis.__kilocodeServerSecretRead = undefined;
  mockGet.mockReset();
  mockSet.mockReset();
});

afterEach(() => {
  process.env = originalEnv;
  globalThis.__kilocodeServerSecretRead = originalRead;
});

test.each(['env', 'sts'])(
  'preserves the billing-cookie wire format with the %s signer',
  async source => {
    const signer = source === 'sts' ? 'pending-selected-fixture' : envSigner;
    if (source === 'sts') {
      installServerSecretRead(
        Object.assign(
          async (name: string, env: string) => {
            expect(name).toBe('NEXTAUTH_SECRET');
            expect(env).toBe('');
            return signer;
          },
          { fromSts: () => true }
        )
      );
    }

    await saveClaudeBillingPending(pending);
    const cookie = mockSet.mock.calls[0]?.[1] ?? '';
    const key = createHash('sha256').update(`claude-billing-pending:${signer}`).digest();
    await expect(jwtDecrypt(cookie, key)).resolves.toMatchObject({
      payload: { pending },
      protectedHeader: { alg: 'dir', enc: 'A256GCM' },
    });
    mockGet.mockReturnValue({ value: cookie });
    await expect(consumeClaudeBillingPending()).resolves.toEqual(pending);
    expect(mockSet).toHaveBeenLastCalledWith(
      CLAUDE_BILLING_PENDING_COOKIE,
      '',
      expect.objectContaining({ maxAge: 0, path: '/claude/billing' })
    );
  }
);

test.each(['blank', 'denied'])(
  'refuses an environment cookie when the selected signer is %s',
  async failure => {
    await saveClaudeBillingPending(pending);
    mockGet.mockReturnValue({ value: mockSet.mock.calls[0]?.[1] ?? '' });
    installServerSecretRead(
      Object.assign(
        async () => {
          if (failure === 'denied') throw new Error('Selected cookie signer denied');
          return ' ';
        },
        { fromSts: () => true }
      )
    );

    await expect(consumeClaudeBillingPending()).resolves.toBeNull();
    expect(mockSet).toHaveBeenLastCalledWith(
      CLAUDE_BILLING_PENDING_COOKIE,
      '',
      expect.objectContaining({ maxAge: 0 })
    );
  }
);
