import { is, SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import { UTS_AUTHORIZE_PATH, UTS_SIGNED_IN_PATH } from '@kilocode/uts-contracts';
import { emailCodes, signInFlows, signInPendingSignups } from '../../src/db/tables';
import { returnPathOf } from '../../src/signin/flows';
import { SIGN_IN_RETURN_PATH_MAX_LENGTH } from '../../src/signin/return-path';

const dialect = new PgDialect();

function checkSql(
  table: Parameters<typeof getTableConfig>[0],
  name: string
): { sql: string; params: unknown[] } {
  const constraint = getTableConfig(table).checks.find(({ name: checkName }) => checkName === name);
  expect(constraint).toBeDefined();
  const value = constraint!.value;
  if (!is(value, SQL)) throw new Error(`Expected SQL for ${name}`);
  return dialect.sqlToQuery(value);
}

describe('sign-in return path length limit', () => {
  it('pins the persisted 4096-character contract', () => {
    expect(SIGN_IN_RETURN_PATH_MAX_LENGTH).toBe(4096);
  });

  it('compiles all return_to check constraints with the shared inline literal', () => {
    const expected = (suffix: string) =>
      `((length(return_to) <= 4096) AND (return_to ~ '^/([^/\\\\]|$)'::text)${suffix})`;

    expect(checkSql(emailCodes, 'email_codes_return_to_check')).toEqual({
      sql: expected(''),
      params: [],
    });
    expect(checkSql(signInFlows, 'sign_in_flows_return_to_check')).toEqual({
      sql: expected(''),
      params: [],
    });
    expect(checkSql(signInPendingSignups, 'sign_in_pending_signups_return_to_check')).toEqual({
      sql: expected(` AND (return_to !~ '[[:cntrl:]]'::text)`),
      params: [],
    });
  });

  it('accepts a return path at the exact limit and falls back one character past it', () => {
    const prefix = `${UTS_AUTHORIZE_PATH}?x=`;
    const atLimit = prefix + 'a'.repeat(SIGN_IN_RETURN_PATH_MAX_LENGTH - prefix.length);
    expect(atLimit.length).toBe(SIGN_IN_RETURN_PATH_MAX_LENGTH);
    expect(returnPathOf(atLimit)).toBe(atLimit);

    const overLimit = `${atLimit}a`;
    expect(overLimit.length).toBe(SIGN_IN_RETURN_PATH_MAX_LENGTH + 1);
    expect(returnPathOf(overLimit)).toBe(UTS_SIGNED_IN_PATH);
  });
});
