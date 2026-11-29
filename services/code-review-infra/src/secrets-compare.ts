import { timingSafeEqual } from '@kilocode/encryption';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import {
  readBundleSecret,
  readSecretsStoreSecret,
  secretsSource,
  type CodeReviewInfraSecretName,
  type CodeReviewInfraSecretsEnv,
  type SecretsSource,
} from './secrets';

/**
 * The comparison runs only when `SECRETS_COMPARE_ENABLED` is exactly `'true'`, and that is checked
 * before the request's execution context or any value is read. It compares the serving source's
 * copy with the other source's copy through the raw readers, so it never changes the source, the
 * answer or a refusal, and never delays the request it follows.
 */
export type SecretsCompareEnv = CodeReviewInfraSecretsEnv & {
  SECRETS_COMPARE_ENABLED?: string;
};

/**
 * One line per comparison: `route`, `secret`, `source` and `result` (`match`, `mismatch`,
 * `unproven`). No value, digest, token, request or user identifier is ever part of it.
 */
export const SECRETS_COMPARE_EVENT = 'code_review_infra_secrets_compare';

/**
 * A comparison settles within this time, inside the 30 s a request's `waitUntil` may run after its
 * response. The secrets client also gives up on a cold bundle within its own 25 s first-load
 * window; a comparison that has not settled reports `unproven`.
 */
export const SECRETS_COMPARE_DEADLINE_MS = 25_000;

// The shared INTERNAL_API_SECRET and CALLBACK_TOKEN_SECRET are covered by the M321 same-object
// proof; only this Worker's own name was copied and still needs exact byte equality.
const COMPARED_NAME = 'BACKEND_AUTH_TOKEN' satisfies CodeReviewInfraSecretName;

type Comparison = 'match' | 'mismatch' | 'unproven';

type Lifetime = () => SecretsExecutionContext | undefined;

/**
 * Returns the isolate's hook. The review guard (`src/backend-auth.ts`) calls it only after it
 * admitted a request with the legacy shared secret to a registered review route, once per
 * isolate: the comparison runs under that request's `waitUntil`, never throws, never delays the
 * caller and logs one line of fixed fields. A disabled hook reads nothing, the execution context
 * included; a context that is missing or cannot be read, an unrecognised `SECRETS_SOURCE`, or a
 * `waitUntil` that refuses the registration skips the call before any read starts and leaves the
 * hook armed.
 */
export function createSecretsComparison() {
  let started = false;
  return {
    admitted(env: SecretsCompareEnv, lifetime: Lifetime): void {
      if (started) return;
      if (env.SECRETS_COMPARE_ENABLED !== 'true') return;
      let ctx: SecretsExecutionContext | undefined;
      let source: SecretsSource;
      try {
        ctx = lifetime();
        source = secretsSource(env);
      } catch {
        return;
      }
      if (ctx === undefined) return;
      // No read starts until `waitUntil` has accepted the work: the gate below opens only after a
      // successful registration, and the comparison begins in a later microtask.
      const gate = Promise.withResolvers<boolean>();
      const work = gate.promise.then(async registered => {
        if (!registered) return;
        const result = await compareWithDeadline(env);
        console.log(SECRETS_COMPARE_EVENT, {
          route: 'review',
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

/** The isolate's hook, called by the review guard (src/backend-auth.ts). */
export const secretsComparison = createSecretsComparison();

async function compareWithDeadline(env: SecretsCompareEnv): Promise<Comparison> {
  const deadline = Promise.withResolvers<Comparison>();
  const handle = setTimeout(() => deadline.resolve('unproven'), SECRETS_COMPARE_DEADLINE_MS);
  try {
    return await Promise.race([compareName(env), deadline.promise]);
  } catch {
    // Never pass error text (including a binding's message) through to the log.
    return 'unproven';
  } finally {
    clearTimeout(handle);
  }
}

/**
 * Exact string equality between the two stored copies; no presented credential is read, and
 * nothing a caller receives depends on the result. An empty or unreadable value on either side is
 * `unproven`, and without the STS binding nothing is read.
 */
async function compareName(env: SecretsCompareEnv): Promise<Comparison> {
  try {
    const binding = env.STS;
    if (binding === undefined) return 'unproven';
    const [stored, bundled] = await Promise.all([
      readSecretsStoreSecret(env, COMPARED_NAME),
      // No execution context for the bundle read: the comparison is already the one registered
      // `waitUntil`, so an unanswered bundle attempt must not add another keep-alive.
      readBundleSecret(binding, COMPARED_NAME),
    ]);
    if (!stored || !bundled) return 'unproven';
    return timingSafeEqual(stored, bundled) ? 'match' : 'mismatch';
  } catch {
    return 'unproven';
  }
}
