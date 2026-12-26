import { type Href, useLocalSearchParams } from 'expo-router';
import { Fragment, type ReactNode } from 'react';

import { InvalidRouteState } from '@/components/invalid-route-state';
import { useLeaveStaleProfileScope } from '@/lib/hooks/use-leave-stale-profile-scope';
import { useRepairProfileRouteStack } from '@/lib/hooks/use-repair-profile-route-stack';
import { getProfilesPath, type ProfileManagementStack } from '@/lib/profile-agent-navigation';
import { SECTION_PARENTS } from '@/lib/profile-route-stack';
import { parseParam } from '@/lib/route-params';

type ProfileSectionPath = (
  profileId: string,
  organizationId: string | undefined,
  stack: ProfileManagementStack
) => Href;

type ProfileSectionScope = {
  profileId: string;
  organizationId: string | undefined;
  backFallback: Href;
};

type ProfileSectionRouteProps = {
  stack: ProfileManagementStack;
  selfPath: ProfileSectionPath;
  keyByScope?: boolean;
  children: (scope: ProfileSectionScope) => ReactNode;
};

export function ProfileSectionRoute({
  stack,
  selfPath,
  keyByScope = false,
  children,
}: Readonly<ProfileSectionRouteProps>) {
  const { profileId: rawProfileId, organizationId: rawOrganizationId } = useLocalSearchParams<{
    profileId: string;
    organizationId?: string;
  }>();
  const profileId = parseParam(rawProfileId);
  const organizationId = parseParam(rawOrganizationId) ?? undefined;
  const staleScope = useLeaveStaleProfileScope(organizationId, stack);
  const backFallback = getProfilesPath(stack);
  // A link that arrives without the profiles list and the overview beneath it
  // rebuilds them, so Back steps through the profile screens instead of stopping
  // at the profiles list or leaving the profile tree.
  useRepairProfileRouteStack({
    profileId,
    organizationId,
    parents: SECTION_PARENTS,
    self: profileId === null ? backFallback : selfPath(profileId, organizationId, stack),
    stack,
  });
  if (profileId === null) {
    return <InvalidRouteState backTo={backFallback} />;
  }
  if (staleScope) {
    return null;
  }
  const key = keyByScope ? `${organizationId ?? 'personal'}:${profileId}` : undefined;
  return <Fragment key={key}>{children({ profileId, organizationId, backFallback })}</Fragment>;
}
