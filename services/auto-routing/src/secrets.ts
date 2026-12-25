import {
  createWorkerBrokerProof,
  createWorkerSecretReader,
  workerSecretBindings,
} from '@kilocode/secrets-client';
import { honoExecutionCtx, type StsBinding } from '@kilocode/worker-utils/sts-sender';

export type StsBrokerEnv = { STS_BROKER_CALLER_HMAC_KEY?: string; STS_ENVIRONMENT?: string };

export const stsBrokerProof = createWorkerBrokerProof<StsBrokerEnv>(
  'auto-routing',
  env => env.STS_ENVIRONMENT
);

/**
 * Every secret this Worker reads, by its STS bundle name (design 4.7: canonical names, no
 * environment suffix). All but `INTERNAL_API_SECRET` resolve from `/shared`;
 * services/sts/policy/auto-routing.yaml grants them.
 * `INTERNAL_API_SECRET` serves only the non-production shared-key arms: production pins every sender
 * to STS and no longer grants the shared key.
 */
export const BINDINGS = workerSecretBindings('auto-routing', {
  localOnly: { INTERNAL_API_SECRET: 'INTERNAL_API_SECRET_PROD' },
});

export type AutoRoutingSecretName = keyof typeof BINDINGS;

export type AutoRoutingSecretsEnv = StsBrokerEnv & {
  /** The one `STS` binding: `service: "sts"`, entrypoint `SecretsBroker`. */
  STS?: StsBinding;
};

/**
 * The request's Hono execution context, or undefined outside one (the way unit tests call the
 * routes). A missing context only costs the `waitUntil` keep-alive for a bundle revalidation; it
 * never changes which secret a read returns.
 */
export { honoExecutionCtx as requestContext };

/**
 * Reads one secret from the bundle and returns it as stored, empty included, so every caller keeps
 * its own empty-value handling. `ctx` belongs to the invocation doing the read (the Worker request
 * or the usage-writer Durable Object): a bundle revalidation it starts runs under that invocation's
 * `waitUntil`.
 */
export const readAutoRoutingSecret = createWorkerSecretReader<
  AutoRoutingSecretsEnv,
  AutoRoutingSecretName
>({
  source: () => 'sts',
  unsupportedSourceMessage: 'the STS service binding is missing',
  bindingName: name => name,
  brokerProof: stsBrokerProof,
  missingStsBindingMessage: 'the STS service binding is missing',
});
