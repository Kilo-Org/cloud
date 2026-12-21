import { sql, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it, vi } from 'vitest';
import { browserSessionLiveSql, subjectNotRevokedSql } from '../../src/bff/session-queries';
import { IdentityStoreError } from '../../src/db/client';
import type { IdentityStore, UtsDb } from '../../src/db/client';
import { exchangeCode } from '../../src/grants/codes';
import { firstPartyGrantLiveSql } from '../../src/grants/liveness';
import { grantAuthority } from '../../src/grants/refresh-queries';
import { identityStoreGrants, type ExchangeCodeInput } from '../../src/grants/store';
import type { OrgAuthorityAnswer } from '../../src/sso-authority/ports';
import { accountActiveSql, preparedHoldAccountMaskSql } from '../../src/subjects/selected-sso';
import { unavailableAuthorityPorts } from '../db/sso-stub';
import { fakeDatabase as database, type Query } from '../fake-database-support';

const ACCOUNT_ID = '11111111-1111-4111-8111-111111111111';
const ORG_ID = '22222222-2222-4222-8222-222222222222';
const GRANT_ID = '66666666-6666-4666-8666-666666666666';
const CLIENT_ID = 'kilo-cli';
const CHALLENGE = 'code-challenge';
const JKT = Buffer.alloc(32, 7);

const fakeStore = (db: UtsDb, transaction = (work: (tx: UtsDb) => Promise<unknown>) => work(db)) =>
  ({
    drizzle: (work: (db: UtsDb) => Promise<unknown>) => work(db),
    transaction,
  }) as unknown as IdentityStore;

const memberAuthority = (authorityVersion?: number): OrgAuthorityAnswer => ({
  kind: 'not_member',
  ...(authorityVersion === undefined ? {} : { authorityVersion }),
});

const dialect = new PgDialect();

function predicateText(fragment: SQL): string {
  return dialect.sqlToQuery(fragment).sql.toLowerCase();
}

describe('shared authorization SQL predicates', () => {
  it('fences subject revocation and account cutoff in the one shared predicate', () => {
    const subjectRevoked = predicateText(subjectNotRevokedSql(sql`subject_id`, sql`issued_at`));
    expect(subjectRevoked).toContain('uts.revocations');
    expect(subjectRevoked).toContain("r.kind = 'subject'");
    expect(subjectRevoked).toContain('r.revoked_before >= issued_at');
    expect(subjectRevoked).toContain('uts.accounts as subject_cutoff');
    expect(subjectRevoked).toContain('subject_cutoff.revoked_before >= issued_at');

    const browserLive = predicateText(browserSessionLiveSql);
    expect(browserLive).toContain('bs.handle_issued_at');
    expect(browserLive).toContain('uts.revocations');
    expect(browserLive).toContain('subject_cutoff');
  });

  it('requires both the grant and device session active with unexpired deadlines', () => {
    const text = predicateText(
      firstPartyGrantLiveSql({
        grantStatus: sql.raw('g.status'),
        grantExpiresAt: sql.raw('g.expires_at'),
        grantIdleExpiresAt: sql.raw('g.idle_expires_at'),
        deviceSessionStatus: sql.raw('d.status'),
      })
    );
    expect(text).toContain("g.status = 'active'");
    expect(text).toContain("d.status = 'active'");
    expect(text).toContain('g.expires_at > now()');
    expect(text).toContain('g.idle_expires_at > now()');
  });

  it('shares the active-account and prepared-hold mask predicates', () => {
    expect(predicateText(accountActiveSql(sql.raw('a.status')))).toContain("a.status = 'active'");

    const held = predicateText(preparedHoldAccountMaskSql(sql.raw('a.status'), sql.raw('a.id')));
    expect(held).toContain("a.status = 'blocked'");
    expect(held).toContain("h.state = 'prepared'");
    expect(held).toContain("h.saved_status = 'active'");
  });
});

describe('grantAuthority query folding', () => {
  it('reads the account status and version fence in one statement', async () => {
    const { db, queries } = database(() => [['active', false]]);

    await grantAuthority(db, ACCOUNT_ID, memberAuthority(7));

    expect(queries).toHaveLength(1);
    expect(queries[0].text).toContain('from "uts"."accounts"');
    expect(queries[0].text).toContain('uts.subject_operations');
    expect(queries[0].text).toContain('source_version');
    expect(queries[0].params).toContain('7');
  });

  it('throws a retryable 40001 error when the account read reports fenced', async () => {
    const { db, queries } = database(() => [['active', true]]);

    const error = await grantAuthority(db, ACCOUNT_ID, memberAuthority(7)).catch(
      (reason: unknown) => reason
    );

    expect(error).toBeInstanceOf(IdentityStoreError);
    expect((error as IdentityStoreError).sqlState).toBe('40001');
    expect((error as IdentityStoreError).failure).toBe('retryable');
    expect(queries).toHaveLength(1);
  });

  it('skips the subject_operations subquery when no authorityVersion was checked', async () => {
    for (const authority of [null, memberAuthority()]) {
      const { db, queries } = database(() => [['active', false]]);

      await grantAuthority(db, ACCOUNT_ID, authority);

      expect(queries).toHaveLength(1);
      expect(queries[0].text).not.toContain('subject_operations');
      expect(queries[0].text).toContain('false');
    }

    const unavailable = database(() => [['active', false]]);
    await expect(
      grantAuthority(unavailable.db, ACCOUNT_ID, { kind: 'unavailable' })
    ).rejects.toMatchObject({ failure: 'retryable', sqlState: '40001' });
    expect(unavailable.queries).toHaveLength(1);
    expect(unavailable.queries[0].text).not.toContain('subject_operations');
    expect(unavailable.queries[0].text).toContain('false');
  });
});

function exchangeInput(): ExchangeCodeInput {
  return {
    environment: 'development',
    codeHash: new Uint8Array(32).fill(3),
    clientId: CLIENT_ID,
    redirectUri: 'http://127.0.0.1:4100/callback',
    codeChallenge: CHALLENGE,
    binding: {
      kind: 'first_party',
      proof: { jkt: JKT, jti: 'jti', iat: 1700000000 },
      clientClass: 'desktop',
      device: {
        label: 'Kilo CLI',
        platform: 'linux',
        clientIp: '192.0.2.10',
        asn: 64500,
        country: 'DE',
        city: 'Berlin',
      },
    },
    grantId: GRANT_ID,
    refreshTokenHash: new Uint8Array(32).fill(4),
    scopes: null,
    resources: null,
  };
}

function exchangeDatabase() {
  return database(query => {
    const text = query.text.toLowerCase();
    if (text.includes('pg_advisory_xact_lock_shared')) return [];
    if (text.includes('for update')) return [];
    if (text.includes('authorization_codes')) return [[ACCOUNT_ID, ORG_ID]];
    throw new Error(`Unexpected query: ${query.text}`);
  });
}

function authCodeQueries(queries: Query[]): Query[] {
  return queries.filter(query => query.text.includes('authorization_codes'));
}

describe('exchangeCode prologue and revocation folding', () => {
  it('reuses a prefetched binding without re-reading the code before the subject lock', async () => {
    const { db, queries } = exchangeDatabase();

    const result = await exchangeCode(db, exchangeInput(), null, undefined, {
      accountId: ACCOUNT_ID,
      orgId: ORG_ID,
    });

    expect(result).toEqual({ outcome: 'invalid_grant', feedEntries: [] });
    const codeQueries = authCodeQueries(queries);
    expect(codeQueries).toHaveLength(1);
    const lock = queries.find(query =>
      query.text.toLowerCase().includes('pg_advisory_xact_lock_shared')
    );
    expect(lock).toBeDefined();
    expect(queries.indexOf(lock!)).toBeLessThan(queries.indexOf(codeQueries[0]));
    expect(queries).toHaveLength(2);
  });

  it('folds subjectNotRevoked into the FOR UPDATE query and preserves NOWAIT', async () => {
    const { db, queries } = exchangeDatabase();

    await exchangeCode(db, exchangeInput(), null, undefined, {
      accountId: ACCOUNT_ID,
      orgId: ORG_ID,
    });

    const codeQueries = authCodeQueries(queries);
    expect(codeQueries).toHaveLength(1);
    const text = codeQueries[0].text.toLowerCase();
    expect(text).toContain('revocations');
    expect(text).toContain('subject_cutoff');
    expect(text).toContain('for update');
    expect(text).toContain('nowait');
    expect(queries).toHaveLength(2);
  });

  it('keeps the fallback accountId/orgId lookup for direct callers', async () => {
    const { db, queries } = exchangeDatabase();

    const result = await exchangeCode(db, exchangeInput(), null);

    expect(result).toEqual({ outcome: 'invalid_grant', feedEntries: [] });
    const codeQueries = authCodeQueries(queries);
    expect(codeQueries).toHaveLength(2);
    expect(codeQueries[0].text.toLowerCase()).not.toContain('for update');
    expect(codeQueries[1].text.toLowerCase()).toContain('for update');
  });
});

describe('identityStoreGrants.exchangeCode prefetch', () => {
  it('skips the transaction when the code binding is absent', async () => {
    const transaction = vi.fn(async () => ({ outcome: 'invalid_grant', feedEntries: [] }));
    const { db, queries } = database(() => []);
    const grants = identityStoreGrants(fakeStore(db, transaction), unavailableAuthorityPorts);

    const result = await grants.exchangeCode(exchangeInput());

    expect(result).toEqual({ outcome: 'invalid_grant', feedEntries: [] });
    expect(transaction).not.toHaveBeenCalled();
    expect(queries).toHaveLength(1);
  });

  it('passes the prefetched binding to exchangeCode to avoid the duplicate code read', async () => {
    const { db, queries } = database(query => {
      const text = query.text.toLowerCase();
      if (text.includes('pg_advisory_xact_lock_shared')) return [];
      if (text.includes('inner join') && text.includes('authorization_codes'))
        return [[ACCOUNT_ID, null, [], null, null]];
      if (text.includes('for update')) return [];
      throw new Error(`Unexpected query: ${query.text}`);
    });
    const grants = identityStoreGrants(fakeStore(db), unavailableAuthorityPorts);

    const result = await grants.exchangeCode(exchangeInput());

    expect(result).toEqual({ outcome: 'invalid_grant', feedEntries: [] });
    expect(authCodeQueries(queries)).toHaveLength(2);
    expect(queries).toHaveLength(3);
  });
});
