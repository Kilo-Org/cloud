'use client';

import { createContext, createElement, useContext, type ReactNode } from 'react';
import { skipToken, useQuery } from '@tanstack/react-query';
import { useTRPC } from '@/lib/trpc/utils';

export type SessionDollarPolicySnapshot = {
  managed: boolean;
  max_age_seconds: number;
  policy: {
    client_configuration?: {
      hide_session_dollar_values?: boolean;
    };
  };
};

/**
 * Resolves whether session dollar amounts must be hidden for the current
 * session organization. This is a browser presentation control only: raw Cloud
 * JSON, SSE, stored history, metering and billing remain unchanged for
 * authorized API consumers.
 */
export function areSessionDollarValuesHidden({
  organizationId,
  policy,
  fetchedAtMs,
  nowMs,
}: {
  organizationId: string | null | undefined;
  policy: SessionDollarPolicySnapshot | undefined;
  fetchedAtMs: number | undefined;
  nowMs: number;
}): boolean {
  if (organizationId === null) return false;
  if (organizationId === undefined) return true;
  if (!policy || fetchedAtMs === undefined) return true;
  const maxAgeMs = Math.max(0, policy.max_age_seconds) * 1000;
  if (nowMs >= fetchedAtMs + maxAgeMs) return true;
  return (
    policy.managed === true &&
    policy.policy.client_configuration?.hide_session_dollar_values === true
  );
}

/**
 * Chooses the organization whose policy governs a view. An existing session
 * always uses its own fetched organization; until the matching session loads
 * the scope is unknown, never the selected route organization.
 */
export function sessionDollarVisibilityOrganization({
  sessionIdFromParams,
  fetchedSessionData,
  selectedOrganizationId,
}: {
  sessionIdFromParams: string | null | undefined;
  fetchedSessionData:
    | {
        kiloSessionId: string;
        organizationId: string | null;
      }
    | null
    | undefined;
  selectedOrganizationId: string | null | undefined;
}): string | null | undefined {
  if (sessionIdFromParams) {
    return fetchedSessionData?.kiloSessionId === sessionIdFromParams
      ? fetchedSessionData.organizationId
      : undefined;
  }
  return selectedOrganizationId ?? null;
}

export function useSessionDollarVisibility(organizationId: string | null | undefined): boolean {
  const trpc = useTRPC();
  const query = useQuery(
    trpc.organizations.effectivePolicies.getPermissionPolicy.queryOptions(
      organizationId ? { organizationId } : skipToken,
      {
        staleTime: query => {
          const maxAgeSeconds = query.state.data?.max_age_seconds;
          return maxAgeSeconds === undefined ? 0 : Math.max(0, maxAgeSeconds) * 1000;
        },
        refetchInterval: query => {
          const maxAgeSeconds = query.state.data?.max_age_seconds;
          if (maxAgeSeconds === undefined) return false;
          const expiresAt = query.state.dataUpdatedAt + Math.max(0, maxAgeSeconds) * 1000;
          const remaining = expiresAt - Date.now();
          return remaining > 0 ? remaining : false;
        },
      }
    )
  );
  const policy = query.data
    ? {
        managed: query.data.managed,
        max_age_seconds: query.data.max_age_seconds,
        policy: {
          client_configuration: query.data.managed
            ? query.data.policy.client_configuration
            : undefined,
        },
      }
    : undefined;
  return areSessionDollarValuesHidden({
    organizationId,
    policy,
    fetchedAtMs: query.dataUpdatedAt > 0 ? query.dataUpdatedAt : undefined,
    nowMs: Date.now(),
  });
}

const SessionDollarVisibilityContext = createContext(false);

export function SessionDollarVisibilityProvider({
  hideDollarValues,
  children,
}: {
  hideDollarValues: boolean;
  children: ReactNode;
}) {
  return createElement(
    SessionDollarVisibilityContext.Provider,
    { value: hideDollarValues },
    children
  );
}

export function useHideSessionDollarValues(): boolean {
  return useContext(SessionDollarVisibilityContext);
}
