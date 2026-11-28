import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import {
  readBundleSecret,
  readSecretsStoreSecret,
  secretsSource,
  type AutoRoutingBenchmarkSecretName,
  type AutoRoutingBenchmarkSecretsEnv,
  type SecretsSource,
} from './secrets';

/**
 * The comparison runs only when `SECRETS_COMPARE_ENABLED` is exactly `'true'`, under either source;
 * the flag is checked before the execution context or any value is read. It compares the value the
 * serving source gave with the other source through the raw readers, so it never changes what a
 * request sends.
 */
export type SecretsCompareEnv = AutoRoutingBenchmarkSecretsEnv & {
  SECRETS_COMPARE_ENABLED?: string;
};

/**
 * Logged first, then its fixed fields: the route, the name, the serving source and `match`,
 * `mismatch` or `unproven`.
 */
export const SECRETS_COMPARE_EVENT = 'auto_routing_benchmark_secrets_compare';

/**
 * A comparison settles within this time, inside the 30 s an invocation's `waitUntil` may run after
 * it returns. The secrets client also gives up on a cold bundle within its own 25 s first-load
 * window; a comparison that has not settled reports `unproven`.
 */
export const SECRETS_COMPARE_DEADLINE_MS = 25_000;

const COMPARED_SECRET = 'OPENROUTER_API_KEY' satisfies AutoRoutingBenchmarkSecretName;

type Comparison = 'match' | 'mismatch' | 'unproven';

/**
 * Returns the isolate's hook. `accepted` compares `OPENROUTER_API_KEY` once per isolate, after
 * OpenRouter accepted a System One classification sent with `selected`, the exact key the serving
 * source gave, and its result was stored. A `match` proves the two sources hold the same value; the
 * acceptance is what makes that value the working one. It runs under the invocation's `waitUntil`,
 * never throws and never delays the caller. A disabled hook reads nothing, the execution context
 * included; a call it cannot start stays armed.
 */
export function createSecretsComparison() {
  let started = false;
  return {
    accepted(
      env: SecretsCompareEnv,
      ctx: SecretsExecutionContext | undefined,
      selected: string
    ): void {
      if (started || env.SECRETS_COMPARE_ENABLED !== 'true' || ctx === undefined) return;
      // `waitUntil` registers a placeholder first: the comparison, and with it every read, starts
      // only once the invocation has accepted it, so a refused registration reads nothing.
      const registered = Promise.withResolvers<void>();
      let source: SecretsSource;
      try {
        source = secretsSource(env);
        ctx.waitUntil(registered.promise);
      } catch {
        return;
      }
      started = true;
      registered.resolve(compare(env, source, selected));
    },
  };
}

/** The isolate's hook, called by the classifier benchmark job (run.ts). */
export const secretsComparison = createSecretsComparison();

async function compare(
  env: SecretsCompareEnv,
  source: SecretsSource,
  selected: string
): Promise<void> {
  const result = await withinDeadline(compareWithOther(env, source, selected), 'unproven');
  console.log(SECRETS_COMPARE_EVENT, {
    route: 'classifier',
    secret: COMPARED_SECRET,
    source,
    result,
  });
}

/**
 * Exact code units, never a trimmed or parsed form. A missing, empty or unreadable value on either
 * side is `unproven`; the error itself is dropped so no value reaches a log. This is not a
 * credential check: both values are this Worker's own copies and neither comes from a request, so
 * plain equality reveals nothing to a caller.
 */
async function compareWithOther(
  env: SecretsCompareEnv,
  source: SecretsSource,
  selected: string
): Promise<Comparison> {
  const other = await readOther(env, source);
  if (!selected || !other) return 'unproven';
  return selected === other ? 'match' : 'mismatch';
}

/** The source that is not serving. Without the STS binding the bundle side is not read. */
async function readOther(
  env: SecretsCompareEnv,
  source: SecretsSource
): Promise<string | undefined> {
  try {
    if (source === 'sts') return await readSecretsStoreSecret(env, COMPARED_SECRET);
    if (env.STS === undefined) return undefined;
    // No execution context: the comparison is already the one registered `waitUntil`, so an
    // unanswered bundle attempt must not add another keep-alive.
    return await readBundleSecret(env.STS, COMPARED_SECRET);
  } catch {
    return undefined;
  }
}

async function withinDeadline<T>(work: Promise<T>, fallback: T): Promise<T> {
  const deadline = Promise.withResolvers<T>();
  const handle = setTimeout(() => deadline.resolve(fallback), SECRETS_COMPARE_DEADLINE_MS);
  try {
    return await Promise.race([work, deadline.promise]);
  } finally {
    clearTimeout(handle);
  }
}
