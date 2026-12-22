import {
  brokerProofFromEnv,
  workerSecretsFor,
  type BundleBinding,
  type SecretsExecutionContext,
} from '@kilocode/secrets-client';
import { requireWorkerEnvironment } from '@kilocode/sts-contracts';
import type { BillingWorkerEnv } from './types.js';

type BillingBrokerEnv = Pick<BillingWorkerEnv, 'STS_BROKER_CALLER_HMAC_KEY' | 'WORKER_ENV'>;
type KiloclawBillingSecretsEnv = BillingBrokerEnv & { STS?: BundleBinding };

export function kiloclawBillingBrokerProof(env: BillingBrokerEnv) {
  return brokerProofFromEnv(env, 'kiloclaw-billing', requireWorkerEnvironment(env.WORKER_ENV));
}

/**
 * Reads one secret from STS and returns it as stored, empty included, so every
 * caller keeps its own empty-value handling. `ctx` belongs to the invocation doing the read (the
 * queue batch or the scheduled run): a bundle revalidation it starts runs under that invocation's
 * `waitUntil`.
 */
export async function readKiloclawBillingSecret(
  env: KiloclawBillingSecretsEnv,
  name: 'INTERNAL_API_SECRET',
  ctx?: SecretsExecutionContext
): Promise<string> {
  if (env.STS === undefined) {
    throw new Error('STS service binding is missing');
  }
  return workerSecretsFor(env.STS, { brokerProof: kiloclawBillingBrokerProof(env) }).get(name, ctx);
}
