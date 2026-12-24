import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

import {
  deleteWebhookTriggerErasure,
  getWebhookTriggerErasure,
  type SideEffectOutboxDatabase,
} from './external-side-effect-outbox';

function createFakeDatabase() {
  const queries: { sql: string; params: unknown[] }[] = [];
  const dialect = new PgDialect();
  const record = (where: unknown) => {
    const query = dialect.sqlToQuery(where as SQL);
    queries.push({ sql: query.sql, params: query.params });
  };
  const selectChain = {
    from() {
      return selectChain;
    },
    where(where: unknown) {
      record(where);
      return selectChain;
    },
    limit() {
      return Promise.resolve([]);
    },
  };
  const deleteChain = {
    where(where: unknown) {
      record(where);
      return Promise.resolve();
    },
  };
  const database = {
    select: () => selectChain,
    delete: () => deleteChain,
  };
  return { database: database as unknown as SideEffectOutboxDatabase, queries };
}

describe('webhook trigger erasure outbox lookup', () => {
  it('scopes explicit marker lookup and removal to the owning user', async () => {
    const markerId = '00000000-0000-4000-8000-000000000001';
    const userId = 'synthetic-user-a';
    const { database, queries } = createFakeDatabase();

    await getWebhookTriggerErasure(database, userId, markerId);
    await deleteWebhookTriggerErasure(database, userId, markerId);

    expect(queries).toHaveLength(2);
    for (const query of queries) {
      expect(query.sql).toContain(`->>'userId'`);
      expect(query.params).toEqual(
        expect.arrayContaining(['purge_webhook_triggers', markerId, userId])
      );
    }
  });
});
