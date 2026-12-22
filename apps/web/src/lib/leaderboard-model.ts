import { sql } from 'drizzle-orm';
import * as dbSchemaTypes from '@kilocode/db/schema-types';
import { reportedModelId } from '@kilocode/web-shared/lib/ai-gateway/reported-model';
import { routedModelSql } from '@/lib/reported-model-sql';

// Retain the requested name as a fallback for aliases and routers.
export const LEADERBOARD_MODEL_SQL = `coalesce(mu.requested_model, mu.model)`;

// SQL predicate for rows the leaderboards may show: private custom LLMs and models requested
// from an organization's BYOK private provider are left out. A private provider in catalog
// mode serves a public catalog id, so those rows stay.
export const LEADERBOARD_PUBLIC_MODEL_SQL = `mu.provider != 'custom'
        and coalesce(mu.requested_model, mu.model, '') !~ '^${dbSchemaTypes.BYOK_PRIVATE_PROVIDER_ID_PREFIX}${dbSchemaTypes.BYOK_PRIVATE_PROVIDER_ID_SUFFIX_SOURCE}/'`;

// Only trust OpenRouter router results from OpenRouter itself. Direct BYOK can
// serve a public catalog ID from a private endpoint with a private model name.
export const LEADERBOARD_SERVED_MODEL_SQL = sql`case when ${routedModelSql(
  sql`mu.requested_model`,
  {
    routerAllowed: sql`mu.provider = 'openrouter'`,
    aliasAllowed: sql`mu.provider != 'direct-byok'`,
  }
)} then mu.model end`;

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

export function resolveLeaderboardModel(model: string | null, servedModel: string | null): string {
  const requested = model?.trim() ?? '';
  return (
    normalizeLeaderboardModel(reportedModelId(requested, servedModel)) ||
    normalizeLeaderboardModel(requested)
  );
}
