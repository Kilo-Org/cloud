'use client';

import { Suspense, lazy, useState, useMemo, useEffect } from 'react';
import {
  Layers,
  ChevronDown,
  Check,
  Plus,
  FolderCog,
  X,
  ArrowLeft,
  Zap,
  Loader2,
  AlertCircle,
} from 'lucide-react';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import {
  contextSegmentClassName,
  interactiveContextSegmentClassName,
  SegmentText,
} from '@/components/cloud-agent-next/session-context-segments';
import type { ProfileOwnerType, ProfileSummaryWithOwner } from '@/hooks/useCloudAgentProfiles';
import { useSessionProfileLayers } from '@/hooks/useSessionProfileLayers';
import { useCloudAgentSettingsDeepLink } from '@/components/cloud-agent-next/settings/useCloudAgentSettingsDeepLink';

const ProfilesListDialog = lazy(() =>
  import('./ProfilesListDialog').then(module => ({
    default: module.ProfilesListDialog,
  }))
);

function ProfilesListDialogLoading() {
  return (
    <div
      role="status"
      className="bg-background/80 fixed inset-0 z-50 flex items-center justify-center text-sm"
    >
      Loading profiles…
    </div>
  );
}

type ProfilesSection = 'profiles' | 'personal-profiles';

function profileSection(
  organizationId: string | undefined,
  owner: ProfileOwnerType
): ProfilesSection {
  return organizationId && owner === 'user' ? 'personal-profiles' : 'profiles';
}

type ProfilePickerPopoverProps = {
  organizationId?: string;
  currentUserId?: string;
  selectedOverrideProfileId: string | null;
  onOverrideProfileSelect: (id: string | null) => void;
  repoFullName?: string;
  platform?: 'github' | 'gitlab';
  /** The session's environment. A V2 environment skips the repo binding; the effective default still applies. */
  environment?: { repositories?: unknown } | null;
};

export function ProfilePickerPopover({
  organizationId,
  currentUserId,
  selectedOverrideProfileId,
  onOverrideProfileSelect,
  repoFullName,
  platform,
  environment,
}: ProfilePickerPopoverProps) {
  const [open, setOpen] = useState(false);
  const [pickingOverride, setPickingOverride] = useState(false);
  const [showManageProfiles, setShowManageProfiles] = useState(false);
  const [hasOpenedManageProfiles, setHasOpenedManageProfiles] = useState(false);
  const [targetSection, setTargetSection] = useState<ProfilesSection>('profiles');
  const [openToNewProfile, setOpenToNewProfile] = useState(false);
  const [editProfileId, setEditProfileId] = useState<string | null>(null);
  const { setSection, clearSection } = useCloudAgentSettingsDeepLink();

  // Reset override-picker mode whenever the popover closes.
  useEffect(() => {
    if (!open) setPickingOverride(false);
  }, [open]);

  const openManageProfiles = (section: ProfilesSection) => {
    setTargetSection(section);
    setShowManageProfiles(true);
    setHasOpenedManageProfiles(true);
    setSection(section);
  };

  const closeManageProfiles = () => {
    setShowManageProfiles(false);
    setOpenToNewProfile(false);
    setEditProfileId(null);
    clearSection();
  };

  const openEditDialog = (profile: ProfileSummaryWithOwner) => {
    setOpen(false);
    setOpenToNewProfile(false);
    setEditProfileId(profile.id);
    openManageProfiles(profileSection(organizationId, profile.ownerType));
  };

  const {
    allProfiles,
    profilesData,
    profilesLoading,
    profilesError,
    refetchProfiles,
    layers,
    baseProfile,
    topProfile,
  } = useSessionProfileLayers({
    organizationId,
    selectedOverrideProfileId,
    repoFullName,
    platform,
    environment,
  });
  const topSource = layers.top?.source ?? null;

  // Profiles offered as override candidates. The base profile is omitted
  // because picking it would dedupe to a no-op in `resolveProfileLayers`.
  const overrideCandidates = useMemo(
    () => allProfiles.filter(p => p.id !== layers.base?.profileId),
    [allProfiles, layers.base]
  );

  const chipName = topProfile?.name ?? baseProfile?.name ?? null;

  function formatCounts(profile: ProfileSummaryWithOwner) {
    return [
      profile.varCount > 0 && `${profile.varCount} vars`,
      profile.mcpServerCount > 0 && `${profile.mcpServerCount} MCP`,
      profile.skillCount > 0 && `${profile.skillCount} skills`,
      profile.kiloCommandCount > 0 && `${profile.kiloCommandCount} cmds`,
    ]
      .filter(Boolean)
      .join(' · ');
  }

  return (
    <>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <button
            type="button"
            className={cn(
              contextSegmentClassName,
              interactiveContextSegmentClassName,
              open && 'bg-muted/60 text-foreground'
            )}
          >
            <Layers className="size-3.5 shrink-0" aria-hidden="true" />
            {chipName ? (
              <SegmentText className="max-w-48 font-medium">{chipName}</SegmentText>
            ) : (
              <span>No profile</span>
            )}
            <ChevronDown className="h-3 w-3 shrink-0 opacity-50" />
          </button>
        </PopoverTrigger>

        <PopoverContent className="w-80 p-3" align="end" sideOffset={6}>
          {pickingOverride ? (
            <OverridePickerView
              candidates={overrideCandidates}
              selectedOverrideProfileId={selectedOverrideProfileId}
              formatCounts={formatCounts}
              onSelect={id => {
                onOverrideProfileSelect(id);
                setPickingOverride(false);
              }}
              onBack={() => setPickingOverride(false)}
            />
          ) : (
            <ActiveProfileView
              baseProfile={baseProfile}
              topProfile={topProfile}
              topSource={topSource}
              allProfiles={allProfiles}
              selectedOverrideProfileId={selectedOverrideProfileId}
              isLoading={profilesLoading}
              isError={!!profilesError && !profilesData}
              onRetry={() => {
                void refetchProfiles();
              }}
              overrideCandidatesCount={overrideCandidates.length}
              formatCounts={formatCounts}
              onEditProfile={openEditDialog}
              onStartPickOverride={() => setPickingOverride(true)}
              onRemoveOverride={() => onOverrideProfileSelect(null)}
              onSelectProfile={id => {
                onOverrideProfileSelect(id);
                setOpen(false);
              }}
            />
          )}

          <div className="my-3 border-t" />

          <div className="flex gap-2">
            <button
              className="flex flex-1 cursor-pointer items-center gap-1.5 rounded-md border px-2 py-1.5 text-xs transition-colors hover:bg-accent"
              onClick={() => {
                setOpen(false);
                setOpenToNewProfile(true);
                openManageProfiles(profileSection(organizationId, 'user'));
              }}
            >
              <Plus className="h-3 w-3 shrink-0" />
              New profile
            </button>
            <button
              className="flex flex-1 cursor-pointer items-center gap-1.5 rounded-md border px-2 py-1.5 text-xs transition-colors hover:bg-accent"
              onClick={() => {
                setOpen(false);
                setOpenToNewProfile(false);
                openManageProfiles('profiles');
              }}
            >
              <FolderCog className="h-3 w-3 shrink-0" />
              Manage profiles...
            </button>
          </div>
        </PopoverContent>
      </Popover>

      {(showManageProfiles || hasOpenedManageProfiles) && (
        <Suspense fallback={showManageProfiles ? <ProfilesListDialogLoading /> : null}>
          <ProfilesListDialog
            organizationId={organizationId}
            currentUserId={currentUserId}
            initialSection={targetSection}
            open={showManageProfiles}
            onOpenChange={nextOpen => {
              if (nextOpen) {
                openManageProfiles(targetSection);
                return;
              }
              closeManageProfiles();
            }}
            onSectionChange={setSection}
            onProfileSelect={id => {
              onOverrideProfileSelect(id);
              closeManageProfiles();
            }}
            openToNewProfile={openToNewProfile}
            initialSelectedProfileId={editProfileId}
          />
        </Suspense>
      )}
    </>
  );
}

type PickerRowProps = {
  label: string;
  meta?: string;
  isSelected: boolean;
  onClick: () => void;
};

function PickerRow({ label, meta, isSelected, onClick }: PickerRowProps) {
  return (
    <button
      type="button"
      aria-pressed={isSelected}
      className={cn(
        'flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-sm transition-colors',
        'hover:bg-accent text-left',
        isSelected && 'text-foreground'
      )}
      onClick={onClick}
    >
      <span className="flex h-4 w-4 shrink-0 items-center justify-center">
        {isSelected && <Check className="text-primary h-3 w-3" aria-hidden="true" />}
      </span>
      <span className={cn('flex-1', isSelected ? 'font-medium' : 'text-muted-foreground')}>
        {label}
      </span>
      {meta && <span className="text-muted-foreground shrink-0 text-xs">{meta}</span>}
    </button>
  );
}

type ActiveProfileViewProps = {
  baseProfile: ProfileSummaryWithOwner | null;
  topProfile: ProfileSummaryWithOwner | null;
  topSource: 'repo-binding' | 'default' | 'explicit' | null;
  allProfiles: ProfileSummaryWithOwner[];
  selectedOverrideProfileId: string | null;
  /** The profiles query is still resolving; show a loading row, never the empty state. */
  isLoading: boolean;
  /** The profiles query failed; offer a retry instead of the empty state. */
  isError: boolean;
  onRetry: () => void;
  overrideCandidatesCount: number;
  formatCounts: (p: ProfileSummaryWithOwner) => string;
  onEditProfile: (profile: ProfileSummaryWithOwner) => void;
  onStartPickOverride: () => void;
  onRemoveOverride: () => void;
  onSelectProfile: (id: string | null) => void;
};

function ActiveProfileView({
  baseProfile,
  topProfile,
  topSource,
  allProfiles,
  selectedOverrideProfileId,
  isLoading,
  isError,
  onRetry,
  overrideCandidatesCount,
  formatCounts,
  onEditProfile,
  onStartPickOverride,
  onRemoveOverride,
  onSelectProfile,
}: ActiveProfileViewProps) {
  // The list is still resolving — never claim the user has no profiles.
  if (isLoading) {
    return (
      <div className="text-muted-foreground flex min-h-24 items-center justify-center gap-2 text-xs">
        <Loader2 className="h-3.5 w-3.5 animate-spin" />
        Loading profiles…
      </div>
    );
  }

  // A failed list request is retryable — never present it as "no profiles".
  if (isError) {
    return (
      <div className="flex min-h-24 flex-col items-center justify-center gap-2 text-xs">
        <p className="text-destructive flex items-center gap-1.5">
          <AlertCircle className="h-3.5 w-3.5" />
          Could not load profiles.
        </p>
        <Button variant="outline" size="sm" onClick={onRetry} className="h-7 px-2 text-xs">
          Retry
        </Button>
      </div>
    );
  }

  // Nothing selected at all and no profiles exist.
  if (!baseProfile && !topProfile && allProfiles.length === 0) {
    return (
      <p className="text-muted-foreground text-xs">
        No profiles yet. Create one to add environment variables, MCP servers, and skills.
      </p>
    );
  }

  // No base and no top, but profiles exist — show the picker list directly so
  // the user can select one with a single click. "No profile" stays the first
  // row so the current (unset) choice is visible and can be kept.
  if (!baseProfile && !topProfile) {
    return (
      <>
        <p className="text-muted-foreground mb-2 text-[10px] font-semibold uppercase tracking-wider">
          Pick a profile
        </p>
        <div className="max-h-48 space-y-0.5 overflow-y-auto">
          <PickerRow
            label="No profile"
            isSelected={!selectedOverrideProfileId}
            onClick={() => onSelectProfile(null)}
          />
          {allProfiles.map(profile => (
            <PickerRow
              key={profile.id}
              label={profile.name}
              meta={formatCounts(profile)}
              isSelected={profile.id === selectedOverrideProfileId}
              onClick={() => onSelectProfile(profile.id)}
            />
          ))}
        </div>
      </>
    );
  }

  // The profile the user sees as "active" — top takes precedence over base.
  const active = topProfile ?? baseProfile;
  if (!active) return null;

  // An explicit pick is what the user can change/remove for this task.
  const isExplicit = topSource === 'explicit';
  // Show "override" badge only when the explicit pick is layered on a base.
  const isOverridingBase = isExplicit && !!baseProfile;
  // When only the base is showing (no top), badge it as "repo" — distinct from
  // the default case which is the expected baseline and unbadged.
  const badgeLabel = isOverridingBase ? 'override' : !topProfile && baseProfile ? 'repo' : null;

  return (
    <>
      <p className="text-muted-foreground mb-2 text-[10px] font-semibold uppercase tracking-wider">
        Active profile
      </p>

      <div className="overflow-hidden rounded-lg border">
        <div className="bg-accent/10 hover:bg-accent/30 flex items-center gap-2 p-3 transition-colors">
          <Layers className="text-primary h-3.5 w-3.5 shrink-0" />
          <button
            type="button"
            onClick={() => onEditProfile(active)}
            className="min-w-0 flex-1 cursor-pointer text-left"
            title="Edit profile"
          >
            <div className="truncate text-sm font-medium">{active.name}</div>
            {formatCounts(active) && (
              <div className="text-muted-foreground text-xs">{formatCounts(active)}</div>
            )}
          </button>
          {badgeLabel && (
            <span className="text-muted-foreground border-muted-foreground/30 shrink-0 rounded border px-1.5 py-0.5 text-[10px]">
              {badgeLabel}
            </span>
          )}
          {isExplicit && (
            <button
              type="button"
              onClick={onRemoveOverride}
              className="text-muted-foreground hover:bg-accent hover:text-foreground shrink-0 cursor-pointer rounded p-0.5 transition-colors"
              title={isOverridingBase ? 'Remove override' : 'Clear profile'}
              aria-label={isOverridingBase ? 'Remove override' : 'Clear profile'}
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>

        {/* When two layers are active, show the base underneath so the user
            knows what the top is layered on top of. The base is always the
            repo binding in the new model. */}
        {topProfile && baseProfile && (
          <button
            type="button"
            onClick={() => onEditProfile(baseProfile)}
            className="hover:bg-accent/30 block w-full cursor-pointer border-t border-dashed px-3 py-2 text-left transition-colors"
            title="Edit base profile"
          >
            <div className="text-muted-foreground flex items-center gap-2 text-xs">
              <span className="opacity-60">on top of</span>
              <span className="truncate font-medium">{baseProfile.name}</span>
              <span className="ml-auto shrink-0 text-[10px] opacity-60">repo</span>
            </div>
          </button>
        )}
      </div>

      {!isExplicit && overrideCandidatesCount > 0 && (
        <div className="mt-3">
          <button
            type="button"
            onClick={onStartPickOverride}
            className="hover:bg-accent flex w-full cursor-pointer items-center justify-center gap-1.5 rounded-md border px-2 py-1.5 text-xs transition-colors"
          >
            <Zap className="h-3 w-3 shrink-0" />
            Override for this task…
          </button>
        </div>
      )}
    </>
  );
}

type OverridePickerViewProps = {
  candidates: ProfileSummaryWithOwner[];
  selectedOverrideProfileId: string | null;
  formatCounts: (p: ProfileSummaryWithOwner) => string;
  onSelect: (id: string | null) => void;
  onBack: () => void;
};

function OverridePickerView({
  candidates,
  selectedOverrideProfileId,
  formatCounts,
  onSelect,
  onBack,
}: OverridePickerViewProps) {
  return (
    <>
      <div className="mb-2 flex items-center gap-2">
        <button
          type="button"
          onClick={onBack}
          className="text-muted-foreground hover:text-foreground -ml-1 cursor-pointer rounded p-0.5 transition-colors"
          title="Back"
          aria-label="Back"
        >
          <ArrowLeft className="h-3.5 w-3.5" />
        </button>
        <p className="text-muted-foreground text-[10px] font-semibold uppercase tracking-wider">
          Pick override
        </p>
      </div>

      {candidates.length > 0 ? (
        <div className="max-h-48 space-y-0.5 overflow-y-auto">
          <PickerRow
            label="None"
            isSelected={!selectedOverrideProfileId}
            onClick={() => onSelect(null)}
          />
          {candidates.map(profile => (
            <PickerRow
              key={profile.id}
              label={profile.name}
              meta={formatCounts(profile)}
              isSelected={profile.id === selectedOverrideProfileId}
              onClick={() => onSelect(profile.id === selectedOverrideProfileId ? null : profile.id)}
            />
          ))}
        </div>
      ) : (
        <p className="text-muted-foreground text-xs">No other profiles available.</p>
      )}
    </>
  );
}
