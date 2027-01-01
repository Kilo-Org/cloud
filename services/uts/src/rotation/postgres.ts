import pg from 'pg';
import {
  POSTGRES_AUTH_SQLSTATE_PATTERN,
  SCRAM_VERIFIER_PATTERN,
  createScramOnlyAuth,
  postgresSqlState,
  scramVerifier,
} from '@kilocode/worker-utils';
import { isLoopbackHost } from './config';

/** The primary's direct endpoint, read from the primary Hyperdrive config's origin. */
export type DirectTarget = { host: string; port: number; database: string };

export type AlterResult =
  /** The pending password is now the login's password. */
  | { status: 'altered' }
  /** The pending password already logs in: an earlier run's `ALTER` succeeded before it crashed. */
  | { status: 'already_applied' }
  /** Neither the pending nor the current password logs in: the login is lost to the job. */
  | { status: 'auth_failed' }
  /** No connection, a timeout, or a server that refused for another reason: try again later. */
  | { status: 'unreachable'; detail: string }
  /** The server refused the `ALTER` itself (a privilege or a setting): a configuration error. */
  | { status: 'refused'; detail: string };

const CONNECT_TIMEOUT_MS = 10_000;
const QUERY_TIMEOUT_MS = 10_000;
const STATEMENT_TIMEOUT_MS = 10_000;
const LOCK_TIMEOUT_MS = 10_000;
const CLOSE_TIMEOUT_MS = 5_000;

export type AlterLoginPasswordOptions = {
  connectTimeoutMs?: number;
  queryTimeoutMs?: number;
  closeTimeoutMs?: number;
};

function deadlinesFrom(options: AlterLoginPasswordOptions): Required<AlterLoginPasswordOptions> {
  return {
    connectTimeoutMs: positiveTimeout(options.connectTimeoutMs ?? CONNECT_TIMEOUT_MS),
    queryTimeoutMs: positiveTimeout(options.queryTimeoutMs ?? QUERY_TIMEOUT_MS),
    closeTimeoutMs: positiveTimeout(options.closeTimeoutMs ?? CLOSE_TIMEOUT_MS),
  };
}

/** A client-side operation deadline fired before the server or `pg` answered. */
class DeadlineError extends Error {
  override readonly name = 'DeadlineError';
}

function positiveTimeout(ms: number): number {
  return Number.isFinite(ms) ? Math.max(1, Math.floor(ms)) : 1;
}

async function withDeadline<T>(
  operation: string,
  ms: number,
  task: () => Promise<T>,
  onTimeout?: () => void
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      onTimeout?.();
      reject(new DeadlineError(`${operation} timed out`));
    }, positiveTimeout(ms));
  });
  try {
    return await Promise.race([Promise.resolve().then(task), timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function destroyClientStream(client: pg.Client): void {
  const connection = (client as unknown as { connection?: { stream?: { destroy?: () => void } } })
    .connection;
  try {
    connection?.stream?.destroy?.();
  } catch {
    // The stream may already be gone; destroying it is best-effort cleanup.
  }
}

async function closeClient(client: pg.Client, timeoutMs: number): Promise<void> {
  try {
    await withDeadline(
      'close',
      timeoutMs,
      () => client.end(),
      () => destroyClientStream(client)
    );
  } catch {
    destroyClientStream(client);
  }
}

type Session = { status: 'open'; client: pg.Client } | { status: 'auth_failed' };

/**
 * The `pg` client settings of one direct session. A loopback host (development only; the origin
 * pins admit no other) connects in plaintext; every other host requires TLS with certificate
 * verification, and no setting here turns that off.
 */
export function directClientConfig(
  target: DirectTarget,
  login: string,
  options: AlterLoginPasswordOptions = {}
): pg.ClientConfig {
  const deadlines = deadlinesFrom(options);
  return {
    host: target.host,
    port: target.port,
    database: target.database,
    user: login,
    ssl: isLoopbackHost(target.host) ? false : { rejectUnauthorized: true },
    connectionTimeoutMillis: deadlines.connectTimeoutMs,
    query_timeout: deadlines.queryTimeoutMs,
    statement_timeout: STATEMENT_TIMEOUT_MS,
    lock_timeout: LOCK_TIMEOUT_MS,
    application_name: 'uts-login-rotation',
  };
}

/**
 * One direct session as `login`. The password goes only into a SCRAM-SHA-256 exchange: `pg` reads
 * it through the callback below, which refuses once the server has asked for a cleartext or MD5
 * password, so neither form ever leaves the Worker.
 */
async function openSession(
  target: DirectTarget,
  login: string,
  password: string,
  deadlines: Required<AlterLoginPasswordOptions>
): Promise<Session> {
  const auth = createScramOnlyAuth(password);
  const client = new pg.Client({
    ...directClientConfig(target, login, deadlines),
    password: auth.password,
  });
  // Asynchronous socket errors or backend resets must never become unhandled EventEmitter errors.
  client.on('error', () => undefined);
  auth.guard(client.connection);
  try {
    await withDeadline(
      'connect',
      deadlines.connectTimeoutMs,
      () => client.connect(),
      () => destroyClientStream(client)
    );
    return { status: 'open', client };
  } catch (error) {
    destroyClientStream(client);
    await closeClient(client, deadlines.closeTimeoutMs);
    if (auth.refused())
      throw new DirectConnectionError('server did not ask for SCRAM-SHA-256', 'refused');
    const state = postgresSqlState(error);
    if (state !== null && POSTGRES_AUTH_SQLSTATE_PATTERN.test(state)) {
      return { status: 'auth_failed' };
    }
    throw new DirectConnectionError(
      state === null ? 'connection failed' : `SQLSTATE ${state}`,
      'unreachable'
    );
  }
}

class DirectConnectionError extends Error {
  override readonly name = 'DirectConnectionError';

  constructor(
    message: string,
    readonly status: 'unreachable' | 'refused'
  ) {
    super(message);
  }
}

/**
 * Sets `pending` as `login`'s password over a direct socket (`cloudflare:sockets`), never through
 * Hyperdrive (design 5.2). It first tries the pending password, so a run after a crash that
 * followed a successful `ALTER` changes nothing, then the current one, and runs
 * `ALTER ROLE CURRENT_USER PASSWORD` with a SCRAM verifier of the pending password. A login may
 * always change its own password, so no role-altering credential exists.
 */
export async function alterLoginPassword(
  target: DirectTarget,
  login: string,
  current: string,
  pending: string,
  options: AlterLoginPasswordOptions = {}
): Promise<AlterResult> {
  const deadlines = deadlinesFrom(options);
  try {
    const withPending = await openSession(target, login, pending, deadlines);
    if (withPending.status === 'open') {
      await closeClient(withPending.client, deadlines.closeTimeoutMs);
      return { status: 'already_applied' };
    }
    const withCurrent = await openSession(target, login, current, deadlines);
    if (withCurrent.status === 'auth_failed') return { status: 'auth_failed' };
    try {
      const verifier = await scramVerifier(pending);
      // ALTER ROLE takes no bind parameters; the pattern admits only base64 and separators.
      if (!SCRAM_VERIFIER_PATTERN.test(verifier)) {
        return { status: 'refused', detail: 'verifier did not match its pattern' };
      }
      try {
        // The reader logins default to read-only transactions (0000_roles.sql), which refuse
        // ALTER ROLE; an explicit READ WRITE transaction overrides that default for this one
        // statement only.
        const alterStatement = [
          'BEGIN READ WRITE',
          `SET LOCAL statement_timeout = ${STATEMENT_TIMEOUT_MS}`,
          `SET LOCAL lock_timeout = ${LOCK_TIMEOUT_MS}`,
          `ALTER ROLE CURRENT_USER PASSWORD '${verifier}'`,
          'COMMIT',
        ].join('; ');
        await withDeadline(
          'query',
          deadlines.queryTimeoutMs,
          () => withCurrent.client.query(alterStatement),
          () => destroyClientStream(withCurrent.client)
        );
        return { status: 'altered' };
      } catch (error) {
        const state = postgresSqlState(error);
        // Class 08/57 and lock/query cancellation are transient; other SQLSTATEs refuse.
        if (state === null || /^(08|57)/.test(state) || state === '55P03' || state === '57014') {
          return {
            status: 'unreachable',
            detail: state === null ? 'alter failed' : `SQLSTATE ${state}`,
          };
        }
        return { status: 'refused', detail: `SQLSTATE ${state}` };
      }
    } finally {
      await closeClient(withCurrent.client, deadlines.closeTimeoutMs);
    }
  } catch (error) {
    if (error instanceof DirectConnectionError) {
      return { status: error.status, detail: error.message };
    }
    throw error;
  }
}
