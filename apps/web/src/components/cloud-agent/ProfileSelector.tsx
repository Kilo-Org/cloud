'use client';

import { Fragment, memo, useState } from 'react';
import {
  FolderCog,
  Star,
  Settings,
  AlertCircle,
  Loader2,
  Building,
  User,
  GitBranch,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  buildProfileSelectorModel,
  type ProfileSelectorProfile,
} from '@kilocode/app-shared/agent-profile';
import {
  useProfiles,
  useCombinedProfiles,
  useProfileSelectorSummaries,
  type ProfileSummaryWithOwner,
} from '@/hooks/useCloudAgentProfiles';
import { ProfilesListDialog } from './ProfilesListDialog';

type ProfileSelectorProps = {
  organizationId?: string;
  currentUserId?: string;
  selectedProfileId: string | null;
  onProfileSelect: (profileId: string | null) => void;
  onProfileApplied?: (profile: ProfileSummaryWithOwner) => void;
  onRepoDefaultsClick?: () => void;
  disabled?: boolean;
  /**
   * When true and in org context, only show organization profiles (hide personal profiles).
   * Use this for features that don't support personal profiles in org context (e.g., webhook triggers).
   */
  orgProfilesOnly?: boolean;
  emptyLabel?: string;
  savedSelectionLabel?: string;
};

export const ProfileSelector = memo(function ProfileSelector({
  organizationId,
  currentUserId,
  selectedProfileId,
  onProfileSelect,
  onProfileApplied,
  onRepoDefaultsClick,
  disabled = false,
  orgProfilesOnly = false,
  emptyLabel = 'No profile',
  savedSelectionLabel,
}: ProfileSelectorProps) {
  const [showManageDialog, setShowManageDialog] = useState(false);
  const useOrgOnlySelectorQuery = !!organizationId && orgProfilesOnly && !onProfileApplied;

  const combinedQuery = useCombinedProfiles({
    organizationId: organizationId ?? '',
    enabled: !!organizationId && !useOrgOnlySelectorQuery,
  });
  const selectorSummariesQuery = useProfileSelectorSummaries({
    organizationId: organizationId ?? '',
    enabled: useOrgOnlySelectorQuery,
  });
  const regularQuery = useProfiles({
    organizationId: undefined,
    enabled: !organizationId,
  });

  const isLoading = organizationId
    ? useOrgOnlySelectorQuery
      ? selectorSummariesQuery.isLoading
      : combinedQuery.isLoading
    : regularQuery.isLoading;
  const error = organizationId
    ? useOrgOnlySelectorQuery
      ? selectorSummariesQuery.error
      : combinedQuery.error
    : regularQuery.error;

  const orgProfiles: ProfileSummaryWithOwner[] = organizationId
    ? useOrgOnlySelectorQuery
      ? (selectorSummariesQuery.data ?? []).map(p => ({
          ...p,
          ownerType: 'organization' as const,
          mcpServerCount: 0,
          skillCount: 0,
          agentCount: 0,
          kiloCommandCount: 0,
          instructionCount: 0,
        }))
      : (combinedQuery.data?.orgProfiles ?? [])
    : [];
  const personalProfiles = organizationId
    ? orgProfilesOnly
      ? []
      : (combinedQuery.data?.personalProfiles ?? [])
    : (regularQuery.data ?? []).map(p => ({ ...p, ownerType: 'user' as const }));
  const effectiveDefaultId = organizationId
    ? useOrgOnlySelectorQuery
      ? (orgProfiles.find(p => p.isDefault)?.id ?? null)
      : (combinedQuery.data?.effectiveDefaultId ?? null)
    : null;
  const allProfiles = [...orgProfiles, ...personalProfiles];
  const selectorOrganizationId = organizationId || undefined;
  const { groups, selectedProfile, selectedIsEffectiveDefault } = buildProfileSelectorModel({
    organizationId: selectorOrganizationId,
    orgProfiles,
    personalProfiles,
    effectiveDefaultId,
    selectedProfileId,
  });

  const handleValueChange = (value: string) => {
    if (value === '__manage__') {
      setShowManageDialog(true);
      return;
    }
    if (value === '__repo_defaults__') {
      onRepoDefaultsClick?.();
      return;
    }
    if (value === '__none__') {
      onProfileSelect(null);
      return;
    }
    onProfileSelect(value);
    const profile = allProfiles.find(p => p.id === value);
    if (profile && onProfileApplied) {
      onProfileApplied(profile);
    }
  };

  if (error) {
    return (
      <Button variant="outline" size="sm" disabled className="text-destructive">
        <AlertCircle className="mr-2 h-4 w-4" />
        Failed to load profiles
      </Button>
    );
  }

  const renderProfileItem = (profile: ProfileSelectorProfile, isEffectiveDefault: boolean) => (
    <SelectItem key={profile.id} value={profile.id}>
      <div className="flex items-center gap-2">
        {profile.ownerType === 'organization' ? (
          <Building className="text-muted-foreground h-3 w-3 shrink-0" />
        ) : (
          <User className="text-muted-foreground h-3 w-3 shrink-0" />
        )}
        <span className="truncate">{profile.name}</span>
        {isEffectiveDefault && <Star className="text-primary h-3 w-3 shrink-0 fill-current" />}
        {(profile.varCount > 0 || profile.commandCount > 0) && (
          <span className="text-muted-foreground shrink-0 text-xs">
            ({profile.varCount} vars, {profile.commandCount} cmds)
          </span>
        )}
      </div>
    </SelectItem>
  );

  return (
    <>
      <Select
        value={selectedProfileId || '__none__'}
        onValueChange={handleValueChange}
        disabled={disabled || isLoading}
      >
        <SelectTrigger className="w-[200px]" size="sm">
          {isLoading ? (
            <div className="flex items-center gap-2">
              <Loader2 className="h-4 w-4 animate-spin" />
              <span>Loading...</span>
            </div>
          ) : (
            <SelectValue placeholder="No profile">
              <div className="flex items-center gap-2">
                {selectedProfile ? (
                  <>
                    {selectedProfile.ownerType === 'organization' ? (
                      <Building className="h-4 w-4 shrink-0" />
                    ) : (
                      <User className="h-4 w-4 shrink-0" />
                    )}
                    <span className="flex items-center gap-1 truncate">
                      {selectedProfile.name}
                      {selectedIsEffectiveDefault && (
                        <Star className="text-primary h-3 w-3 shrink-0 fill-current" />
                      )}
                    </span>
                  </>
                ) : (
                  <>
                    <FolderCog className="h-4 w-4 shrink-0" />
                    <span>
                      {selectedProfileId && savedSelectionLabel ? savedSelectionLabel : emptyLabel}
                    </span>
                  </>
                )}
              </div>
            </SelectValue>
          )}
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="__none__">
            <span className="text-muted-foreground">{emptyLabel}</span>
          </SelectItem>

          {groups.map(group => (
            <Fragment key={group.key}>
              <SelectSeparator />
              <SelectGroup>
                <SelectLabel>
                  {group.key === 'organization'
                    ? 'Organization Profiles'
                    : organizationId
                      ? 'Personal Profiles'
                      : 'Your Profiles'}
                </SelectLabel>
                {group.items.map(item => renderProfileItem(item.profile, item.isEffectiveDefault))}
              </SelectGroup>
            </Fragment>
          ))}

          <SelectSeparator />
          <SelectItem value="__manage__">
            <div className="flex items-center gap-2 font-medium">
              <Settings className="h-4 w-4" />
              Manage profiles...
            </div>
          </SelectItem>
          {onRepoDefaultsClick && (
            <SelectItem value="__repo_defaults__">
              <div className="flex items-center gap-2 font-medium">
                <GitBranch className="h-4 w-4" />
                Default profiles for repos...
              </div>
            </SelectItem>
          )}
        </SelectContent>
      </Select>

      <ProfilesListDialog
        organizationId={organizationId}
        currentUserId={currentUserId}
        orgProfilesOnly={orgProfilesOnly}
        open={showManageDialog}
        onOpenChange={setShowManageDialog}
        onProfileSelect={profileId => {
          onProfileSelect(profileId);
          setShowManageDialog(false);
        }}
      />
    </>
  );
});
