import { type StsBrokerEnv } from './secrets';
import { classifyWithSystemOne } from '@kilocode/auto-routing-contracts/classifier';
import type {
  ClassifierRequestProvider,
  ClassifierRunResult,
} from '@kilocode/auto-routing-contracts/classifier';
import type { NormalizedClassifierInput } from '@kilocode/auto-routing-contracts';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import { createSystemOneClient } from './openrouter';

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
