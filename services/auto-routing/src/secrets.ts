import { createWorkerBrokerProof, createWorkerSecretReader } from '@kilocode/secrets-client';
import { honoExecutionCtx, type StsBinding } from '@kilocode/worker-utils/sts-sender';

export type StsBrokerEnv = { STS_BROKER_CALLER_HMAC_KEY?: string; STS_ENVIRONMENT?: string };

export const stsBrokerProof = createWorkerBrokerProof<StsBrokerEnv>(
  'auto-routing',
  env => env.STS_ENVIRONMENT
);

/**
 * Every secret this Worker reads, by its STS bundle name (design 4.7: canonical names, no
 * environment suffix). Four resolve from `/shared` and `AUTO_ROUTING_VERCEL_AI_GATEWAY_API_KEY` from
 * `/workloads/auto-routing`; services/sts/policy/auto-routing.yaml grants them.
 * `INTERNAL_API_SECRET` serves only the non-production shared-key arms: production pins every sender
 * to STS and no longer grants the shared key.
 */
export const BINDINGS = {
  INTERNAL_API_SECRET: 'INTERNAL_API_SECRET_PROD',
  OPENROUTER_API_KEY: 'OPENROUTER_API_KEY',
  O11Y_CF_AE_API_TOKEN: 'O11Y_CF_AE_API_TOKEN',
  NEXTAUTH_SECRET: 'NEXTAUTH_SECRET',
  AUTO_ROUTING_DECISION_SECRET: 'AUTO_ROUTING_DECISION_SECRET',
  AUTO_ROUTING_VERCEL_AI_GATEWAY_API_KEY: 'AUTO_ROUTING_VERCEL_AI_GATEWAY_API_KEY',
} as const;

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
