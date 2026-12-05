import {
  createWorkerSecrets,
  type BundleBinding,
  type Secrets,
  type SecretsExecutionContext,
} from '@kilocode/secrets-client';

/**
 * Every secret this Worker reads, by its STS bundle name (design 4.7: canonical names, no
 * environment suffix) mapped to the binding it reads today. `NEXTAUTH_SECRET` resolves from
 * `/shared`; `SESSION_SHARE_JWT_SECRET` resolves from `/workloads/session-ingest`.
 * services/sts/policy/session-ingest.yaml grants those two: production admits only the
 * `CLOUD_AGENT_NEXT` Worker binding (#13983), so `INTERNAL_API_SECRET` serves the local
 * `SESSION_INGEST_CALLER_ACCEPT=legacy-only` profile only. A rollback that re-admits the shared
 * key must restore the grant first: every read goes over STS, and the retained Secrets Store
 * binding is no runtime fallback.
 */
export const BINDINGS = {
  NEXTAUTH_SECRET: 'NEXTAUTH_SECRET_PROD',
  INTERNAL_API_SECRET: 'INTERNAL_API_SECRET_PROD',
  SESSION_SHARE_JWT_SECRET: 'SESSION_SHARE_JWT_SECRET_PROD',
} as const;

export type SessionIngestSecretName = keyof typeof BINDINGS;

export type SessionIngestSecretsEnv = {
  STS?: BundleBinding;
};

/** One client per binding keeps one bundle per isolate across requests. */
const stsClients = new WeakMap<BundleBinding, Secrets>();

/** Logged on the first successful non-empty STS read in an isolate. */
export const STS_SOURCE_READ_EVENT = 'session_ingest_secret_source_read';

let stsReadLogged = false;

function logStsReadOnce(value: string): void {
  if (stsReadLogged || value === '') return;
  stsReadLogged = true;
  console.log(STS_SOURCE_READ_EVENT, { source: 'sts' });
}

/** Test-only: re-arm the once-per-isolate marker. */
export function resetStsReadMarkerForTest(): void {
  stsReadLogged = false;
}

/**
 * Runtime reads use the STS bundle. Closed staging has no binding and refuses secret reads.
 * The invoking request or Durable Object keeps any revalidation it starts alive via `ctx`.
 */
export async function readSessionIngestSecret(
  env: SessionIngestSecretsEnv,
  name: SessionIngestSecretName,
  ctx?: SecretsExecutionContext
): Promise<string> {
  const binding = env.STS;
  if (binding === undefined) throw new Error('the STS service binding is missing');
  let client = stsClients.get(binding);
  if (client === undefined) {
    client = createWorkerSecrets(binding);
    stsClients.set(binding, client);
  }
  const value = await client.get(name, ctx);
  logStsReadOnce(value);
  return value;
}
