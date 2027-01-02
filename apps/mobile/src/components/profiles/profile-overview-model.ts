/**
 * Pure view-model helpers for the profile Overview screen.
 *
 * No React and no React Native imports: every function here is unit-tested
 * directly in `profile-overview-model.test.ts`. The screen owns rendering; this
 * module owns the default-row copy selection, the delete failure
 * classification, and the three section rows the Overview lists.
 */

import { readTrpcErrorField } from '@/lib/trpc-error';

/**
 * Copy for the default row's subtitle. An org-owned profile explains the
 * organization rule; a personal profile explains the personal rule.
 */
export function defaultDescriptionKey(isOrgOwned: boolean): string {
  return isOrgOwned
    ? 'profiles.organizationDefaultDescription'
    : 'profiles.personalDefaultDescription';
}

export type DeleteErrorKind = 'blocked' | 'failed';

/**
 * Classify a failed profile delete. The server refuses a delete with
 * `PRECONDITION_FAILED` when a webhook trigger still references the profile
 * (`agent-profiles-router.ts`); anything else is a plain failure.
 */
export function deleteErrorMessage(error: unknown): DeleteErrorKind {
  const code = readTrpcErrorField(error, 'code');
  return code === 'PRECONDITION_FAILED' ? 'blocked' : 'failed';
}

/**
 * The counts the Overview lists. Structural, so a test needs no tRPC type: the
 * server's `agentProfiles.overview` supplies them without transferring the
 * collections themselves.
 */
export type ProfileOverviewCounts = {
  varCount: number;
  commandCount: number;
  kiloCommandCount: number;
  mcpServerCount: number;
  skillCount: number;
  instructionCount: number;
  agentCount: number;
};

/** Single enumeration of Overview sections (web editor tab order). */
export const OVERVIEW_SECTION_CATALOG = [
  { key: 'variables', titleKey: 'profiles.variablesTitle', countField: 'varCount' },
  { key: 'commands', titleKey: 'profiles.commandsTitle', countField: 'commandCount' },
  {
    key: 'slashCommands',
    titleKey: 'profiles.slashCommands.title',
    countField: 'kiloCommandCount',
  },
  { key: 'mcp', titleKey: 'profiles.mcp.title', countField: 'mcpServerCount' },
  { key: 'skills', titleKey: 'profiles.skillsTitle', countField: 'skillCount' },
  { key: 'instructions', titleKey: 'profiles.instructionsTitle', countField: 'instructionCount' },
  { key: 'agents', titleKey: 'profiles.agents.title', countField: 'agentCount' },
] as const satisfies readonly Readonly<{
  key: string;
  titleKey: string;
  countField: keyof ProfileOverviewCounts;
}>[];

export type OverviewSectionKey = (typeof OVERVIEW_SECTION_CATALOG)[number]['key'];

/** One navigable section row: its route key, catalog title, and item count. */
export type OverviewSectionRow = Readonly<{
  key: OverviewSectionKey;
  titleKey: string;
  count: number;
}>;

/**
 * Remount key for the uncontrolled metadata form. It changes when the profile
 * identity or the metadata the form seeds changes, so a refetch triggered by
 * something else — the default toggle invalidates the detail query — keeps the
 * mounted form and the user's unsaved name/description edits. `updatedAt` is
 * unusable here: the server bumps it on every write, including the default
 * toggle. Name and description are trimmed the way `ProfileMetadataForm`
 * compares saved metadata, so whitespace-only server differences do not
 * discard the draft.
 */
export function metadataFormKey(profile: {
  id: string;
  name: string;
  description: string | null;
}): string {
  return JSON.stringify([profile.id, profile.name.trim(), (profile.description ?? '').trim()]);
}

/**
 * The Overview section rows, always in catalog order so the screen's layout
 * never depends on the counts.
 */
export function overviewSectionRows(counts: ProfileOverviewCounts): OverviewSectionRow[] {
  return OVERVIEW_SECTION_CATALOG.map(section => ({
    key: section.key,
    titleKey: section.titleKey,
    count: counts[section.countField],
  }));
}
