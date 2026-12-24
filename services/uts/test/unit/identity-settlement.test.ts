import { createHash } from 'node:crypto';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { createUtsDb } from '../../src/db/client';
import {
  openBrowserSession,
  signInWithMethod,
  ssoDecisionForAccount,
  ssoRequiredForSignIn,
} from '../../src/signin/identity-settlement';

const ACCOUNT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const METHOD = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const SESSION = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const AUTH_TIME = new Date('2026-01-02T03:04:05.000Z');
const TOKEN_HASH = new Uint8Array(createHash('sha256').update('session-token').digest());

const NETWORK = { userAgent: 'test', clientIp: null, asn: null, country: null, city: null };
const ENVIRONMENT: 'development' | 'production' = 'development';
const NOT_FOUND_SSO = async () => ({ outcome: 'not_found' as const });

type Query = { text: string; values: unknown[] };

type Row = {
  id: string;
  accountId: string;
  status: string;
  email: string;
  workosConnectionId: string | null;
  verifiedEmail: string | null;
  importedAt: string | null;
  recoveryAllowed: boolean;
  touchLastUsedAt: boolean;
};

function settledRow(overrides: Partial<Row> = {}): Row {
  return {
    id: METHOD,
    accountId: ACCOUNT,
    status: 'active',
    email: 'user@example.com',
    workosConnectionId: null,
    verifiedEmail: 'user@example.com',
    importedAt: null,
    recoveryAllowed: true,
    touchLastUsedAt: false,
    ...overrides,
  };
}

function rowAsArray(row: Row): unknown[] {
  return [
    row.id,
    row.accountId,
    row.status,
    row.email,
    row.workosConnectionId,
    row.verifiedEmail,
    row.importedAt,
    row.recoveryAllowed,
    row.touchLastUsedAt,
  ];
}

function fakeDb(
  options: {
    settled?: Row | null;
    session?: { id: string; auth_time: Date } | null;
    emailAccounts?: { id: string; email: string | null }[];
    subjectLockAcquired?: boolean;
    membershipFenced?: boolean;
  } = {}
) {
  const queries: Query[] = [];
  const client = {
    query: async (
      input: string | { text: string; values?: unknown[]; rowMode?: string },
      maybeValues?: unknown[]
    ) => {
      const text = typeof input === 'string' ? input : input.text;
      const values = maybeValues ?? (typeof input === 'string' ? [] : [...(input.values ?? [])]);
      queries.push({ text, values });
      let rows: unknown[] = [];
      if (/for no key update/i.test(text) && /from\s+(?:"uts"\.)?"accounts"/i.test(text)) {
        const row = options.settled === undefined ? settledRow() : options.settled;
        rows = row === null ? [] : [rowAsArray(row)];
      } else if (/pg_try_advisory_xact_lock_shared/i.test(text)) {
        rows = [{ locked: options.subjectLockAcquired ?? true }];
      } else if (/AS fenced/i.test(text) && /uts\.authority_holds/i.test(text)) {
        rows = [{ fenced: options.membershipFenced ?? false }];
      } else if (
        /insert into\s+(?:"uts"\.)?"browser_sessions"/i.test(text) &&
        /\bselect\b/i.test(text)
      ) {
        const session =
          options.session === undefined ? { id: SESSION, auth_time: AUTH_TIME } : options.session;
        rows = session === null ? [] : [session];
      } else if (/AS network_key/i.test(text)) {
        rows = [{ known: true, network_key: null }];
      } else if (/from\s+(?:"uts"\.)?"email_codes"/i.test(text)) {
        rows = (options.emailAccounts ?? []).map(account => [account.id, account.email]);
      }
      return { rows, fields: [], rowCount: rows.length, command: 'SELECT' };
    },
  };
  return { db: createUtsDb(client as unknown as pg.Client), queries };
}

/**
 * Extracts one CTE body by balanced parentheses, so an assertion about a gate cannot match a
 * later CTE's gate instead.
 */
function cteBody(text: string, name: string): string {
  const match = new RegExp(`\\b${name}\\s+as\\s*\\(`, 'i').exec(text);
  expect(match).not.toBeNull();
  const start = match!.index + match![0].length;
  let depth = 0;
  for (let index = start; index < text.length; index += 1) {
    const char = text[index];
    if (char === "'") {
      index += 1;
      while (index < text.length) {
        if (text[index] === "'") {
          if (text[index + 1] !== "'") break;
          index += 1;
        }
        index += 1;
      }
    } else if (char === '(') {
      depth += 1;
    } else if (char === ')') {
      if (depth === 0) return text.slice(start, index);
      depth -= 1;
    }
  }
  throw new Error(`unterminated CTE ${name}`);
}

const sessionInput: {
  environment: 'development' | 'production';
  network: typeof NETWORK;
  sessionTokenHash: Uint8Array;
} = {
  environment: ENVIRONMENT,
  network: NETWORK,
  sessionTokenHash: TOKEN_HASH,
};

describe('ssoRequiredForSignIn', () => {
  it.each(['email_code', 'email_link'] as const)(
    'resolves %s in one joined query over the latest matching email code',
    async kind => {
      const { db, queries } = fakeDb({
        emailAccounts: [{ id: ACCOUNT, email: 'user@example.com' }],
      });
      const hash = new Uint8Array(createHash('sha256').update(kind).digest());

      await expect(
        ssoRequiredForSignIn(
          db,
          NOT_FOUND_SSO,
          kind === 'email_code' ? { kind, emailHash: hash } : { kind, linkHash: hash }
        )
      ).resolves.toEqual({
        checkedAccountId: ACCOUNT,
        checkedDomain: 'example.com',
        required: false,
        domainAuthority: { kind: 'absent' },
      });
      expect(queries).toHaveLength(1);
      const text = queries[0].text;
      expect(text).toMatch(/from\s*\(\s*select[\s\S]*from\s+(?:"uts"\.)?"email_codes"/i);
      expect(text).toMatch(/order by[\s\S]*created_at[\s\S]*desc\s+limit/i);
      expect(text).toMatch(
        /inner join\s+(?:"uts"\.)?"sign_in_methods"[\s\S]*inner join\s+(?:"uts"\.)?"accounts"/i
      );
    }
  );

  it('returns null when the latest matching email code has no email or matching method', async () => {
    const { db, queries } = fakeDb({ emailAccounts: [] });
    const hash = new Uint8Array(createHash('sha256').update('missing').digest());

    await expect(
      ssoRequiredForSignIn(db, null, { kind: 'email_code', emailHash: hash })
    ).resolves.toEqual({ checkedAccountId: null, checkedDomain: '', required: false });
    expect(queries).toHaveLength(1);
  });
});

describe('openBrowserSession', () => {
  it('creates the session, history, and audit, then prunes in a separate statement', async () => {
    const { db, queries } = fakeDb();

    const session = await openBrowserSession(db, sessionInput, ACCOUNT, 'email_code', {});

    expect(session.id).toBe(SESSION);
    expect(queries).toHaveLength(2);
    const create = queries[0].text;
    expect(create).toMatch(/with inserted_session as/i);
    expect(create).toMatch(/insert into\s+(?:"uts"\.)?"browser_sessions"/i);
    expect(create).toMatch(/from\s+(?:"uts"\.)?"accounts"\s+as a/i);
    expect(create).toMatch(/not exists/i);
    expect(create).toMatch(/from\s+(?:"uts"\.)?"revocations"\s+as r/i);
    expect(create).toMatch(/revoked_before/i);
    expect(create).toMatch(/baseline as/i);
    expect(create).toMatch(/known_network as/i);
    expect(create).toMatch(/new_notice as/i);
    expect(create).toMatch(/inserted_sign_in as/i);
    expect(create).toMatch(/inserted_audit as/i);
    expect(create).not.toMatch(/pruned_sign_ins/i);
    expect(create).not.toMatch(/delete from/i);
    expect(create).toMatch(/jsonb_set\([^)]*'\{data,attributes,sessionId\}'/i);
    expect(queries.some(query => /subject_cutoff/i.test(query.text))).toBe(false);
    expect(
      queries.some(
        query =>
          /^\s*select\b/i.test(query.text) && /from\s+(?:"uts"\.)?"accounts"/i.test(query.text)
      )
    ).toBe(false);
    expect(queries[1].text).toMatch(/delete from\s+(?:"uts"\.)?"sign_ins"/i);
    expect(queries[1].text).toMatch(/order by signed_in_at desc, id desc offset 50/i);
    expect(queries[1].values).toContain(ACCOUNT);
  });

  it('gates every data-modifying CTE on inserted_session when the account is revoked', async () => {
    const { db, queries } = fakeDb({ session: null });

    await expect(
      openBrowserSession(db, sessionInput, ACCOUNT, 'email_code', {})
    ).rejects.toMatchObject({ failure: 'retryable', sqlState: '40001' });
    expect(queries).toHaveLength(1);
    const create = queries[0].text;
    expect(create).toMatch(/insert into\s+(?:"uts"\.)?"browser_sessions"/i);
    expect(create).toMatch(/not exists/i);
    expect(cteBody(create, 'known_network')).toMatch(/cross join inserted_session/i);
    expect(cteBody(create, 'new_notice')).toMatch(/exists \(select 1 from inserted_session\)/i);
    expect(cteBody(create, 'inserted_sign_in')).toMatch(/cross join inserted_session/i);
    expect(cteBody(create, 'inserted_audit')).toMatch(/from inserted_session/i);
    expect(create).not.toMatch(/pruned_sign_ins/i);
    expect(create).not.toMatch(/touched_method/i);
  });
});

describe('signInWithMethod', () => {
  const settle = async (db: ReturnType<typeof fakeDb>['db']) =>
    signInWithMethod(
      db,
      sessionInput,
      {
        provider: 'email',
        subject: 'user@example.com',
        email: 'user@example.com',
        connectionId: null,
        workosOrganizationId: null,
      },
      'email_code',
      undefined,
      { checkedAccountId: ACCOUNT, checkedDomain: 'example.com', required: false },
      null,
      null
    );

  it('locks accounts then methods and settles in one consolidated CTE statement', async () => {
    const { db, queries } = fakeDb({ settled: settledRow({ touchLastUsedAt: false }) });

    await expect(settle(db)).resolves.toMatchObject({ outcome: 'signed_in' });

    expect(queries).toHaveLength(3);
    const locked = queries[0];
    expect(locked.text).toMatch(/for no key update/i);
    expect(locked.text).toMatch(
      /from\s+(?:"uts"\.)?"accounts"\s+inner join\s+(?:"uts"\.)?"sign_in_methods"/i
    );
    expect(queries[1].text).toMatch(/with inserted_session as/i);
    expect(queries[1].text).toMatch(/insert into\s+(?:"uts"\.)?"browser_sessions"/i);
    expect(queries[1].text).not.toMatch(/touched_method/i);
    expect(queries.some(query => /^\s*update\b/i.test(query.text))).toBe(false);
  });

  it('folds last_used_at refresh into the consolidated sign-in statement', async () => {
    const { db, queries } = fakeDb({ settled: settledRow({ touchLastUsedAt: true }) });

    await expect(settle(db)).resolves.toMatchObject({ outcome: 'signed_in' });

    expect(queries).toHaveLength(3);
    const settledQuery = queries[1];
    expect(settledQuery.text).toMatch(/touched_method as/i);
    const touchedMethod = cteBody(settledQuery.text, 'touched_method');
    expect(touchedMethod).toMatch(/update\s+(?:"uts"\.)?"sign_in_methods"/i);
    expect(touchedMethod).toMatch(/set "last_used_at" = now\(\)/i);
    expect(touchedMethod).toMatch(/exists \(select 1 from inserted_session\)/i);
    expect(settledQuery.values).toContain(METHOD);
    expect(queries.some(query => /^\s*update\b/i.test(query.text))).toBe(false);
  });

  it('refuses an account reset replayed after recovery as link_required', async () => {
    const { db, queries } = fakeDb({
      settled: settledRow({ recoveryAllowed: false }),
    });

    await expect(
      signInWithMethod(
        db,
        { ...sessionInput, recoveryObservedAt: '2026-01-01T00:00:00.000Z' },
        {
          provider: 'email',
          subject: 'user@example.com',
          email: 'user@example.com',
          connectionId: null,
          workosOrganizationId: null,
        },
        'email_code',
        undefined,
        { checkedAccountId: ACCOUNT, checkedDomain: 'example.com', required: false },
        null,
        null
      )
    ).resolves.toEqual({ outcome: 'link_required' });
    expect(queries).toHaveLength(1);
    expect(queries[0].text).toMatch(/revoked_before/i);
  });

  it('returns account_missing in the same single lookup when no method row exists', async () => {
    const { db, queries } = fakeDb({ settled: null });

    await expect(settle(db)).resolves.toEqual({ outcome: 'account_missing' });
    expect(queries).toHaveLength(1);
    expect(queries[0].text).toMatch(/for no key update/i);
  });

  it('fences an imported WorkOS sign-in against concurrent membership removals using authorityVersion', async () => {
    const workosAuthority = {
      kind: 'ok' as const,
      appOrganizationId: '11111111-1111-4111-8111-111111111111',
      orgName: 'Acme',
      workosOrganizationId: 'org_workos',
      workosConnectionIds: ['conn_workos'],
      workosConnectionId: 'conn_workos',
      verifiedDomains: ['example.com'],
      enforcement: 'required' as const,
    };
    const importedRow = settledRow({
      importedAt: '2024-01-01T00:00:00.000Z',
      workosConnectionId: 'conn_workos',
    });
    const runWorkos = (db: ReturnType<typeof fakeDb>['db'], authorityVersion: number) =>
      signInWithMethod(
        db,
        sessionInput,
        {
          provider: 'workos',
          subject: 'workos-sub',
          email: 'user@example.com',
          connectionId: 'conn_workos',
          workosOrganizationId: 'org_workos',
        },
        'sso',
        undefined,
        {
          checkedAccountId: ACCOUNT,
          checkedDomain: 'example.com',
          required: true,
          domainAuthority: workosAuthority,
        },
        workosAuthority,
        { kind: 'member', authorityVersion }
      );

    // A newer subject_operations row fences settlement before any session is inserted.
    const fenced = fakeDb({ settled: importedRow, membershipFenced: true });
    await expect(runWorkos(fenced.db, 42)).rejects.toMatchObject({
      failure: 'retryable',
      sqlState: '40001',
    });
    const fenceQuery = fenced.queries.find(q => /uts\.subject_operations/i.test(q.text));
    expect(fenceQuery).toBeDefined();
    expect(fenceQuery!.values).toContain('42');
    expect(
      fenced.queries.some(q => /insert into\s+(?:"uts"\.)?"browser_sessions"/i.test(q.text))
    ).toBe(false);

    // Contended subject advisory lock also fails closed with retryable 40001.
    const contended = fakeDb({ settled: importedRow, subjectLockAcquired: false });
    await expect(runWorkos(contended.db, 42)).rejects.toMatchObject({
      failure: 'retryable',
      sqlState: '40001',
    });
    expect(
      contended.queries.some(q => /insert into\s+(?:"uts"\.)?"browser_sessions"/i.test(q.text))
    ).toBe(false);

    // Unfenced imported WorkOS sign-in checks the version fence and opens the session.
    const clear = fakeDb({ settled: importedRow, membershipFenced: false });
    await expect(runWorkos(clear.db, 42)).resolves.toMatchObject({ outcome: 'signed_in' });
    expect(clear.queries.some(q => /uts\.subject_operations/i.test(q.text))).toBe(true);
    expect(
      clear.queries.some(q => /insert into\s+(?:"uts"\.)?"browser_sessions"/i.test(q.text))
    ).toBe(true);
  });

  it('fences optional->required domain SSO flips via DB authority_holds and subject_operations with zero in-tx HTTP', async () => {
    const orgId = '11111111-1111-4111-8111-111111111111';
    let ssoCalls = 0;
    const liveSso = async () => {
      ssoCalls += 1;
      return {
        outcome: 'ok' as const,
        appOrganizationId: orgId,
        orgName: 'Acme',
        workosOrganizationId: 'org_workos_acme',
        workosConnectionIds: ['conn_workos_acme'],
        workosConnectionId: 'conn_workos_acme',
        verifiedDomains: ['example.com'],
        enforcement: 'optional' as const,
        organization_authority_version: 42,
      };
    };
    // Prefetch runs strictly outside the transaction and captures `organizationAuthorityVersion`.
    const prefetched = await ssoDecisionForAccount(liveSso, {
      id: ACCOUNT,
      email: 'user@example.com',
    });
    expect(ssoCalls).toBe(1);
    expect(prefetched.required).toBe(false);
    expect(prefetched.domainAuthority).toMatchObject({
      kind: 'ok',
      appOrganizationId: orgId,
      organizationAuthorityVersion: 42,
    });

    // When a concurrent organization authority bump (optional->required) or prepared hold causes
    // the post-lock DB fence to exclude `inserted_session`, settlement throws retryable 40001
    // with ZERO outbound SSO HTTP calls inside the transaction.
    const { db, queries } = fakeDb({
      settled: settledRow({ touchLastUsedAt: false }),
      session: null,
    });
    await expect(
      signInWithMethod(
        db,
        sessionInput,
        {
          provider: 'email',
          subject: 'user@example.com',
          email: 'user@example.com',
          connectionId: null,
          workosOrganizationId: null,
        },
        'email_code',
        undefined,
        prefetched,
        null,
        null
      )
    ).rejects.toMatchObject({ failure: 'retryable', sqlState: '40001' });

    expect(ssoCalls).toBe(1);
    expect(queries).toHaveLength(2);
    const insertSql = queries[1]!.text;
    expect(insertSql).toMatch(/from\s+(?:"uts"\.)?"authority_holds"\s+as h/i);
    expect(insertSql).toMatch(/from\s+(?:"uts"\.)?"subject_operations"\s+as so/i);
    expect(insertSql).toMatch(/"source_version"\s*>/i);
    expect(queries[1]!.values).toContain(orgId);
    expect(queries[1]!.values).toContain('42');
  });
});
