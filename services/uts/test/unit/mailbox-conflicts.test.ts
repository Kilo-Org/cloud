import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import type { UtsDb } from '../../src/db/client';
import {
  mailboxConflicts,
  mailboxEmailMethodPredicate,
  mailboxHolderPredicate,
  pendingMailboxMovePredicate,
} from '../../src/subjects/credential-authority';

const dialect = new PgDialect();
const SUBJECT = '11111111-1111-4111-8111-111111111111';
const EMAIL = 'alice@example.test';

const compactSql = (value: string) => value.replace(/\s+/g, ' ').trim();

function compile(query: SQL) {
  const { sql, params } = dialect.sqlToQuery(query);
  return { sql: compactSql(sql), params };
}

describe('mailbox-conflict SQL predicate helpers', () => {
  it('renders the pending mailbox move predicate with schema-qualified columns', () => {
    expect(compile(pendingMailboxMovePredicate(SUBJECT, EMAIL))).toEqual({
      sql: '"uts"."pending_mailbox_moves"."subject" = $1 OR "uts"."pending_mailbox_moves"."primary_email" = $2',
      params: [SUBJECT, EMAIL],
    });
  });

  it('renders the mailbox holder predicate with and without an excluded subject', () => {
    expect(compile(mailboxHolderPredicate(EMAIL))).toEqual({
      sql: '"uts"."accounts"."primary_email" = $1',
      params: [EMAIL],
    });
    expect(compile(mailboxHolderPredicate(EMAIL, SUBJECT))).toEqual({
      sql: '"uts"."accounts"."primary_email" = $1 AND "uts"."accounts"."id" <> $2',
      params: [EMAIL, SUBJECT],
    });
  });

  it('renders the email sign-in method predicate with and without an excluded subject', () => {
    expect(compile(mailboxEmailMethodPredicate(EMAIL))).toEqual({
      sql: '"uts"."sign_in_methods"."provider" = \'email\' AND "uts"."sign_in_methods"."provider_subject" = $1',
      params: [EMAIL],
    });
    expect(compile(mailboxEmailMethodPredicate(EMAIL, SUBJECT))).toEqual({
      sql: '"uts"."sign_in_methods"."provider" = \'email\' AND "uts"."sign_in_methods"."provider_subject" = $1 AND "uts"."sign_in_methods"."account_id" <> $2',
      params: [EMAIL, SUBJECT],
    });
  });

  it('has mailboxConflicts execute the shared schema-qualified predicates in one statement', async () => {
    const captured: { sql: string; params: unknown[] }[] = [];
    const tx = {
      execute: async (query: SQL) => {
        captured.push(compile(query));
        return {
          rows: [{ otherPending: false, anyPending: false, holder: false, otherMethod: false }],
          rowCount: 1,
        };
      },
    } as unknown as UtsDb;

    await expect(mailboxConflicts(tx, SUBJECT, EMAIL)).resolves.toEqual({
      otherPending: false,
      anyPending: false,
      holder: false,
      otherMethod: false,
    });
    expect(captured).toEqual([
      {
        sql: 'SELECT EXISTS ( SELECT 1 FROM "uts"."pending_mailbox_moves" WHERE ("uts"."pending_mailbox_moves"."subject" = $1 OR "uts"."pending_mailbox_moves"."primary_email" = $2) AND "uts"."pending_mailbox_moves"."subject" <> $3 ) AS "otherPending", EXISTS ( SELECT 1 FROM "uts"."pending_mailbox_moves" WHERE "uts"."pending_mailbox_moves"."subject" = $4 OR "uts"."pending_mailbox_moves"."primary_email" = $5 ) AS "anyPending", EXISTS ( SELECT 1 FROM "uts"."accounts" WHERE "uts"."accounts"."primary_email" = $6 AND "uts"."accounts"."id" <> $7 ) AS holder, EXISTS ( SELECT 1 FROM "uts"."sign_in_methods" WHERE "uts"."sign_in_methods"."provider" = \'email\' AND "uts"."sign_in_methods"."provider_subject" = $8 AND "uts"."sign_in_methods"."account_id" <> $9 ) AS "otherMethod"',
        params: [SUBJECT, EMAIL, SUBJECT, SUBJECT, EMAIL, EMAIL, SUBJECT, EMAIL, SUBJECT],
      },
    ]);
  });
});
