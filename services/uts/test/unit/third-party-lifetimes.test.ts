import {
  UTS_THIRD_PARTY_GRANT_FAMILY_LIFETIME_DAYS,
  UTS_THIRD_PARTY_REFRESH_IDLE_DAYS,
} from '@kilocode/uts-contracts';
import { PgDialect, getTableConfig } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import { thirdPartyGrantFamilies, thirdPartyRefreshTokens } from '../../src/db/tables';
import {
  BEARER_FAMILY_LIFETIME_SECONDS,
  createThirdPartyFamily,
  createThirdPartyRefresh,
} from '../../src/grants/third-party-family';
import { fakeDatabase } from '../fake-database-support';

const dialect = new PgDialect();

function checkSql(
  table: typeof thirdPartyGrantFamilies | typeof thirdPartyRefreshTokens,
  name: string
): string {
  const check = getTableConfig(table).checks.find(entry => entry.name === name);
  if (!check) throw new Error(`missing check ${name}`);
  return dialect.sqlToQuery(check.value).sql.trim();
}

function family(refreshable: boolean) {
  return {
    id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    accountId: 'oauth/test-user',
    clientId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
    consentId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    scopes: ['openid'],
    orgId: null,
    authTime: '2026-12-17T00:00:00.000Z',
    amr: ['oauth'],
    refreshable,
    selectedSsoBrowserSessionId: null,
    selectedSsoConnection: null,
    selectedSsoOrganization: null,
    ssoOrganizationId: null,
  };
}

describe('third-party grant lifetimes', () => {
  it('declares storage checks from the shared contract constants', () => {
    expect(UTS_THIRD_PARTY_GRANT_FAMILY_LIFETIME_DAYS).toBe(90);
    expect(UTS_THIRD_PARTY_REFRESH_IDLE_DAYS).toBe(30);
    expect(checkSql(thirdPartyGrantFamilies, 'third_party_grant_families_lifetime')).toBe(
      `((expires_at > created_at) AND (expires_at <= (created_at + '${UTS_THIRD_PARTY_GRANT_FAMILY_LIFETIME_DAYS} days'::interval)))`
    );
    expect(checkSql(thirdPartyRefreshTokens, 'third_party_refresh_tokens_lifetime')).toBe(
      `((idle_expires_at > issued_at) AND (idle_expires_at <= (issued_at + '${UTS_THIRD_PARTY_REFRESH_IDLE_DAYS} days'::interval)))`
    );
  });

  it('writes grant family and refresh lifetimes from the shared constants', async () => {
    const { db, queries } = fakeDatabase(query =>
      query.text.includes('"third_party_refresh_tokens"')
        ? [{ deadline: '2026-12-18T00:00:00Z' }]
        : []
    );

    await createThirdPartyFamily(db, family(true));
    await createThirdPartyRefresh(
      db,
      'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      new Uint8Array(32).fill(1)
    );
    await createThirdPartyFamily(db, family(false));

    const refreshableInsert = queries[0]!;
    expect(refreshableInsert.text).toContain('make_interval(days => $');
    expect(refreshableInsert.params).toContain(UTS_THIRD_PARTY_GRANT_FAMILY_LIFETIME_DAYS);

    const refreshInsert = queries[1]!;
    expect(refreshInsert.text).toContain('make_interval(days => $');
    expect(refreshInsert.params).toContain(UTS_THIRD_PARTY_REFRESH_IDLE_DAYS);

    const bearerInsert = queries[2]!;
    expect(bearerInsert.text).toContain('make_interval(secs => $');
    expect(bearerInsert.params).toContain(BEARER_FAMILY_LIFETIME_SECONDS);
    expect(BEARER_FAMILY_LIFETIME_SECONDS).toBe(660);
  });
});
