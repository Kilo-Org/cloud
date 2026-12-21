import type pg from 'pg';
import { createUtsDb } from '../src/db/client';

export type Query = { text: string; params: readonly unknown[] };

export type QueryResponder = (
  query: Query,
  index: number
) => unknown[] | undefined | Promise<unknown[] | undefined>;

export type FakeDatabaseOptions = {
  /** Return no rows instead of throwing for statements the responder does not match. */
  emptyRows?: boolean;
};

/** Runs the production Drizzle builders over a fake pg client and records every statement. */
export function fakeDatabase(respond: QueryResponder, options: FakeDatabaseOptions = {}) {
  const queries: Query[] = [];
  const client = {
    async query(
      config: { text: string; values?: readonly unknown[] } | string,
      params?: readonly unknown[]
    ) {
      const text = typeof config === 'string' ? config : config.text;
      const values = params ?? (typeof config === 'string' ? [] : (config.values ?? []));
      const query: Query = { text, params: values };
      const index = queries.length;
      queries.push(query);
      const rows = await respond(query, index);
      if (rows === undefined) {
        if (!options.emptyRows) throw new Error(`Unexpected query: ${text}`);
        return { rows: [], fields: [], command: 'SELECT', rowCount: 0, oid: 0 };
      }
      return { rows, fields: [], command: 'SELECT', rowCount: rows.length, oid: 0 };
    },
  };
  const db = createUtsDb(client as unknown as pg.Client);
  return { db, queries };
}
