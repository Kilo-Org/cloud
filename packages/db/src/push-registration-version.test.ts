import { describe, expect, it } from '@jest/globals';
import { PgDialect } from 'drizzle-orm/pg-core';

import {
  pushRegistrationVersionMatchesSql,
  pushRegistrationVersionSql,
  registrationVersionMatchesSql,
  registrationVersionSql,
} from './push-registration-version';
import { user_activity_tokens } from './schema';

const dialect = new PgDialect();

describe('push registration version SQL', () => {
  it('projects updated_at as full-precision epoch text', () => {
    const query = dialect.sqlToQuery(pushRegistrationVersionSql);
    expect(query.sql).toBe('extract(epoch from "user_push_tokens"."updated_at")::text');
    expect(query.params).toEqual([]);
  });

  it('compares the same projected version against the observed version', () => {
    const query = dialect.sqlToQuery(pushRegistrationVersionMatchesSql('1700000000.123456'));
    expect(query.sql).toBe('extract(epoch from "user_push_tokens"."updated_at")::text = $1');
    expect(query.params).toEqual(['1700000000.123456']);
  });
});

describe('activity-token registration version SQL', () => {
  it('projects updated_at as full-precision epoch text', () => {
    const query = dialect.sqlToQuery(registrationVersionSql(user_activity_tokens.updated_at));
    expect(query.sql).toBe('extract(epoch from "user_activity_tokens"."updated_at")::text');
    expect(query.params).toEqual([]);
  });

  it('binds the observed version when comparing', () => {
    const query = dialect.sqlToQuery(
      registrationVersionMatchesSql(user_activity_tokens.updated_at, '1700000000.123456')
    );
    expect(query.sql).toBe('extract(epoch from "user_activity_tokens"."updated_at")::text = $1');
    expect(query.params).toEqual(['1700000000.123456']);
  });
});
