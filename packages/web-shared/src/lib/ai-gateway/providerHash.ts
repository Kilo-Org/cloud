import { type Provider } from '@kilocode/web-shared/lib/ai-gateway/providers/types';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import type { GatewayRequest } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';
import { isGatewayBackend } from '@kilocode/web-shared/lib/ai-gateway/providers/provider-type-predicates';
import {
  generateOpenRouterDownstreamSafetyIdentifier as generateOpenRouterDownstreamSafetyIdentifierShared,
  generateOpenRouterUpstreamSafetyIdentifier as generateOpenRouterUpstreamSafetyIdentifierShared,
  generateProviderSpecificHash as generateProviderSpecificHashShared,
  generateProviderSpecificSessionHash as generateProviderSpecificSessionHashShared,
  generateVercelDownstreamSafetyIdentifier as generateVercelDownstreamSafetyIdentifierShared,
} from '@kilocode/worker-utils';

export function generateProviderSpecificHash(payload: string, provider: Provider): string {
  return generateProviderSpecificHashShared(payload, provider);
}

export function generateProviderSpecificSessionHash(
  userId: string,
  sessionId: string,
  provider: Provider
): string {
  return generateProviderSpecificSessionHashShared(userId, sessionId, provider);
}

export function generateOpenRouterDownstreamSafetyIdentifier(userId: string): string {
  return generateOpenRouterDownstreamSafetyIdentifierShared(userId);
}

export function generateVercelDownstreamSafetyIdentifier(userId: string): string {
  return generateVercelDownstreamSafetyIdentifierShared(userId);
}

export function generateOpenRouterUpstreamSafetyIdentifier(userId: string): string | null {
  const orgId = getEnvVariable('OPENROUTER_ORG_ID');
  if (!orgId) {
    console.error(
      '[generateOpenRouterUpstreamSafetyIdentifier] OPENROUTER_ORG_ID is not set, please set it in .env.local'
    );
    return null;
  }
  return generateOpenRouterUpstreamSafetyIdentifierShared(userId, orgId);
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
