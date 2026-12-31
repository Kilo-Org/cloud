import { type ProfileLayerSource, resolveProfileLayers } from '@kilocode/app-shared/agent-profile';

import { type AgentProfileOwnerType } from '@/lib/hooks/agent-profile-types';
import {
  type ProfileCountCounts,
  type ProfileCountItem,
  profileCountItems,
} from '@/lib/profile-count-labels';

/**
 * Pure resolution of the session-start profile picker: which profile is shown,
 * which one is submitted, and which rows the picker offers.
 *
 * Delegates layer selection to the shared `resolveProfileLayers` in
 * `@kilocode/app-shared/agent-profile` — the same two-layer merge the server
 * and the web picker use.
 */

/**
 * One profile as the picker and the chip render it. The count fields are the
 * server's whole `ProfileSummary` set, so every surface that summarizes a
 * profile reads the same numbers through `profileCountItems`.
 */
export type SessionProfilePickerProfile = ProfileCountCounts & {
  id: string;
  name: string;
  /**
   * The owner tag `agentProfiles.listCombined` carries. `agentProfiles.list`
   * leaves it off, and an untagged row is personal — the rule
   * `profileOwnerType` applies to every profile list.
   */
  ownerType?: AgentProfileOwnerType;
};

export type SessionProfilePickerInput<
  P extends SessionProfilePickerProfile = SessionProfilePickerProfile,
> = {
  profiles: readonly P[];
  /** The profile bound to the target repo, when the caller knows it. */
  repoBindingProfileId: string | null;
  /** The effective default for the context (personal default beats org default). */
  effectiveDefaultProfileId: string | null;
  /** The profile the user picked for this task, or null for the default. */
  selectedOverrideProfileId: string | null;
};

export type SessionProfilePickerState<
  P extends SessionProfilePickerProfile = SessionProfilePickerProfile,
> = {
  /** The repo-bound profile, when present. */
  baseProfile: P | null;
  /** The applied top layer: the explicit pick, else the effective default. */
  topProfile: P | null;
  /** The active profile's name, or null when no profile applies. */
  chipName: string | null;
  /**
   * The active layer pair's non-zero counts, in the canonical order (vars, MCP,
   * skills, slash commands, setup commands, agents). The caller localizes them;
   * empty when nothing is configured.
   */
  chipCountItems: ProfileCountItem[];
  /** Where the top layer came from, or null when none applies. */
  topSource: ProfileLayerSource | null;
  /** True when the top layer is the user's explicit pick. */
  hasOverride: boolean;
  /** The id the create call should submit: the valid override, else the default. */
  selectedProfileId: string | null;
  /**
   * True when the user picked an override that no longer resolves to a
   * profile. The screen shows attention and submits with no override id.
   */
  overrideNeedsAttention: boolean;
  /** Rows the picker offers: every profile except the base. */
  candidates: P[];
};

/** The three candidate ids the layer resolver weighs. */
export type SessionProfileLayerIdsInput = {
  repoBindingProfileId: string | null;
  effectiveDefaultProfileId: string | null;
  explicitOverrideProfileId: string | null;
};

/** The resolved two-layer stack, as ids. */
export type SessionProfileLayerIds = {
  baseProfileId: string | null;
  topProfileId: string | null;
  topSource: ProfileLayerSource | null;
};

/**
 * Resolve the repo base and the top layer from the three candidate ids,
 * dropping a top that duplicates the base (the shared resolver's rule).
 */
export function resolveSessionProfileLayerIds({
  repoBindingProfileId,
  effectiveDefaultProfileId,
  explicitOverrideProfileId,
}: Readonly<SessionProfileLayerIdsInput>): SessionProfileLayerIds {
  const { base, top } = resolveProfileLayers({
    repoBindingProfileId,
    effectiveDefaultProfileId,
    explicitOverrideProfileId,
  });
  return {
    baseProfileId: base?.profileId ?? null,
    topProfileId: top?.profileId ?? null,
    topSource: top?.source ?? null,
  };
}

/**
 * The active pair's counts, in the canonical order: vars take the larger layer
 * (they merge), every other collection adds. Both layers feed the same count
 * source, so the pair and a single profile never disagree on order or on which
 * fields they read.
 */
function activeCountItems(
  base: SessionProfilePickerProfile | null,
  top: SessionProfilePickerProfile | null
): ProfileCountItem[] {
  return profileCountItems({
    varCount: Math.max(base?.varCount ?? 0, top?.varCount ?? 0),
    mcpServerCount: (base?.mcpServerCount ?? 0) + (top?.mcpServerCount ?? 0),
    skillCount: (base?.skillCount ?? 0) + (top?.skillCount ?? 0),
    kiloCommandCount: (base?.kiloCommandCount ?? 0) + (top?.kiloCommandCount ?? 0),
    commandCount: (base?.commandCount ?? 0) + (top?.commandCount ?? 0),
    agentCount: (base?.agentCount ?? 0) + (top?.agentCount ?? 0),
  });
}

export function resolveSessionProfilePicker<P extends SessionProfilePickerProfile>(
  input: SessionProfilePickerInput<P>
): SessionProfilePickerState<P> {
  const { profiles } = input;
  const { baseProfileId, topProfileId, topSource } = resolveSessionProfileLayerIds({
    repoBindingProfileId: input.repoBindingProfileId,
    effectiveDefaultProfileId: input.effectiveDefaultProfileId,
    explicitOverrideProfileId: input.selectedOverrideProfileId,
  });

  const baseProfile =
    baseProfileId === null
      ? null
      : (profiles.find(profile => profile.id === baseProfileId) ?? null);
  const topProfile =
    topProfileId === null ? null : (profiles.find(profile => profile.id === topProfileId) ?? null);

  // The user picked an id the list does not contain: never submit it again.
  const overrideNeedsAttention =
    input.selectedOverrideProfileId !== null && topProfile === null && topSource === 'explicit';

  const selectedProfileId = overrideNeedsAttention
    ? null
    : (topProfile?.id ?? baseProfile?.id ?? null);

  return {
    baseProfile,
    topProfile,
    chipName: topProfile?.name ?? baseProfile?.name ?? null,
    chipCountItems: activeCountItems(baseProfile, topProfile),
    topSource,
    hasOverride: topSource === 'explicit' && topProfile !== null,
    selectedProfileId,
    overrideNeedsAttention,
    candidates: profiles.filter(profile => profile.id !== baseProfile?.id),
  };
}
