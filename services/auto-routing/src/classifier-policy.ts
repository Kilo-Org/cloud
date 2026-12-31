import {
  selectRegionalClassifier,
  type ClassifierPolicy,
  type NormalizedClassifierInput,
} from '@kilocode/auto-routing-contracts';
import {
  DEFAULT_CLASSIFIER_MODEL,
  type ClassifierRequestProvider,
  type RegionalClassifierTarget,
} from '@kilocode/auto-routing-contracts/classifier';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import {
  getClassifierModel,
  getRegionalClassifierModel,
  markClassifierModelUnavailable,
} from './classifier-config';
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
    getRegionalClassifierModel(env),
  ]);
  return selectRegionalClassifier(regionalClassifiers, configured, regional) ?? configured;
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
  const classifyPermitted = async (
    target: PermittedClassifier,
    reportedModel: string
  ): Promise<ClassifierRunResult | null> => {
    const classify = () =>
      target.route === 'region'
        ? classifyNormalizedInputInRegion(
            env,
            input,
            target.target,
            ctx,
            policy.classifierProvider,
            maxTotalMs
          )
        : classifyNormalizedInput(env, input, target.model, ctx, target.provider, maxTotalMs);
    if (target.model === reportedModel) return await classify();
    try {
      const result = await classify();
      return result && { ...result, classifierModel: reportedModel };
    } catch (error) {
      if (!(error instanceof ClassifierRunError)) throw error;
      const { cost, inferenceProvider, failureStage, schemaIssueSummary } = error;
      throw new ClassifierRunError(error.message, {
        cost,
        inferenceProvider,
        classifierModel: reportedModel,
        failureStage,
        schemaIssueSummary,
      });
    }
  };
  try {
    return await classifyPermitted(permitted, classifierModel);
  } catch (error) {
    if (
      permitted.route !== 'openrouter' ||
      classifierModel === DEFAULT_CLASSIFIER_MODEL ||
      !(error instanceof ClassifierRunError) ||
      error.failureStage !== 'http_404'
    ) {
      throw error;
    }
    markClassifierModelUnavailable(classifierModel);
    const fallback = permittedClassifier(policy, DEFAULT_CLASSIFIER_MODEL);
    if (!fallback) throw error;
    return await classifyPermitted(fallback, DEFAULT_CLASSIFIER_MODEL);
  }
}
