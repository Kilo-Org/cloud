import crypto from 'crypto';
import { type Provider } from '@kilocode/web-shared/lib/ai-gateway/providers/types';
import { OPENROUTER } from '@kilocode/web-shared/lib/ai-gateway/providers/definitions/openrouter';
import { VERCEL_AI_GATEWAY } from '@kilocode/web-shared/lib/ai-gateway/providers/definitions/vercel';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import type { GatewayRequest } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';
import { isGatewayBackend } from '@kilocode/web-shared/lib/ai-gateway/providers/provider-type-predicates';

export function generateProviderSpecificHash(payload: string, provider: Provider): string {
  const salt = 'd20250815';
  const pepper =
    provider.type === 'vercel'
      ? 'vercel'
      : provider.type === 'openrouter'
        ? 'henk is a boss'
        : provider.apiUrl;
  return crypto
    .createHash('sha256')
    .update(salt + pepper + payload)
    .digest('base64');
}

export function generateProviderSpecificSessionHash(
  userId: string,
  sessionId: string,
  provider: Provider
): string {
  return generateProviderSpecificHash(userId + '-' + sessionId, provider);
}

export function generateOpenRouterDownstreamSafetyIdentifier(userId: string): string {
  return generateProviderSpecificHash(userId, OPENROUTER);
}

export function generateVercelDownstreamSafetyIdentifier(userId: string): string {
  return generateProviderSpecificHash(userId, VERCEL_AI_GATEWAY);
}

export function generateOpenRouterUpstreamSafetyIdentifier(userId: string): string | null {
  const orgId = getEnvVariable('OPENROUTER_ORG_ID');
  if (!orgId) {
    console.error(
      '[generateOpenRouterUpstreamSafetyIdentifier] OPENROUTER_ORG_ID is not set, please set it in .env.local'
    );
    return null;
  }
  const userHash = generateOpenRouterDownstreamSafetyIdentifier(userId);
  // OpenRouter combines organization, user, and safety_identifier with hyphens for its identifier.
  // applyTrackingIds sends the same downstream hash for both request fields, requiring both copies.
  return crypto
    .createHash('sha256')
    .update(orgId + '-' + userHash + '-' + userHash)
    .digest('hex');
}

// OpenAI rejects longer keys with `string_above_max_length`.
const MAX_PROMPT_CACHE_KEY_LENGTH = 64;

export function applyTrackingIds(
  request: GatewayRequest,
  provider: Provider,
  userId: string,
  taskId: string | null
) {
  const userHash = generateProviderSpecificHash(userId, provider);
  const taskHash = taskId ? generateProviderSpecificSessionHash(userId, taskId, provider) : '';
  if (request.kind === 'messages') {
    request.body.metadata = { ...request.body.metadata, user_id: userHash };
    if (isGatewayBackend(provider.type)) {
      request.body.user = userHash;
      if (taskHash) {
        request.body.session_id = taskHash;
      }
    }
  } else if (request.kind !== 'generate_content') {
    // `generateContent` has no user, session or prompt cache key fields.
    const clientCacheKey = request.body.prompt_cache_key;
    if (taskHash) {
      request.body.prompt_cache_key = taskHash;
    } else if (
      typeof clientCacheKey === 'string' &&
      clientCacheKey.length > MAX_PROMPT_CACHE_KEY_LENGTH
    ) {
      request.body.prompt_cache_key = generateProviderSpecificSessionHash(
        userId,
        clientCacheKey,
        provider
      );
      console.debug('[applyTrackingIds] hashed oversized prompt cache key');
    }
    request.body.safety_identifier = userHash;
    request.body.user = userHash; // deprecated, but this is what OpenRouter uses
  }
}
