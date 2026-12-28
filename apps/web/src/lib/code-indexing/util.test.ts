import { describe, expect, jest, test } from '@jest/globals';
import { sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  CODE_INDEXING_ENABLED_USER_IDS: '',
}));

describe('chunkCountToSizeKbSql', () => {
  test('renders the shared embedding dimension as a literal in the storage estimate', async () => {
    const { chunkCountToSizeKbSql } = await import('./util');
    const { DEFAULT_EMBEDDING_DIMENSIONS } = await import('../embeddings/embedding-providers');
    const { sql: rendered, params } = new PgDialect().sqlToQuery(
      chunkCountToSizeKbSql(sql.raw('ts.chunk_count'))
    );

    expect(params).toEqual([]);
    expect(rendered).toContain(
      `ts.chunk_count * ${DEFAULT_EMBEDDING_DIMENSIONS}.0 * 4.0 * 1.5 / 1024.0`
    );
  });
});
