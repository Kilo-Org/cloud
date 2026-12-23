import { PgDialect, getTableConfig } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import { thirdPartyGrantFamilies, thirdPartyRefreshTokens } from '../../src/db/tables';
import {
  createThirdPartyFamily,
  createThirdPartyRefresh,
} from '../../src/grants/third-party-family';
import {
  THIRD_PARTY_GRANT_FAMILY_LIFETIME_DAYS,
  THIRD_PARTY_REFRESH_IDLE_DAYS,
} from '../../src/third-party/grant-lifetimes';
import { fakeDatabase } from '../fake-database-support';

const dialect = new PgDialect();

function checkSql(table: Parameters<typeof getTableConfig>[0], name: string): string {
  const check = getTableConfig(table).checks.find(entry => entry.name === name);
  if (!check) throw new Error(`missing check ${name}`);
  return dialect.sqlToQuery(check.value).sql;
}

describe('third-party grant lifetime bounds', () => {
  it('derives the storage check bounds from the shared lifetime constants', () => {
    expect(checkSql(thirdPartyGrantFamilies, 'third_party_grant_families_lifetime')).toContain(
      `'${THIRD_PARTY_GRANT_FAMILY_LIFETIME_DAYS} days'::interval`
    );
    expect(checkSql(thirdPartyRefreshTokens, 'third_party_refresh_tokens_lifetime')).toContain(
      `'${THIRD_PARTY_REFRESH_IDLE_DAYS} days'::interval`
    );
  });

  it('derives the stamped family and refresh lifetimes from the shared constants', async () => {
    const { db, queries } = fakeDatabase(
      query =>
        query.text.includes('RETURNING idle_expires_at')
          ? [{ deadline: '2027-01-22T00:00:00.000Z' }]
          : undefined,
      { emptyRows: true }
    );

    await createThirdPartyFamily(db, {
      id: '00000000-0000-0000-0000-000000000000',
      accountId: 'oauth/test-user',
      clientId: '00000000-0000-0000-0000-000000000000',
      consentId: '00000000-0000-0000-0000-000000000000',
      scopes: ['openid'],
      orgId: null,
      authTime: '2026-12-23T00:00:00.000Z',
      amr: ['pwd'],
      refreshable: true,
      selectedSsoBrowserSessionId: null,
      selectedSsoConnection: null,
      selectedSsoOrganization: null,
      ssoOrganizationId: null,
    });
    await createThirdPartyRefresh(db, '00000000-0000-0000-0000-000000000000', new Uint8Array(32));

    expect(queries[0]?.text).toContain(`interval '${THIRD_PARTY_GRANT_FAMILY_LIFETIME_DAYS} days'`);
    expect(queries[1]?.text).toContain('make_interval(days =>');
    expect(queries[1]?.params).toContain(THIRD_PARTY_REFRESH_IDLE_DAYS);
  });
});
