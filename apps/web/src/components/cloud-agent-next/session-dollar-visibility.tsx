'use client';

import {
  createContext,
  createElement,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from 'react';
import { skipToken, useQuery } from '@tanstack/react-query';
import { useTRPC } from '@/lib/trpc/utils';

export const SESSION_DOLLAR_POLICY_MAX_AGE_SECONDS = 300;
export const SESSION_DOLLAR_POLICY_REVALIDATION_RETRY_MS = 60_000;

const CLIENT_CONFIGURATION_FLAG_KEYS = [
  'disable_auto_approve',
  'disable_telemetry',
  'hide_session_dollar_values',
  'disable_client_byok',
] as const;

export type SessionDollarPolicySnapshot = {
  schema_version: 1 | 2;
  organization_id: string;
  managed: boolean;
  revision: number;
  max_age_seconds: number;
  policy: {
    client_configuration?: {
      hide_session_dollar_values?: boolean;
    };
  };
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function sessionDollarPolicyMaxAgeSeconds(value: unknown): number | undefined {
  if (!isPlainRecord(value)) return undefined;
  const maxAgeSeconds = value.max_age_seconds;
  return typeof maxAgeSeconds === 'number' &&
    Number.isInteger(maxAgeSeconds) &&
    maxAgeSeconds > 0 &&
    maxAgeSeconds <= SESSION_DOLLAR_POLICY_MAX_AGE_SECONDS
    ? maxAgeSeconds
    : undefined;
}

export function parseSessionDollarPolicySnapshot(
  value: unknown,
  expectedOrganizationId: string
): SessionDollarPolicySnapshot | undefined {
  if (!isPlainRecord(value)) return undefined;
  const { schema_version, organization_id, managed, revision, policy } = value;
  const maxAgeSeconds = sessionDollarPolicyMaxAgeSeconds(value);
  if (maxAgeSeconds === undefined) return undefined;
  if (typeof organization_id !== 'string') return undefined;
  if (organization_id.toLowerCase() !== expectedOrganizationId.toLowerCase()) return undefined;
  if (typeof revision !== 'number' || !Number.isInteger(revision) || revision < 0) return undefined;
  if (typeof managed !== 'boolean' || !isPlainRecord(policy)) return undefined;
  if (!managed) {
    if (schema_version !== 1 || Object.keys(policy).length !== 0) return undefined;
    return {
      schema_version: 1,
      organization_id,
      managed: false,
      revision,
      max_age_seconds: maxAgeSeconds,
      policy: {},
    };
  }
  if (schema_version !== 2) return undefined;
  for (const key of Object.keys(policy)) {
    if (key !== 'agent_permissions' && key !== 'client_configuration') return undefined;
  }
  const agentPermissions = policy.agent_permissions;
  if (agentPermissions !== undefined) {
    if (!isPlainRecord(agentPermissions)) return undefined;
    const layers = agentPermissions.layers;
    if (
      !Array.isArray(layers) ||
      layers.length === 0 ||
      !layers.every(layer => isPlainRecord(layer))
    ) {
      return undefined;
    }
  }
  const clientConfiguration = policy.client_configuration;
  let hideSessionDollarValues = false;
  if (clientConfiguration !== undefined) {
    if (!isPlainRecord(clientConfiguration)) return undefined;
    const entries = Object.entries(clientConfiguration);
    if (entries.length === 0) return undefined;
    for (const [key, flag] of entries) {
      if (!(CLIENT_CONFIGURATION_FLAG_KEYS as readonly string[]).includes(key) || flag !== true) {
        return undefined;
      }
    }
    hideSessionDollarValues = clientConfiguration.hide_session_dollar_values === true;
  }
  return {
    schema_version: 2,
    organization_id,
    managed: true,
    revision,
    max_age_seconds: maxAgeSeconds,
    policy: {
      client_configuration:
        clientConfiguration === undefined
          ? undefined
          : { hide_session_dollar_values: hideSessionDollarValues },
    },
  };
}

export function sessionDollarPolicyRefetchInterval({
  maxAgeSeconds,
  dataUpdatedAt,
  nowMs,
}: {
  maxAgeSeconds: number | undefined;
  dataUpdatedAt: number;
  nowMs: number;
}): number | false {
  if (maxAgeSeconds === undefined) return false;
  if (!Number.isFinite(dataUpdatedAt) || !Number.isFinite(nowMs)) return false;
  const remaining = dataUpdatedAt + maxAgeSeconds * 1000 - nowMs;
  return remaining > 0 ? remaining : SESSION_DOLLAR_POLICY_REVALIDATION_RETRY_MS;
}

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
  if (!policy || fetchedAtMs === undefined || !Number.isFinite(fetchedAtMs)) return true;
  if (!Number.isFinite(nowMs)) return true;
  if (policy.organization_id.toLowerCase() !== organizationId.toLowerCase()) return true;
  if (policy.managed && policy.schema_version !== 2) return true;
  if (!policy.managed && policy.schema_version !== 1) return true;
  const maxAgeSeconds = sessionDollarPolicyMaxAgeSeconds(policy);
  if (maxAgeSeconds === undefined) return true;
  if (nowMs >= fetchedAtMs + maxAgeSeconds * 1000) return true;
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
          const maxAgeSeconds = sessionDollarPolicyMaxAgeSeconds(query.state.data);
          return maxAgeSeconds === undefined ? 0 : maxAgeSeconds * 1000;
        },
        refetchInterval: query =>
          sessionDollarPolicyRefetchInterval({
            maxAgeSeconds: sessionDollarPolicyMaxAgeSeconds(query.state.data),
            dataUpdatedAt: query.state.dataUpdatedAt,
            nowMs: Date.now(),
          }),
      }
    )
  );
  const policy = organizationId
    ? parseSessionDollarPolicySnapshot(query.data, organizationId)
    : undefined;
  const fetchedAtMs = query.dataUpdatedAt > 0 ? query.dataUpdatedAt : undefined;
  const maxAgeSeconds = policy?.max_age_seconds;
  const [, setExpiryTick] = useState(0);
  useEffect(() => {
    if (fetchedAtMs === undefined || maxAgeSeconds === undefined) return;
    const remaining = fetchedAtMs + maxAgeSeconds * 1000 - Date.now();
    if (remaining <= 0) return;
    const timeout = setTimeout(() => setExpiryTick(tick => tick + 1), remaining + 1);
    return () => clearTimeout(timeout);
  }, [fetchedAtMs, maxAgeSeconds]);
  return areSessionDollarValuesHidden({
    organizationId,
    policy,
    fetchedAtMs,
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
