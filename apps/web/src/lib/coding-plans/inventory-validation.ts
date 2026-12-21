import 'server-only';

import { timingSafeEqual } from 'node:crypto';

import { createGateway, generateText } from 'ai';
import type { GatewayProviderOptions } from '@ai-sdk/gateway';

import { UserByokTestModels } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/inference-provider-id';
import { createAiSdkProvider } from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok';
import byteplusCoding from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok/byteplus-coding';
import { getVercelInferenceProviderConfigForUserByok } from '@kilocode/web-shared/lib/ai-gateway/providers/vercel';
import { providerApiKeyHeaderValue } from '@kilocode/web-shared/lib/ai-gateway/providers/provider-api-key-header';
import {
  BytePlusControlPlaneError,
  listBytePlusSeatsByUsername,
} from '@/lib/coding-plans/byteplus-control-plane';
import type { CodingPlanId, CodingPlanProviderId } from '@/lib/coding-plans/pricing';
import { getCodingPlanPrice } from '@/lib/coding-plans/pricing';
import { VERCEL_AI_GATEWAY } from '@kilocode/web-shared/lib/ai-gateway/providers/definitions/vercel';
import { resolveProviderApiKey } from '@kilocode/web-shared/lib/ai-gateway/providers/definitions/gateway-provider';
import { serverSecretFromSts } from '@kilocode/web-shared/lib/server-secret';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import { sentryLogger } from '@kilocode/web-shared/lib/utils.server';

const logWarning = sentryLogger('coding-plans-inventory-validation', 'warning');
const MINIMAX_PROVIDER_ID = 'minimax';

type BytePlusValidationStage = 'configuration' | 'inference' | 'seat_lookup' | 'seat_match';
type BytePlusValidationReason =
  | 'missing_management_credentials'
  | 'inference_request_failed'
  | 'unexpected_finish_reason'
  | 'seat_lookup_failed'
  | 'unsupported_plan'
  | 'no_matching_seat'
  | 'multiple_matching_seats'
  | 'seat_attributes_mismatch'
  | 'seat_api_key_missing'
  | 'seat_api_key_mismatch';

function logBytePlusValidationFailure(
  stage: BytePlusValidationStage,
  reason: BytePlusValidationReason,
  details: { code?: string; expectedTier?: 'Lite' | 'Pro'; returnedSeatCount?: number } = {}
): void {
  logWarning('BytePlus coding plan inventory validation failed', {
    providerId: 'byteplus-coding',
    stage,
    reason,
    ...details,
  });
}

export type CodingPlanCredentialValidationInput = {
  apiKey: string;
  planId: CodingPlanId;
  providerId: CodingPlanProviderId;
  upstreamPlanId: string;
};

export type CodingPlanCredentialValidationResult = {
  valid: boolean;
  upstreamUsageId?: string;
};

async function validateMiniMaxCodingPlanCredential(
  apiKey: string
): Promise<CodingPlanCredentialValidationResult> {
  const [finalProvider, byokList] = getVercelInferenceProviderConfigForUserByok({
    providerId: MINIMAX_PROVIDER_ID,
    decryptedAPIKey: apiKey,
  });

  const platformKey = await resolveProviderApiKey(VERCEL_AI_GATEWAY.apiKey);
  const output = await generateText({
    model: createGateway({ apiKey: platformKey })(UserByokTestModels[MINIMAX_PROVIDER_ID]),
    prompt: 'Say hi',
    maxOutputTokens: 1,
    providerOptions: {
      gateway: {
        only: [finalProvider],
        byok: { [finalProvider]: byokList },
      } satisfies GatewayProviderOptions,
    },
  });

  return {
    valid: output.finishReason === 'stop' || output.finishReason === 'length',
  };
}

async function validateBytePlusCodingPlanCredential(
  apiKey: string,
  planId: CodingPlanId,
  upstreamUsername: string
): Promise<CodingPlanCredentialValidationResult> {
  if (
    !(
      serverSecretFromSts('BYTEPLUS_CODING_PLAN_SECRET_ACCESS_KEY') ||
      getEnvVariable('BYTEPLUS_CODING_PLAN_SECRET_ACCESS_KEY')
    ) ||
    !(
      serverSecretFromSts('BYTEPLUS_CODING_PLAN_ACCESS_KEY_ID') ||
      getEnvVariable('BYTEPLUS_CODING_PLAN_ACCESS_KEY_ID').trim()
    )
  ) {
    logBytePlusValidationFailure('configuration', 'missing_management_credentials', {
      code: 'configuration',
    });
    return { valid: false };
  }

  const model = UserByokTestModels[byteplusCoding.id];
  let apiKeyHeaderValue: string;
  try {
    apiKeyHeaderValue = providerApiKeyHeaderValue(apiKey, 'raw');
  } catch {
    logBytePlusValidationFailure('inference', 'inference_request_failed');
    return { valid: false };
  }
  const inferencePromise = (async () =>
    generateText({
      model: (await createAiSdkProvider(byteplusCoding, apiKeyHeaderValue, model))(model),
      prompt: 'Say hi',
      maxOutputTokens: 1,
    }))();
  const seatLookupPromise = resolveBytePlusSeatId({
    apiKey,
    planId,
    upstreamUsername,
  });
  // Inference failures return before awaiting the seat lookup; swallow a later
  // seat rejection so it does not surface as an unhandled rejection.
  void seatLookupPromise.catch(() => {});

  let output: Awaited<ReturnType<typeof generateText>>;
  try {
    output = await inferencePromise;
  } catch {
    logBytePlusValidationFailure('inference', 'inference_request_failed');
    return { valid: false };
  }

  if (output.finishReason !== 'stop' && output.finishReason !== 'length') {
    logBytePlusValidationFailure('inference', 'unexpected_finish_reason');
    return { valid: false };
  }

  let upstreamUsageId: string | null;
  try {
    upstreamUsageId = await seatLookupPromise;
  } catch (error) {
    logBytePlusValidationFailure('seat_lookup', 'seat_lookup_failed', {
      code: error instanceof BytePlusControlPlaneError ? error.code : 'unexpected',
    });
    return { valid: false };
  }
  return upstreamUsageId ? { valid: true, upstreamUsageId } : { valid: false };
}

export async function resolveBytePlusSeatId(input: {
  apiKey: string;
  planId: CodingPlanId;
  upstreamUsername: string;
}): Promise<string | null> {
  const expectedTier = getBytePlusPlanTier(input.planId);
  if (!expectedTier) {
    logBytePlusValidationFailure('seat_match', 'unsupported_plan');
    return null;
  }

  const seats = await listBytePlusSeatsByUsername({
    username: input.upstreamUsername,
    bizInfo: expectedTier,
  });
  if (seats.length === 0) {
    logBytePlusValidationFailure('seat_match', 'no_matching_seat', {
      expectedTier,
      returnedSeatCount: 0,
    });
    return null;
  }
  if (seats.length > 1) {
    logBytePlusValidationFailure('seat_match', 'multiple_matching_seats', {
      expectedTier,
      returnedSeatCount: seats.length,
    });
    return null;
  }

  const [seat] = seats;
  if (seat.bizInfo !== expectedTier || seat.seatStatus !== 2 || seat.billingStatus !== 2) {
    logBytePlusValidationFailure('seat_match', 'seat_attributes_mismatch');
    return null;
  }

  // A missing or masked provider key cannot prove that the uploaded inference
  // key belongs to this seat. Fail closed until BytePlus exposes a safe key
  // identity that can be supplied with inventory instead.
  if (!seat.apiKey) {
    logBytePlusValidationFailure('seat_match', 'seat_api_key_missing');
    return null;
  }
  if (!constantTimeEqual(seat.apiKey, input.apiKey)) {
    logBytePlusValidationFailure('seat_match', 'seat_api_key_mismatch');
    return null;
  }

  return seat.seatId;
}

function constantTimeEqual(left: string, right: string): boolean {
  const leftBuffer = Buffer.from(left, 'utf8');
  const rightBuffer = Buffer.from(right, 'utf8');
  if (leftBuffer.length !== rightBuffer.length) return false;
  return timingSafeEqual(leftBuffer, rightBuffer);
}

export async function validateCodingPlanCredential({
  apiKey,
  planId,
  providerId,
  upstreamPlanId,
}: CodingPlanCredentialValidationInput): Promise<CodingPlanCredentialValidationResult> {
  try {
    switch (providerId) {
      case 'minimax':
        return await validateMiniMaxCodingPlanCredential(apiKey);
      case 'byteplus-coding':
        return await validateBytePlusCodingPlanCredential(apiKey, planId, upstreamPlanId);
      default:
        return { valid: false };
    }
  } catch (error) {
    logWarning('Coding plan inventory credential validation failed', {
      providerId,
      code: error instanceof BytePlusControlPlaneError ? error.code : 'validation_failed',
    });
    return { valid: false };
  }
}

export function isCodingPlanCredentialValidationSuccessful(
  result: CodingPlanCredentialValidationResult | boolean
): result is CodingPlanCredentialValidationResult {
  return typeof result === 'boolean' ? result : result.valid === true;
}

export function getCodingPlanValidationResult(
  result: CodingPlanCredentialValidationResult | boolean
): CodingPlanCredentialValidationResult {
  return typeof result === 'boolean' ? { valid: result } : result;
}

export function getBytePlusPlanTier(planId: CodingPlanId): 'Lite' | 'Pro' | null {
  const plan = getCodingPlanPrice(planId);
  if (plan?.providerId !== 'byteplus-coding') return null;
  return planId === 'byteplus-coding-plan-team-pro' ? 'Pro' : 'Lite';
}
