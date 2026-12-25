// Shared cache generation keys for agent-briefing optimistic mutations. The
// updatePreferences and updateContextPreferences writers all snapshot the same
// `agentBriefing.preferences` queries, so they share one generation key.
export const BRIEFING_PREFERENCES_GENERATION_KEY = 'agentBriefing.preferences';

// Dismissals are cached per signed-in user, so the generation is scoped the same
// way and one account's rollback cannot overwrite another's cache.
export function briefingDismissalsGenerationKey(userId: string | null | undefined): string {
  return `agentBriefing.dismissals:${userId ?? 'anonymous'}`;
}
