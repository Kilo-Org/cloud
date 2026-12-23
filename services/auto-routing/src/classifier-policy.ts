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

function permittedClassifier(
  { classifierProvider, allowedClassifiers }: ClassifierPolicy,
  classifierModel: string
): PermittedClassifier | null {
  const permitted = allowedClassifiers
    ? Object.hasOwn(allowedClassifiers, classifierModel) && allowedClassifiers[classifierModel]
    : { model: classifierModel, only: undefined };
  if (!permitted) return null;
  const { model, only } = permitted;
  return { model, provider: only ? { ...classifierProvider, only } : classifierProvider };
}

/**
 * Classifies under the caller's policies, or returns null without sending the prompt when they forbid
 * the classifier. The result names the configured alias, which keys the cache.
 */
export async function classifyUnderPolicy(
  env: ClassifierEnv,
  input: NormalizedClassifierInput,
  classifierModel: string,
  ctx: SecretsExecutionContext,
  policy: ClassifierPolicy,
  maxTotalMs?: number
): Promise<ClassifierRunResult | null> {
  const permitted = permittedClassifier(policy, classifierModel);
  if (!permitted) return null;
  const { model, provider } = permitted;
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
