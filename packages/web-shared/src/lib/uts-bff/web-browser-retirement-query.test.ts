/**
 * Guards the reconciliation query against the partial expression index on
 * `web_browser_continuations`. PostgreSQL can only use that partial index when
 * the query predicate literally implies the index predicate, so the retirement
 * prefix must be an inline literal rather than a bound parameter.
 */
import { describe, expect, jest, test } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig } from 'drizzle-orm/pg-core';
import { web_browser_continuations } from '@kilocode/db/schema';
import type * as DbSchemaModule from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import type { BrowserSessionSetup } from './browser-session';
import { reconcileBrowserSessionRetirements } from './web-browser-retirement';

const INDEX_NAME = 'idx_web_browser_continuations_retirement_due';

const setup = {
  environment: 'production',
  client: { endSession: jest.fn() },
} as unknown as BrowserSessionSetup;

describe('reconcileBrowserSessionRetirements query predicate', () => {
  test('inlines the retirement prefix so the partial index predicate is implied', async () => {
    const execute = jest.spyOn(db, 'execute').mockResolvedValue({ rows: [] } as never);
    try {
      await reconcileBrowserSessionRetirements(setup);

      expect(execute).toHaveBeenCalledTimes(1);
      const call = execute.mock.calls[0];
      if (!call) throw new Error('reconciliation did not execute a query');
      const compiled = new PgDialect().sqlToQuery(call[0] as SQL);

      const index = getTableConfig(web_browser_continuations).indexes.find(
        candidate => candidate.config.name === INDEX_NAME
      );
      const indexWhere = index?.config.where;
      if (!indexWhere) throw new Error(`missing ${INDEX_NAME} predicate`);
      const predicate = new PgDialect().sqlToQuery(indexWhere).sql;
      const prefix = /starts_with\([^,]+, '([^']+)'\)/.exec(predicate)?.[1];
      if (prefix === undefined) throw new Error(`missing retirement prefix in ${predicate}`);
      expect(prefix).toBe('uts-session-retirement:');

      expect(compiled.sql).toContain(`starts_with(r.proof_hash, '${prefix}')`);
      expect(compiled.params).not.toContain(prefix);
    } finally {
      execute.mockRestore();
    }
  });

  test('embeds the shared receipt prefix constant instead of a hardcoded literal', async () => {
    const customPrefix = 'custom-session-retirement:';
    const execute = jest.fn<(_query: SQL) => Promise<{ rows: never[] }>>(async () => ({
      rows: [],
    }));
    await jest.isolateModulesAsync(async () => {
      jest.doMock('@kilocode/web-shared/lib/drizzle', () => ({ db: { execute } }));
      jest.doMock('@kilocode/db/schema', () => ({
        ...jest.requireActual<typeof DbSchemaModule>('@kilocode/db/schema'),
        WEB_BROWSER_RETIREMENT_PREFIX: customPrefix,
      }));
      const { reconcileBrowserSessionRetirements: reconcile } =
        await import('./web-browser-retirement');
      await reconcile(setup);
    });

    expect(execute).toHaveBeenCalledTimes(1);
    const query = execute.mock.calls[0]?.[0];
    if (!query) throw new Error('reconciliation did not execute a query');
    const compiled = new PgDialect().sqlToQuery(query);

    expect(compiled.sql).toContain(`starts_with(r.proof_hash, '${customPrefix}')`);
    expect(compiled.params).not.toContain(customPrefix);
  });

  test('targets a single generation receipt with a bound parameter', async () => {
    const execute = jest.spyOn(db, 'execute').mockResolvedValue({ rows: [] } as never);
    try {
      const generation = 'generation-1';
      await reconcileBrowserSessionRetirements(setup, generation);

      expect(execute).toHaveBeenCalledTimes(1);
      const call = execute.mock.calls[0];
      if (!call) throw new Error('reconciliation did not execute a query');
      const compiled = new PgDialect().sqlToQuery(call[0] as SQL);

      expect(compiled.params).toContain(`uts-session-retirement:${generation}`);
      expect(compiled.sql).not.toContain(`uts-session-retirement:${generation}`);
    } finally {
      execute.mockRestore();
    }
  });
});
