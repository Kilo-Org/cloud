import { UTS_BROWSER_REAUTH_MAX_AGE_SECONDS } from '@kilocode/uts-contracts';
import { sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import {
  hasFreshGateStepUpSql,
  isRecentSignIn,
  recentSignInSql,
} from '../../src/bff/session-queries';

const dialect = new PgDialect();
const ACCOUNT_ID = '11111111-1111-4111-8111-111111111111';
const BROWSER_SESSION_ID = '22222222-2222-4222-8222-222222222222';
const DEVICE_SESSION_ID = '33333333-3333-4333-8333-333333333333';

describe('Tier B shared predicates', () => {
  it('renders the recent-sign-in window with the inclusive upper bound', () => {
    const query = dialect.sqlToQuery(recentSignInSql(sql.raw('auth_time')));
    expect(query.sql.replace(/\s+/g, ' ').trim()).toBe(
      'auth_time > now() - make_interval(secs => $1) and auth_time <= now()'
    );
    expect(query.params).toEqual([UTS_BROWSER_REAUTH_MAX_AGE_SECONDS]);
  });

  it('wraps freshGateStepUp in an exists subquery for browser sessions', () => {
    const query = dialect.sqlToQuery(hasFreshGateStepUpSql(ACCOUNT_ID, BROWSER_SESSION_ID));
    const text = query.sql.replace(/\s+/g, ' ').trim();
    expect(text.startsWith('exists (select 1 from "uts"."step_ups" where ')).toBe(true);
    expect(text).toContain('"uts"."step_ups"."account_id" = $1');
    expect(text).toContain('"uts"."step_ups"."browser_session_id" = $2::uuid');
    expect(text).toContain('"uts"."step_ups"."device_session_id" is null');
    expect(text).toContain('"uts"."step_ups"."expires_at" > now()');
    expect(query.params).toEqual([
      ACCOUNT_ID,
      BROWSER_SESSION_ID,
      UTS_BROWSER_REAUTH_MAX_AGE_SECONDS,
    ]);
  });

  it('wraps freshGateStepUp in an exists subquery for device sessions', () => {
    const query = dialect.sqlToQuery(hasFreshGateStepUpSql(ACCOUNT_ID, null, DEVICE_SESSION_ID));
    const text = query.sql.replace(/\s+/g, ' ').trim();
    expect(text.startsWith('exists (select 1 from "uts"."step_ups" where ')).toBe(true);
    expect(text).toContain('"uts"."step_ups"."browser_session_id" is null');
    expect(text).toContain('"uts"."step_ups"."device_session_id" = $2::uuid');
    expect(query.params).toEqual([
      ACCOUNT_ID,
      DEVICE_SESSION_ID,
      UTS_BROWSER_REAUTH_MAX_AGE_SECONDS,
    ]);
  });

  it('requires exactly one session id', () => {
    expect(() => hasFreshGateStepUpSql(ACCOUNT_ID, null)).toThrow(
      'freshGateStepUp requires exactly one session id'
    );
    expect(() => hasFreshGateStepUpSql(ACCOUNT_ID, BROWSER_SESSION_ID, DEVICE_SESSION_ID)).toThrow(
      'freshGateStepUp requires exactly one session id'
    );
  });

  it('matches the SQL window boundary at now, expiry, and in the future', () => {
    const windowMs = UTS_BROWSER_REAUTH_MAX_AGE_SECONDS * 1000;
    const nowMs = Date.UTC(2030, 0, 1);

    expect(isRecentSignIn(new Date(nowMs), nowMs)).toBe(true);
    expect(isRecentSignIn(new Date(nowMs - windowMs + 1), nowMs)).toBe(true);
    expect(isRecentSignIn(new Date(nowMs - windowMs), nowMs)).toBe(false);
    expect(isRecentSignIn(new Date(nowMs - windowMs - 1), nowMs)).toBe(false);
    expect(isRecentSignIn(new Date(nowMs + 1), nowMs)).toBe(false);
  });
});
