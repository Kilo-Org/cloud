import {
  selectRegionalClassifier,
  type ClassifierPolicy,
  type NormalizedClassifierInput,
} from '@kilocode/auto-routing-contracts';
import type {
  ClassifierRequestProvider,
  RegionalClassifierTarget,
} from '@kilocode/auto-routing-contracts/classifier';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import { getClassifierModel, getRegionalClassifierModelInfo } from './classifier-config';
import {
  ClassifierRunError,
  classifyNormalizedInput,
  classifyNormalizedInputInRegion,
  type ClassifierEnv,
  type ClassifierRunResult,
} from './model-classifier';

type PermittedClassifier =
  | { route: 'openrouter'; model: string; provider?: ClassifierRequestProvider }
  | { route: 'region'; model: string; target: RegionalClassifierTarget };

/**
 * The classifier this caller's requests use, which keys the cache and the reports: the configured
 * one, unless an inference region needs the regional one.
 */
export async function getClassifierModelUnderPolicy(
  env: Parameters<typeof getClassifierModel>[0],
  { regionalClassifiers }: ClassifierPolicy,
  ctx?: SecretsExecutionContext
): Promise<string> {
  if (!regionalClassifiers) return getClassifierModel(env, ctx);
  const [configured, regional] = await Promise.all([
    getClassifierModel(env, ctx),
    getRegionalClassifierModelInfo(env),
  ]);
  return selectRegionalClassifier(regionalClassifiers, configured, regional.model) ?? configured;
}

function permittedClassifier(
  { classifierProvider, allowedClassifiers, regionalClassifiers }: ClassifierPolicy,
  classifierModel: string
): PermittedClassifier | null {
  // An inference region rules out OpenRouter whatever `allowedClassifiers` says.
  if (regionalClassifiers) {
    const { region, models } = regionalClassifiers;
    if (!Object.hasOwn(models, classifierModel)) return null;
    const target = { ...models[classifierModel], region };
    return { route: 'region', model: target.model, target };
  }
  const permitted = allowedClassifiers
    ? Object.hasOwn(allowedClassifiers, classifierModel) && allowedClassifiers[classifierModel]
    : { model: classifierModel, only: undefined };
  if (!permitted) return null;
  const { model, only } = permitted;
  return {
    route: 'openrouter',
    model,
    provider: only ? { ...classifierProvider, only } : classifierProvider,
  };
}

/**
 * Classifies under the caller's policies, or returns null without sending the prompt when they forbid
 * the classifier or its region has no key yet. The result names `classifierModel`, which keys the
 * cache.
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
  const classify = () =>
    permitted.route === 'region'
      ? classifyNormalizedInputInRegion(
          env,
          input,
          permitted.target,
          ctx,
          policy.classifierProvider,
          maxTotalMs
        )
      : classifyNormalizedInput(env, input, permitted.model, ctx, permitted.provider, maxTotalMs);
  if (permitted.model === classifierModel) return await classify();
  try {
    const result = await classify();
    return result && { ...result, classifierModel };
  } catch (error) {
    if (!(error instanceof ClassifierRunError)) throw error;
    const { cost, inferenceProvider, failureStage, schemaIssueSummary } = error;
    throw new ClassifierRunError(error.message, {
      cost,
      inferenceProvider,
      classifierModel,
      failureStage,
      schemaIssueSummary,
    });
  }
}
