import {
  generateOpenRouterDownstreamSafetyIdentifier,
  generateOpenRouterUpstreamSafetyIdentifier as generateOpenRouterUpstreamSafetyIdentifierForOrg,
  generateProviderSafetyHash,
  generateVercelDownstreamSafetyIdentifier,
  OPENROUTER_HASH_TAG,
  VERCEL_HASH_TAG,
} from '@kilocode/db';
import { type Provider } from '@kilocode/web-shared/lib/ai-gateway/providers/types';
import type { GatewayRequest } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';
import { isGatewayBackend } from '@kilocode/web-shared/lib/ai-gateway/providers/provider-type-predicates';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';

export { generateOpenRouterDownstreamSafetyIdentifier, generateVercelDownstreamSafetyIdentifier };

export function generateOpenRouterUpstreamSafetyIdentifier(userId: string): string | null {
  return generateOpenRouterUpstreamSafetyIdentifierForOrg(
    userId,
    getEnvVariable('OPENROUTER_ORG_ID')
  );
}

export function generateProviderSpecificHash(payload: string, provider: Provider): string {
  const pepper =
    provider.type === 'vercel'
      ? VERCEL_HASH_TAG
      : provider.type === 'openrouter'
        ? OPENROUTER_HASH_TAG
        : provider.apiUrl;
  return generateProviderSafetyHash(payload, pepper);
}

export function generateProviderSpecificSessionHash(
  userId: string,
  sessionId: string,
  provider: Provider
): string {
  return generateProviderSpecificHash(userId + '-' + sessionId, provider);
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
