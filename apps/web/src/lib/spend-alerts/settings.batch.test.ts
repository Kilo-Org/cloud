jest.mock('./spend', () => ({ readSpendTotals: jest.fn() }));

import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { ORGANIZATION_SPEND_ALERT_RECIPIENT_ROLES } from '@kilocode/app-shared/organizations';
import {
  authorizedBillingContacts,
  authorizedBillingContactsByScope,
  organizationScopeKey,
  personalScopeKey,
  type SpendAlertScope,
} from './settings';

type ContactsDb = Parameters<typeof authorizedBillingContactsByScope>[0];
type RecordedQuery = { sql: string; params: unknown[] };

function normalizeSql(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * A database whose only reads are the personal `kilocode_users` select and the
 * batched organization `execute`. Both are recorded, so a test can assert how
 * many queries a batch issues and what it bound.
 */
function contactsDatabase(options: {
  personalRows: { userId: string; email: string }[];
  organizationRows: { organization_id: string; user_id: string; email: string }[];
}) {
  let selectCalls = 0;
  const statements: RecordedQuery[] = [];
  const personalQueries: RecordedQuery[] = [];

  const database = {
    select: () => {
      selectCalls += 1;
      const chain = {
        from: () => chain,
        where: (condition: SQL) => {
          const query = new PgDialect().sqlToQuery(condition);
          personalQueries.push({ sql: query.sql, params: query.params });
          return Promise.resolve(options.personalRows);
        },
      };
      return chain;
    },
    execute: async (statement: SQL) => {
      const query = new PgDialect().sqlToQuery(statement);
      statements.push({ sql: query.sql, params: query.params });
      return { rows: options.organizationRows };
    },
  } as unknown as ContactsDb;

  return {
    database,
    selectCalls: () => selectCalls,
    statements,
    personalQueries,
  };
}

const ORGANIZATION_CONTACTS_SQL = normalizeSql(`
  SELECT recipients.organization_id, recipients.user_id, u.google_user_email AS email
  FROM (
    SELECT o.id AS organization_id, o.created_by_kilo_user_id AS user_id
    FROM organizations o
    INNER JOIN organization_memberships creator
      ON creator.organization_id = o.id
     AND creator.kilo_user_id = o.created_by_kilo_user_id
    WHERE o.id = ANY($1::uuid[])
    UNION
    SELECT membership.organization_id, membership.kilo_user_id AS user_id
    FROM organization_memberships membership
    WHERE membership.organization_id = ANY($2::uuid[])
      AND membership.role = ANY( $3::text[] )
  ) recipients
  INNER JOIN kilocode_users u ON u.id = recipients.user_id
`);

describe('authorizedBillingContactsByScope', () => {
  it('resolves a mixed batch in one query per scope kind and drops duplicates and foreign rows', async () => {
    const scopes: SpendAlertScope[] = [
      { type: 'personal', userId: 'user-a' },
      { type: 'organization', organizationId: 'org-1' },
      { type: 'personal', userId: 'user-a' },
      { type: 'organization', organizationId: 'org-1' },
      { type: 'personal', userId: 'user-missing' },
      { type: 'personal', userId: 'user-b' },
      { type: 'organization', organizationId: 'org-missing' },
    ];
    const fake = contactsDatabase({
      // Foreign rows are interleaved, and matched rows follow unmatched scopes,
      // so an early break/return on the first missing or foreign row drops a
      // real contact instead of going unnoticed.
      personalRows: [
        { userId: 'user-extra', email: 'user-extra@example.com' },
        { userId: 'user-b', email: 'user-b@example.com' },
        { userId: 'user-a', email: 'user-a@example.com' },
      ],
      organizationRows: [
        { organization_id: 'org-extra', user_id: 'org-extra-owner', email: 'other@example.com' },
        { organization_id: 'org-1', user_id: 'org-1-owner', email: 'owner@example.com' },
        { organization_id: 'org-1', user_id: 'org-1-billing', email: 'billing@example.com' },
      ],
    });

    const contacts = await authorizedBillingContactsByScope(fake.database, scopes);

    expect(fake.selectCalls()).toBe(1);
    expect(fake.statements).toHaveLength(1);
    expect(fake.personalQueries).toHaveLength(1);
    expect(fake.personalQueries[0]).toEqual({
      sql: '"kilocode_users"."id" in ($1, $2, $3)',
      params: ['user-a', 'user-missing', 'user-b'],
    });
    const [organizationQuery] = fake.statements;
    expect(normalizeSql(organizationQuery.sql)).toBe(ORGANIZATION_CONTACTS_SQL);
    expect(organizationQuery.params).toEqual([
      ['org-1', 'org-missing'],
      ['org-1', 'org-missing'],
      [...ORGANIZATION_SPEND_ALERT_RECIPIENT_ROLES],
    ]);

    expect(contacts.size).toBe(5);
    expect(contacts.get(personalScopeKey('user-a'))).toEqual({
      userIds: ['user-a'],
      emails: ['user-a@example.com'],
    });
    expect(contacts.get(personalScopeKey('user-b'))).toEqual({
      userIds: ['user-b'],
      emails: ['user-b@example.com'],
    });
    expect(contacts.get(personalScopeKey('user-missing'))).toEqual({ userIds: [], emails: [] });
    expect(contacts.get(organizationScopeKey('org-1'))).toEqual({
      userIds: ['org-1-owner', 'org-1-billing'],
      emails: ['owner@example.com', 'billing@example.com'],
    });
    expect(contacts.get(organizationScopeKey('org-missing'))).toEqual({
      userIds: [],
      emails: [],
    });
    expect(contacts.has(personalScopeKey('user-extra'))).toBe(false);
    expect(contacts.has(organizationScopeKey('org-extra'))).toBe(false);
  });

  it('overlaps the personal and organization queries for a pooled database', async () => {
    type PersonalRow = { userId: string; email: string };
    type OrganizationRow = { organization_id: string; user_id: string; email: string };
    let resolvePersonal = (_rows: PersonalRow[]) => {};
    let resolveOrganization = (_result: { rows: OrganizationRow[] }) => {};
    const personalResult = new Promise<PersonalRow[]>(resolve => {
      resolvePersonal = resolve;
    });
    const organizationResult = new Promise<{ rows: OrganizationRow[] }>(resolve => {
      resolveOrganization = resolve;
    });
    let selectCalls = 0;
    let executeCalls = 0;
    const database = {
      $client: {},
      select: () => {
        selectCalls += 1;
        const chain = {
          from: () => chain,
          where: () => personalResult,
        };
        return chain;
      },
      execute: () => {
        executeCalls += 1;
        return organizationResult;
      },
    } as unknown as ContactsDb;

    const pending = authorizedBillingContactsByScope(database, [
      { type: 'personal', userId: 'user-a' },
      { type: 'organization', organizationId: 'org-1' },
    ]);
    await Promise.resolve();

    // Both independent pool queries must be in flight before either resolves.
    expect(selectCalls).toBe(1);
    expect(executeCalls).toBe(1);

    resolvePersonal([{ userId: 'user-a', email: 'user-a@example.com' }]);
    resolveOrganization({
      rows: [{ organization_id: 'org-1', user_id: 'org-owner', email: 'owner@example.com' }],
    });

    const contacts = await pending;
    expect(contacts.get(personalScopeKey('user-a'))).toEqual({
      userIds: ['user-a'],
      emails: ['user-a@example.com'],
    });
    expect(contacts.get(organizationScopeKey('org-1'))).toEqual({
      userIds: ['org-owner'],
      emails: ['owner@example.com'],
    });
  });

  it('skips the organization query when the batch has only personal scopes', async () => {
    const fake = contactsDatabase({
      personalRows: [{ userId: 'user-a', email: 'user-a@example.com' }],
      organizationRows: [],
    });

    const contacts = await authorizedBillingContactsByScope(fake.database, [
      { type: 'personal', userId: 'user-a' },
    ]);

    expect(fake.selectCalls()).toBe(1);
    expect(fake.statements).toHaveLength(0);
    expect(fake.personalQueries).toEqual([
      { sql: '"kilocode_users"."id" in ($1)', params: ['user-a'] },
    ]);
    expect(contacts.get(personalScopeKey('user-a'))).toEqual({
      userIds: ['user-a'],
      emails: ['user-a@example.com'],
    });
  });

  it('skips the personal query when the batch has only organization scopes', async () => {
    const fake = contactsDatabase({
      personalRows: [],
      organizationRows: [
        // Foreign first: skipping it must continue to the requested organization.
        { organization_id: 'org-extra', user_id: 'org-extra-owner', email: 'other@example.com' },
        { organization_id: 'org-1', user_id: 'org-owner', email: 'owner@example.com' },
      ],
    });

    const contacts = await authorizedBillingContactsByScope(fake.database, [
      { type: 'organization', organizationId: 'org-1' },
    ]);

    expect(fake.selectCalls()).toBe(0);
    expect(fake.statements).toHaveLength(1);
    expect(contacts.get(organizationScopeKey('org-1'))).toEqual({
      userIds: ['org-owner'],
      emails: ['owner@example.com'],
    });
  });

  it('returns an empty map without querying for an empty batch', async () => {
    const fake = contactsDatabase({ personalRows: [], organizationRows: [] });

    const contacts = await authorizedBillingContactsByScope(fake.database, []);

    expect(contacts.size).toBe(0);
    expect(fake.selectCalls()).toBe(0);
    expect(fake.statements).toHaveLength(0);
    expect(fake.personalQueries).toHaveLength(0);
  });

  it('resolves one organization scope through the batched query and ignores foreign rows', async () => {
    const fake = contactsDatabase({
      personalRows: [{ userId: 'user-a', email: 'user-a@example.com' }],
      organizationRows: [
        // Foreign first: skipping it must continue to the requested organization.
        { organization_id: 'org-extra', user_id: 'org-extra-owner', email: 'other@example.com' },
        { organization_id: 'org-1', user_id: 'org-owner', email: 'owner@example.com' },
      ],
    });

    const contacts = await authorizedBillingContacts(fake.database, {
      type: 'organization',
      organizationId: 'org-1',
    });

    expect(fake.selectCalls()).toBe(0);
    expect(fake.statements).toHaveLength(1);
    expect(normalizeSql(fake.statements[0].sql)).toBe(ORGANIZATION_CONTACTS_SQL);
    expect(fake.statements[0].params).toEqual([
      ['org-1'],
      ['org-1'],
      [...ORGANIZATION_SPEND_ALERT_RECIPIENT_ROLES],
    ]);
    expect(contacts).toEqual({
      userIds: ['org-owner'],
      emails: ['owner@example.com'],
    });
  });

  it('resolves one personal scope through the batched query', async () => {
    const fake = contactsDatabase({
      personalRows: [
        { userId: 'user-extra', email: 'user-extra@example.com' },
        { userId: 'user-a', email: 'user-a@example.com' },
      ],
      organizationRows: [],
    });

    const contacts = await authorizedBillingContacts(fake.database, {
      type: 'personal',
      userId: 'user-a',
    });

    expect(fake.selectCalls()).toBe(1);
    expect(fake.statements).toHaveLength(0);
    expect(fake.personalQueries).toEqual([
      { sql: '"kilocode_users"."id" in ($1)', params: ['user-a'] },
    ]);
    expect(contacts).toEqual({
      userIds: ['user-a'],
      emails: ['user-a@example.com'],
    });
  });

  it('returns empty contacts for a missing single scope', async () => {
    const fake = contactsDatabase({
      personalRows: [],
      organizationRows: [],
    });

    await expect(
      authorizedBillingContacts(fake.database, {
        type: 'organization',
        organizationId: 'org-missing',
      })
    ).resolves.toEqual({ userIds: [], emails: [] });
    await expect(
      authorizedBillingContacts(fake.database, { type: 'personal', userId: 'user-missing' })
    ).resolves.toEqual({ userIds: [], emails: [] });

    expect(fake.selectCalls()).toBe(1);
    expect(fake.statements).toHaveLength(1);
  });
});
