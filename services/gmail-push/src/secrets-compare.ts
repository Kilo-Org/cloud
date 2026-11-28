import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import {
  readBundleSecret,
  readSecretsStoreSecret,
  secretsSource,
  type GmailPushSecretName,
  type GmailPushSecretsEnv,
  type SecretsSource,
} from './secrets';

/**
 * The comparison runs only when `SECRETS_COMPARE_ENABLED` is exactly `'true'`, under either source,
 * and that is checked before the invocation's execution context or any value is read. It compares
 * the value the serving source gave with the other source's copy and never serves, refuses or
 * delays a request or queue message.
 */
export type SecretsCompareEnv = GmailPushSecretsEnv & { SECRETS_COMPARE_ENABLED?: string };

/**
 * Where the accepted key was seen, as a fixed log label: the push route after its OIDC check
 * passed on a successful OIDC email lookup, or the queue consumer after a successful status lookup.
 */
export type CompareRoute = 'push' | 'queue';

/** The accepting call's route and the key it sent, as the serving source gave it. */
export type AcceptedKey = { route: CompareRoute; selected: string };

/** The one event: `route`, `secret`, `source` and `result` (`match`, `mismatch`, `unproven`). */
export const SECRETS_COMPARE_EVENT = 'gmail_push_secrets_compare';

/**
 * A comparison settles within this time, inside the 30 s an invocation's `waitUntil` may run after
 * it returns. The secrets client also gives up on a cold bundle within its own 25 s first-load
 * window; a comparison that has not settled reports `unproven`.
 */
export const SECRETS_COMPARE_DEADLINE_MS = 25_000;

const SECRET = 'INTERNAL_API_SECRET' satisfies GmailPushSecretName;

type Comparison = 'match' | 'mismatch' | 'unproven';

type Lifetime = () => SecretsExecutionContext | undefined;

/**
 * Returns the isolate's hook. Its caller calls it only after KiloClaw accepted the key (and, on the
 * push route, after the push's own OIDC check passed); it starts at most one comparison per
 * isolate. A refused key or a failed check never reaches it. The comparison runs under the
 * invocation's `waitUntil`, never throws, never delays the caller and logs one line of fixed
 * fields. A disabled hook reads nothing, the execution context included; a context that is missing
 * or cannot be read, or whose `waitUntil` refuses the registration, skips the call before any read
 * starts and leaves the hook armed.
 */
export function createSecretsComparison() {
  let started = false;
  return {
    accepted(env: SecretsCompareEnv, lifetime: Lifetime, accepted: AcceptedKey): void {
      if (started || env.SECRETS_COMPARE_ENABLED !== 'true') return;
      let ctx: SecretsExecutionContext | undefined;
      let source: SecretsSource;
      try {
        ctx = lifetime();
        source = secretsSource(env);
      } catch {
        return;
      }
      if (ctx === undefined) return;
      // Registered first: the comparison and its reads start only once the invocation keeps it.
      const registered = Promise.withResolvers<void>();
      try {
        ctx.waitUntil(registered.promise);
      } catch {
        return;
      }
      started = true;
      registered.resolve(
        compare(env, ctx, source, accepted).then(line => {
          console.log(SECRETS_COMPARE_EVENT, line);
        })
      );
    },
  };
}

/** The isolate's hook, called by the push route (routes/push.ts) and the queue consumer. */
export const secretsComparison = createSecretsComparison();

async function compare(
  env: SecretsCompareEnv,
  ctx: SecretsExecutionContext,
  source: SecretsSource,
  accepted: AcceptedKey
) {
  const otherSource = source === 'sts' ? 'secrets-store' : 'sts';
  const result = await withinDeadline(
    compareWith(accepted.selected, readFrom(env, ctx, otherSource)),
    'unproven'
  );
  return { route: accepted.route, secret: SECRET, source, result };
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

/**
 * Exact string equality, never a trimmed form; an empty or unreadable value on either side is
 * `unproven`. Both sides are stored copies, never a presented credential, and nothing a caller
 * receives depends on the result, so plain equality exposes no timing signal.
 */
async function compareWith(
  selected: string,
  other: Promise<string | undefined>
): Promise<Comparison> {
  const otherValue = await other;
  if (!selected || !otherValue) return 'unproven';
  return selected === otherValue ? 'match' : 'mismatch';
}

/** The other source's copy, or `undefined`; the error is dropped so no value reaches a log. */
async function readFrom(
  env: SecretsCompareEnv,
  ctx: SecretsExecutionContext,
  source: SecretsSource
): Promise<string | undefined> {
  try {
    if (source === 'secrets-store') return await readSecretsStoreSecret(env, SECRET);
    return env.STS === undefined ? undefined : await readBundleSecret(env.STS, SECRET, ctx);
  } catch {
    return undefined;
  }
}
