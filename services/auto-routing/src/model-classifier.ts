import { type StsBrokerEnv } from './secrets';
import {
  classifyInRegion,
  classifyWithSystemOne,
} from '@kilocode/auto-routing-contracts/classifier';
import type {
  ClassifierRequestProvider,
  ClassifierRunResult,
  RegionalClassifierTarget,
} from '@kilocode/auto-routing-contracts/classifier';
import type {
  ClassifierProvider,
  NormalizedClassifierInput,
} from '@kilocode/auto-routing-contracts';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import { createSystemOneClient } from './openrouter';
import { readRegionalClassifierKey } from './regional-classifier-key';

export { ClassifierRunError } from '@kilocode/auto-routing-contracts/classifier';
export type { ClassifierRunResult } from '@kilocode/auto-routing-contracts/classifier';

export type ClassifierEnv = Pick<Env, 'STS'> & StsBrokerEnv;

export async function classifyNormalizedInput(
  env: ClassifierEnv,
  input: NormalizedClassifierInput,
  classifierModel: string,
  ctx: SecretsExecutionContext,
  provider?: ClassifierRequestProvider,
  maxTotalMs?: number
): Promise<ClassifierRunResult> {
  const client = await createSystemOneClient(env, ctx);
  return classifyWithSystemOne(client, input, classifierModel, provider, { maxTotalMs });
}

/**
 * Classifies inside the region on Kilo's Vercel AI Gateway, or returns null without sending the
 * prompt while the Vercel key is not configured. There is no other transport to fall back to.
 */
export async function classifyNormalizedInputInRegion(
  env: ClassifierEnv,
  input: NormalizedClassifierInput,
  target: RegionalClassifierTarget,
  ctx: SecretsExecutionContext,
  policy?: ClassifierProvider,
  maxTotalMs?: number
): Promise<ClassifierRunResult | null> {
  const startedAt = performance.now();
  const apiKey = await readRegionalClassifierKey(env, ctx, maxTotalMs);
  if (!apiKey) return null;
  return classifyInRegion(apiKey, input, target, policy, {
    maxTotalMs:
      maxTotalMs === undefined
        ? undefined
        : Math.max(1, maxTotalMs - (performance.now() - startedAt)),
  });
}
