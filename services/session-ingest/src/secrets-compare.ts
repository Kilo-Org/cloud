import { timingSafeEqual } from '@kilocode/encryption';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import {
  readBundleSecret,
  readLegacySecret,
  secretsSourceLabel,
  type SecretsSource,
  type SessionIngestSecretName,
  type SessionIngestSecretsEnv,
} from './secrets';

/**
 * The comparison runs only when `SECRETS_COMPARE_ENABLED` is exactly `'true'`, under either
 * source; that is checked before the execution context or any value is touched. Only the
 * production block of wrangler.jsonc sets it; the closed staging block has no STS binding. It
 * compares the exact value the share token was signed or verified with against the other source,
 * read through its raw reader, so it never serves or refuses a request and never logs the `sts`
 * marker.
 */
export type SecretsCompareEnv = SessionIngestSecretsEnv & {
  SECRETS_COMPARE_ENABLED?: string;
};

/**
 * The one event: fixed route, secret name and serving source, and `match`, `mismatch` or
 * `unproven`. No value, digest, token, request or user identifier is ever part of it.
 */
export const SECRETS_COMPARE_EVENT = 'session_ingest_secrets_compare';

/**
 * A comparison settles within this time, inside the 30 s a request's `waitUntil` may run after its
 * response. The secrets client also gives up on a cold bundle within its own 25 s first-load
 * window; a comparison that has not settled reports `unproven`.
 */
export const SECRETS_COMPARE_DEADLINE_MS = 25_000;

// NEXTAUTH_SECRET and INTERNAL_API_SECRET are shared names already proven equal (M321): not compared.
const COMPARED_NAME = 'SESSION_SHARE_JWT_SECRET' satisfies SessionIngestSecretName;

/** The share token operations that admit a comparison, as fixed log labels. */
export type ComparedRoute = 'session_share_sign' | 'session_share_verify';

type Comparison = 'match' | 'mismatch' | 'unproven';

/**
 * An admitted share token: its fixed route and the exact value this request's own read resolved
 * for the signature that was made or accepted.
 */
export type AdmittedCheck = { route: ComparedRoute; selected: string };

/**
 * Returns the isolate's hook. `admitted` compares `SESSION_SHARE_JWT_SECRET` once per isolate,
 * after the first signed or accepted share token, under that request's `waitUntil`; it never
 * throws and never delays the caller. A disabled hook touches nothing, the execution context
 * included; a missing context, or one whose `waitUntil` throws, skips the call and stays armed.
 */
export function createSecretsComparison() {
  let started = false;
  return {
    admitted(
      env: SecretsCompareEnv,
      ctx: SecretsExecutionContext | undefined,
      check: AdmittedCheck
    ): void {
      if (started) return;
      if (env.SECRETS_COMPARE_ENABLED !== 'true') return;
      if (ctx === undefined) return;
      const source = secretsSourceLabel(env);
      if (source === 'invalid') return;
      // No read starts until `waitUntil` has accepted the work: the gate below opens only after a
      // successful registration, and the comparison begins in a later microtask.
      const gate = Promise.withResolvers<boolean>();
      const work = gate.promise.then(async registered => {
        if (!registered) return;
        const result = await compareWithDeadline(env, source, check.selected);
        console.log(SECRETS_COMPARE_EVENT, {
          route: check.route,
          secret: COMPARED_NAME,
          source,
          result,
        });
      });
      try {
        ctx.waitUntil(work);
      } catch {
        gate.resolve(false);
        return;
      }
      started = true;
      gate.resolve(true);
    },
  };
}

/** The isolate's hook, called by the share token signer and verifier (session-share-token.ts). */
export const secretsComparison = createSecretsComparison();

async function compareWithDeadline(
  env: SecretsCompareEnv,
  source: SecretsSource,
  selected: string
): Promise<Comparison> {
  const deadline = Promise.withResolvers<Comparison>();
  const handle = setTimeout(() => deadline.resolve('unproven'), SECRETS_COMPARE_DEADLINE_MS);
  try {
    return await Promise.race([compareName(env, source, selected), deadline.promise]);
  } catch {
    // Never pass error text (including an upstream binding's message) through to the log.
    return 'unproven';
  } finally {
    clearTimeout(handle);
  }
}

/**
 * Exact bytes of the selected value and the other source's value; the serving source is never read
 * again. Without the STS binding nothing is read. An empty or unreadable value is `unproven`.
 */
async function compareName(
  env: SecretsCompareEnv,
  source: SecretsSource,
  selected: string
): Promise<Comparison> {
  const binding = env.STS;
  if (binding === undefined || !selected) return 'unproven';
  // No execution context for the bundle read: the comparison is already the one registered
  // `waitUntil`, so an unanswered bundle attempt must not add another keep-alive.
  const other =
    source === 'sts'
      ? await readLegacySecret(env, COMPARED_NAME)
      : await readBundleSecret(binding, COMPARED_NAME);
  if (!other) return 'unproven';
  return timingSafeEqual(selected, other) ? 'match' : 'mismatch';
}
