/**
 * The Cloud Agent check creates and funds a user and deletes session rows. It must only ever write
 * to the app database of the local stack in this worktree.
 */

import { postgresConnectionTarget } from '@kilocode/db';

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const APP_DATABASE = 'postgres';

/**
 * Accept only a loopback connection to the stack's app database on the port the running stack
 * reported for its Postgres container. The stack assigns that port from the worktree's port
 * offset, so it identifies this worktree's database. The name comes from the same parser the
 * database client uses, so an empty path resolves to the user's database exactly as `pg` does.
 * The message never repeats the URL or a host name.
 */
export function assertLocalStackDatabase(rawUrl: string | undefined, stackPort: number): string {
  if (rawUrl === undefined || rawUrl === '') {
    throw new Error(
      'POSTGRES_URL is not set. Load .env.local or start the stack with the documented command.'
    );
  }
  let target: ReturnType<typeof postgresConnectionTarget>;
  try {
    target = postgresConnectionTarget(rawUrl);
  } catch {
    throw new Error('POSTGRES_URL is not a valid URL.');
  }
  if (!LOOPBACK_HOSTS.has(target.host)) {
    throw new Error(
      'Refusing to use a database that is not loopback: the check only writes to the local stack.'
    );
  }
  if (target.port !== stackPort) {
    throw new Error(
      `POSTGRES_URL targets port ${target.port}, but this worktree's stack reports Postgres on ` +
        `port ${stackPort}. Fix POSTGRES_URL or start the stack from this worktree.`
    );
  }
  if (target.database !== APP_DATABASE) {
    throw new Error(
      `POSTGRES_URL must name the "${APP_DATABASE}" database. The check only writes to the local ` +
        "stack's app database."
    );
  }
  return rawUrl;
}
