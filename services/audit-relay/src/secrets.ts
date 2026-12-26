import {
  SecretUnavailableError,
  brokerProofFromEnv,
  workerSecretsFor,
  type BrokerProofEnv,
  type BundleBinding,
  type SecretsExecutionContext,
} from '@kilocode/secrets-client';
import { z } from 'zod';
import { resolveAuditEnvironment } from './env';

/**
 * Canonical names for every audit-relay secret. Runtime reads, fixtures, STS policy grants and
 * local overrides all derive from these constants so a rename can never drift between them.
 */
export const AUDIT_RELAY_SECRET_NAMES = {
  axiomToken: 'AUDIT_RELAY_AXIOM_TOKEN',
  localSlackWebhookPage: 'AUDIT_RELAY_SLACK_WEBHOOK_PAGE',
  productionSlackWebhookPage: 'O11Y_SLACK_WEBHOOK_PAGE',
} as const;

/** Secrets a local run provides through `AUDIT_RELAY_LOCAL_SECRETS`. */
export const LOCAL_AUDIT_RELAY_SECRET_KEYS = [
  AUDIT_RELAY_SECRET_NAMES.axiomToken,
  AUDIT_RELAY_SECRET_NAMES.localSlackWebhookPage,
] as const;

/** Secrets STS grants the deployed audit-relay worker in production. */
export const PRODUCTION_AUDIT_RELAY_SECRET_KEYS = [
  AUDIT_RELAY_SECRET_NAMES.axiomToken,
  AUDIT_RELAY_SECRET_NAMES.productionSlackWebhookPage,
] as const;

/**
 * A local run has no STS to call: `sts-local` would need a manager identity and Infisical access,
 * so `wrangler dev --env local` and the Workers-pool tests read the two names from
 * AUDIT_RELAY_LOCAL_SECRETS instead. The gate is the environment, never a deployed one.
 */
let localReader: { raw: string; reader: SecretReader } | undefined;

/** The part of the client the relay uses; `Secrets` from `@kilocode/secrets-client` fits it. */
export type SecretReader = {
  get(name: string, ctx?: SecretsExecutionContext): Promise<string>;
};

/** The STS service binding and the local-run override. */
export type SecretsEnv = BrokerProofEnv & {
  AUDIT_ENVIRONMENT: string;
  AUDIT_RELAY_LOCAL_SECRETS?: string;
  STS: BundleBinding;
};

export function secretsFor(env: SecretsEnv): SecretReader {
  const environment = resolveAuditEnvironment(env.AUDIT_ENVIRONMENT);
  if (environment === 'development' && env.AUDIT_RELAY_LOCAL_SECRETS) {
    return localSecrets(env.AUDIT_RELAY_LOCAL_SECRETS);
  }
  // The shared client holds the bundle and its ETag, so every later batch, Durable Object request
  // and scheduled run in the isolate revalidates with `If-None-Match` instead of refetching it.
  return workerSecretsFor(env.STS, {
    brokerProof: brokerProofFromEnv(env, 'audit-relay', environment),
  });
}

const LocalSecretsSchema = z.record(z.string(), z.string());

function localSecrets(raw: string): SecretReader {
  if (localReader?.raw === raw) return localReader.reader;
  const values = LocalSecretsSchema.parse(JSON.parse(raw) as unknown);
  const reader: SecretReader = {
    async get(name) {
      const found = values[name];
      if (found === undefined) {
        throw new SecretUnavailableError('missing', { secretName: name });
      }
      return found;
    },
  };
  localReader = { raw, reader };
  return reader;
}
