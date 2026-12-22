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

// Direct BYOK can serve a public catalog alias from a private endpoint. Its
// upstream model name isn't a public identifier, so keep the catalog fallback.
export const LEADERBOARD_SERVED_MODEL_SQL = `case
        when mu.requested_model like '~%' and mu.provider != 'direct-byok' then mu.model
      end`;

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

// Providers can spell versions with dashes or add a deployment prefix. Keep
// release dates intact: they distinguish checkpoints of the same model.
function normalizeServedModel(model: string): string {
  return normalizeLeaderboardModel(model)
    .replace(/^(?:global\.)?(?:openai\.(?=gpt-)|xai\.(?=grok-))/, '')
    .replace(/^deepseek-v(\d+)-(\d+)(?=-(?:flash|pro)\b)/, 'deepseek-v$1.$2')
    .replace(/^zai-glm-(\d+)-(\d{1,2})\b/, 'glm-$1.$2')
    .replace(/^(claude-(?:haiku|sonnet|opus|fable)-\d+)-(\d{1,2})\b/, '$1.$2');
}

export async function resolveLeaderboardModel(
  model: string,
  servedModel: string | undefined
): Promise<string> {
  const trimmed = model.trim();
  if (!isLatestAliasId(trimmed)) return normalizeLeaderboardModel(trimmed);

  // Resolving an alias today would move historical usage every time it changes.
  const served = servedModel?.trim();
  if (served && !isLatestAliasId(served)) {
    const normalized = normalizeServedModel(served);
    if (normalized) {
      // The free variant belongs to the request; upstream can omit the tag.
      return trimmed.endsWith(':free') && !normalized.endsWith(':free')
        ? `${normalized}:free`
        : normalized;
    }
  }
  return normalizeLeaderboardModel(await resolveOpenRouterModelAlias(trimmed));
}
