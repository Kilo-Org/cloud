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
 * One line per compared name: `route`, `secret`, `source` and `result` (`match`, `mismatch`,
 * `unproven`). No value, digest, token, request or user identifier is ever part of it.
 */
export const SECRETS_COMPARE_EVENT = 'code_review_infra_secrets_compare';

/**
 * A comparison settles within this time, inside the 30 s a request's `waitUntil` may run after its
 * response. The secrets client also gives up on a cold bundle within its own 25 s first-load
 * window; a name whose comparison has not settled reports `unproven`.
 */
export const SECRETS_COMPARE_DEADLINE_MS = 25_000;

/**
 * Every name this Worker reads. Its legacy bindings are per-script Worker secrets, not the Secrets
 * Store objects whose equality other Workers' comparators proved for the shared names, so each copy
 * needs its own byte equality.
 */
const COMPARED_NAMES = [
  'INTERNAL_API_SECRET',
  'CODE_REVIEW_CALLBACK_TOKEN_SECRET',
  'CODE_REVIEW_WORKER_AUTH_TOKEN',
] as const satisfies readonly CodeReviewInfraSecretName[];

type ComparedName = (typeof COMPARED_NAMES)[number];

type Comparison = 'match' | 'mismatch' | 'unproven';

type Lifetime = () => SecretsExecutionContext | undefined;

/**
 * Returns the isolate's hook. The review guard (`src/backend-auth.ts`) calls it only after it
 * admitted a request with the legacy shared secret to a registered review route, once per
 * isolate: the comparison runs under that request's `waitUntil`, never throws, never delays the
 * caller and logs one line of fixed fields per compared name. A disabled hook reads nothing, the
 * execution context included; a context that is missing or cannot be read, an unrecognised
 * `SECRETS_SOURCE`, or a `waitUntil` that refuses the registration skips the call before any read
 * starts and leaves the hook armed.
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
        for (const line of await compareAll(env, source)) console.log(SECRETS_COMPARE_EVENT, line);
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

async function compareAll(env: SecretsCompareEnv, source: SecretsSource) {
  const deadline = Promise.withResolvers<Comparison>();
  const handle = setTimeout(() => deadline.resolve('unproven'), SECRETS_COMPARE_DEADLINE_MS);
  try {
    return await Promise.all(
      COMPARED_NAMES.map(async secret => {
        const result = await Promise.race([compareName(env, secret), deadline.promise]);
        return { route: 'review', secret, source, result };
      })
    );
  } finally {
    clearTimeout(handle);
  }
}

/**
 * Exact string equality between the two stored copies; no presented credential is read, and
 * nothing a caller receives depends on the result. An empty or unreadable value on either side is
 * `unproven` and never passes error text on; without the STS binding nothing is read.
 */
async function compareName(env: SecretsCompareEnv, name: ComparedName): Promise<Comparison> {
  try {
    const binding = env.STS;
    if (binding === undefined) return 'unproven';
    const [stored, bundled] = await Promise.all([
      readSecretsStoreSecret(env, name),
      // No execution context for the bundle read: the comparison is already the one registered
      // `waitUntil`, so an unanswered bundle attempt must not add another keep-alive. The names
      // share the isolate client's one bundle fetch.
      readBundleSecret(binding, name),
    ]);
    if (!stored || !bundled) return 'unproven';
    return timingSafeEqual(stored, bundled) ? 'match' : 'mismatch';
  } catch {
    return 'unproven';
  }
}
