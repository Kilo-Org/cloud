/**
 * The Cloud Agent check creates and funds a user and deletes session rows. It must only ever write
 * to the Postgres container of the local stack in this worktree.
 */

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const DEFAULT_POSTGRES_PORT = 5432;

/**
 * Accept only a loopback database on the port the running stack reported for its Postgres
 * container. The stack assigns that port from the worktree's port offset, so it identifies this
 * worktree's database. The message never repeats the URL or a host name.
 */
export function assertLocalStackDatabase(rawUrl: string | undefined, stackPort: number): string {
  if (rawUrl === undefined || rawUrl === '') {
    throw new Error(
      'POSTGRES_URL is not set. Load .env.local or start the stack with the documented command.'
    );
  }
  let target: URL;
  try {
    target = new URL(rawUrl);
  } catch {
    throw new Error('POSTGRES_URL is not a valid URL.');
  }
  if (!LOOPBACK_HOSTS.has(target.hostname)) {
    throw new Error(
      'Refusing to use a database that is not loopback: the check only writes to the local stack.'
    );
  }
  const port = target.port === '' ? DEFAULT_POSTGRES_PORT : Number(target.port);
  if (port !== stackPort) {
    throw new Error(
      `POSTGRES_URL targets port ${port}, but this worktree's stack reports Postgres on port ` +
        `${stackPort}. Fix POSTGRES_URL or start the stack from this worktree.`
    );
  }
  return rawUrl;
}
