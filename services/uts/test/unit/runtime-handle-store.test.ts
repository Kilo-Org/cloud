import { describe, expect, it } from 'vitest';
import { UTS_SANDBOX_GRANT_MAX_TTL_SECONDS } from '@kilocode/uts-contracts';
import {
  issueRuntimeHandle,
  readRuntimeHandleForVerify,
  recheckRuntimeHandle,
  runtimeHandleAuthorityAllowed,
  runtimeHandleClaims,
} from '../../src/local-credentials/runtime-handle-store';
import {
  resolveOrgAuthorityOrNull,
  type AuthorityPorts,
  type OrgAuthorityAnswer,
} from '../../src/sso-authority/ports';
import { AuthorityFixture } from '../db/sso-stub';
import { fakeDatabase as database, type Query } from '../fake-database-support';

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

const REQUEST_TIME = '2026-12-23T00:00:00.000Z';
const GRANT_EXPIRY = '2027-01-15T09:00:00.000Z';
const GRANT_EXPIRY_EPOCH = 1_800_003_600;

function normalized(query: Query) {
  return query.text.replace(/\s+/g, ' ').trim().toLowerCase();
}

const isGrantRowLock = (query: Query) => {
  const text = normalized(query);
  return text.includes('from "uts"."sandbox_grants"') && text.includes('for update');
};
const isSubjectTryLock = (query: Query) =>
  normalized(query).includes('pg_try_advisory_xact_lock_shared');
const isFenceProbe = (query: Query) => {
  const text = normalized(query);
  return text.includes('as fenced') && text.includes('authority_holds');
};
const isLiveRead = (query: Query) => {
  const text = normalized(query);
  const fromGrant = text.includes('from "uts"."sandbox_grants"');
  const joinedAccounts = text.includes('inner join "uts"."accounts"');
  return fromGrant && joinedAccounts;
};
const isRuntimeHandleRead = (query: Query) =>
  normalized(query).includes('from "uts"."runtime_handles"');
const isRuntimeHandleWrite = (query: Query) =>
  normalized(query).includes('insert into "uts"."runtime_handles"');
const isAuditWrite = (query: Query) =>
  normalized(query).includes('insert into "uts"."audit_events"');

type HandleStubState = {
  accountStatus: 'active' | 'blocked';
  revoked: boolean;
  lockContended: boolean;
  preparedHold: boolean;
  subjectOperationsAhead: boolean;
};

type HandleStubOptions = {
  orgId?: string | null;
  accountStatus?: 'active' | 'blocked';
  revoked?: boolean;
  lockContended?: boolean;
  preparedHold?: boolean;
  authorityVersion?: number;
  subjectOperationsAhead?: boolean;
  onTryLock?: (state: HandleStubState) => void;
};

/**
 * Deterministic isolated fault-injection stub for runtime-handle issuance. Each scenario seeds a
 * single concurrent failure into a local in-memory Postgres stand-in (contended subject lock,
 * committed prepared hold, revocation racing the fence, newer subject operation); no network,
 * production state, or external service is involved.
 */
function handleDatabase(options: HandleStubOptions = {}) {
  const orgId = options.orgId ?? null;
  const state: HandleStubState = {
    accountStatus: options.accountStatus ?? 'active',
    revoked: options.revoked ?? false,
    lockContended: options.lockContended ?? false,
    preparedHold: options.preparedHold ?? false,
    subjectOperationsAhead: options.subjectOperationsAhead ?? false,
  };
  const events: string[] = [];
  const { db, queries } = database(query => {
    if (isGrantRowLock(query)) {
      events.push('grant-lock');
      return [
        [
          binding.grantId,
          ACCOUNT_ID,
          orgId,
          'active',
          REQUEST_TIME,
          GRANT_EXPIRY,
          GRANT_EXPIRY_EPOCH,
          true,
        ],
      ];
    }
    if (isSubjectTryLock(query)) {
      events.push('subject-lock');
      options.onTryLock?.(state);
      return [{ locked: !state.lockContended }];
    }
    if (isFenceProbe(query)) {
      events.push('fence-probe');
      const checksSubjectOperations = normalized(query).includes('uts.subject_operations');
      const fenced =
        state.preparedHold ||
        (checksSubjectOperations &&
          options.authorityVersion !== undefined &&
          state.subjectOperationsAhead);
      return [{ fenced }];
    }
    if (isLiveRead(query)) {
      events.push('live-read');
      return state.accountStatus === 'active' && !state.revoked ? [[ACCOUNT_ID]] : [];
    }
    if (isRuntimeHandleRead(query)) {
      events.push('handle-read');
      return [];
    }
    if (isRuntimeHandleWrite(query)) {
      events.push('handle-write');
      return [];
    }
    if (isAuditWrite(query)) {
      events.push('audit-write');
      return [];
    }
    throw new Error(`Unexpected runtime handle statement: ${query.text}`);
  });
  return { db, queries, events, state };
}

function memberAuthority(
  authorityVersion: number,
  ssoEnforcement: 'off' | 'required' = 'off'
): OrgAuthorityAnswer {
  return {
    kind: 'member',
    organization: { id: ORG_ID, name: 'Test Org', role: 'member', ssoEnforcement },
    sso: { kind: 'not_checked' },
    authorityVersion,
  };
}

async function expectRetryable(promise: Promise<unknown>) {
  await expect(promise).rejects.toMatchObject({
    name: 'IdentityStoreError',
    failure: 'retryable',
    sqlState: '40001',
  });
}

const grantCases: Array<{
  name: string;
  orgId: string | null;
  authorityVersion?: number;
  authority: OrgAuthorityAnswer | null;
}> = [
  { name: 'personal', orgId: null, authority: null },
  { name: 'organization', orgId: ORG_ID, authorityVersion: 7, authority: memberAuthority(7) },
];

const refusalCases: Array<{ label: string; authority: OrgAuthorityAnswer }> = [
  { label: 'non-member', authority: { kind: 'not_member', authorityVersion: 7 } },
  { label: 'required-SSO', authority: memberAuthority(7, 'required') },
];

describe('issueRuntimeHandle authority-hold fence ordering', () => {
  it.each(grantCases)(
    'refuses a $name grant retryably while a concurrent hold prepare owns the subject lock',
    async ({ orgId, authorityVersion, authority }) => {
      const { db, queries, events } = handleDatabase({
        orgId,
        authorityVersion,
        lockContended: true,
      });

      await expectRetryable(issueRuntimeHandle(db, 'development', HASH, null, binding, authority));

      expect(events).toEqual(['grant-lock', 'subject-lock']);
      expect(queries.some(isLiveRead)).toBe(false);
      expect(queries.some(isRuntimeHandleWrite)).toBe(false);
      expect(queries.some(isAuditWrite)).toBe(false);
    }
  );

  it.each(grantCases)(
    'refuses a $name grant retryably when a prepared hold masks the account, before reading liveness',
    async ({ orgId, authorityVersion, authority }) => {
      const { db, queries, events } = handleDatabase({
        orgId,
        authorityVersion,
        accountStatus: 'blocked',
        preparedHold: true,
      });

      await expectRetryable(issueRuntimeHandle(db, 'development', HASH, null, binding, authority));

      expect(events).toEqual(['grant-lock', 'subject-lock', 'fence-probe']);
      expect(queries.some(isLiveRead)).toBe(false);
      expect(queries.some(isRuntimeHandleWrite)).toBe(false);
      expect(queries.some(isAuditWrite)).toBe(false);
    }
  );

  it.each(grantCases)(
    'issues a $name grant after a prepared hold aborts and the account is restored',
    async ({ orgId, authorityVersion, authority }) => {
      const held = handleDatabase({
        orgId,
        authorityVersion,
        accountStatus: 'blocked',
        preparedHold: true,
      });
      await expectRetryable(
        issueRuntimeHandle(held.db, 'development', HASH, null, binding, authority)
      );

      const retry = handleDatabase({ orgId, authorityVersion, accountStatus: 'active' });
      const result = await issueRuntimeHandle(
        retry.db,
        'development',
        HASH,
        null,
        binding,
        authority
      );

      expect(result).not.toBeNull();
      expect(result).toMatchObject({
        reused: false,
        claims: { userId: ACCOUNT_ID, grantId: binding.grantId },
      });
      if (orgId === null) expect(result?.claims).not.toHaveProperty('orgId');
      else expect(result?.claims).toMatchObject({ orgId });
      expect(retry.events).toEqual([
        'grant-lock',
        'subject-lock',
        'fence-probe',
        'live-read',
        'handle-read',
        'handle-write',
        'audit-write',
      ]);
    }
  );

  it.each(grantCases)(
    'does not mint a $name grant when a revocation lands before the fence completes',
    async ({ orgId, authorityVersion, authority }) => {
      const { db, events } = handleDatabase({
        orgId,
        authorityVersion,
        onTryLock: state => {
          state.revoked = true;
        },
      });

      await expect(
        issueRuntimeHandle(db, 'development', HASH, null, binding, authority)
      ).resolves.toBeNull();

      expect(events).toContain('subject-lock');
      expect(events).toContain('live-read');
      expect(events.indexOf('subject-lock')).toBeLessThan(events.indexOf('live-read'));
      expect(events).not.toContain('handle-write');
      expect(events).not.toContain('audit-write');
    }
  );

  it('refuses an organization grant retryably when a newer subject operation fences the authority version before liveness', async () => {
    const { db, queries, events } = handleDatabase({
      orgId: ORG_ID,
      authorityVersion: 7,
      subjectOperationsAhead: true,
    });

    await expectRetryable(
      issueRuntimeHandle(db, 'development', HASH, null, binding, memberAuthority(7))
    );

    expect(events).toEqual(['grant-lock', 'subject-lock', 'fence-probe']);
    const probe = queries.find(isFenceProbe);
    expect(probe).toBeDefined();
    expect(normalized(probe!)).toContain('from uts.subject_operations');
    expect(probe!.params).toContain('7');
    expect(queries.some(isLiveRead)).toBe(false);
    expect(queries.some(isRuntimeHandleWrite)).toBe(false);
    expect(queries.some(isAuditWrite)).toBe(false);
  });

  it('fences a personal grant with no organization policy check even when an authority answer is supplied', async () => {
    const { db, queries, events } = handleDatabase({
      orgId: null,
      authorityVersion: 7,
      subjectOperationsAhead: true,
    });

    const result = await issueRuntimeHandle(
      db,
      'development',
      HASH,
      null,
      binding,
      memberAuthority(7)
    );

    expect(result).not.toBeNull();
    expect(result?.claims).not.toHaveProperty('orgId');
    expect(events).toEqual([
      'grant-lock',
      'subject-lock',
      'fence-probe',
      'live-read',
      'handle-read',
      'handle-write',
      'audit-write',
    ]);
    const probe = queries.find(isFenceProbe);
    expect(probe).toBeDefined();
    expect(normalized(probe!)).not.toContain('uts.subject_operations');
    expect(probe!.params).not.toContain('7');
  });

  it('refuses an organization grant without an authority answer before any fence or liveness read', async () => {
    const { db, queries } = handleDatabase({ orgId: ORG_ID });

    await expectRetryable(issueRuntimeHandle(db, 'development', HASH, null, binding, null));

    expect(queries).toHaveLength(1);
  });

  it.each(refusalCases)(
    'fences an organization grant before refusing a $label',
    async ({ authority }) => {
      const { db, events } = handleDatabase({ orgId: ORG_ID, authorityVersion: 7 });

      await expect(
        issueRuntimeHandle(db, 'development', HASH, null, binding, authority)
      ).resolves.toBeNull();

      expect(events).toEqual(['grant-lock', 'subject-lock', 'fence-probe', 'live-read']);
      expect(events).not.toContain('handle-write');
      expect(events).not.toContain('audit-write');
    }
  );

  it.each(grantCases)(
    'returns null for a genuinely blocked $name account after fencing with no hold',
    async ({ orgId, authorityVersion, authority }) => {
      const { db, events } = handleDatabase({
        orgId,
        authorityVersion,
        accountStatus: 'blocked',
      });

      await expect(
        issueRuntimeHandle(db, 'development', HASH, null, binding, authority)
      ).resolves.toBeNull();

      expect(events).toEqual(['grant-lock', 'subject-lock', 'fence-probe', 'live-read']);
      expect(events).not.toContain('handle-write');
      expect(events).not.toContain('audit-write');
    }
  );

  it.each(grantCases)(
    'returns null for a genuinely revoked $name account after fencing with no hold',
    async ({ orgId, authorityVersion, authority }) => {
      const { db, events } = handleDatabase({
        orgId,
        authorityVersion,
        revoked: true,
      });

      await expect(
        issueRuntimeHandle(db, 'development', HASH, null, binding, authority)
      ).resolves.toBeNull();

      expect(events).toEqual(['grant-lock', 'subject-lock', 'fence-probe', 'live-read']);
      expect(events).not.toContain('handle-write');
      expect(events).not.toContain('audit-write');
    }
  );
});

async function verify(
  db: Parameters<typeof readRuntimeHandleForVerify>[0],
  ports: AuthorityPorts,
  hash: Buffer,
  expiryOnly: boolean
) {
  const row = await readRuntimeHandleForVerify(db, hash, expiryOnly);
  if (row === null) return null;
  if (expiryOnly || row.orgId === null)
    return runtimeHandleClaims(row.binding, row.accountId, row.orgId);
  const authority = await resolveOrgAuthorityOrNull(ports, row.accountId, row.orgId);
  if (!runtimeHandleAuthorityAllowed(authority)) return null;
  return await recheckRuntimeHandle(db, hash, row, authority);
}

describe('verifyRuntimeHandle organization authority handling', () => {
  it('short-circuits a definitive not_member refusal before any post-authority query', async () => {
    const fixture = new AuthorityFixture();
    const { db, queries } = database((_query, index) => (index === 0 ? [preReadRow] : undefined));

    await expect(verify(db, fixture.ports, HASH, false)).resolves.toBeNull();
    expect(queries).toHaveLength(1);
  });

  it('short-circuits a required SSO refusal before any post-authority query', async () => {
    const fixture = new AuthorityFixture().member(ACCOUNT_ID, ORG_ID).policy(ORG_ID, 'required');
    const { db, queries } = database((_query, index) => (index === 0 ? [preReadRow] : undefined));

    await expect(verify(db, fixture.ports, HASH, false)).resolves.toBeNull();
    expect(queries).toHaveLength(1);
  });

  it('throws retryable for an unavailable authority without post-authority queries', async () => {
    const ports: AuthorityPorts = {
      orgs: async () => ({ outcome: 'retry' }),
      sso: async () => ({ outcome: 'retry' }),
    };
    const { db, queries } = database((_query, index) => (index === 0 ? [preReadRow] : undefined));

    await expect(verify(db, ports, HASH, false)).rejects.toMatchObject({
      failure: 'retryable',
    });
    expect(queries).toHaveLength(1);
  });

  it('merges the post-authority liveness recheck and version fence into one query', async () => {
    const { db, queries } = database((_query, index) =>
      index === 0 ? [preReadRow] : [[binding, false]]
    );

    const result = await verify(db, openMemberPorts(7), HASH, false);

    expect(result).toMatchObject({ userId: ACCOUNT_ID, orgId: ORG_ID });
    expect(queries).toHaveLength(2);
    const postAuthority = queries[1];
    expect(postAuthority.text).toContain('FROM uts.subject_operations');
    expect(postAuthority.params).toContain('7');
    expect(postAuthority.text).toContain('"accounts"."revoked_before"');
    expect(postAuthority.text).toContain('uts.revocations');
    expect(postAuthority.text).not.toContain('subject_cutoff');
  });

  it('refuses a handle fenced by a newer subject operation', async () => {
    const { db, queries } = database((_query, index) =>
      index === 0 ? [preReadRow] : [[binding, true]]
    );

    await expect(verify(db, openMemberPorts(7), HASH, false)).resolves.toBeNull();
    expect(queries).toHaveLength(2);
  });

  it('keeps the personal handle path to a single query and bypasses live predicates for expiryOnly', async () => {
    const personal = [binding, ACCOUNT_ID, null] as const;
    const personalRun = database((_query, index) => (index === 0 ? [personal] : undefined));
    await expect(verify(personalRun.db, openMemberPorts(7), HASH, false)).resolves.toMatchObject({
      userId: ACCOUNT_ID,
    });
    expect(personalRun.queries).toHaveLength(1);

    const expiryRun = database((_query, index) => (index === 0 ? [preReadRow] : undefined));
    await expect(verify(expiryRun.db, openMemberPorts(7), HASH, true)).resolves.toMatchObject({
      userId: ACCOUNT_ID,
      orgId: ORG_ID,
    });
    expect(expiryRun.queries).toHaveLength(1);
    expect(expiryRun.queries[0].text).not.toContain('"uts"."revocations"');
  });
});

describe('issueRuntimeHandle deadline clamp', () => {
  it('parameterizes the deadline clamp with the sandbox grant max TTL', async () => {
    const { db, queries } = handleDatabase();

    const result = await issueRuntimeHandle(db, 'development', HASH, null, binding, null);

    expect(result).not.toBeNull();
    const grantLock = queries.find(isGrantRowLock);
    expect(grantLock).toBeDefined();
    expect(normalized(grantLock!)).toContain('make_interval(secs =>');
    expect(normalized(grantLock!)).not.toContain("interval '24 hours'");
    expect(grantLock!.params).toContain(UTS_SANDBOX_GRANT_MAX_TTL_SECONDS);
  });
});
