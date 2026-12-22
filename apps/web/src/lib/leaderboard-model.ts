import * as dbSchemaTypes from '@kilocode/db/schema-types';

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
// upstream model name isn't a public identifier, so keep the requested alias.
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

// Only strip provider snapshot dates on families whose public IDs omit them.
// In particular, DeepSeek's four-digit suffix distinguishes releases.
const DATED_SNAPSHOT =
  /^(jev-|d1\.|guardian-\d+-decider|gemini-decision-|flint-v|glm-|kimi-k|gpt-)/;

function normalizeServedModel(model: string): string {
  const name = normalizeLeaderboardModel(model)
    .toLowerCase()
    .replace(/^(?:global\.)?(?:openai\.(?=gpt-)|xai\.(?=grok-))/, '')
    .replace(/^deepseek-v(\d+)-(\d+)(?=-(?:flash|pro)\b)/, 'deepseek-v$1.$2')
    .replace(/^zai-glm-(\d+)-(\d{1,2})\b/, 'glm-$1.$2')
    .replace(/^(claude-(?:haiku|sonnet|opus|fable)-\d+)-(\d{1,2})\b/, '$1.$2');
  return DATED_SNAPSHOT.test(name)
    ? name.replace(/-20\d{2}(?:\d{4}|-\d{2}-\d{2})(?=:free$|$)/, '')
    : name;
}

export function resolveLeaderboardModel(model: string | null, servedModel: string | null): string {
  const requested = normalizeLeaderboardModel(model ?? '');
  const served = servedModel?.trim();
  // Keep an unresolved alias under its own name. Today's target says nothing
  // about which release served a request earlier in the window.
  if (!model?.trim().startsWith('~') || !served || served.startsWith('~')) return requested;
  const normalized = normalizeServedModel(served);
  if (!normalized || normalized === 'unknown') return requested;

  // The free variant belongs to the request; upstream can omit the tag.
  return requested.endsWith(':free') && !normalized.endsWith(':free')
    ? `${normalized}:free`
    : normalized;
}
