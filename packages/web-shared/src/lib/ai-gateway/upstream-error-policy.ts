import type { NextResponse } from 'next/server';
import * as z from 'zod';
import { OPENAI_CHATGPT_PROVIDER_ID } from '@kilocode/app-shared/byok-credentials';
import { readBoundedErrorBody } from '@kilocode/web-shared/lib/ai-gateway/bounded-error-body';
import { CLAUDE_BILLING_PROVIDER_ID } from '@kilocode/web-shared/lib/ai-gateway/claude-billing/provider-id';
import { captureProxyError } from '@kilocode/web-shared/lib/ai-gateway/proxy-error-capture';
import { temporarilyUnavailableResponse } from '@kilocode/web-shared/lib/ai-gateway/proxy-error-responses';
import type { ProviderType } from '@kilocode/web-shared/lib/ai-gateway/providers/types';

/** Who owns and funds the credential on a route without a user BYOK key. */
export const NON_BYOK_PROVIDER_PAYER: Record<ProviderType, 'caller' | 'provider'> = {
  [OPENAI_CHATGPT_PROVIDER_ID]: 'caller',
  [CLAUDE_BILLING_PROVIDER_ID]: 'caller',
  'direct-byok': 'caller',
  custom: 'provider',
  'custom-public': 'provider',
  partner: 'provider',
  openrouter: 'provider',
  vercel: 'provider',
  'dev-tools': 'provider',
};

export function isPlatformFundedRoute(provider: ProviderType, isUserByok: boolean): boolean {
  return !isUserByok && NON_BYOK_PROVIDER_PAYER[provider] === 'provider';
}

const upstreamErrorMessageSchema = z.object({
  error: z.object({ message: z.string() }).optional().catch(undefined),
  message: z.string().optional().catch(undefined),
});

/** Reads `error.message` or top-level `message` from a bounded JSON clone without consuming `response`. */
export async function readUpstreamErrorMessage(response: Response): Promise<string | undefined> {
  const body = await readBoundedErrorBody(response.clone());
  const parsed = upstreamErrorMessageSchema.safeParse(body);
  if (!parsed.success) return undefined;
  return parsed.data.error?.message ?? parsed.data.message;
}

export type PlatformAccountLimitKind = 'payment_required' | 'key_limit_exceeded';

// OpenRouter answers HTTP 403 (not 402) when a per-API-key daily, weekly, monthly, or total spend
// limit is reached ("Key limit exceeded (...). Manage it using https://openrouter.ai/... Limit:
// Per-API key limit."). Anchoring at the start of the message prevents a moderation 403 that echoes
// user prompt text from being misclassified as a platform outage.
const KEY_LIMIT_EXCEEDED_PREFIX = /^key limit exceeded\b/i;
const KEY_LIMIT_EXCEEDED_EXACT = /^key limit exceeded\.?$/i;
const KEY_LIMIT_EXCEEDED_DETAIL =
  /\bmanage it using https:\/\/openrouter\.ai\/|\blimit:\s*per-api key limit\b/i;

function isOpenRouterKeyLimitMessage(message: string): boolean {
  const trimmed = message.trim();
  if (!KEY_LIMIT_EXCEEDED_PREFIX.test(trimmed)) return false;
  return KEY_LIMIT_EXCEEDED_EXACT.test(trimmed) || KEY_LIMIT_EXCEEDED_DETAIL.test(trimmed);
}

/**
 * Classifies an upstream response as a platform-managed account or key spend limit that must be
 * hidden from callers behind HTTP 503 and alerted on. Caller-funded routes (BYOK, ChatGPT, Claude
 * billing) always return null so the caller can diagnose their own account.
 */
export async function classifyPlatformAccountLimit(
  provider: ProviderType,
  response: Response,
  isUserByok: boolean
): Promise<PlatformAccountLimitKind | null> {
  if (!isPlatformFundedRoute(provider, isUserByok)) return null;
  if (response.status === 402) return 'payment_required';
  if (response.status === 403) {
    const message = await readUpstreamErrorMessage(response);
    if (message && isOpenRouterKeyLimitMessage(message)) return 'key_limit_exceeded';
  }
  return null;
}

type UpstreamErrorPolicyParams = {
  response: Response;
  providerId: ProviderType;
  isUserByok: boolean;
  user: { id: string };
  request: unknown;
  organizationId: string | undefined;
  model: string;
  gatewayModel?: string;
  byokProviderIds?: ReadonlyArray<string> | null;
};

/**
 * Reports upstream errors and returns a replacement response when the upstream
 * response must not reach the client. Platform-funded 402s and per-API-key limit
 * 403s are hidden because they concern Kilo's or a partner's provider account;
 * BYOK and caller-connected billing errors concern the user's account. Only
 * platform-funded account/key limits are captured in Sentry; other upstream HTTP
 * failures are logged, including provider-side 5xx responses.
 */
export async function applyUpstreamErrorPolicy(
  params: UpstreamErrorPolicyParams
): Promise<NextResponse | undefined> {
  const { response, providerId, isUserByok, ...context } = params;
  if (response.status < 400) return undefined;

  const platformAccountLimit = await classifyPlatformAccountLimit(providerId, response, isUserByok);
  const errorMessage =
    platformAccountLimit === 'payment_required'
      ? `${providerId} returned 402 Payment Required`
      : platformAccountLimit === 'key_limit_exceeded'
        ? `${providerId} returned 403 Key limit exceeded`
        : `${providerId} returned error ${response.status}`;
  await captureProxyError({
    ...context,
    response,
    errorMessage,
    trackInSentry: platformAccountLimit !== null,
  });

  return platformAccountLimit !== null ? temporarilyUnavailableResponse() : undefined;
}
