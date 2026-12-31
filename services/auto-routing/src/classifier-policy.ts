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
  type getClassifierModel,
  getConfiguredClassifierModel,
  getRegionalClassifierModel,
  isClassifierModelUnavailable,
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
  { regionalClassifiers, allowedClassifiers }: ClassifierPolicy,
  ctx?: SecretsExecutionContext
): Promise<string> {
  if (regionalClassifiers) {
    const [configured, regional] = await Promise.all([
      getConfiguredClassifierModel(env, ctx),
      getRegionalClassifierModel(env),
    ]);
    return selectRegionalClassifier(regionalClassifiers, configured, regional) ?? configured;
  }
  const configured = await getConfiguredClassifierModel(env, ctx);
  if (
    configured !== DEFAULT_CLASSIFIER_MODEL &&
    isClassifierModelUnavailable(configured) &&
    (!allowedClassifiers || Object.hasOwn(allowedClassifiers, DEFAULT_CLASSIFIER_MODEL))
  ) {
    return DEFAULT_CLASSIFIER_MODEL;
  }
  return configured;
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
  const startedAt = performance.now();
  const classifyPermitted = async (
    target: PermittedClassifier,
    reportedModel: string,
    budgetMs?: number
  ): Promise<ClassifierRunResult | null> => {
    const classify = () =>
      target.route === 'region'
        ? classifyNormalizedInputInRegion(
            env,
            input,
            target.target,
            ctx,
            policy.classifierProvider,
            budgetMs
          )
        : classifyNormalizedInput(env, input, target.model, ctx, target.provider, budgetMs);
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
    return await classifyPermitted(permitted, classifierModel, maxTotalMs);
  } catch (error) {
    if (
      permitted.route !== 'openrouter' ||
      classifierModel === DEFAULT_CLASSIFIER_MODEL ||
      !(error instanceof ClassifierRunError) ||
      error.failureStage !== 'http_404'
    ) {
      throw error;
    }
    const fallback = permittedClassifier(policy, DEFAULT_CLASSIFIER_MODEL);
    if (!fallback) throw error;
    const constrained =
      policy.classifierProvider?.zdr === true ||
      policy.classifierProvider?.data_collection === 'deny' ||
      (permitted.provider?.only?.length ?? 0) > 0;
    if (!constrained && permitted.model === classifierModel) {
      markClassifierModelUnavailable(classifierModel);
    }
    let remainingMs = maxTotalMs;
    if (remainingMs !== undefined) {
      remainingMs -= performance.now() - startedAt;
      if (remainingMs <= 0) throw error;
    }
    return await classifyPermitted(fallback, DEFAULT_CLASSIFIER_MODEL, remainingMs);
  }
}
