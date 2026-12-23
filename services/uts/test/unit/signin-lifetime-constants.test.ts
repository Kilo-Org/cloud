import {
  UTS_NATIVE_CODE_LIFETIME_SECONDS,
  UTS_NATIVE_EMAIL_CHALLENGE_LIFETIME_SECONDS,
  UTS_NATIVE_OIDC_CHALLENGE_LIFETIME_SECONDS,
  UTS_NATIVE_PASSKEY_CHALLENGE_LIFETIME_SECONDS,
  UTS_PASSKEY_CHALLENGE_LIFETIME_SECONDS,
} from '@kilocode/uts-contracts';
import { type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import type { UtsDb } from '../../src/db/client';
import { createEmailChallenge } from '../../src/signin/native/email-challenge';
import { flowCookie } from '../../src/signin/flows';

const dialect = new PgDialect();

describe('sign-in lifetime constants', () => {
  it('keeps the native passkey lifetime on the shared passkey challenge lifetime', () => {
    expect(UTS_NATIVE_PASSKEY_CHALLENGE_LIFETIME_SECONDS).toBe(
      UTS_PASSKEY_CHALLENGE_LIFETIME_SECONDS
    );
    expect(UTS_NATIVE_CODE_LIFETIME_SECONDS).toBe(60);
    expect(UTS_NATIVE_OIDC_CHALLENGE_LIFETIME_SECONDS).toBe(600);
    expect(UTS_NATIVE_EMAIL_CHALLENGE_LIFETIME_SECONDS).toBe(300);
  });

  it('stores the native email challenge expiry from the contract lifetime', async () => {
    let captured: SQL | null = null;
    const tx = {
      execute: async (query: SQL) => {
        captured = query;
        return { rows: [] };
      },
    } as unknown as UtsDb;

    await createEmailChallenge(tx, {
      stateHash: new Uint8Array(32).fill(1),
      binderHash: new Uint8Array(32).fill(2),
      returnTo: '/signed-in',
    });

    expect(captured).not.toBeNull();
    const query = dialect.sqlToQuery(captured!);
    expect(query.params).toContain(UTS_NATIVE_EMAIL_CHALLENGE_LIFETIME_SECONDS);
  });

  it('gives the flow cookie the contract sign-in flow lifetime', () => {
    expect(flowCookie('__Host-uts_flow_test', 'binder')).toContain(
      `Max-Age=${UTS_NATIVE_OIDC_CHALLENGE_LIFETIME_SECONDS}`
    );
  });
});
