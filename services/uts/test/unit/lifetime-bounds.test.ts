import {
  KILO_WEB_CLIENT_ID,
  UTS_AUTHORIZE_PATH,
  UTS_BROWSER_SESSION_ABSOLUTE_SECONDS,
  UTS_BROWSER_SESSION_IDLE_SECONDS,
  UTS_CREDENTIAL_MAX_LIFETIME_DAYS,
  UTS_EMAIL_CHALLENGE_LIFETIME_SECONDS,
  UTS_NATIVE_CODE_LIFETIME_SECONDS,
  UTS_NATIVE_EMAIL_CHALLENGE_LIFETIME_SECONDS,
  UTS_OIDC_DEFAULT_TTL_SECONDS,
  UTS_OIDC_MAX_TTL_SECONDS,
  UTS_OIDC_MIN_TTL_SECONDS,
  UTS_PASSKEY_CHALLENGE_LIFETIME_SECONDS,
  UTS_PENDING_SIGNUP_LIFETIME_SECONDS,
  UTS_SIGN_IN_FLOW_LIFETIME_SECONDS,
  UTS_SIGNUP_JA4_BIND_WINDOW_SECONDS,
  UTS_SIGNUP_JA4_LIFETIME_SECONDS,
  UTS_TICKET_LIFETIME_SECONDS,
  kiloWebSignupJa4Callback,
} from '@kilocode/uts-contracts';
import type { SQL } from 'drizzle-orm';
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
  signInFlows,
  signInPendingSignups,
  signInSignupJa4,
  tickets,
  webauthnChallenges,
} from '../../src/db/tables';
import { FIRST_PARTY_REFRESH_LIFETIMES } from '../../src/grants/refresh-lifetimes';
import { flowCookie } from '../../src/signin/flows';
import { createEmailChallenge } from '../../src/signin/native/email-challenge';
import { startFlow } from '../../src/signin/providers/flow-store';
import { markLoggedOut } from '../../src/signin/providers/backchannel-logout-markers';
import { signUpCookie } from '../../src/signin/signup/cookie';
import { bindSignupJa4, bindSignupJa4Cookie, registerSignupJa4 } from '../../src/signin/signup/ja4';
import { beginSignUp } from '../../src/signin/signup/store';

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
    expect(checkSql(signInFlows, 'sign_in_flows_lifetime')).toContain(
      clockBound(UTS_SIGN_IN_FLOW_LIFETIME_SECONDS)
    );
  });

  it('derives the sign-in flow cookie and SQL expiries from the shared flow lifetime', async () => {
    expect(flowCookie('__Host-uts_flow_test', 'binder')).toContain(
      `Max-Age=${UTS_SIGN_IN_FLOW_LIFETIME_SECONDS};`
    );

    const statements: { sql: string; params: unknown[] }[] = [];
    const tx = {
      execute: async (query: unknown) => {
        statements.push(dialect.sqlToQuery(query as SQL));
        return { rowCount: 0, rows: [] };
      },
    };

    await createEmailChallenge(tx as unknown as Parameters<typeof createEmailChallenge>[0], {
      stateHash: new Uint8Array([1]),
      binderHash: new Uint8Array([2]),
      returnTo: '/signed-in',
    });
    await startFlow(
      tx as unknown as Parameters<typeof startFlow>[0],
      {
        environment: 'production',
        stateHash: new Uint8Array([3]),
        binderHash: new Uint8Array([4]),
        provider: 'google',
        intent: { kind: 'sign_in' },
        ssoDomain: null,
        ssoConnectionId: null,
        ssoConfirmed: null,
        returnTo: '/signed-in',
      },
      null,
      null
    );

    expect(statements).toHaveLength(2);
    expect(statements[0]!.sql).toContain('make_interval(secs => $');
    expect(statements[0]!.params).toContain(UTS_NATIVE_EMAIL_CHALLENGE_LIFETIME_SECONDS);
    expect(statements[1]!.sql).toContain('make_interval(secs => $');
    expect(statements[1]!.params).toContain(UTS_SIGN_IN_FLOW_LIFETIME_SECONDS);
  });

  it('derives the pending sign-up and signup JA4 bounds from the shared contracts', () => {
    expect(checkSql(signInPendingSignups, 'sign_in_pending_signups_lifetime')).toContain(
      clockBound(UTS_PENDING_SIGNUP_LIFETIME_SECONDS)
    );
    expect(checkSql(signInSignupJa4, 'sign_in_signup_ja4_lifetime')).toContain(
      clockBound(UTS_SIGNUP_JA4_LIFETIME_SECONDS)
    );
  });

  it('derives pending sign-up cookie Max-Age and SQL expiry from the pending lifetime', async () => {
    expect(signUpCookie('00000000-0000-4000-8000-000000000001', 'secret')).toContain(
      `Max-Age=${UTS_PENDING_SIGNUP_LIFETIME_SECONDS};`
    );

    const statements: { sql: string; params: unknown[] }[] = [];
    const tx = {
      execute: async (query: unknown) => {
        statements.push(dialect.sqlToQuery(query as SQL));
        return { rowCount: 1, rows: [{ id: '00000000-0000-4000-8000-000000000002' }] };
      },
    };
    await beginSignUp(tx as unknown as Parameters<typeof beginSignUp>[0], {
      environment: 'production',
      provider: 'google',
      subject: 'subject',
      email: 'user@example.com',
      emailProven: true,
      method: 'oauth',
      turnstilePassed: true,
      returnTo: '/signed-in',
      clientId: null,
      hostedDomain: null,
      name: null,
      imageUrl: null,
    });
    expect(statements).toHaveLength(1);
    expect(statements[0]!.sql).toContain('make_interval(secs => $');
    expect(statements[0]!.params).toContain(UTS_PENDING_SIGNUP_LIFETIME_SECONDS);
  });

  it('derives signup JA4 SQL expiries, bind window, and cookie Max-Age from contracts', async () => {
    const statements: { sql: string; params: unknown[] }[] = [];
    await registerSignupJa4(
      {
        execute: async (query: unknown) => {
          statements.push(dialect.sqlToQuery(query as SQL));
          return { rowCount: 0, rows: [] };
        },
      } as unknown as Parameters<typeof registerSignupJa4>[0],
      new Uint8Array([1]),
      'digest'
    );
    expect(statements).toHaveLength(1);
    expect(statements[0]!.sql).toContain('make_interval(secs => $');
    expect(statements[0]!.params).toContain(UTS_SIGNUP_JA4_LIFETIME_SECONDS);

    let bindCondition: SQL | undefined;
    await bindSignupJa4(
      {
        update: () => ({
          set: () => ({
            where: async (condition: SQL) => {
              bindCondition = condition;
              return { rowCount: 1 };
            },
          }),
        }),
      } as unknown as Parameters<typeof bindSignupJa4>[0],
      new Uint8Array([1]),
      new Uint8Array([2])
    );
    const bindQuery = dialect.sqlToQuery(bindCondition!);
    expect(bindQuery.sql).toContain('make_interval(secs => $');
    expect(bindQuery.params).toContain(UTS_SIGNUP_JA4_BIND_WINDOW_SECONDS);

    const callback = kiloWebSignupJa4Callback('production');
    if (callback === undefined) throw new Error('missing production callback');
    const returnTo = `${UTS_AUTHORIZE_PATH}?${new URLSearchParams({
      client_id: KILO_WEB_CLIENT_ID,
      redirect_uri: callback,
      code_challenge_method: 'S256',
      state: 'A'.repeat(43),
      code_challenge: 'B'.repeat(43),
    }).toString()}`;
    const cookie = await bindSignupJa4Cookie(
      { bind: async () => true, read: async () => undefined },
      {
        endpoints: { issuer: 'https://uts.example' },
        environment: 'production',
      } as Parameters<typeof bindSignupJa4Cookie>[1],
      returnTo
    );
    expect(cookie).toContain(`Max-Age=${UTS_SIGNUP_JA4_LIFETIME_SECONDS};`);
  });

  it('derives the back-channel logout marker lifetime from the flow contract', async () => {
    const statements: { sql: string; params: unknown[] }[] = [];
    const tx = {
      execute: async (query: unknown) => {
        statements.push(dialect.sqlToQuery(query as SQL));
        return { rowCount: 0, rows: [] };
      },
    };
    await markLoggedOut(tx as unknown as Parameters<typeof markLoggedOut>[0], {
      issuer: 'https://issuer.example',
      clientId: 'client',
      jti: 'logout-1',
      exp: 0,
      sub: 'subject',
    });
    const insert = statements.find(statement => statement.sql.includes('INSERT INTO'));
    expect(insert).toBeDefined();
    expect(insert!.sql).toContain('make_interval(secs => $');
    expect(insert!.params).toContain(UTS_SIGN_IN_FLOW_LIFETIME_SECONDS + 300);
  });
});
