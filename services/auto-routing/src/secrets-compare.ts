import type { BundleBinding, SecretsExecutionContext } from '@kilocode/secrets-client';
import {
  readBundleSecret,
  readSecretsStoreSecret,
  secretsSource,
  type AutoRoutingSecretName,
  type AutoRoutingSecretsEnv,
  type SecretsSource,
} from './secrets';

/**
 * The comparison runs only when `SECRETS_COMPARE_ENABLED` is exactly `'true'`, under either source,
 * and that is checked before the request's execution context or any value is read. It compares
 * the serving source's copy with the other source's copy through the raw readers, so it never
 * serves, refuses or delays a request.
 */
export type SecretsCompareEnv = AutoRoutingSecretsEnv & { SECRETS_COMPARE_ENABLED?: string };

/**
 * One line per compared name: `route`, `secret`, `source` and `result` (`match`, `mismatch`,
 * `unproven`).
 */
export const SECRETS_COMPARE_EVENT = 'auto_routing_secrets_compare';

/**
 * A comparison settles within this time, inside the 30 s a request's `waitUntil` may run after its
 * response. The secrets client also gives up on a cold bundle within its own 25 s first-load
 * window; a name whose comparison has not settled reports `unproven`.
 */
export const SECRETS_COMPARE_DEADLINE_MS = 25_000;

/**
 * The shared `INTERNAL_API_SECRET` and `NEXTAUTH_SECRET` pairs are covered elsewhere.
 * Notifications binds the same Secrets Store entries (`INTERNAL_API_SECRET_PROD` and
 * `NEXTAUTH_SECRET_PROD`, same store); Event Service also binds the latter. Their comparators
 * use the same canonical bundle names granted from `/shared`.
 */
const COMPARED_NAMES = [
  'OPENROUTER_API_KEY',
  'O11Y_CF_AE_API_TOKEN',
  'AUTO_ROUTING_DECISION_SECRET',
] as const satisfies readonly AutoRoutingSecretName[];

type ComparedName = (typeof COMPARED_NAMES)[number];

type Comparison = 'match' | 'mismatch' | 'unproven';

type Lifetime = () => SecretsExecutionContext | undefined;

/**
 * Returns the isolate's hook. The internal-route guard (auth.ts) calls it only after it admitted a
 * request to `/admin/*` or `POST /decide` and the route answered; it starts at most one comparison
 * per isolate. The comparison runs under the request's `waitUntil`, never throws, never delays the
 * caller and logs one line of fixed fields per compared name. A disabled hook reads nothing, the
 * execution context included; a context that is missing or cannot be read, an unrecognised
 * `SECRETS_SOURCE`, or a `waitUntil` that refuses the registration skips the call before any read
 * starts and leaves the hook armed.
 */
export function createSecretsComparison() {
  let started = false;
  return {
    admitted(env: SecretsCompareEnv, lifetime: Lifetime): void {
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
      // Registered first: the comparison and its reads start only once the request keeps it.
      const registered = Promise.withResolvers<void>();
      try {
        ctx.waitUntil(registered.promise);
      } catch {
        return;
      }
      started = true;
      registered.resolve(
        compareAll(env, source).then(lines => {
          for (const line of lines) console.log(SECRETS_COMPARE_EVENT, line);
        })
      );
    },
  };
}

/** The isolate's hook, called by the internal-route guard (auth.ts). */
export const secretsComparison = createSecretsComparison();

async function compareAll(env: SecretsCompareEnv, source: SecretsSource) {
  const deadline = Promise.withResolvers<Comparison>();
  const handle = setTimeout(() => deadline.resolve('unproven'), SECRETS_COMPARE_DEADLINE_MS);
  try {
    return await Promise.all(
      COMPARED_NAMES.map(async secret => {
        const result = await Promise.race([compareName(env, secret), deadline.promise]);
        return { route: 'auth', secret, source, result };
      })
    );
  } finally {
    clearTimeout(handle);
  }
}

/**
 * Exact string equality, never a trimmed form; an empty or unreadable value on either side is
 * `unproven`. Both sides are stored copies, never a presented credential, and nothing a caller
 * receives depends on the result, so plain equality exposes no timing signal.
 */
async function compareName(env: SecretsCompareEnv, name: ComparedName): Promise<Comparison> {
  try {
    // The one `STS` binding serves the bundle whichever of its two declared shapes types it.
    const binding = env.STS as BundleBinding | undefined;
    if (binding === undefined) return 'unproven';
    const [stored, bundled] = await Promise.all([
      readSecretsStoreSecret(env, name),
      // The comparison is already registered; don't add another keep-alive for late attempts.
      readBundleSecret(binding, name),
    ]);
    if (!stored || !bundled) return 'unproven';
    return stored === bundled ? 'match' : 'mismatch';
  } catch {
    return 'unproven';
  }
}
