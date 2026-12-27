import {
  UTS_BROWSER_SESSION_ABSOLUTE_SECONDS,
  UTS_BROWSER_SESSION_IDLE_SECONDS,
  UTS_CREDENTIAL_MAX_LIFETIME_DAYS,
  UTS_DEVICE_CODE_LIFETIME_SECONDS,
  UTS_EMAIL_CHALLENGE_LIFETIME_SECONDS,
  UTS_NATIVE_CODE_LIFETIME_SECONDS,
  UTS_NATIVE_EMAIL_CHALLENGE_LIFETIME_SECONDS,
  UTS_OIDC_DEFAULT_TTL_SECONDS,
  UTS_OIDC_MAX_TTL_SECONDS,
  UTS_OIDC_MIN_TTL_SECONDS,
  UTS_PASSKEY_CHALLENGE_LIFETIME_SECONDS,
  UTS_SIGN_IN_FLOW_LIFETIME_SECONDS,
  UTS_TICKET_LIFETIME_SECONDS,
} from '@kilocode/uts-contracts';
import { readFileSync } from 'node:fs';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import {
  authorizationCodes,
  browserSessions,
  deviceCodes,
  emailCodes,
  oidcTrustPolicies,
  orgBotKeys,
  personalAccessTokens,
  refreshGrants,
  signInFlows,
  tickets,
  webauthnChallenges,
} from '../../src/db/tables';
import { FIRST_PARTY_REFRESH_LIFETIMES } from '../../src/grants/refresh-lifetimes';
import { newContinuation } from '../../src/signin/device/continuation';
import { createDeviceCode } from '../../src/signin/device/store';
import {
  USER_CODE_ALPHABET,
  USER_CODE_GROUP_LENGTH,
  USER_CODE_LENGTH,
  formatUserCode,
} from '../../src/signin/device/user-code';
import { flowCookie } from '../../src/signin/flows';
import { deviceCodeEntryPage } from '../../src/signin/pages';
import { SIGNIN_SCRIPT_URL, signInScript } from '../../src/signin/script';
import { createEmailChallenge } from '../../src/signin/native/email-challenge';
import { startFlow } from '../../src/signin/providers/flow-store';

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

  it('derives the device-code lifetime across DB, cookie, SQL insert, and client script', async () => {
    expect(checkSql(deviceCodes, 'device_codes_lifetime')).toContain(
      clockBound(UTS_DEVICE_CODE_LIFETIME_SECONDS)
    );
    expect(checkSql(deviceCodes, 'device_codes_lifetime')).toContain("'00:10:00'::interval");

    const continuation = newContinuation('BCDFGHJK');
    expect(continuation.cookie).toContain(`Max-Age=${UTS_DEVICE_CODE_LIFETIME_SECONDS};`);

    const statements: { sql: string; params: unknown[] }[] = [];
    const tx = {
      execute: async (query: unknown) => {
        const statement = dialect.sqlToQuery(query as SQL);
        statements.push(statement);
        return statement.sql.includes('insert into')
          ? { rows: [{ expires_at: '2026-01-01T00:10:00.000Z', poll_interval_seconds: 5 }] }
          : { rowCount: 0, rows: [] };
      },
      $count: async () => 0,
    };
    await createDeviceCode(tx as unknown as Parameters<typeof createDeviceCode>[0], {
      deviceCodeHash: new Uint8Array([1]),
      userCodeHash: new Uint8Array([2]),
      clientId: 'https://example.com/client',
      scopes: [],
      orgId: null,
      network: { userAgent: null, clientIp: null, asn: null, country: null, city: null },
    });
    const insert = statements.find(statement => statement.sql.includes('insert into'));
    expect(insert?.sql).toContain('make_interval(secs => $');
    expect(insert?.params).toContain(UTS_DEVICE_CODE_LIFETIME_SECONDS);

    const script = await signInScript(
      new Request(`https://uts.kiloapps.io${SIGNIN_SCRIPT_URL}`)
    ).text();
    expect(script).toContain(
      `const DEVICE_CODE_LIFE_MS = ${UTS_DEVICE_CODE_LIFETIME_SECONDS * 1000};`
    );
    expect(script).toContain(`const CODE_LENGTH = ${USER_CODE_LENGTH};`);
    expect(script).toContain(`const CODE_GROUP = ${USER_CODE_GROUP_LENGTH};`);
    expect(script).toContain(`const CODE_ALPHABET = ${JSON.stringify(USER_CODE_ALPHABET)};`);
  });

  it('derives the user-code format and lifetime from canonical constants in source', async () => {
    const source = (path: string) => readFileSync(new URL(path, import.meta.url).pathname, 'utf8');
    const script = source('../../src/signin/script.ts');
    expect(script).toContain('UTS_DEVICE_CODE_LIFETIME_SECONDS * 1000');
    expect(script).toContain('USER_CODE_GROUP_LENGTH');
    expect(script).toContain('USER_CODE_LENGTH');
    expect(script).toContain('USER_CODE_ALPHABET');
    expect(script).not.toContain('600000');
    expect(script).not.toContain('BCDFGHJKLMNPQRSTVWXZ');

    const continuation = source('../../src/signin/device/continuation.ts');
    expect(continuation).toContain('UTS_DEVICE_CODE_LIFETIME_SECONDS');
    expect(continuation).not.toMatch(/\b600\b/);

    const store = source('../../src/signin/device/store.ts');
    expect(store).toContain('make_interval(secs => ${UTS_DEVICE_CODE_LIFETIME_SECONDS})');
    expect(store).not.toContain("interval '10 minutes'");

    const tables = source('../../src/db/tables.ts');
    expect(tables).toContain('clockIntervalBound(UTS_DEVICE_CODE_LIFETIME_SECONDS)');

    const pages = source('../../src/signin/pages.ts');
    expect(pages).toContain('USER_CODE_GROUP_LENGTH');
    expect(pages).toContain('USER_CODE_LENGTH');

    expect(formatUserCode('BCDFGHJK')).toBe('BCDF-GHJK');

    const html = await deviceCodeEntryPage(null, null).text();
    for (let character = 1; character <= USER_CODE_LENGTH; character += 1) {
      expect(html).toContain(`id="user-code-${character}"`);
      expect(html).toContain(`aria-label="Code character ${character} of ${USER_CODE_LENGTH}"`);
    }
    const dash = html.indexOf('class="code-dash"');
    expect(html.slice(0, dash).split('class="code-slot"').length - 1).toBe(USER_CODE_GROUP_LENGTH);
    expect(html.slice(dash).split('class="code-slot"').length - 1).toBe(
      USER_CODE_LENGTH - USER_CODE_GROUP_LENGTH
    );
  });
});
