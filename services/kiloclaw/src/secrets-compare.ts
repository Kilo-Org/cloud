import { timingSafeEqual } from '@kilocode/encryption';
import {
  createWorkerSecrets,
  type BundleBinding,
  type Secrets,
  type SecretsExecutionContext,
} from '@kilocode/secrets-client';

const KILOCLAW_SECRET_NAMES = [
  'FLY_API_TOKEN',
  'NF_API_TOKEN',
  'NF_EDGE_HEADER_VALUE',
  'NEXTAUTH_SECRET',
  'INTERNAL_API_SECRET',
  'GATEWAY_TOKEN_SECRET',
  'AGENT_ENV_VARS_PRIVATE_KEY',
  'GOOGLE_WORKSPACE_OAUTH_CLIENT_SECRET',
  'GOOGLE_WORKSPACE_REFRESH_TOKEN_ENCRYPTION_KEY',
] as const;

type KiloClawSecretName = (typeof KILOCLAW_SECRET_NAMES)[number];
type KiloClawSecretsEnv = Partial<Record<KiloClawSecretName, string>> & {
  WORKER_ENV?: string;
  STS?: BundleBinding;
  SECRETS_COMPARE_ENABLED?: string;
};

const DEADLINE_MS = 25_000;
const EVENT = 'kiloclaw_secrets_compare';
type Result = 'match' | 'mismatch' | 'unproven';

const compared = new WeakSet<BundleBinding>();

/** Called only by the existing scheduled handler, never an HTTP, queue or DO entrypoint. */
export function compareScheduledSecrets(
  env: KiloClawSecretsEnv,
  ctx: SecretsExecutionContext
): void {
  if (env.SECRETS_COMPARE_ENABLED !== 'true' || env.WORKER_ENV !== 'production') return;
  const binding = env.STS;
  if (!binding || compared.has(binding)) return;

  // No broker read or timer starts unless the cron context accepted the lifetime.
  const gate = Promise.withResolvers<boolean>();
  const work = gate.promise.then(async accepted => {
    if (accepted) await compareAll(env, binding);
  });
  try {
    ctx.waitUntil(work);
  } catch {
    gate.resolve(false);
    return;
  }
  compared.add(binding);
  gate.resolve(true);
}

async function compareAll(env: KiloClawSecretsEnv, binding: BundleBinding): Promise<void> {
  const client = createWorkerSecrets(binding);
  const deadline = Promise.withResolvers<Result>();
  const timer = setTimeout(() => deadline.resolve('unproven'), DEADLINE_MS);
  // Snapshot and name reads share this private client; only a fresh bundle can prove parity.
  const fresh = client.snapshot().then(
    snapshot => !snapshot.stale,
    () => false
  );
  try {
    await Promise.all(
      KILOCLAW_SECRET_NAMES.map(async secret => {
        const comparison = fresh.then(usable =>
          usable ? compareName(env, client, secret) : 'unproven'
        );
        const result = await Promise.race([comparison, deadline.promise]);
        console.log(EVENT, { secret, result });
      })
    );
  } finally {
    clearTimeout(timer);
  }
}

async function compareName(
  env: KiloClawSecretsEnv,
  client: Secrets,
  name: KiloClawSecretName
): Promise<Result> {
  try {
    const legacy = env[name];
    if (typeof legacy !== 'string' || legacy.length === 0) return 'unproven';
    // The cron's registered work owns the lifetime. Do not start another keep-alive.
    const candidate = await client.get(name);
    if (!candidate) return 'unproven';
    return timingSafeEqual(legacy, candidate) ? 'match' : 'mismatch';
  } catch {
    return 'unproven';
  }
}
