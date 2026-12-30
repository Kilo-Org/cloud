export const PROFILE_COLLECTION_TABS = {
  vars: 'vars',
  commands: 'commands',
  mcpServers: 'mcps',
  skills: 'skills',
  agents: 'agents',
  kiloCommands: 'kilo-commands',
  instructions: 'instructions',
} as const;

export type ProfileCollectionName = keyof typeof PROFILE_COLLECTION_TABS;

export const PROFILE_COLLECTION_NAMES = Object.keys(
  PROFILE_COLLECTION_TABS
) as ProfileCollectionName[];

const TAB_COLLECTIONS = Object.fromEntries(
  Object.entries(PROFILE_COLLECTION_TABS).map(([collection, tab]) => [tab, collection])
) as Record<string, ProfileCollectionName>;

/** Return the single collection fetched for an active profile editor tab, or null for overview/import. */
export function getActiveProfileCollection(tab: string): ProfileCollectionName | null {
  return TAB_COLLECTIONS[tab] ?? null;
}
