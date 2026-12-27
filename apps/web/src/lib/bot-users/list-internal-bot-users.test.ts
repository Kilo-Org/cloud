/**
 * @jest-environment node
 *
 * The admin internal-bot listing must render its prefix predicate as a SQL
 * literal. PostgreSQL cannot match the partial index predicate
 * `IDX_kilocode_users_internal_bot_id` when the LIKE pattern is a bound
 * parameter, so the query regresses to a sequential scan.
 */
/* eslint-disable import/first -- the fake db must be installed before the module under test loads */

const mockChain: Record<string, jest.Mock> = {
  from: jest.fn((): unknown => mockChain),
  leftJoin: jest.fn((): unknown => mockChain),
  where: jest.fn((): unknown => mockChain),
  orderBy: jest.fn((): Promise<unknown[]> => Promise.resolve([])),
};
const mockWhere = mockChain.where;
const mockOrderBy = mockChain.orderBy;
const mockSelect = jest.fn((): unknown => mockChain);
const mockDb = { select: mockSelect };

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  get db() {
    return mockDb;
  },
}));

import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig } from 'drizzle-orm/pg-core';
import { kilocode_users } from '@kilocode/db/schema';
import { listInternalBotUsers } from './bot-user-service';
import { INTERNAL_BOT_USER_ID_PREFIX } from './types';

const dialect = new PgDialect();

beforeEach(() => {
  mockWhere.mockClear();
  mockOrderBy.mockClear();
  mockSelect.mockClear();
});

describe('listInternalBotUsers', () => {
  it('renders the literal prefix predicate so the partial index serves the query', async () => {
    await expect(listInternalBotUsers()).resolves.toEqual([]);

    expect(mockSelect).toHaveBeenCalledTimes(1);
    expect(mockWhere).toHaveBeenCalledTimes(1);
    expect(mockOrderBy).toHaveBeenCalledTimes(1);
    const where = mockWhere.mock.calls[0]?.[0] as SQL | undefined;
    if (!where) throw new Error('listing query did not set a WHERE predicate');
    const rendered = dialect.sqlToQuery(where);

    expect(rendered).toEqual({
      sql: `"kilocode_users"."id" LIKE '${INTERNAL_BOT_USER_ID_PREFIX}%'`,
      params: [],
    });

    const index = getTableConfig(kilocode_users).indexes.find(
      candidate => candidate.config.name === 'IDX_kilocode_users_internal_bot_id'
    );
    if (!index?.config.where) throw new Error('missing internal bot partial index predicate');
    expect(rendered).toEqual(dialect.sqlToQuery(index.config.where));
  });
});
