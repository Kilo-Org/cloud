import * as dbSchemaTypes from '@kilocode/db/schema-types';
import { isLatestAliasId } from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-model-metadata';
import { resolveOpenRouterModelAlias } from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache';

// SQL projection for the model a leaderboard row is attributed to.
// OpenRouter router ids (openrouter/auto, ...) are attributed to the model that
// served the request; everything else to the model the client requested.
export const LEADERBOARD_MODEL_SQL = `case
        when mu.provider = 'openrouter' and mu.requested_model like 'openrouter/%'
          then coalesce(nullif(btrim(mu.model), ''), mu.requested_model)
        else coalesce(mu.requested_model, mu.model)
      end`;

// SQL predicate for rows the leaderboards may show: private custom LLMs and models requested
// from an organization's BYOK private provider are left out. A private provider in catalog
// mode serves a public catalog id, so those rows stay.
export const LEADERBOARD_PUBLIC_MODEL_SQL = `mu.provider != 'custom'
        and coalesce(mu.requested_model, mu.model, '') !~ '^${dbSchemaTypes.BYOK_PRIVATE_PROVIDER_ID_PREFIX}${dbSchemaTypes.BYOK_PRIVATE_PROVIDER_ID_SUFFIX_SOURCE}/'`;

// The served model for latest alias rows, used when the gateway cannot resolve the alias.
export const LEADERBOARD_SERVED_MODEL_SQL = `case when mu.requested_model like '~%' then mu.model end`;

export function normalizeLeaderboardModel(model: string): string {
  const withoutTrailingSlashes = model.trim().replace(/\/+$/, '');
  const slashIndex = withoutTrailingSlashes.lastIndexOf('/');
  const withoutProvider = withoutTrailingSlashes.startsWith('openrouter/')
    ? withoutTrailingSlashes
    : withoutTrailingSlashes.slice(slashIndex + 1);
  const colonIndex = withoutProvider.indexOf(':');

  if (colonIndex < 0 || withoutProvider.slice(colonIndex) === ':free') {
    return withoutProvider;
  }

  return withoutProvider.slice(0, colonIndex);
}

/**
 * Latest aliases resolve to the target the gateway currently routes them to,
 * rather than the served model id, which providers report inconsistently. An
 * alias the gateway cannot resolve falls back to the served model.
 */
export async function resolveLeaderboardModel(
  model: string,
  servedModel: string | undefined
): Promise<string> {
  const trimmed = model.trim();
  const resolved = await resolveOpenRouterModelAlias(trimmed);
  const fallback = servedModel?.trim();
  const normalizedFallback = fallback ? normalizeLeaderboardModel(fallback) : '';
  return normalizeLeaderboardModel(
    isLatestAliasId(resolved) && resolved === trimmed && fallback && normalizedFallback
      ? fallback
      : resolved
  );
}
