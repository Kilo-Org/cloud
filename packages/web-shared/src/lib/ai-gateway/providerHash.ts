import {
  computeOpenRouterDownstreamSafetyIdentifier,
  computeOpenRouterUpstreamSafetyIdentifier,
  computeProviderSpecificHash,
  computeVercelDownstreamSafetyIdentifier,
  OPENROUTER_PROVIDER_HASH_PEPPER,
  VERCEL_PROVIDER_HASH_PEPPER,
} from '@kilocode/db';
import { type Provider } from '@kilocode/web-shared/lib/ai-gateway/providers/types';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import type { GatewayRequest } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';
import { isGatewayBackend } from '@kilocode/web-shared/lib/ai-gateway/providers/provider-type-predicates';

export function generateProviderSpecificHash(payload: string, provider: Provider): string {
  const pepper =
    provider.type === 'vercel'
      ? VERCEL_PROVIDER_HASH_PEPPER
      : provider.type === 'openrouter'
        ? OPENROUTER_PROVIDER_HASH_PEPPER
        : provider.apiUrl;
  return computeProviderSpecificHash(payload, pepper);
}

export function generateProviderSpecificSessionHash(
  userId: string,
  sessionId: string,
  provider: Provider
): string {
  return generateProviderSpecificHash(userId + '-' + sessionId, provider);
}

export function generateOpenRouterDownstreamSafetyIdentifier(userId: string): string {
  return computeOpenRouterDownstreamSafetyIdentifier(userId);
}

export function generateVercelDownstreamSafetyIdentifier(userId: string): string {
  return computeVercelDownstreamSafetyIdentifier(userId);
}

export function generateOpenRouterUpstreamSafetyIdentifier(userId: string): string | null {
  const orgId = getEnvVariable('OPENROUTER_ORG_ID');
  if (!orgId) {
    console.error(
      '[generateOpenRouterUpstreamSafetyIdentifier] OPENROUTER_ORG_ID is not set, please set it in .env.local'
    );
    return null;
  }
  return computeOpenRouterUpstreamSafetyIdentifier(userId, orgId);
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
