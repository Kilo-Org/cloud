import { describe, expect, it } from 'vitest';
import {
  issueRuntimeHandle,
  verifyRuntimeHandle,
} from '../../src/local-credentials/runtime-handle-store';
import type { AuthorityPorts } from '../../src/sso-authority/ports';
import { AuthorityFixture } from '../db/sso-stub';
import { fakeDatabase as database } from '../fake-database-support';

const ACCOUNT_ID = '22222222-2222-4222-8222-222222222222';
const ORG_ID = '33333333-3333-4333-8333-333333333333';
const HASH = Buffer.alloc(32, 1);

const binding = {
  grantId: '44444444-4444-4444-8444-444444444444',
  sessionId: 'agent_runtime_handle_store_test',
  sandboxSessionKey: 'agent_runtime_handle_store_test:0',
  authorizationId: '55555555-5555-4555-8555-555555555555',
  allocationId: 'allocation-1',
  kiloSessionId: 'ses_runtime_handle_store_test',
  nonce: 'A'.repeat(43),
  mode: 'contained',
  fence: {
    plane: 'control',
    providerInstanceId: 'provider-1',
    wrapperInstanceId: 'wrapper-1',
    connectionId: 'connection-1',
    connectionOrdinal: 1,
  },
  iat: 1_800_000_000,
  exp: 1_800_003_600,
} as const;

/** Drizzle reads node-postgres rows in array mode; the columns follow each SELECT list order. */
const preReadRow = [binding, ACCOUNT_ID, ORG_ID] as const;

function openMemberPorts(authorityVersion: number): AuthorityPorts {
  return {
    orgs: async () => ({
      outcome: 'ok',
      organizations: [{ id: ORG_ID, name: 'test-org', role: 'member', ssoEnforcement: 'off' }],
      authority_version: authorityVersion,
    }),
    sso: async () => ({ outcome: 'not_found' }),
  };
}

describe('issueRuntimeHandle sandbox session key validation', () => {
  it('refuses a key that does not parse or names another session before querying', async () => {
    for (const sandboxSessionKey of [
      binding.sessionId,
      `${binding.sessionId}:01`,
      'other-session:0',
    ]) {
      const { db, queries } = database(() => undefined);
      const result = await issueRuntimeHandle(
        db,
        'development',
        HASH,
        null,
        { ...binding, sandboxSessionKey },
        null
      );
      expect(result).toBeNull();
      expect(queries).toHaveLength(0);
    }
  });

  it('refuses unsafe generations, newline-bearing keys, and overlength keys before querying', async () => {
    const newlineSessionId = `${binding.sessionId}\n`;
    const overlengthSessionId = 's'.repeat(255);
    const cases = [
      { sandboxSessionKey: `${binding.sessionId}:9007199254740992` },
      { sandboxSessionKey: `${binding.sessionId}:999999999999999999999999` },
      { sessionId: newlineSessionId, sandboxSessionKey: `${newlineSessionId}:0` },
      { sandboxSessionKey: `${binding.sessionId}\n:0` },
      { sandboxSessionKey: `${binding.sessionId}:\n0` },
      { sessionId: overlengthSessionId, sandboxSessionKey: `${overlengthSessionId}:0` },
    ];
    expect(cases.some(({ sandboxSessionKey }) => sandboxSessionKey.length > 256)).toBe(true);
    for (const override of cases) {
      const { db, queries } = database(() => undefined);
      const result = await issueRuntimeHandle(
        db,
        'development',
        HASH,
        null,
        { ...binding, ...override },
        null
      );
      expect(result).toBeNull();
      expect(queries).toHaveLength(0);
    }
  });
});

describe('verifyRuntimeHandle organization authority handling', () => {
  it('short-circuits a definitive not_member refusal before any post-authority query', async () => {
    const fixture = new AuthorityFixture();
    const { db, queries } = database((_query, index) => (index === 0 ? [preReadRow] : undefined));

    await expect(verifyRuntimeHandle(db, fixture.ports, HASH, false)).resolves.toBeNull();
    expect(queries).toHaveLength(1);
  });

  it('short-circuits a required SSO refusal before any post-authority query', async () => {
    const fixture = new AuthorityFixture().member(ACCOUNT_ID, ORG_ID).policy(ORG_ID, 'required');
    const { db, queries } = database((_query, index) => (index === 0 ? [preReadRow] : undefined));

    await expect(verifyRuntimeHandle(db, fixture.ports, HASH, false)).resolves.toBeNull();
    expect(queries).toHaveLength(1);
  });

  it('throws retryable for an unavailable authority without post-authority queries', async () => {
    const ports: AuthorityPorts = {
      orgs: async () => ({ outcome: 'retry' }),
      sso: async () => ({ outcome: 'retry' }),
    };
    const { db, queries } = database((_query, index) => (index === 0 ? [preReadRow] : undefined));

    await expect(verifyRuntimeHandle(db, ports, HASH, false)).rejects.toMatchObject({
      failure: 'retryable',
    });
    expect(queries).toHaveLength(1);
  });

  it('merges the post-authority liveness recheck and version fence into one query', async () => {
    const { db, queries } = database((_query, index) =>
      index === 0 ? [preReadRow] : [[binding, false]]
    );

    const result = await verifyRuntimeHandle(db, openMemberPorts(7), HASH, false);

    expect(result).toMatchObject({ userId: ACCOUNT_ID, orgId: ORG_ID });
    expect(queries).toHaveLength(2);
    const postAuthority = queries[1];
    expect(postAuthority.text).toContain('FROM uts.subject_operations');
    expect(postAuthority.params).toContain('7');
    expect(postAuthority.text).toContain('"accounts"."revoked_before"');
    expect(postAuthority.text).toContain('"uts"."revocations"');
    expect(postAuthority.text).not.toContain('subject_cutoff');
  });

  it('refuses a handle fenced by a newer subject operation', async () => {
    const { db, queries } = database((_query, index) =>
      index === 0 ? [preReadRow] : [[binding, true]]
    );

    await expect(verifyRuntimeHandle(db, openMemberPorts(7), HASH, false)).resolves.toBeNull();
    expect(queries).toHaveLength(2);
  });

  it('keeps the personal handle path to a single query and bypasses live predicates for expiryOnly', async () => {
    const personal = [binding, ACCOUNT_ID, null] as const;
    const personalRun = database((_query, index) => (index === 0 ? [personal] : undefined));
    await expect(
      verifyRuntimeHandle(personalRun.db, openMemberPorts(7), HASH, false)
    ).resolves.toMatchObject({ userId: ACCOUNT_ID });
    expect(personalRun.queries).toHaveLength(1);

    const expiryRun = database((_query, index) => (index === 0 ? [preReadRow] : undefined));
    await expect(
      verifyRuntimeHandle(expiryRun.db, openMemberPorts(7), HASH, true)
    ).resolves.toMatchObject({ userId: ACCOUNT_ID, orgId: ORG_ID });
    expect(expiryRun.queries).toHaveLength(1);
    expect(expiryRun.queries[0].text).not.toContain('"uts"."revocations"');
  });
});
