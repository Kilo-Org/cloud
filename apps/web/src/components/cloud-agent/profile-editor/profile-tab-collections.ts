export const PROFILE_COLLECTION_NAMES = [
  'vars',
  'commands',
  'mcpServers',
  'skills',
  'agents',
  'kiloCommands',
  'instructions',
] as const;

export type ProfileCollectionName = (typeof PROFILE_COLLECTION_NAMES)[number];

const TAB_COLLECTIONS: Record<string, ProfileCollectionName> = {
  vars: 'vars',
  commands: 'commands',
  mcps: 'mcpServers',
  skills: 'skills',
  agents: 'agents',
  'kilo-commands': 'kiloCommands',
  instructions: 'instructions',
};

/** Return the single collection fetched for an active profile editor tab, or null for overview/import. */
export function getActiveProfileCollection(tab: string): ProfileCollectionName | null {
  return TAB_COLLECTIONS[tab] ?? null;
}
