import type pg from 'pg';
import {
  DbMigrationRoleNameSchema,
  dbLeaseRolePrefixForTarget,
  dbOperatorAccessModeForTarget,
  isDbOperatorLeaseTarget,
  isValidDbOperatorStatementTimeoutForTarget,
  type DbMigrationLeaseTarget,
} from '@kilocode/sts-contracts';
import { SCRAM_VERIFIER_PATTERN } from '@kilocode/worker-utils';
import { z } from 'zod';
import {
  DB_MIGRATION_ISSUER_APP_PASSWORD_SECRET,
  DB_MIGRATION_ISSUER_UTS_PASSWORD_SECRET,
  DB_MIGRATION_LEASE_STEP_TIMEOUT_MS,
} from '../constants';

/**
 * The bound on one PostgreSQL statement, set on both sides: the client's `query_timeout` never
 * exceeds it (it is lowered to the deadline left), and the server's `statement_timeout` is set to
 * it, so a statement whose answer was lost cannot keep running and commit later.
 */
export const DB_LEASE_QUERY_TIMEOUT_MS = DB_MIGRATION_LEASE_STEP_TIMEOUT_MS;

/**
 * Bound on closing a lease client in the `finally` blocks. A stalled TCP teardown must not wedge a
 * migration lease slot or stall serial Durable Object alarms after the lease outcome is known.
 */
export const DB_LEASE_CLOSE_TIMEOUT_MS = 1_000;

export function isLoopbackHost(host: string): boolean {
  return host === '127.0.0.1' || host === 'localhost' || host === '::1';
}

const SUPABASE_POOLER_HOST_PATTERN = /(^|\.)pooler\.supabase\.(com|co)$/i;

function isSupabasePoolerHost(host: string): boolean {
  return SUPABASE_POOLER_HOST_PATTERN.test(host.replace(/\.+$/, ''));
}

export const DbMigrationSslModeSchema = z.enum(['verify-full', 'require', 'disable']);

export type DbMigrationSslMode = z.infer<typeof DbMigrationSslModeSchema>;

/** The client-facing endpoint of a target: where the migration job connects and how. */
export interface DbMigrationClientEndpoint {
  host: string;
  port: number;
  database: string;
  sslMode: DbMigrationSslMode;
}

/**
 * The single source of truth for the endpoint a target exposes to validation and to the CI job's
 * connection URL. Direct targets may override the client host and port while keeping the issuer
 * host and database.
 */
export function resolveMigrationClientEndpoint(
  target: DbMigrationTargetConfig
): DbMigrationClientEndpoint {
  if (target.mode === 'hyperdrive') {
    return {
      host: target.clientHost,
      port: target.clientPort,
      database: target.clientDatabase,
      sslMode: target.sslMode,
    };
  }
  return {
    host: target.clientHost ?? target.host,
    port: target.clientPort ?? target.port,
    database: target.database,
    sslMode: target.sslMode,
  };
}

/**
 * How STS connects to one target database as `kilo_lease_issuer` and how it builds the
 * client-facing connection URL returned to the GitHub Actions migration job.
 *
 * - `hyperdrive`: connects via a caching-disabled Hyperdrive binding (recommended for Supabase,
 *   whose direct and session-pooler certificates chain to the Supabase Root 2021 CA that workerd's
 *   `cloudflare:sockets` cannot pin).
 * - `direct`: connects directly via `pg.Client` over `cloudflare:sockets` with a password read from
 *   Infisical `/ci/minting` (used for public-CA Postgres endpoints and loopback integration tests).
 */
export const DbMigrationTargetConfigSchema = z
  .discriminatedUnion('mode', [
    z.strictObject({
      mode: z.literal('hyperdrive'),
      binding: z.string().regex(/^DB_MIGRATION_LEASE_[A-Z0-9_]{1,40}$/),
      clientHost: z.string().min(1).max(255),
      clientPort: z.number().int().min(1).max(65535).default(5432),
      clientDatabase: z.string().min(1).max(63).default('postgres'),
      sslMode: DbMigrationSslModeSchema.default('verify-full'),
    }),
    z.strictObject({
      mode: z.literal('direct'),
      host: z.string().min(1).max(255),
      port: z.number().int().min(1).max(65535).default(5432),
      database: z.string().min(1).max(63).default('postgres'),
      user: z.string().min(1).max(128),
      passwordSecret: z.enum([
        DB_MIGRATION_ISSUER_APP_PASSWORD_SECRET,
        DB_MIGRATION_ISSUER_UTS_PASSWORD_SECRET,
      ]),
      clientHost: z.string().min(1).max(255).optional(),
      clientPort: z.number().int().min(1).max(65535).optional(),
      sslMode: DbMigrationSslModeSchema.default('verify-full'),
    }),
  ])
  .refine(
    target => {
      const endpoint = resolveMigrationClientEndpoint(target);
      const issuerLoopback = target.mode === 'hyperdrive' ? true : isLoopbackHost(target.host);
      return (
        endpoint.sslMode === 'verify-full' || (isLoopbackHost(endpoint.host) && issuerLoopback)
      );
    },
    { message: 'sslMode must be verify-full for non-loopback hosts' }
  )
  .refine(
    target => {
      const endpoint = resolveMigrationClientEndpoint(target);
      const issuerHost = target.mode === 'direct' ? target.host : null;
      return (
        !isSupabasePoolerHost(endpoint.host) &&
        (issuerHost === null || !isSupabasePoolerHost(issuerHost))
      );
    },
    {
      message: 'DB migration lease targets must connect directly, not through a Supabase pooler',
    }
  );

export type DbMigrationTargetConfig = z.infer<typeof DbMigrationTargetConfigSchema>;

/** Resolved connection details handed to `DbMigrationPostgresClient` (memory only). */
export type DbMigrationIssuerConnection =
  | { mode: 'hyperdrive'; connectionString: string }
  | {
      mode: 'direct';
      host: string;
      port: number;
      database: string;
      user: string;
      password: string;
    };

export type CreateLeaseOutcome =
  | { status: 'ok' }
  | {
      status: 'auth_failed';
      detail: string;
      errorClass?: string;
      sqlState?: string;
      errno?: string;
    }
  | { status: 'refused'; detail: string; errorClass?: string; sqlState?: string; errno?: string }
  | {
      status: 'unavailable';
      detail: string;
      errorClass?: string;
      sqlState?: string;
      errno?: string;
    };

export type DropLeaseOutcome =
  | { status: 'dropped' }
  | { status: 'gone' }
  | { status: 'kept'; detail: string }
  | {
      status: 'auth_failed';
      detail: string;
      errorClass?: string;
      sqlState?: string;
      errno?: string;
    }
  | {
      status: 'unavailable';
      detail: string;
      errorClass?: string;
      sqlState?: string;
      errno?: string;
    };
/** What one lease creation hands Postgres, after the Durable Object resolved the target. */
export type CreateLeaseParams = {
  roleName: string;
  passwordVerifier: string;
  validUntil: Date;
  target: DbMigrationLeaseTarget;
  /** Operator targets only: the login's `statement_timeout`, in milliseconds. */
  statementTimeoutMs?: number;
};

export interface DbMigrationPostgresClient {
  /**
   * `deadlineMs` is an absolute time: no connection or query starts at or past it, and each step
   * is bounded by the budget left, never above the step timeout.
   */
  createLease(
    connection: DbMigrationIssuerConnection,
    params: CreateLeaseParams,
    deadlineMs?: number
  ): Promise<CreateLeaseOutcome>;
  dropLease(
    connection: DbMigrationIssuerConnection,
    roleName: string,
    deadlineMs?: number
  ): Promise<DropLeaseOutcome>;
}

const AUTH_SQLSTATE = /^(28P01|28000)$/;
const TRANSIENT_SQLSTATE = /^(08|53|57)/;
const ERROR_CLASS_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const SQLSTATE_PATTERN = /^[0-9A-Z]{5}$/;
const ERRNO_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;
const DropRowSchema = z.object({ outcome: z.enum(['dropped', 'gone', 'kept']) });

/**
 * Allowlist of known safe diagnostic phrases matched against `error.message` and emitted only as
 * these fixed strings (never as substrings of raw error text).
 */
const SAFE_DIAGNOSTIC_PHRASES: readonly (readonly [RegExp, string])[] = [
  [/password authentication failed/i, 'password authentication failed'],
  [/connection terminated/i, 'Connection terminated'],
  [/connection failure/i, 'connection failure'],
  [/connection refused|econnrefused/i, 'ECONNREFUSED'],
  [/connection reset|econnreset/i, 'ECONNRESET'],
  [/timed out|timeout|etimedout/i, 'timeout'],
  [/too many connections|too many clients/i, 'too many connections'],
  [/ssl|tls|certificate/i, 'TLS error'],
  [/permission denied/i, 'permission denied'],
  [/tenant or user not found/i, 'tenant or user not found'],
  [/server closed the connection/i, 'server closed the connection'],
  [/socket closed|broken pipe|epipe/i, 'socket closed'],
  [/getaddrinfo|enotfound/i, 'DNS lookup failed'],
  [/network is unreachable|ehostunreach|enetunreach/i, 'network unreachable'],
];

class NotScramError extends Error {
  override readonly name = 'NotScramError';
}

/**
 * A Node or socket error names its `code` as an errno (`EPIPE`), a Postgres server error as a
 * SQLSTATE; `EPIPE` is five uppercase letters and would otherwise read as a SQLSTATE. A Postgres
 * error always carries the server's severity, so a real server error keeps its code.
 */
function isErrnoCode(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const code = errnoCode(error);
  if (code === null || 'severity' in error) return false;
  return code.startsWith('E') || 'errno' in error || 'syscall' in error;
}

function sqlState(error: unknown): string | null {
  if (isErrnoCode(error)) return null;
  if (typeof error !== 'object' || error === null || !('code' in error)) return null;
  return typeof error.code === 'string' && SQLSTATE_PATTERN.test(error.code) ? error.code : null;
}

function errnoCode(error: unknown): string | null {
  if (typeof error !== 'object' || error === null || !('code' in error)) return null;
  return typeof error.code === 'string' && ERRNO_PATTERN.test(error.code) ? error.code : null;
}

function errorClassOf(error: unknown): string {
  if (error instanceof Error) {
    return ERROR_CLASS_PATTERN.test(error.name) ? error.name : 'Error';
  }
  if (
    typeof error === 'object' &&
    error !== null &&
    'constructor' in error &&
    typeof error.constructor === 'function'
  ) {
    return ERROR_CLASS_PATTERN.test(error.constructor.name) ? error.constructor.name : 'Object';
  }
  return 'Unknown';
}

function matchedSafePhrases(error: unknown, errno: string | null): string[] {
  if (!(error instanceof Error) || error.message.length === 0) return [];
  const phrases: string[] = [];
  for (const [pattern, label] of SAFE_DIAGNOSTIC_PHRASES) {
    if (label !== errno && pattern.test(error.message) && !phrases.includes(label)) {
      phrases.push(label);
    }
  }
  return phrases;
}

/** Formats only the cause's class, SQLSTATE, and errno — never `cause.message`. */
function causeSuffix(error: unknown): string {
  if (!(error instanceof Error) || !('cause' in error)) return '';
  const cause = error.cause;
  if (cause === undefined || cause === null) return '';
  const causeClass = errorClassOf(cause);
  const causeState = sqlState(cause);
  const causeErrno = causeState === null ? errnoCode(cause) : null;
  const summary =
    causeState !== null
      ? `${causeClass} SQLSTATE ${causeState}`
      : causeErrno !== null
        ? `${causeClass} ${causeErrno}`
        : causeClass;
  return ` (cause: ${summary})`;
}

/**
 * Builds the client-facing `postgresql://` connection URL returned once to the CI job.
 * Targets must point at the direct database host (not a Supabase pooler).
 */
export function buildMigrationConnectionUrl(
  target: DbMigrationTargetConfig,
  roleName: string,
  password: string
): string {
  const { host, port, database } = resolveMigrationClientEndpoint(target);
  const formattedHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  return `postgresql://${encodeURIComponent(roleName)}:${encodeURIComponent(password)}@${formattedHost}:${port}/${encodeURIComponent(database)}?sslmode=${target.sslMode}`;
}

/**
 * The issue deadline was already spent: no connection or query was started, so the caller answers
 * `unavailable` and retries after its hint. It classifies as `unavailable`, like a timeout.
 */
class LeaseDeadlineError extends Error {
  override readonly name = 'LeaseDeadlineError';

  constructor() {
    super('lease deadline passed');
  }
}

/** What one step may take: the step timeout, lowered to what is left of an absolute deadline. */
function stepBudget(deadlineMs?: number): number {
  const remaining =
    deadlineMs === undefined ? DB_MIGRATION_LEASE_STEP_TIMEOUT_MS : deadlineMs - Date.now();
  if (remaining <= 0) throw new LeaseDeadlineError();
  return Math.min(remaining, DB_MIGRATION_LEASE_STEP_TIMEOUT_MS);
}

/** Structural view of the socket stream `pg.Client` holds, independent of `@types/pg` version. */
type ClosableLeaseClient = pg.Client & {
  readonly connection?: { readonly stream?: { destroy?: () => void } } | undefined;
};

/**
 * Closes a lease client without letting a stalled teardown outlive the lease outcome. If
 * `client.end()` does not settle within `DB_LEASE_CLOSE_TIMEOUT_MS`, force-destroy the underlying
 * stream without emitting an error event. Close failures, synchronous or asynchronous, are
 * swallowed so they cannot mask the already-determined outcome.
 */
async function closeClient(client: pg.Client | null): Promise<void> {
  if (client === null) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  const ending = (() => {
    try {
      return Promise.resolve(client.end());
    } catch {
      return Promise.resolve();
    }
  })();
  // Attach the rejection handler before racing so a rejection arriving after the timeout is still
  // observed and cannot surface as an unhandled rejection.
  const closed = ending.then(
    () => undefined,
    () => undefined
  );
  const deadline = new Promise<void>(resolve => {
    timer = setTimeout(() => {
      timedOut = true;
      resolve();
    }, DB_LEASE_CLOSE_TIMEOUT_MS);
  });
  await Promise.race([closed, deadline]);
  if (timer !== undefined) clearTimeout(timer);
  if (timedOut) {
    try {
      (client as ClosableLeaseClient).connection?.stream?.destroy?.();
    } catch {
      // Best-effort teardown: the lease outcome has already been determined.
    }
  }
}

/**
 * One query bounded by its own read timeout, recomputed from the absolute deadline after the
 * connect: `pg` reads `query_timeout` from each query config, which its type declarations omit.
 */
async function runQuery(
  client: pg.Client,
  text: string,
  values: string[],
  deadlineMs?: number
): Promise<pg.QueryResult> {
  const config = { text, values, query_timeout: stepBudget(deadlineMs) };
  return await client.query(config);
}

/**
 * Builds the `pg.Client`, unconnected: the caller connects it inside the `try/finally` that owns
 * it, so a refused connect still closes the socket. `deadlineMs` is absolute: no client is built
 * once it is spent, and the connect timeout is the budget left, never above
 * `DB_MIGRATION_LEASE_STEP_TIMEOUT_MS`.
 */
async function createClient(
  connection: DbMigrationIssuerConnection,
  deadlineMs?: number
): Promise<pg.Client> {
  // Past the deadline nothing may be sent, and the import itself is skipped.
  stepBudget(deadlineMs);
  // Dynamic import keeps `pg` off cold-start isolate paths that do not issue DB migration leases
  // (same pattern as src/leases/replica-sweep.ts).
  const { default: pgModule } = await import('pg');
  // A cold import can spend part of the budget: the connect timeout is what is left after it.
  const connectTimeout = stepBudget(deadlineMs);
  let notScram = false;
  let client: pg.Client;
  if (connection.mode === 'hyperdrive') {
    client = new pgModule.Client({
      connectionString: connection.connectionString,
      connectionTimeoutMillis: connectTimeout,
      query_timeout: connectTimeout,
      statement_timeout: DB_LEASE_QUERY_TIMEOUT_MS,
    });
  } else {
    const loopback = isLoopbackHost(connection.host);
    client = new pgModule.Client({
      host: connection.host,
      port: connection.port,
      database: connection.database,
      user: connection.user,
      password: async () => {
        if (notScram) throw new NotScramError('server did not ask for SCRAM-SHA-256');
        return connection.password;
      },
      ssl: loopback ? false : { rejectUnauthorized: true },
      connectionTimeoutMillis: connectTimeout,
      query_timeout: connectTimeout,
      statement_timeout: DB_LEASE_QUERY_TIMEOUT_MS,
      application_name: 'sts-db-migration-lease',
    });
    if (!loopback) {
      const refuse = () => {
        notScram = true;
        client.connection.stream.destroy(new NotScramError('server did not ask for SCRAM-SHA-256'));
      };
      client.connection.once('authenticationCleartextPassword', refuse);
      client.connection.once('authenticationMD5Password', refuse);
    }
  }
  return client;
}

/**
 * Runs `body` inside one transaction of its own and commits it. The statement timeout is pinned
 * inside the transaction, so Hyperdrive pooled sessions enforce it too. A failure rolls the
 * transaction back and rethrows.
 */
async function inTransaction<T>(
  client: pg.Client,
  deadlineMs: number | undefined,
  body: () => Promise<T>
): Promise<T> {
  // The connect may have spent the rest of the budget: this throws before the query if so.
  await runQuery(client, 'BEGIN', [], deadlineMs);
  try {
    await runQuery(
      client,
      `SET LOCAL statement_timeout = '${DB_LEASE_QUERY_TIMEOUT_MS}ms'`,
      [],
      deadlineMs
    );
    const result = await body();
    await runQuery(client, 'COMMIT', [], deadlineMs);
    return result;
  } catch (error) {
    await runQuery(client, 'ROLLBACK', [], deadlineMs).catch(() => undefined);
    throw error;
  }
}

export function classifyDbError(error: unknown): {
  status: 'auth_failed' | 'refused' | 'unavailable';
  detail: string;
  errorClass: string;
  sqlState?: string;
  errno?: string;
} {
  const errorClass = errorClassOf(error);
  if (error instanceof NotScramError) {
    return {
      status: 'refused',
      errorClass: 'NotScramError',
      detail: 'NotScramError: server did not request SCRAM-SHA-256',
    };
  }
  const state = sqlState(error);
  const errno = state === null ? errnoCode(error) : null;
  const phrases = matchedSafePhrases(error, errno);
  const header =
    state !== null
      ? `${errorClass} SQLSTATE ${state}`
      : errno !== null
        ? `${errorClass} ${errno}`
        : errorClass;
  const detail =
    `${header}${phrases.length > 0 ? `: ${phrases.join(', ')}` : ''}${causeSuffix(error)}`.slice(
      0,
      256
    );

  if (state !== null && AUTH_SQLSTATE.test(state)) {
    return { status: 'auth_failed', errorClass, sqlState: state, detail };
  }
  if (state === null || TRANSIENT_SQLSTATE.test(state)) {
    return {
      status: 'unavailable',
      errorClass,
      ...(state === null ? {} : { sqlState: state }),
      ...(errno === null ? {} : { errno }),
      detail,
    };
  }
  return { status: 'refused', errorClass, sqlState: state, detail };
}

/** Default Postgres client using `pg` over Hyperdrive or direct `cloudflare:sockets`. */
export class PgDbMigrationClient implements DbMigrationPostgresClient {
  /** Seam for worker tests, which cannot open a socket; production builds a real `pg.Client`. */
  static createClient: typeof createClient = createClient;

  async createLease(
    connection: DbMigrationIssuerConnection,
    params: CreateLeaseParams,
    deadlineMs?: number
  ): Promise<CreateLeaseOutcome> {
    if (!SCRAM_VERIFIER_PATTERN.test(params.passwordVerifier)) {
      return { status: 'refused', detail: 'invalid SCRAM verifier format' };
    }
    const operatorTarget = isDbOperatorLeaseTarget(params.target) ? params.target : undefined;
    if (!isValidDbOperatorStatementTimeoutForTarget(params.target, params.statementTimeoutMs)) {
      const detail =
        operatorTarget === undefined
          ? 'migration lease takes no statement timeout'
          : params.statementTimeoutMs === undefined
            ? 'operator lease requires a statement timeout'
            : 'operator lease statement timeout is out of range';
      return { status: 'refused', detail };
    }
    let client: pg.Client | null = null;
    try {
      client = await PgDbMigrationClient.createClient(connection, deadlineMs);
      // Owned before the connect: a refused connect (NotScramError) still closes the socket here.
      await client.connect();
      const connected = client;
      await inTransaction(connected, deadlineMs, () =>
        operatorTarget !== undefined
          ? runQuery(
              connected,
              'SELECT kilo_mig_lease.create_operator_lease($1, $2, $3::timestamptz, $4, $5)',
              [
                params.roleName,
                params.passwordVerifier,
                params.validUntil.toISOString(),
                dbOperatorAccessModeForTarget(operatorTarget),
                String(params.statementTimeoutMs),
              ],
              deadlineMs
            )
          : runQuery(
              connected,
              'SELECT kilo_mig_lease.create_lease($1, $2, $3::timestamptz)',
              [params.roleName, params.passwordVerifier, params.validUntil.toISOString()],
              deadlineMs
            )
      );
      return { status: 'ok' };
    } catch (error) {
      return classifyDbError(error);
    } finally {
      await closeClient(client);
    }
  }

  /**
   * Two-transaction safe revocation:
   * 1. Commit `block_lease` (`NOLOGIN`, `VALID UNTIL '-infinity'`, terminate current sessions).
   * 2. Run `drop_lease` in a fresh transaction (re-terminate any in-flight login, drop the role).
   *    Migration targets reassign owned objects to the migration owner role before `DROP OWNED BY`;
   *    operator targets (`app-readonly`, `app-dml`) use `DROP OWNED BY` without reassignment.
   *    Roles that still have active sessions or cannot be dropped are kept without login.
   */
  async dropLease(
    connection: DbMigrationIssuerConnection,
    roleName: string,
    deadlineMs?: number
  ): Promise<DropLeaseOutcome> {
    let client: pg.Client | null = null;
    try {
      client = await PgDbMigrationClient.createClient(connection, deadlineMs);
      // Owned before the connect: a refused connect (NotScramError) still closes the socket here.
      await client.connect();
      const connected = client;
      // Two transactions, each committed on its own: the block holds even when the drop fails.
      await inTransaction(connected, deadlineMs, () =>
        runQuery(connected, 'SELECT kilo_mig_lease.block_lease($1)', [roleName], deadlineMs)
      );
      const result = await inTransaction(connected, deadlineMs, () =>
        runQuery(
          connected,
          'SELECT kilo_mig_lease.drop_lease($1) AS outcome',
          [roleName],
          deadlineMs
        )
      );
      const { outcome } = DropRowSchema.parse(result.rows[0]);
      if (outcome === 'dropped') return { status: 'dropped' };
      if (outcome === 'gone') return { status: 'gone' };
      return { status: 'kept', detail: 'role kept without login; drop failed in database' };
    } catch (error) {
      const classified = classifyDbError(error);
      if (classified.status === 'auth_failed') {
        return {
          status: 'auth_failed',
          errorClass: classified.errorClass,
          ...(classified.sqlState === undefined ? {} : { sqlState: classified.sqlState }),
          ...(classified.errno === undefined ? {} : { errno: classified.errno }),
          detail: classified.detail,
        };
      }
      return {
        status: 'unavailable',
        errorClass: classified.errorClass,
        ...(classified.sqlState === undefined ? {} : { sqlState: classified.sqlState }),
        ...(classified.errno === undefined ? {} : { errno: classified.errno }),
        detail: classified.detail,
      };
    } finally {
      await closeClient(client);
    }
  }
}

const ROLE_RANDOM_LENGTH = 12;
const ROLE_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';

/**
 * Generates `<prefix><runid>_<rand>` for the target (`kilo_mig_`, `kilo_ro_`, or `kilo_op_`) using
 * unbiased rejection sampling over `[a-z0-9]` (62 bits of entropy). Rejects non-numeric `runId`
 * values before constructing the identifier.
 */
export function newMigrationRoleName(runId: string, target: DbMigrationLeaseTarget): string {
  if (!/^[0-9]{1,20}$/.test(runId)) {
    throw new Error('GitHub runId must be 1..20 ASCII digits');
  }
  const maxByte = 256 - (256 % ROLE_ALPHABET.length); // 252 = 7 * 36
  let suffix = '';
  while (suffix.length < ROLE_RANDOM_LENGTH) {
    const buf = crypto.getRandomValues(new Uint8Array(24));
    for (const byte of buf) {
      if (byte >= maxByte) continue;
      suffix += ROLE_ALPHABET[byte % ROLE_ALPHABET.length];
      if (suffix.length === ROLE_RANDOM_LENGTH) break;
    }
  }
  return DbMigrationRoleNameSchema.parse(`${dbLeaseRolePrefixForTarget(target)}${runId}_${suffix}`);
}
