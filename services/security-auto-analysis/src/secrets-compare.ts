import type { BundleBinding, SecretsExecutionContext } from '@kilocode/secrets-client';
import {
  readBundleSecret,
  secretsSource,
  type SecurityAutoAnalysisSecretName,
  type SecurityAutoAnalysisSecretsEnv,
} from './secrets';

type SecretsCompareEnv = SecurityAutoAnalysisSecretsEnv & {
  ENVIRONMENT?: string;
  SECRETS_COMPARE_ENABLED?: string;
};

type SelectedSecrets = Record<SecurityAutoAnalysisSecretName, string>;
type Comparison = 'match' | 'mismatch' | 'unproven';

export const SECRETS_COMPARE_EVENT = 'security_auto_analysis_secrets_compare';
export const SECRETS_COMPARE_DEADLINE_MS = 25_000;

/** Samples only after a scheduled launch, with legacy still serving. */
export function createSecretsComparison() {
  let started = false;
  return {
    accepted(
      env: SecretsCompareEnv,
      ctx: SecretsExecutionContext | undefined,
      selected: SelectedSecrets
    ): void {
      if (
        started ||
        env.ENVIRONMENT !== 'production' ||
        env.SECRETS_COMPARE_ENABLED !== 'true' ||
        ctx === undefined
      ) {
        return;
      }
      // Register first: a rejected waitUntil must not read from STS or spend the sample.
      const registered = Promise.withResolvers<void>();
      try {
        if (secretsSource(env) !== 'secrets-store') return;
        ctx.waitUntil(registered.promise);
      } catch {
        return;
      }
      started = true;
      registered.resolve(compare(env.STS, selected));
    },
  };
}

export const secretsComparison = createSecretsComparison();

async function compare(
  binding: BundleBinding | undefined,
  selected: SelectedSecrets
): Promise<void> {
  const deadline = Promise.withResolvers<Comparison>();
  const timer = setTimeout(() => deadline.resolve('unproven'), SECRETS_COMPARE_DEADLINE_MS);
  try {
    const [internal, callback, nextAuth] = await Promise.all([
      Promise.race([compareOne(binding, selected, 'INTERNAL_API_SECRET'), deadline.promise]),
      Promise.race([compareOne(binding, selected, 'CALLBACK_TOKEN_SECRET'), deadline.promise]),
      Promise.race([compareOne(binding, selected, 'NEXTAUTH_SECRET'), deadline.promise]),
    ]);
    console.log(SECRETS_COMPARE_EVENT, {
      route: 'scheduled_analysis_launch',
      source: 'secrets-store',
      INTERNAL_API_SECRET: internal,
      CALLBACK_TOKEN_SECRET: callback,
      NEXTAUTH_SECRET: nextAuth,
    });
  } finally {
    clearTimeout(timer);
  }
}

async function compareOne(
  binding: BundleBinding | undefined,
  selected: SelectedSecrets,
  name: SecurityAutoAnalysisSecretName
): Promise<Comparison> {
  if (binding === undefined || !selected[name]) return 'unproven';
  try {
    // No execution context: the comparison is already the one registered `waitUntil`, so an
    // unanswered bundle attempt must not add another keep-alive.
    const bundled = await readBundleSecret(binding, name);
    if (!bundled) return 'unproven';
    return selected[name] === bundled ? 'match' : 'mismatch';
  } catch {
    return 'unproven';
  }
}
