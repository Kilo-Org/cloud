import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import * as z from 'zod';
import { assertReadOnlySql, interpolateParams } from './wrangler-sql';

const execFileAsync = promisify(execFile);
const packageDirectory = fileURLToPath(new URL('../..', import.meta.url).href);

const wranglerResultSchema = z.array(
  z.object({
    success: z.literal(true),
    results: z.array(z.record(z.string(), z.unknown())),
  })
);

async function executeWranglerSql(sql: string): Promise<Record<string, unknown>[]> {
  const { stdout } = await execFileAsync(
    'pnpm',
    [
      'exec',
      'wrangler',
      'd1',
      'execute',
      'auto-routing-benchmark',
      '--remote',
      '--json',
      '--command',
      sql,
    ],
    { cwd: packageDirectory, maxBuffer: 16 * 1024 * 1024 }
  );
  const parsed = wranglerResultSchema.parse(JSON.parse(stdout));
  return parsed.flatMap(result => result.results);
}

/**
 * Minimal read-only D1 shim used by the scoreboard CLI to load the published
 * routing table through the canonical database readers. Writes and batches are
 * rejected because they cannot be executed with D1's transactional semantics.
 */
export function createWranglerD1(): D1Database {
  const prepare = (sql: string, params: readonly unknown[]): D1PreparedStatement => {
    assertReadOnlySql(sql);
    const all = async () => {
      const results = await executeWranglerSql(interpolateParams(sql, params));
      return {
        success: true as const,
        results,
        meta: {
          duration: 0,
          size_after: 0,
          rows_read: results.length,
          rows_written: 0,
          last_row_id: 0,
          changed_db: false,
          changes: 0,
        },
      };
    };
    return {
      bind: (...values: unknown[]) => prepare(sql, values),
      all,
      async first(column?: string) {
        const { results } = await all();
        const row = results[0];
        if (!row) return null;
        return column === undefined ? row : (row[column] ?? null);
      },
      async raw(options?: { columnNames?: boolean }) {
        const { results } = await all();
        const rows = results.map(row => Object.values(row));
        if (options?.columnNames) {
          return [results[0] ? Object.keys(results[0]) : [], ...rows];
        }
        return rows;
      },
      async run() {
        return all();
      },
    } as unknown as D1PreparedStatement;
  };

  return {
    prepare: (sql: string) => prepare(sql, []),
    async batch() {
      throw new Error('Read-only D1 shim does not support batch()');
    },
  } as unknown as D1Database;
}
