import { TOKEN_CLOCK_SKEW_SECONDS, WorkloadNameSchema } from '@kilocode/sts-contracts';
import { z } from 'zod';
import { RETRY_AFTER_CAP_SECONDS } from '../constants';
import { GithubRunSchema } from '../identity/verify';

/** The error's class name, for logs; a thrown non-Error is `unknown`. */
export function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'unknown';
}

/**
 * Coalesces one object's `alarm()` calls. `alarm()` takes no capability, because the runtime calls
 * it, so any stub can call it too: calls that arrive during a run join that run.
 */
export class AlarmRuns {
  #running: Promise<void> | null = null;

  run(work: () => Promise<void>): Promise<void> {
    if (this.#running !== null) return this.#running;
    const running = work().finally(() => {
      this.#running = null;
    });
    this.#running = running;
    return running;
  }
}

/** A `Retry-After` hint in whole seconds, between 1 and an hour. */
export function retryAfterSeconds(ms: number): number {
  return Math.min(RETRY_AFTER_CAP_SECONDS, Math.max(1, Math.ceil(ms / 1000)));
}

export { parseRetryAfterMs } from '../retry-after';

/**
 * One GitHub run attempt, for `maxPerRun` counting; a request without an attempt is attempt 1. A
 * row that names no run (a Vercel mint) keys as the empty string, which no run id equals.
 */
export function runKey(runId: string | null, runAttempt?: string | null): string {
  return runId === null ? '' : `${runId}:${runAttempt ?? '1'}`;
}

/**
 * The verified GitHub job a policy admits over HTTP: the caller stored with a mint or lease row
 * and echoed in its audit events.
 */
export const GithubHttpCallerSchema = z.strictObject({
  workload: WorkloadNameSchema,
  identity: z.literal('github'),
  channel: z.literal('http'),
  run: GithubRunSchema,
});

export type GithubHttpCaller = z.infer<typeof GithubHttpCallerSchema>;

export async function ensureSchemaVersion(
  storage: DurableObjectStorage,
  version: number,
  runMigrate: () => Promise<void> | void
): Promise<void> {
  const stored: unknown = storage.kv.get<unknown>('schema-version');
  if (typeof stored === 'number' && Number.isInteger(stored) && stored >= version) return;
  await runMigrate();
  storage.kv.put('schema-version', version);
}

/**
 * The verified caller a GitHub App installation-token mint may belong to: a GitHub job, with the
 * run its limits count, or a Vercel or GCP workload, which names no run and holds read-only grants
 * counted against its hourly limit alone, except for the schema's two pinned GCP workload
 * exceptions, each of which may hold its own capped write grant within its own hourly limit.
 */
export const GithubAppTokenCallerSchema = z
  .strictObject({
    workload: WorkloadNameSchema,
    identity: z.enum(['github', 'vercel', 'gcp']),
    channel: z.literal('http'),
    run: GithubRunSchema.nullable(),
  })
  .refine(caller => (caller.identity === 'github') === (caller.run !== null), {
    message: 'only a github caller names a run',
  });

export type GithubAppTokenCaller = z.infer<typeof GithubAppTokenCallerSchema>;

const OIDC_JTI_KEY_PREFIX = 'oidc-jti:';
const OIDC_JTI_EXP_PREFIX = 'oidc-jti-exp:';
const OIDC_JTI_PRUNE_LIMIT = 64;
/** Margin past worker acceptance (`exp + TOKEN_CLOCK_SKEW_SECONDS`) so a late-arriving DO RPC cannot outlive its tombstone. */
const OIDC_JTI_TOMBSTONE_MARGIN_SECONDS = 60;

function oidcJtiExpKey(expiresAtMs: number, jti: string): string {
  const clamped = Math.max(0, Math.floor(expiresAtMs));
  return `${OIDC_JTI_EXP_PREFIX}${String(clamped).padStart(16, '0')}:${jti}`;
}

/**
 * Consumes a single-use OIDC `jti` in Durable Object KV until `expiresAtMs`. Returns `false` if
 * the same `jti` is still live (replay). Maintains an expiry-ordered secondary index so bounded
 * pruning always removes the oldest expired tombstones first, regardless of lexical `jti` order.
 */
export function consumeOidcJti(
  storage: DurableObjectStorage,
  jti: string,
  expiresAtMs: number,
  nowMs: number
): boolean {
  const key = `${OIDC_JTI_KEY_PREFIX}${jti}`;
  const existing = storage.kv.get<unknown>(key);
  if (typeof existing === 'number' && existing > nowMs) return false;
  if (typeof existing === 'number') {
    storage.kv.delete(oidcJtiExpKey(existing, jti));
  }
  for (const [expKey, indexedJti] of storage.kv.list<unknown>({
    prefix: OIDC_JTI_EXP_PREFIX,
    limit: OIDC_JTI_PRUNE_LIMIT,
  })) {
    const rest = expKey.slice(OIDC_JTI_EXP_PREFIX.length);
    const sep = rest.indexOf(':');
    const expMs = sep === -1 ? NaN : Number(rest.slice(0, sep));
    if (Number.isFinite(expMs) && expMs > nowMs) break;
    storage.kv.delete(expKey);
    if (typeof indexedJti === 'string' && indexedJti !== jti) {
      const currentExp = storage.kv.get<unknown>(`${OIDC_JTI_KEY_PREFIX}${indexedJti}`);
      if (typeof currentExp !== 'number' || currentExp <= nowMs) {
        storage.kv.delete(`${OIDC_JTI_KEY_PREFIX}${indexedJti}`);
      }
    }
  }
  storage.kv.put(key, expiresAtMs);
  storage.kv.put(oidcJtiExpKey(expiresAtMs, jti), jti);
  return true;
}

/**
 * Enforces DO-side GitHub OIDC expiry (`nowMs < (exp + TOKEN_CLOCK_SKEW_SECONDS) * 1000`) and
 * consumes `jti` with a tombstone past worker acceptance + DO RPC budget
 * (`baseExpSeconds + TOKEN_CLOCK_SKEW_SECONDS + OIDC_JTI_TOMBSTONE_MARGIN_SECONDS`). When
 * `attestationExp` is `undefined`, skips the expiry check and falls back to a synthetic 600-second
 * base expiry (`Math.floor(nowMs / 1000) + 600`) before adding those margins.
 */
export function consumeGithubOidcJti(
  storage: DurableObjectStorage,
  jti: string,
  attestationExp: number | undefined,
  nowMs: number
): boolean {
  if (attestationExp !== undefined && nowMs >= (attestationExp + TOKEN_CLOCK_SKEW_SECONDS) * 1000) {
    return false;
  }
  const baseExpSeconds = attestationExp ?? Math.floor(nowMs / 1000) + 600;
  const tombstoneExpiresAtMs =
    (baseExpSeconds + TOKEN_CLOCK_SKEW_SECONDS + OIDC_JTI_TOMBSTONE_MARGIN_SECONDS) * 1000;
  return consumeOidcJti(storage, jti, tombstoneExpiresAtMs, nowMs);
}
