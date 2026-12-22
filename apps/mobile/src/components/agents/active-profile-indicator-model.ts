/**
 * Pure state for the active-profile indicator. Maps the shared profile
 * configuration indicator state machine (`@kilocode/app-shared/agent-profile`)
 * to the mobile copy keys, so web and mobile agree on when a profile is
 * active, when manual config is layered on top, and when the configuration
 * needs attention.
 */

import {
  buildProfileConfigIndicatorState,
  type BuildProfileConfigIndicatorStateInput,
  type ProfileConfigIndicatorKind,
  type ProfileConfigIndicatorLayer,
} from '@kilocode/app-shared/agent-profile';

export const ACTIVE_PROFILE_INDICATOR_KEYS = {
  profileActive: 'agentChat.newSession.profileActive',
  profilesActive: 'agentChat.newSession.profilesActive',
  customConfigActive: 'agentChat.newSession.customConfigActive',
  configNeedsAttention: 'agentChat.newSession.configNeedsAttention',
  repoProfile: 'agentChat.newSession.repoProfile',
  selectedProfile: 'agentChat.newSession.selectedProfile',
  manualOverrides: 'agentChat.newSession.manualOverrides',
  manualEnvVars: 'profiles.variablesTitle',
  manualSetupCommands: 'profiles.commandsTitle',
  openSettingsToReview: 'agentChat.newSession.openSettingsToReview',
  profileSelection: 'agentChat.newSession.profileSelection',
} as const;

type ActiveProfileIndicatorKind = ProfileConfigIndicatorKind;

export type ActiveProfileIndicatorLayer = {
  /** i18n key for the layer's label. */
  labelKey: string;
  /** A raw detail value (a profile name), when the layer has one. */
  detail?: string;
  /** i18n keys whose translated labels form the detail (manual overrides). */
  detailKeys?: string[];
};

export type ActiveProfileIndicatorState = {
  kind: ActiveProfileIndicatorKind;
  labelKey: string;
  layers: ActiveProfileIndicatorLayer[];
  needsAttention: boolean;
};

export type BuildActiveProfileIndicatorStateInput = BuildProfileConfigIndicatorStateInput;

const K = ACTIVE_PROFILE_INDICATOR_KEYS;

const LABEL_KEYS = {
  'profile-active': K.profileActive,
  'profiles-active': K.profilesActive,
  'custom-config-active': K.customConfigActive,
  'config-needs-attention': K.configNeedsAttention,
} satisfies Record<ProfileConfigIndicatorKind, string>;

function toIndicatorLayer(layer: ProfileConfigIndicatorLayer): ActiveProfileIndicatorLayer {
  switch (layer.kind) {
    case 'repo-profile': {
      return { labelKey: K.repoProfile, detail: layer.profileName };
    }
    case 'selected-profile': {
      return { labelKey: K.selectedProfile, detail: layer.profileName };
    }
    case 'manual-overrides': {
      const detailKeys: string[] = [];
      if (layer.hasManualEnvVars) {
        detailKeys.push(K.manualEnvVars);
      }
      if (layer.hasManualSetupCommands) {
        detailKeys.push(K.manualSetupCommands);
      }
      return { labelKey: K.manualOverrides, detailKeys };
    }
    case 'repo-profile-attention': {
      return { labelKey: K.repoProfile, detailKeys: [K.openSettingsToReview] };
    }
    case 'profile-selection-attention': {
      return { labelKey: K.profileSelection, detailKeys: [K.openSettingsToReview] };
    }
    default: {
      const exhaustive: never = layer;
      throw new Error(`Unhandled profile indicator layer: ${JSON.stringify(exhaustive)}`);
    }
  }
}

export function buildActiveProfileIndicatorState(
  input: BuildActiveProfileIndicatorStateInput
): ActiveProfileIndicatorState | null {
  const state = buildProfileConfigIndicatorState(input);
  if (state === null) {
    return null;
  }
  return {
    kind: state.kind,
    labelKey: LABEL_KEYS[state.kind],
    layers: state.layers.map(toIndicatorLayer),
    needsAttention: state.needsAttention,
  };
}
