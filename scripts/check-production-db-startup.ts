#!/usr/bin/env tsx
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import process from 'node:process';

import { computeDatabaseUrl, createDrizzleClient } from '@kilocode/db';

const QUERY_TIMEOUT_MS = 30_000;

/** An operator lease's statement timeout may only lower this probe's own 30s bound. */
function queryTimeoutMs(): number {
  const requested = Number(process.env.OPERATOR_STATEMENT_TIMEOUT_MS ?? '');
  return Number.isSafeInteger(requested) && requested > 0
    ? Math.min(QUERY_TIMEOUT_MS, requested)
    : QUERY_TIMEOUT_MS;
}

function loadEnvFile(path: string): void {
  if (!existsSync(path)) return;
  process.loadEnvFile(path);
}

async function main(): Promise<void> {
  loadEnvFile(resolve(process.cwd(), '.env.local'));
  loadEnvFile(resolve(process.cwd(), '.env'));

  const { pool } = createDrizzleClient({
    connectionString: computeDatabaseUrl(),
    poolConfig: {
      max: 1,
      connectionTimeoutMillis: 10_000,
      // statement_timeout bounds the server's work; query_timeout bounds a peer that accepts the
      // session and then stops responding, where only a client-side timer can fire.
      statement_timeout: queryTimeoutMs(),
      query_timeout: queryTimeoutMs(),
    },
  });

  try {
    await pool.query('SELECT 1');
    console.log('Production database startup smoke check passed.');
  } finally {
    await pool.end();
  }
}

main().catch(error => {
  console.error('Production database startup smoke check failed.');
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
