'use client';

import { SlidersHorizontal } from 'lucide-react';
import {
  buildProfileConfigIndicatorState as buildSharedProfileConfigIndicatorState,
  type BuildProfileConfigIndicatorStateInput as SharedBuildProfileConfigIndicatorStateInput,
  type ProfileConfigIndicatorLayer,
  type ProfileConfigIndicatorKind,
} from '@kilocode/app-shared/agent-profile';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';

type ConfigLayer = {
  label: string;
  detail?: string;
};

type ProfileConfigIndicatorState = {
  label: 'Profile active' | 'Profiles active' | 'Custom config active' | 'Config needs attention';
  layers: ConfigLayer[];
  needsAttention: boolean;
};

export type BuildProfileConfigIndicatorStateInput = SharedBuildProfileConfigIndicatorStateInput;

const PROFILE_CONFIG_INDICATOR_LABELS = {
  'profile-active': 'Profile active',
  'profiles-active': 'Profiles active',
  'custom-config-active': 'Custom config active',
  'config-needs-attention': 'Config needs attention',
} satisfies Record<ProfileConfigIndicatorKind, ProfileConfigIndicatorState['label']>;

function toConfigLayer(layer: ProfileConfigIndicatorLayer): ConfigLayer {
  switch (layer.kind) {
    case 'repo-profile': {
      return { label: 'Repo profile', detail: layer.profileName };
    }
    case 'selected-profile': {
      return { label: 'Selected profile', detail: layer.profileName };
    }
    case 'manual-overrides': {
      const manualLayers: string[] = [];
      if (layer.hasManualEnvVars) {
        manualLayers.push('environment variables');
      }
      if (layer.hasManualSetupCommands) {
        manualLayers.push('setup commands');
      }
      return { label: 'Manual overrides', detail: manualLayers.join(' and ') };
    }
    case 'repo-profile-attention': {
      return { label: 'Repo profile', detail: 'Open Settings to review' };
    }
    case 'profile-selection-attention': {
      return { label: 'Profile selection', detail: 'Open Settings to review' };
    }
    default: {
      const exhaustive: never = layer;
      throw new Error(`Unhandled profile indicator layer: ${JSON.stringify(exhaustive)}`);
    }
  }
}

export function buildProfileConfigIndicatorState(
  input: BuildProfileConfigIndicatorStateInput
): ProfileConfigIndicatorState | null {
  const state = buildSharedProfileConfigIndicatorState(input);
  if (state === null) {
    return null;
  }
  return {
    label: PROFILE_CONFIG_INDICATOR_LABELS[state.kind],
    layers: state.layers.map(toConfigLayer),
    needsAttention: state.needsAttention,
  };
}

type ProfileConfigIndicatorProps = {
  state: ProfileConfigIndicatorState | null;
  onOpenSettings: () => void;
  className?: string;
};

export function ProfileConfigIndicator({
  state,
  onOpenSettings,
  className,
}: ProfileConfigIndicatorProps) {
  if (!state) return null;

  const accessibleLayerText = state.layers
    .map(layer => (layer.detail ? `${layer.label}: ${layer.detail}` : layer.label))
    .join(', ');
  const accessibleLabel = `${state.label}. ${accessibleLayerText}. Open Settings to inspect or edit.`;

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          onClick={onOpenSettings}
          aria-label={accessibleLabel}
          className={cn(
            'focus-visible:ring-ring inline-flex items-center gap-1.5 rounded-full border border-border/70 bg-muted/40 px-2.5 py-1 text-sm text-foreground transition-colors hover:bg-muted/60 focus-visible:ring-2 focus-visible:outline-none',
            state.needsAttention &&
              'border-amber-500/40 bg-amber-500/10 text-amber-400 hover:bg-amber-500/15 hover:text-amber-300',
            className
          )}
        >
          <SlidersHorizontal className="h-3.5 w-3.5" />
          <span>{state.label}</span>
        </button>
      </TooltipTrigger>
      <TooltipContent side="top" align="end" className="max-w-72 space-y-1 text-left">
        <p className="font-medium">{state.label}</p>
        {state.layers.map(layer => (
          <p key={`${layer.label}-${layer.detail ?? ''}`}>
            {layer.label}
            {layer.detail ? `: ${layer.detail}` : ''}
          </p>
        ))}
        <p className="opacity-80">Open Settings to inspect or edit.</p>
      </TooltipContent>
    </Tooltip>
  );
}
