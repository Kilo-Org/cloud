import 'server-only';
import { TRPCError } from '@trpc/server';
import type * as z from 'zod';
import {
  AutoRoutingPreviewComparisonsSchema,
  AutoRoutingPreviewResponseSchema,
  type AutoModelPreviewCandidate,
  type AutoModelPreviewComparisonsMeta,
  type AutoModelPreviewProfile,
  type AutoModelPreviewResult,
  type BenchmarkPair,
  type ClassifierSubtaskType,
  type ClassifierTaskType,
} from '@kilocode/auto-routing-contracts';
import { classifierTaxonomy } from '@kilocode/auto-routing-contracts/classifier';
import type { User } from '@kilocode/db/schema';
import { ORGANIZATION_ID_HEADER } from '@kilocode/web-shared/lib/constants';
import { generateApiToken, TOKEN_EXPIRY } from '@/lib/auth/kilo-token-signing';

const PRODUCTION_AI_GATEWAY_ORIGIN = 'https://ai-gateway.kilo.ai';
const STAGING_AI_GATEWAY_ORIGIN = 'https://staging-ai-gateway.kilo.ai';
const LOCAL_AI_GATEWAY_BASE_PORT = 3010;

/** Matches `PreviewInputSchema` in `packages/web-shared/src/lib/ai-gateway/handlers/auto-routing-preview.ts`. */
export const GATEWAY_AUTO_ROUTING_PREVIEW_MAX_PROMPT_CHARS = 8_000;
export const GATEWAY_AUTO_ROUTING_PREVIEW_PATH = '/api/v1/auto-routing/preview';
const DEFAULT_GATEWAY_PREVIEW_TIMEOUT_MS = 10_000;

export const GatewayAutoRoutingPreviewResponseSchema = AutoRoutingPreviewResponseSchema.pick({
  model: true,
  taskType: true,
  subtaskType: true,
  classifierAttributes: true,
}).extend({
  predictedVariant: AutoRoutingPreviewResponseSchema.shape.predictedVariant.optional(),
  comparisons: AutoRoutingPreviewComparisonsSchema.optional(),
});
export type GatewayAutoRoutingPreviewResponse = z.infer<
  typeof GatewayAutoRoutingPreviewResponseSchema
>;

const CONTEXT_COMPLEXITY_LABELS: Record<
  GatewayAutoRoutingPreviewResponse['classifierAttributes']['contextComplexity'],
  string
> = {
  small: 'Small',
  medium: 'Medium',
  large: 'Large',
};

const REASONING_COMPLEXITY_LABELS: Record<
  GatewayAutoRoutingPreviewResponse['classifierAttributes']['reasoningComplexity'],
  string
> = {
  low: 'Low',
  medium: 'Medium',
  high: 'High',
};

const EXECUTION_MODE_LABELS: Record<
  GatewayAutoRoutingPreviewResponse['classifierAttributes']['executionMode'],
  string
> = {
  answer_only: 'Answer only',
  code_change: 'Code change',
  command_execution: 'Command execution',
  multi_step_project: 'Multi-step project',
};

function humanizeIdentifier(value: string): string {
  const words = value.replace(/_/g, ' ').trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : value;
}

function lookupTaxonomyTask(
  taskType: ClassifierTaskType,
  subtaskType: ClassifierSubtaskType
): { readonly category: string; readonly summary: string } {
  const taskEntry = classifierTaxonomy.taskTypes.find(entry => entry.id === taskType);
  const subtaskEntry = taskEntry?.subtypes.find(entry => entry.id === subtaskType);
  const taskLabel = taskEntry?.label ?? humanizeIdentifier(taskType);
  const subtaskLabel = subtaskEntry?.label ?? humanizeIdentifier(subtaskType);
  return {
    category: `${taskLabel} · ${subtaskLabel}`,
    summary: subtaskEntry?.description ?? taskEntry?.description ?? '',
  };
}

/**
 * Mirrors `resolveAiGatewayOrigin` in `apps/web/ai-gateway-rewrites.mjs` so server-side
 * web procedures reach the same AI gateway deployment that Next.js rewrites target.
 */
export function resolveAutoRoutingPreviewGatewayOrigin(
  env: Record<string, string | undefined> = process.env
): string {
  if (env.AI_GATEWAY_URL) return new URL(env.AI_GATEWAY_URL).origin;
  if (env.VERCEL_TARGET_ENV === 'production') return PRODUCTION_AI_GATEWAY_ORIGIN;
  if (env.VERCEL_TARGET_ENV === 'staging') return STAGING_AI_GATEWAY_ORIGIN;
  const portOffset = Number(env.KILO_PORT_OFFSET) || 0;
  return `http://localhost:${LOCAL_AI_GATEWAY_BASE_PORT + portOffset}`;
}

export function normalizeGatewayPreviewPrompt(prompt: string): string {
  return prompt.trim().slice(0, GATEWAY_AUTO_ROUTING_PREVIEW_MAX_PROMPT_CHARS);
}

/**
 * Projects the live `POST /api/v1/auto-routing/preview` payload (PRs #13808, #14445, #14942) onto
 * the UI's `AutoModelPreviewResult` contract, including predicted variant, published benchmark
 * candidate comparisons, run counts, and table build metadata.
 */
export function mapGatewayAutoRoutingPreviewToResult(input: {
  readonly profile: AutoModelPreviewProfile;
  readonly gateway: GatewayAutoRoutingPreviewResponse;
  readonly resolveModelName?: (modelId: string) => string | undefined;
}): AutoModelPreviewResult {
  const { profile, gateway, resolveModelName } = input;
  const { model, predictedVariant, taskType, subtaskType, classifierAttributes } = gateway;
  const task = lookupTaxonomyTask(taskType, subtaskType);
  const resolveDisplayName = (modelId: string): string =>
    resolveModelName?.(modelId)?.trim() || modelId;

  let candidates: AutoModelPreviewCandidate[] = [];
  let comparisons: AutoModelPreviewComparisonsMeta | null = null;

  if (gateway.comparisons?.status === 'available') {
    comparisons = {
      status: 'available',
      tableVersion: gateway.comparisons.tableVersion,
      tableGeneratedAt: gateway.comparisons.tableGeneratedAt,
    };
    candidates = gateway.comparisons.candidates.map(candidate => ({
      modelID: candidate.model,
      modelName: resolveDisplayName(candidate.model),
      variant: candidate.variant,
      estimatedCostUsd: candidate.avgCostUsdPerBenchmarkCase,
      taskFit: candidate.taskFit,
      benchmarkRuns: candidate.benchmarkRuns,
      predicted: candidate.predicted,
      ...(candidate.current ? { current: true } : {}),
    }));
  } else if (gateway.comparisons?.status === 'unavailable') {
    comparisons = {
      status: 'unavailable',
      reason: gateway.comparisons.reason,
    };
  }

  return {
    profile,
    task,
    attributes: {
      contextComplexity: CONTEXT_COMPLEXITY_LABELS[classifierAttributes.contextComplexity],
      reasoningComplexity: REASONING_COMPLEXITY_LABELS[classifierAttributes.reasoningComplexity],
      risk: { level: classifierAttributes.riskLevel },
      executionMode: EXECUTION_MODE_LABELS[classifierAttributes.executionMode],
      toolsRequired: classifierAttributes.requiresTools,
    },
    selection: model
      ? {
          modelID: model,
          modelName: resolveDisplayName(model),
          ...(predictedVariant ? { variant: predictedVariant } : {}),
          rationale: null,
        }
      : null,
    candidates,
    comparisons,
    recommendation: null,
    illustrative: false,
  };
}

function mapGatewayErrorToTRPC(status: number): TRPCError {
  if (status === 429) {
    return new TRPCError({
      code: 'TOO_MANY_REQUESTS',
      message: 'Preview rate limit reached. Try again in a moment.',
    });
  }
  if (status === 401) {
    return new TRPCError({
      code: 'UNAUTHORIZED',
      message: 'Sign in again to preview Auto Model selection.',
    });
  }
  if (status === 402) {
    return new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Add credits to preview Auto Model selection.',
    });
  }
  if (status === 403) {
    return new TRPCError({
      code: 'FORBIDDEN',
      message: 'Auto Model preview is not allowed by your current organization settings.',
    });
  }
  if (status === 400 || status === 413) {
    return new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Prompt could not be previewed.',
    });
  }
  return new TRPCError({
    code: 'SERVICE_UNAVAILABLE',
    message: 'Auto Model preview is temporarily unavailable.',
  });
}

export async function fetchGatewayAutoRoutingPreview(input: {
  readonly user: User;
  readonly headersList?: Headers;
  readonly organizationId?: string;
  readonly prompt: string;
  readonly profile: AutoModelPreviewProfile;
  readonly currentModel?: BenchmarkPair;
  readonly gatewayOrigin?: string;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}): Promise<GatewayAutoRoutingPreviewResponse> {
  const prompt = normalizeGatewayPreviewPrompt(input.prompt);
  if (!prompt) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Prompt is required to preview Auto Model selection',
    });
  }

  const origin = input.gatewayOrigin ?? resolveAutoRoutingPreviewGatewayOrigin();
  const url = new URL(GATEWAY_AUTO_ROUTING_PREVIEW_PATH, origin);
  const token = await generateApiToken(
    input.user,
    {
      internalApiUse: true,
      ...(input.organizationId ? { organizationId: input.organizationId } : {}),
    },
    { expiresIn: TOKEN_EXPIRY.fiveMinutes }
  );

  const headers = new Headers({
    authorization: `Bearer ${token}`,
    'content-type': 'application/json',
  });
  if (input.organizationId) {
    headers.set(ORGANIZATION_ID_HEADER, input.organizationId);
  }
  const forwardedFor = input.headersList?.get('x-forwarded-for');
  if (forwardedFor) {
    headers.set('x-forwarded-for', forwardedFor);
  }

  const fetchImpl = input.fetchImpl ?? fetch;
  const signal = AbortSignal.timeout(input.timeoutMs ?? DEFAULT_GATEWAY_PREVIEW_TIMEOUT_MS);
  const requestBody: {
    prompt: string;
    profile: AutoModelPreviewProfile;
    currentModel?: BenchmarkPair;
  } = {
    prompt,
    profile: input.profile,
    ...(input.currentModel ? { currentModel: input.currentModel } : {}),
  };

  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(requestBody),
      redirect: 'error',
      cache: 'no-store',
      signal,
    });
  } catch {
    throw new TRPCError({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Auto Model preview is temporarily unavailable.',
    });
  }

  if (!response.ok) {
    throw mapGatewayErrorToTRPC(response.status);
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new TRPCError({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Auto Model preview returned an invalid response.',
    });
  }

  const parsed = GatewayAutoRoutingPreviewResponseSchema.safeParse(body);
  if (!parsed.success) {
    throw new TRPCError({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Auto Model preview returned an unexpected response.',
    });
  }

  return parsed.data;
}
