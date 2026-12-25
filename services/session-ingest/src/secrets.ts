import { WORKER_SECRET_CONTRACTS } from '@kilocode/sts-contracts';
import {
  createStsSourceReadMarker,
  createWorkerBrokerProof,
  createWorkerSecretReader,
  type BundleBinding,
} from '@kilocode/secrets-client';

export type StsBrokerEnv = { STS_BROKER_CALLER_HMAC_KEY?: string; STS_ENVIRONMENT?: string };

export const stsBrokerProof = createWorkerBrokerProof<StsBrokerEnv>(
  'session-ingest',
  env => env.STS_ENVIRONMENT
);

/**
 * Every secret this Worker reads, by its STS bundle name (design 4.7: canonical names, no
 * environment suffix). `NEXTAUTH_SECRET` resolves from `/shared`; `SESSION_SHARE_JWT_SECRET`
 * resolves from `/workloads/session-ingest`. services/sts/policy/session-ingest.yaml grants
 * those two: production admits only the `CLOUD_AGENT_NEXT` Worker binding (#13983), so
 * `INTERNAL_API_SECRET` serves local development only. Every read goes over STS.
 */
export const BINDINGS = WORKER_SECRET_CONTRACTS['session-ingest'].readerBindings;

export type SessionIngestSecretName = keyof typeof BINDINGS;

export type SessionIngestSecretsEnv = StsBrokerEnv & {
  STS?: BundleBinding;
};

/** Logged on the first successful non-empty STS read in an isolate. */
export const STS_SOURCE_READ_EVENT = 'session_ingest_secret_source_read';

const stsReadMarker = createStsSourceReadMarker(() =>
  console.log(STS_SOURCE_READ_EVENT, { source: 'sts' })
);

/** Test-only: re-arm the once-per-isolate marker. */
export function resetStsReadMarkerForTest(): void {
  stsReadMarker.resetForTest();
}

/**
 * Runtime reads use the STS bundle. A deployment with no binding refuses secret reads.
 * The invoking request or Durable Object keeps any revalidation it starts alive via `ctx`.
 */
export const readSessionIngestSecret = createWorkerSecretReader<
  SessionIngestSecretsEnv,
  SessionIngestSecretName
>({
  source: () => 'sts',
  unsupportedSourceMessage: 'STS is the only secrets source',
  bindingName: name => name,
  brokerProof: stsBrokerProof,
  onStsValue: value => stsReadMarker.record(value),
});
