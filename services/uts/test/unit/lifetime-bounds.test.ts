import {
  UTS_BROWSER_SESSION_ABSOLUTE_SECONDS,
  UTS_BROWSER_SESSION_IDLE_SECONDS,
  UTS_CREDENTIAL_MAX_LIFETIME_DAYS,
  UTS_EMAIL_CHALLENGE_LIFETIME_SECONDS,
  UTS_NATIVE_CODE_LIFETIME_SECONDS,
  UTS_OIDC_DEFAULT_TTL_SECONDS,
  UTS_OIDC_MAX_TTL_SECONDS,
  UTS_OIDC_MIN_TTL_SECONDS,
  UTS_PASSKEY_CHALLENGE_LIFETIME_SECONDS,
  UTS_TICKET_LIFETIME_SECONDS,
} from '@kilocode/uts-contracts';
import { PgDialect, getTableConfig } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import {
  authorizationCodes,
  browserSessions,
  emailCodes,
  oidcTrustPolicies,
  orgBotKeys,
  personalAccessTokens,
  refreshGrants,
  tickets,
  webauthnChallenges,
} from '../../src/db/tables';
import { FIRST_PARTY_REFRESH_LIFETIMES } from '../../src/grants/refresh-lifetimes';

const dialect = new PgDialect();

function checkSql(table: Parameters<typeof getTableConfig>[0], name: string): string {
  const check = getTableConfig(table).checks.find(entry => entry.name === name);
  if (!check) throw new Error(`missing check ${name}`);
  return dialect.sqlToQuery(check.value).sql;
}

function clockBound(seconds: number): string {
  const hours = String(Math.floor(seconds / 3600)).padStart(2, '0');
  const minutes = String(Math.floor((seconds % 3600) / 60)).padStart(2, '0');
  const secs = String(seconds % 60).padStart(2, '0');
  return `'${hours}:${minutes}:${secs}'::interval`;
}

describe('lifetime bounds derive from shared contracts', () => {
  it('derives the first-party refresh grant bounds from the shared lifetimes', () => {
    const check = checkSql(refreshGrants, 'refresh_grants_lifetime');

    expect(check).toContain(
      `WHEN 'desktop'::uts.client_class THEN '${FIRST_PARTY_REFRESH_LIFETIMES.desktop.absoluteDays} days'::interval`
    );
    expect(check).toContain(
      `ELSE '${FIRST_PARTY_REFRESH_LIFETIMES.mobile.absoluteDays} days'::interval`
    );
    expect(check).toContain(
      `WHEN 'desktop'::uts.client_class THEN '${FIRST_PARTY_REFRESH_LIFETIMES.desktop.idleDays} days'::interval`
    );
    expect(check).toContain(
      `ELSE '${FIRST_PARTY_REFRESH_LIFETIMES.mobile.idleDays} days'::interval`
    );
  });

  it('derives the browser session bounds from the shared session contract', () => {
    const check = checkSql(browserSessions, 'browser_sessions_lifetime');

    expect(check).toContain(`'${UTS_BROWSER_SESSION_ABSOLUTE_SECONDS / 86_400} days'::interval`);
    expect(check).toContain(`'${UTS_BROWSER_SESSION_IDLE_SECONDS / 86_400} days'::interval`);
  });

  it('derives the credential maximum from the shared account contract', () => {
    const bound = `'${UTS_CREDENTIAL_MAX_LIFETIME_DAYS} days'::interval`;
    expect(checkSql(personalAccessTokens, 'personal_access_tokens_lifetime')).toContain(bound);
    expect(checkSql(orgBotKeys, 'org_bot_keys_lifetime')).toContain(bound);
  });

  it('derives the OIDC trust policy default and range from the shared account contract', () => {
    const maxTtl = getTableConfig(oidcTrustPolicies).columns.find(
      column => column.name === 'max_ttl_seconds'
    );
    expect(maxTtl?.default).toBe(UTS_OIDC_DEFAULT_TTL_SECONDS);
    expect(checkSql(oidcTrustPolicies, 'oidc_trust_policies_max_ttl_seconds_check')).toContain(
      `((max_ttl_seconds >= ${UTS_OIDC_MIN_TTL_SECONDS}) AND (max_ttl_seconds <= ${UTS_OIDC_MAX_TTL_SECONDS}))`
    );
  });

  it('derives the sign-in challenge, ticket, and authorization code bounds from contracts', () => {
    expect(checkSql(emailCodes, 'email_codes_lifetime')).toContain(
      clockBound(UTS_EMAIL_CHALLENGE_LIFETIME_SECONDS)
    );
    expect(checkSql(webauthnChallenges, 'webauthn_challenges_lifetime')).toContain(
      clockBound(UTS_PASSKEY_CHALLENGE_LIFETIME_SECONDS)
    );
    expect(checkSql(tickets, 'tickets_lifetime')).toContain(
      clockBound(UTS_TICKET_LIFETIME_SECONDS)
    );
    expect(checkSql(authorizationCodes, 'authorization_codes_lifetime')).toContain(
      clockBound(UTS_NATIVE_CODE_LIFETIME_SECONDS)
    );
  });
});
