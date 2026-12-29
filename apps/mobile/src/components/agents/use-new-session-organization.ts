import { useLocalSearchParams } from 'expo-router';

import {
  type NewSessionOrganization,
  resolveNewSessionOrganization,
} from '@/components/agents/new-session-organization';
import {
  readCloneFromKiloSessionId,
  readStackedSessionTarget,
} from '@/components/agents/new-session-prefill';
import { useOrganization } from '@/lib/organization-context';
import { parseParam } from '@/lib/route-params';

export type NewSessionOrganizationScope = NewSessionOrganization & {
  isCloneEntry: boolean;
  /** True when the active account decides this screen's scope. */
  usesActiveAccount: boolean;
};

/** `useNewSessionOrganization` reads the route and the active account. */
export function useNewSessionOrganization(): NewSessionOrganizationScope {
  const searchParams = useLocalSearchParams<{
    organizationId?: string | string[];
    cloneFromKiloSessionId?: string;
    stackOnWorktreeId?: string | string[];
    stackBranch?: string | string[];
    stackRepository?: string | string[];
    stackPrNumber?: string | string[];
  }>();
  const { organizationId, isLoaded } = useOrganization();
  const isCloneEntry = readCloneFromKiloSessionId(searchParams) !== '';
  const hasStackedTarget = readStackedSessionTarget(searchParams) !== null;
  const routeOrganizationId = parseParam(searchParams.organizationId) ?? undefined;
  const organization = resolveNewSessionOrganization({
    routeOrganizationId,
    isCloneEntry,
    hasStackedTarget,
    activeOrganizationId: organizationId,
    isActiveResolved: isLoaded,
  });
  return {
    ...organization,
    isCloneEntry,
    usesActiveAccount: organization.accountSource === 'active',
  };
}
