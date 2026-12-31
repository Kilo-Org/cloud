import { type ComponentProps, type ComponentType } from 'react';
import { useLocalSearchParams } from 'expo-router';

import { InvalidRouteState } from '@/components/invalid-route-state';
import { type NewProfileScreen } from '@/components/profiles/new-profile-screen';
import { PROFILE_OWNER_CHOICES } from '@/components/profiles/profile-owner-model';
import { type ProfileOverviewScreen } from '@/components/profiles/profile-overview-screen';
import { type RepoBindingsScreen } from '@/components/profiles/repo-bindings-screen';
import { useLeaveStaleProfileScope } from '@/lib/hooks/use-leave-stale-profile-scope';
import { useRepairProfileRouteStack } from '@/lib/hooks/use-repair-profile-route-stack';
import { useRetireCoveredSource } from '@/lib/navigation/retire-covered-source';
import {
  getNewProfilePath,
  getNewProfileRouteName,
  getProfileOverviewPath,
  getProfilesPath,
  getProfilesRouteName,
  getRepoBindingsPath,
  NEW_PROFILE_RETURNS,
  type ProfileManagementStack,
} from '@/lib/profile-agent-navigation';
import {
  EXTERNAL_OPENERS,
  LIST_CHILD_PARENTS,
  OVERVIEW_PARENTS,
  profileExternalOpener,
} from '@/lib/profile-route-stack';
import { parseParam } from '@/lib/route-params';

type ProfileOverviewScreenComponent = ComponentType<ComponentProps<typeof ProfileOverviewScreen>>;

type NewProfileScreenComponent = ComponentType<ComponentProps<typeof NewProfileScreen>>;

type RepoBindingsScreenComponent = ComponentType<ComponentProps<typeof RepoBindingsScreen>>;

/**
 * The profile overview route shared by both navigation Stacks. It parses the
 * route scope, leaves a stale organization scope, repairs the Stack beneath it,
 * and retires the covered create form for its own Stack. The route module
 * supplies its own screen so a Stack only loads the screen it renders.
 */
export function ProfileOverviewRoute({
  stack,
  screen: Screen,
}: Readonly<{ stack: ProfileManagementStack; screen: ProfileOverviewScreenComponent }>) {
  const { profileId: rawProfileId, organizationId: rawOrganizationId } = useLocalSearchParams<{
    profileId: string;
    organizationId?: string;
  }>();
  const profileId = parseParam(rawProfileId);
  const organizationId = parseParam(rawOrganizationId) ?? undefined;
  const staleScope = useLeaveStaleProfileScope(organizationId, stack);
  // A link that arrives without the profiles list beneath it rebuilds it, so
  // Back returns to the list instead of closing the Stack.
  useRepairProfileRouteStack({
    profileId,
    organizationId,
    parents: OVERVIEW_PARENTS,
    self:
      profileId === null
        ? getProfilesPath(stack)
        : getProfileOverviewPath(profileId, { organizationId, stack }),
    stack,
  });
  // The create hand-off pushes this overview and retires the form beneath it
  // from the form's own listener — which a covered screen never runs. This side
  // owns the retire instead: one reset that removes a create entry directly
  // beneath this overview, with the profiles list beneath the form.
  useRetireCoveredSource(getNewProfileRouteName(stack), getProfilesRouteName(stack));
  if (profileId === null) {
    return <InvalidRouteState backTo={getProfilesPath(stack)} />;
  }
  if (staleScope) {
    return null;
  }
  return <Screen profileId={profileId} organizationId={organizationId} stack={stack} />;
}

/**
 * The create screen shared by both navigation Stacks. A picker that opened it
 * asks for the owner its list shows (`owner`), for the organization that list
 * reads from (`organizationId`), and for the form to come back to it
 * (`returnTo=back`); a plain entry gets none of them.
 */
export function NewProfileRoute({
  stack,
  screen: Screen,
}: Readonly<{ stack: ProfileManagementStack; screen: NewProfileScreenComponent }>) {
  const {
    owner: rawOwner,
    returnTo: rawReturnTo,
    organizationId: rawOrganizationId,
  } = useLocalSearchParams<{ owner?: string; returnTo?: string; organizationId?: string }>();
  const owner = parseParam(rawOwner, PROFILE_OWNER_CHOICES) ?? undefined;
  const returnTo = parseParam(rawReturnTo, NEW_PROFILE_RETURNS) ?? undefined;
  const organizationId = parseParam(rawOrganizationId) ?? undefined;
  // A link that arrives without the profiles list beneath it rebuilds it, so
  // Back returns to the list instead of leaving the profile tree.
  useRepairProfileRouteStack({
    organizationId,
    parents: LIST_CHILD_PARENTS,
    self: getNewProfilePath(stack, { owner, returnTo, organizationId }),
    stack,
  });
  return (
    <Screen
      stack={stack}
      initialOwner={owner}
      returnToCaller={returnTo !== undefined}
      backFallback={getProfilesPath(stack)}
      organizationId={organizationId}
    />
  );
}

/**
 * The repo-to-profile bindings route shared by both navigation Stacks. It
 * parses the organization scope and external opener, leaves a stale scope, and
 * repairs the Stack beneath it.
 */
export function RepoBindingsRoute({
  stack,
  screen: Screen,
}: Readonly<{ stack: ProfileManagementStack; screen: RepoBindingsScreenComponent }>) {
  const { organizationId: rawOrganizationId, openedFrom: rawOpenedFrom } = useLocalSearchParams<{
    organizationId?: string;
    openedFrom?: string;
  }>();
  const organizationId = parseParam(rawOrganizationId) ?? undefined;
  const openedFrom = profileExternalOpener({
    openedFrom: parseParam(rawOpenedFrom, EXTERNAL_OPENERS) ?? undefined,
  });
  const staleScope = useLeaveStaleProfileScope(organizationId, stack);
  // A link that arrives without the profiles list beneath it rebuilds it, so
  // Back returns to the list instead of closing the Stack.
  useRepairProfileRouteStack({
    organizationId,
    parents: LIST_CHILD_PARENTS,
    self: getRepoBindingsPath({ organizationId, stack }),
    stack,
  });
  if (staleScope) {
    return null;
  }
  return (
    <Screen
      organizationId={organizationId}
      stack={stack}
      openedFrom={openedFrom ?? undefined}
      backFallback={getProfilesPath(stack)}
    />
  );
}
