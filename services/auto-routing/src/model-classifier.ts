import { type StsBrokerEnv } from './secrets';
import { classifyWithSystemOne } from '@kilocode/auto-routing-contracts/classifier';
import type { ClassifierRunResult } from '@kilocode/auto-routing-contracts/classifier';
import type {
  AutoRoutingPreviewRequest,
  NormalizedClassifierInput,
} from '@kilocode/auto-routing-contracts';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import { createSystemOneClient } from './openrouter';

export { ClassifierRunError } from '@kilocode/auto-routing-contracts/classifier';
export type { ClassifierRunResult } from '@kilocode/auto-routing-contracts/classifier';

type ClassifierEnv = Pick<Env, 'STS'> & StsBrokerEnv;

export async function classifyNormalizedInput(
  env: ClassifierEnv,
  input: NormalizedClassifierInput,
  classifierModel: string,
  ctx: SecretsExecutionContext,
  provider?: AutoRoutingPreviewRequest['classifierProvider'],
  maxTotalMs?: number
): Promise<ClassifierRunResult> {
  const client = await createSystemOneClient(env, ctx);
  return classifyWithSystemOne(client, input, classifierModel, provider, { maxTotalMs });
}
