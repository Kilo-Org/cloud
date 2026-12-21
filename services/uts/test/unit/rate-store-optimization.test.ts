import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import type { UtsDb } from '../../src/db/client';
import {
  accountUserCodeFailures,
  emailCodeLimits,
  emailCodes,
  emailStartPlayDecodeBudget,
  networkEmailCodeFailures,
  networkEmailSignInStarts,
  networkUserCodeFailures,
} from '../../src/db/tables';
import {
  ACCOUNT_USER_CODE_FAILURE_LIMIT,
  ATTESTATION_DAY_WINDOW,
  DAY_WINDOW,
  EMAIL_CODE_ATTEMPT_LIMIT,
  EMAIL_HOURLY_LINK_LIMIT,
  EMAIL_HOURLY_SEND_LIMIT,
  EMAIL_START_PLAY_DAILY_BUDGET,
  HOUR_WINDOW,
  NETWORK_EMAIL_CODE_FAILURE_LIMIT,
  NETWORK_EMAIL_START_LIMIT,
  NETWORK_USER_CODE_FAILURE_LIMIT,
} from '../../src/rate-limits';
import { chargeEmailCodeEntry, checkUserCode } from '../../src/signin/rate-store';

/**
 * Sign-in rate-limit helpers consolidate their counter writes into single statements. User-code
 * attempts reserve both counters before the lookup inside a savepoint so hits and refusals release
 * the row locks and undo the reservation.
 */

const dialect = new PgDialect();
const ACCOUNT = '11111111-1111-4111-8111-111111111111';

type Compiled = { sql: string; params: unknown[] };
type InsertCall = {
  values: Record<string, unknown>;
  conflict: { target?: unknown; set?: Record<string, unknown>; setWhere?: SQL };
};

type FixtureOptions = {
  execute?: (sql: string, params: unknown[], call: number) => unknown[];
  insert?: () => unknown[];
};

function fixture(options: FixtureOptions = {}) {
  const queries: Compiled[] = [];
  const inserts: InsertCall[] = [];
  const events: string[] = [];
  let executes = 0;

  const tx = {
    execute: async (query: SQL) => {
      const compiled = dialect.sqlToQuery(query);
      queries.push(compiled);
      events.push(`execute:${compiled.sql}`);
      const rows = options.execute?.(compiled.sql, compiled.params, ++executes) ?? [];
      return { rows, fields: [], rowCount: rows.length, command: 'SELECT' };
    },
    insert: () => {
      const call: InsertCall = { values: {}, conflict: {} };
      const builder = {
        values(values: Record<string, unknown>) {
          call.values = values;
          return builder;
        },
        onConflictDoUpdate(conflict: InsertCall['conflict']) {
          call.conflict = conflict;
          return builder;
        },
        returning() {
          inserts.push(call);
          events.push('insert');
          return Promise.resolve(options.insert?.() ?? []);
        },
      };
      return builder;
    },
  } as unknown as UtsDb;

  return { tx, queries, inserts, events };
}

const isReservation = (statement: string) => /with account_charged as/i.test(statement);

function checkText(table: PgTable, name: string) {
  const check = getTableConfig(table).checks.find(entry => entry.name === name);
  if (!check) throw new Error(`Missing check ${name}`);
  return dialect.sqlToQuery(check.value).sql.replace(/\s+/g, ' ').trim();
}

describe('sign-in rate limits single source of truth', () => {
  it('compiles canonical window expressions to the migrated interval text', () => {
    expect(dialect.sqlToQuery(HOUR_WINDOW).sql).toBe("interval '1 hour'");
    expect(dialect.sqlToQuery(DAY_WINDOW).sql).toBe("interval '1 day'");
    expect(dialect.sqlToQuery(ATTESTATION_DAY_WINDOW).sql).toBe("interval '24 hours'");
  });

  it('embeds canonical caps in every Drizzle CHECK constraint', () => {
    expect(
      checkText(accountUserCodeFailures, 'account_user_code_failures_failures_check')
    ).toContain(`<= ${ACCOUNT_USER_CODE_FAILURE_LIMIT})`);
    expect(
      checkText(networkUserCodeFailures, 'network_user_code_failures_failures_check')
    ).toContain(`<= ${NETWORK_USER_CODE_FAILURE_LIMIT})`);
    expect(
      checkText(networkEmailCodeFailures, 'network_email_code_failures_failures_check')
    ).toContain(`<= ${NETWORK_EMAIL_CODE_FAILURE_LIMIT})`);
    expect(
      checkText(networkEmailSignInStarts, 'network_email_sign_in_starts_starts_check')
    ).toContain(`<= ${NETWORK_EMAIL_START_LIMIT})`);
    expect(
      checkText(emailStartPlayDecodeBudget, 'email_start_play_decode_budget_decodes_check')
    ).toContain(`<= ${EMAIL_START_PLAY_DAILY_BUDGET})`);
    expect(checkText(emailCodes, 'email_codes_attempts_check')).toContain(
      `attempts <= ${EMAIL_CODE_ATTEMPT_LIMIT})`
    );
    const statusShape = checkText(emailCodes, 'email_codes_status_shape');
    expect(statusShape).toContain(`attempts < ${EMAIL_CODE_ATTEMPT_LIMIT})`);
    expect(statusShape).toContain(`attempts = ${EMAIL_CODE_ATTEMPT_LIMIT})`);
    expect(checkText(emailCodeLimits, 'email_code_limits_sent_in_hour_check')).toContain(
      `sent_in_hour <= ${EMAIL_HOURLY_SEND_LIMIT})`
    );
    expect(checkText(emailCodeLimits, 'email_code_limits_links_in_hour_check')).toContain(
      `links_in_hour <= ${EMAIL_HOURLY_LINK_LIMIT})`
    );
  });
});

describe('sign-in rate-limit statement consolidation', () => {
  it('checks a correct email-code entry with one read-only row-locking select', async () => {
    const { tx, queries, inserts, events } = fixture({
      execute: () => [{ allowed: true }],
    });

    await expect(chargeEmailCodeEntry(tx, '198.51.100.7', true)).resolves.toBe(true);

    expect(queries).toHaveLength(1);
    expect(inserts).toEqual([]);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatch(/^execute:/);
    const [query] = queries;
    expect(query.sql).toMatch(/^\s*with failure as materialized/i);
    expect(query.sql).toMatch(/select failures, window_started_at/i);
    expect(query.sql).toMatch(/from uts\.network_email_code_failures/i);
    expect(query.sql).toMatch(/where client_network =/i);
    expect(query.sql).toMatch(/for share/i);
    expect(query.sql).toMatch(/coalesce/i);
    expect(query.sql).toContain('true');
    expect(query.sql).toMatch(/window_started_at <= now\(\) - interval '1 hour'/i);
    expect(query.sql).toMatch(/failures < \$\d+/i);
    expect(query.params).toContain('198.51.100.7');
    expect(query.params).toContain(30);
    expect(query.sql).not.toMatch(/savepoint|rollback|release/i);
    expect(query.sql).not.toMatch(/\b(insert|update|delete)\b/i);
  });

  it('refuses a correct email-code entry once the network window is at its cap', async () => {
    const { tx, queries, events } = fixture({ execute: () => [{ allowed: false }] });

    await expect(chargeEmailCodeEntry(tx, null, true)).resolves.toBe(false);

    expect(queries).toHaveLength(1);
    expect(events).toEqual([expect.stringMatching(/^execute:/)]);
    expect(queries[0].sql).toMatch(/for share/i);
    expect(queries[0].params).toContain('0.0.0.0/32');
    expect(queries[0].sql).not.toMatch(/savepoint|rollback|release/i);
  });

  it('keeps the single wrong-entry upsert and reports its cap', async () => {
    const { tx, queries, inserts } = fixture({ insert: () => [] });

    await expect(chargeEmailCodeEntry(tx, null, false)).resolves.toBe(false);

    expect(queries).toEqual([]);
    expect(inserts).toHaveLength(1);
    const [insert] = inserts;
    expect(insert.values).toMatchObject({ clientNetwork: '0.0.0.0/32', failures: 1 });
    expect(insert.conflict.setWhere).toBeDefined();
    const setWhere = dialect.sqlToQuery(insert.conflict.setWhere as SQL);
    expect(setWhere.sql).toMatch(/window_started_at"?\s*<=\s*now\(\) - interval '1 hour'/i);
    expect(setWhere.sql).toMatch(/failures"?\s*<\s*\$\d+/i);
    expect(setWhere.params).toContain(30);

    const allowed = fixture({ insert: () => [{ failures: 2 }] });
    await expect(chargeEmailCodeEntry(allowed.tx, '198.51.100.7', false)).resolves.toBe(true);
    expect(allowed.queries).toEqual([]);
    expect(allowed.inserts).toHaveLength(1);
  });

  it('reserves both user-code counters in one statement and rolls back a refusal without lookup', async () => {
    const { tx, queries, inserts, events } = fixture({
      execute: statement => (isReservation(statement) ? [{ reserved: false }] : []),
    });
    let lookups = 0;

    const result = await checkUserCode(tx, ACCOUNT, '203.0.113.10', async () => {
      lookups++;
      return [{ id: 'row-1' }];
    });

    expect(result).toEqual({ outcome: 'too_many_attempts' });
    expect(lookups).toBe(0);
    expect(inserts).toEqual([]);
    expect(queries).toHaveLength(4);
    expect(events).toHaveLength(4);
    expect(queries[0].sql).toMatch(/^\s*savepoint user_code_attempt\b/i);
    const reservation = queries[1];
    expect(reservation.sql).toMatch(/^\s*with account_charged as/i);
    expect(reservation.sql.match(/insert into uts\.account_user_code_failures/gi)).toHaveLength(1);
    expect(reservation.sql.match(/insert into uts\.network_user_code_failures/gi)).toHaveLength(1);
    expect(reservation.sql.match(/on conflict/gi)).toHaveLength(2);
    expect(reservation.sql).toMatch(/,\s*1,\s*now\(\)\s+from account_charged/i);
    expect(reservation.sql).toMatch(/window_started_at <= now\(\) - interval '1 hour'/i);
    expect(reservation.sql).toMatch(/failures < \$\d+/i);
    expect(reservation.params).toContain(ACCOUNT);
    expect(reservation.params).toContain(10);
    expect(reservation.params).toContain(30);
    expect(reservation.sql).not.toMatch(/savepoint|rollback|release|for no key update/i);
    const accountAt = reservation.sql.indexOf('account_user_code_failures');
    const networkAt = reservation.sql.indexOf('network_user_code_failures');
    expect(accountAt).toBeGreaterThanOrEqual(0);
    expect(networkAt).toBeGreaterThan(accountAt);
    expect(queries[2].sql).toMatch(/^\s*rollback to savepoint user_code_attempt\b/i);
    expect(queries[3].sql).toMatch(/^\s*release savepoint user_code_attempt\b/i);
  });

  it('rolls back the reservation on a hit, releasing its locks without consuming the attempt', async () => {
    const { tx, queries, inserts } = fixture({
      execute: statement => (isReservation(statement) ? [{ reserved: true }] : []),
    });
    let lookups = 0;

    const result = await checkUserCode(tx, ACCOUNT, '203.0.113.10', async () => {
      lookups++;
      return [{ id: 'row-1' }];
    });

    expect(result).toEqual({ outcome: 'found', row: { id: 'row-1' } });
    expect(lookups).toBe(1);
    expect(inserts).toEqual([]);
    expect(queries).toHaveLength(4);
    expect(queries[0].sql).toMatch(/^\s*savepoint user_code_attempt\b/i);
    expect(queries[1].sql).toMatch(/^\s*with account_charged as/i);
    expect(queries[2].sql).toMatch(/^\s*rollback to savepoint user_code_attempt\b/i);
    expect(queries[3].sql).toMatch(/^\s*release savepoint user_code_attempt\b/i);
  });

  it('keeps a missed reservation and releases only its savepoint', async () => {
    const { tx, queries, inserts } = fixture({
      execute: statement => (isReservation(statement) ? [{ reserved: true }] : []),
    });
    let lookups = 0;

    const result = await checkUserCode(tx, ACCOUNT, '203.0.113.10', async () => {
      lookups++;
      return [];
    });

    expect(result).toEqual({ outcome: 'unknown_code' });
    expect(lookups).toBe(1);
    expect(inserts).toEqual([]);
    expect(queries).toHaveLength(3);
    expect(queries[0].sql).toMatch(/^\s*savepoint user_code_attempt\b/i);
    expect(queries[1].sql).toMatch(/^\s*with account_charged as/i);
    expect(queries[2].sql).toMatch(/^\s*release savepoint user_code_attempt\b/i);
    expect(queries.some(query => /rollback to savepoint/i.test(query.sql))).toBe(false);
  });

  it('types the network key as inet for null and IPv6 client addresses', async () => {
    for (const ip of [null, '2001:db8:1:2::1'] as const) {
      const entry = fixture({ execute: () => [{ allowed: true }] });
      await expect(chargeEmailCodeEntry(entry.tx, ip, true)).resolves.toBe(true);
      const [query] = entry.queries;
      expect(query.sql).toContain('::inet');
      if (ip === null) {
        expect(query.params).toContain('0.0.0.0/32');
      } else {
        expect(query.params).toContain(ip);
        expect(query.sql).toMatch(/network\(set_masklen/i);
        expect(query.sql).toMatch(/::inet::inet/);
      }

      const miss = fixture({
        execute: statement => (isReservation(statement) ? [{ reserved: true }] : []),
      });
      await expect(checkUserCode(miss.tx, ACCOUNT, ip, async () => [])).resolves.toEqual({
        outcome: 'unknown_code',
      });
      const reservation = miss.queries.find(query => isReservation(query.sql));
      expect(reservation).toBeDefined();
      expect(reservation?.sql).toContain('::inet');
      if (ip === null) {
        expect(reservation?.params).toContain('0.0.0.0/32');
      } else {
        expect(reservation?.params).toContain(ip);
        expect(reservation?.sql).toMatch(/network\(set_masklen/i);
        expect(reservation?.sql).toMatch(/::inet::inet/);
      }
    }
  });
});
