import type { ClassifierPolicy, NormalizedClassifierInput } from '@kilocode/auto-routing-contracts';
import type { ClassifierRequestProvider } from '@kilocode/auto-routing-contracts/classifier';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import {
  ClassifierRunError,
  classifyNormalizedInput,
  type ClassifierEnv,
  type ClassifierRunResult,
} from './model-classifier';

type PermittedClassifier = { model: string; provider?: ClassifierRequestProvider };

/** Throws when a policy forbids the classifier, so nothing sends the prompt. */
function permittedClassifier(
  { classifierProvider, allowedClassifiers }: ClassifierPolicy,
  classifierModel: string
): PermittedClassifier {
  const permitted = allowedClassifiers
    ? Object.hasOwn(allowedClassifiers, classifierModel) && allowedClassifiers[classifierModel]
    : { model: classifierModel, only: undefined };
  if (!permitted) {
    throw new ClassifierRunError('Policy does not allow the classifier model', {
      cost: null,
      classifierModel,
      failureStage: 'policy_denied',
    });
  }
  const { model, only } = permitted;
  return { model, provider: only ? { ...classifierProvider, only } : classifierProvider };
}

/** Classifies under the caller's policies. The outcome names the configured alias, which keys the cache. */
export async function classifyUnderPolicy(
  env: ClassifierEnv,
  input: NormalizedClassifierInput,
  classifierModel: string,
  ctx: SecretsExecutionContext,
  policy: ClassifierPolicy,
  maxTotalMs?: number
): Promise<ClassifierRunResult> {
  const { model, provider } = permittedClassifier(policy, classifierModel);
  if (model === classifierModel) {
    return await classifyNormalizedInput(env, input, model, ctx, provider, maxTotalMs);
  }
  try {
    const result = await classifyNormalizedInput(env, input, model, ctx, provider, maxTotalMs);
    return { ...result, classifierModel };
  } catch (error) {
    if (!(error instanceof ClassifierRunError)) throw error;
    const { cost, failureStage, schemaIssueSummary } = error;
    throw new ClassifierRunError(error.message, {
      cost,
      classifierModel,
      failureStage,
      schemaIssueSummary,
    });
  }
}

export function isPolicyDenial(error: unknown): boolean {
  return error instanceof ClassifierRunError && error.failureStage === 'policy_denied';
}
