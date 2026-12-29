import { describe, expect, it } from '@jest/globals';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createTRPCClient } from '@trpc/client';
import { observable } from '@trpc/server/observable';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';
import type { RootRouter } from '@/routers/root-router';
import { TRPCProvider } from '@/lib/trpc/utils';
import {
  areSessionDollarValuesHidden,
  parseSessionDollarPolicySnapshot,
  SessionDollarVisibilityProvider,
  SESSION_DOLLAR_POLICY_REVALIDATION_RETRY_MS,
  sessionDollarPolicyRefetchInterval,
  sessionDollarVisibilityOrganization,
  useHideSessionDollarValues,
  useSessionDollarVisibility,
  type SessionDollarPolicySnapshot,
} from './session-dollar-visibility';

const fetchedAtMs = 1_000_000;
const organizationId = 'org-1';

function restrictedPolicy(
  maxAgeSeconds = 300,
  expectedOrganizationId = organizationId
): SessionDollarPolicySnapshot {
  return {
    schema_version: 2,
    organization_id: expectedOrganizationId,
    managed: true,
    revision: 1,
    max_age_seconds: maxAgeSeconds,
    policy: { client_configuration: { hide_session_dollar_values: true } },
  };
}

function neutralPolicy(
  maxAgeSeconds = 300,
  expectedOrganizationId = organizationId
): SessionDollarPolicySnapshot {
  return {
    schema_version: 2,
    organization_id: expectedOrganizationId,
    managed: true,
    revision: 1,
    max_age_seconds: maxAgeSeconds,
    policy: {},
  };
}

function unmanagedPolicy(maxAgeSeconds = 300): SessionDollarPolicySnapshot {
  return {
    schema_version: 1,
    organization_id: organizationId,
    managed: false,
    revision: 0,
    max_age_seconds: maxAgeSeconds,
    policy: {},
  };
}

describe('parseSessionDollarPolicySnapshot', () => {
  it('parses valid managed and unmanaged member policy envelopes', () => {
    expect(
      parseSessionDollarPolicySnapshot(
        {
          schema_version: 2,
          organization_id: 'ORG-1',
          managed: true,
          revision: 1,
          max_age_seconds: 300,
          policy: { client_configuration: { hide_session_dollar_values: true } },
        },
        organizationId
      )
    ).toEqual(restrictedPolicy(300, 'ORG-1'));
    expect(parseSessionDollarPolicySnapshot(neutralPolicy(), organizationId)).toEqual(
      neutralPolicy()
    );
    expect(
      parseSessionDollarPolicySnapshot(
        {
          schema_version: 2,
          organization_id: organizationId,
          managed: true,
          revision: 1,
          max_age_seconds: 300,
          policy: { client_configuration: { disable_auto_approve: true } },
        },
        organizationId
      )
    ).toEqual({
      schema_version: 2,
      organization_id: organizationId,
      managed: true,
      revision: 1,
      max_age_seconds: 300,
      policy: { client_configuration: { hide_session_dollar_values: false } },
    });
    expect(
      parseSessionDollarPolicySnapshot(
        {
          schema_version: 2,
          organization_id: organizationId,
          managed: true,
          revision: 1,
          max_age_seconds: 300,
          policy: {
            agent_permissions: { layers: [{ schema_version: 2 }] },
            client_configuration: { hide_session_dollar_values: true },
          },
        },
        organizationId
      )
    ).toEqual(restrictedPolicy());
    expect(parseSessionDollarPolicySnapshot(unmanagedPolicy(), organizationId)).toEqual(
      unmanagedPolicy()
    );
  });

  it.each([
    ['wrong organization', { ...neutralPolicy(), organization_id: 'org-other' }],
    ['managed v1 envelope', { ...neutralPolicy(), schema_version: 1 }],
    ['unmanaged v2 envelope', { ...unmanagedPolicy(), schema_version: 2 }],
    ['future schema version', { ...restrictedPolicy(), schema_version: 3 }],
    ['missing max age', { ...neutralPolicy(), max_age_seconds: undefined }],
    ['zero max age', { ...neutralPolicy(), max_age_seconds: 0 }],
    ['over-cap max age', { ...neutralPolicy(), max_age_seconds: 301 }],
    ['fractional max age', { ...neutralPolicy(), max_age_seconds: 299.5 }],
    ['string max age', { ...neutralPolicy(), max_age_seconds: '300' }],
    ['array max age', { ...neutralPolicy(), max_age_seconds: [] }],
    ['negative revision', { ...neutralPolicy(), revision: -1 }],
    ['malformed policy', { ...neutralPolicy(), policy: [] }],
    ['non-empty unmanaged policy', { ...unmanagedPolicy(), policy: { extra: true } }],
    ['unknown policy key', { ...neutralPolicy(), policy: { unknown: true } }],
    ['malformed agent permissions', { ...neutralPolicy(), policy: { agent_permissions: {} } }],
    [
      'empty agent permission layers',
      { ...neutralPolicy(), policy: { agent_permissions: { layers: [] } } },
    ],
    ['empty client configuration', { ...neutralPolicy(), policy: { client_configuration: {} } }],
    [
      'false client configuration flag',
      { ...neutralPolicy(), policy: { client_configuration: { disable_telemetry: false } } },
    ],
    [
      'unknown client configuration flag',
      { ...neutralPolicy(), policy: { client_configuration: { future_flag: true } } },
    ],
    [
      'non-boolean hide flag',
      {
        ...neutralPolicy(),
        policy: { client_configuration: { hide_session_dollar_values: 'yes' } },
      },
    ],
  ])('rejects invalid snapshot: %s', (_label, snapshot) => {
    expect(parseSessionDollarPolicySnapshot(snapshot, organizationId)).toBeUndefined();
  });
});

describe('areSessionDollarValuesHidden', () => {
  it('keeps personal sessions visible without a policy decision', () => {
    expect(
      areSessionDollarValuesHidden({
        organizationId: null,
        policy: undefined,
        fetchedAtMs: undefined,
        nowMs: fetchedAtMs,
      })
    ).toBe(false);
    expect(
      areSessionDollarValuesHidden({
        organizationId: null,
        policy: restrictedPolicy(),
        fetchedAtMs,
        nowMs: fetchedAtMs,
      })
    ).toBe(false);
  });

  it('hides an unresolved session organization scope', () => {
    expect(
      areSessionDollarValuesHidden({
        organizationId: undefined,
        policy: neutralPolicy(),
        fetchedAtMs,
        nowMs: fetchedAtMs,
      })
    ).toBe(true);
  });

  it('hides organization scopes while the policy is pending or unavailable', () => {
    expect(
      areSessionDollarValuesHidden({
        organizationId,
        policy: undefined,
        fetchedAtMs: undefined,
        nowMs: fetchedAtMs,
      })
    ).toBe(true);
    expect(
      areSessionDollarValuesHidden({
        organizationId,
        policy: neutralPolicy(),
        fetchedAtMs: undefined,
        nowMs: fetchedAtMs,
      })
    ).toBe(true);
  });

  it('hides fresh managed policies that set the flag', () => {
    expect(
      areSessionDollarValuesHidden({
        organizationId,
        policy: restrictedPolicy(),
        fetchedAtMs,
        nowMs: fetchedAtMs + 1,
      })
    ).toBe(true);
  });

  it('shows fresh neutral, flag-off, and unmanaged decisions', () => {
    for (const policy of [
      neutralPolicy(),
      {
        ...neutralPolicy(),
        policy: { client_configuration: { hide_session_dollar_values: false } },
      },
      unmanagedPolicy(),
    ] satisfies SessionDollarPolicySnapshot[]) {
      expect(
        areSessionDollarValuesHidden({
          organizationId,
          policy,
          fetchedAtMs,
          nowMs: fetchedAtMs + 299_000,
        })
      ).toBe(false);
    }
  });

  it('hides expired policies in organization scopes until validated again', () => {
    for (const policy of [restrictedPolicy(), neutralPolicy(300)]) {
      expect(
        areSessionDollarValuesHidden({
          organizationId,
          policy,
          fetchedAtMs,
          nowMs: fetchedAtMs + 300_000,
        })
      ).toBe(true);
    }
  });

  it('treats mismatched scopes, versions, and malformed ages as hidden', () => {
    expect(
      areSessionDollarValuesHidden({
        organizationId,
        policy: restrictedPolicy(300, 'org-other'),
        fetchedAtMs,
        nowMs: fetchedAtMs,
      })
    ).toBe(true);
    expect(
      areSessionDollarValuesHidden({
        organizationId,
        policy: { ...neutralPolicy(), schema_version: 1 },
        fetchedAtMs,
        nowMs: fetchedAtMs,
      })
    ).toBe(true);
    expect(
      areSessionDollarValuesHidden({
        organizationId,
        policy: { ...neutralPolicy(), max_age_seconds: Number.NaN },
        fetchedAtMs,
        nowMs: fetchedAtMs,
      })
    ).toBe(true);
    expect(
      areSessionDollarValuesHidden({
        organizationId,
        policy: { ...neutralPolicy(), max_age_seconds: 301 },
        fetchedAtMs,
        nowMs: fetchedAtMs,
      })
    ).toBe(true);
  });
});

describe('sessionDollarPolicyRefetchInterval', () => {
  it('schedules the next validation at the freshness deadline', () => {
    expect(
      sessionDollarPolicyRefetchInterval({
        maxAgeSeconds: 300,
        dataUpdatedAt: fetchedAtMs,
        nowMs: fetchedAtMs + 60_000,
      })
    ).toBe(240_000);
  });

  it('keeps retrying at a bounded interval once the policy is expired', () => {
    expect(
      sessionDollarPolicyRefetchInterval({
        maxAgeSeconds: 300,
        dataUpdatedAt: fetchedAtMs,
        nowMs: fetchedAtMs + 300_000,
      })
    ).toBe(SESSION_DOLLAR_POLICY_REVALIDATION_RETRY_MS);
    expect(
      sessionDollarPolicyRefetchInterval({
        maxAgeSeconds: 1,
        dataUpdatedAt: fetchedAtMs,
        nowMs: fetchedAtMs + 900_000,
      })
    ).toBe(SESSION_DOLLAR_POLICY_REVALIDATION_RETRY_MS);
  });

  it('does not schedule retries without a valid max age', () => {
    expect(
      sessionDollarPolicyRefetchInterval({
        maxAgeSeconds: undefined,
        dataUpdatedAt: fetchedAtMs,
        nowMs: fetchedAtMs,
      })
    ).toBe(false);
    expect(
      sessionDollarPolicyRefetchInterval({
        maxAgeSeconds: 300,
        dataUpdatedAt: Number.NaN,
        nowMs: fetchedAtMs,
      })
    ).toBe(false);
  });
});

describe('sessionDollarVisibilityOrganization', () => {
  it('uses the loaded session organization when it matches the requested session', () => {
    expect(
      sessionDollarVisibilityOrganization({
        sessionIdFromParams: 'session-1',
        fetchedSessionData: { kiloSessionId: 'session-1', organizationId: 'org-session' },
        selectedOrganizationId: 'org-selected',
      })
    ).toBe('org-session');
  });

  it('keeps personal sessions personal even when a route organization is selected', () => {
    expect(
      sessionDollarVisibilityOrganization({
        sessionIdFromParams: 'session-1',
        fetchedSessionData: { kiloSessionId: 'session-1', organizationId: null },
        selectedOrganizationId: 'org-selected',
      })
    ).toBeNull();
  });

  it('treats an unloaded or mismatched session as an unresolved scope', () => {
    expect(
      sessionDollarVisibilityOrganization({
        sessionIdFromParams: 'session-1',
        fetchedSessionData: undefined,
        selectedOrganizationId: 'org-selected',
      })
    ).toBeUndefined();
    expect(
      sessionDollarVisibilityOrganization({
        sessionIdFromParams: 'session-1',
        fetchedSessionData: { kiloSessionId: 'session-2', organizationId: 'org-session' },
        selectedOrganizationId: 'org-selected',
      })
    ).toBeUndefined();
  });

  it('uses the selected organization, or personal, when there is no session yet', () => {
    expect(
      sessionDollarVisibilityOrganization({
        sessionIdFromParams: null,
        fetchedSessionData: undefined,
        selectedOrganizationId: 'org-selected',
      })
    ).toBe('org-selected');
    expect(
      sessionDollarVisibilityOrganization({
        sessionIdFromParams: null,
        fetchedSessionData: undefined,
        selectedOrganizationId: undefined,
      })
    ).toBeNull();
    expect(
      sessionDollarVisibilityOrganization({
        sessionIdFromParams: null,
        fetchedSessionData: undefined,
        selectedOrganizationId: null,
      })
    ).toBeNull();
  });
});

type CachedPolicyKind = 'restricted' | 'neutral' | 'unmanaged' | 'managed-v1' | 'wrong-org';

function policyResponse(organizationId: string, kind: CachedPolicyKind) {
  return {
    schema_version: kind === 'managed-v1' ? 1 : kind === 'unmanaged' ? 1 : 2,
    organization_id: kind === 'wrong-org' ? 'org-other' : organizationId,
    managed: kind !== 'unmanaged',
    revision: kind === 'unmanaged' ? 0 : 1,
    max_age_seconds: 300,
    policy:
      kind === 'restricted'
        ? { client_configuration: { hide_session_dollar_values: true } }
        : kind === 'neutral' || kind === 'managed-v1' || kind === 'wrong-org'
          ? {}
          : {},
  };
}

function createVisibilityHarness(
  cached: Array<{
    organizationId: string;
    kind: CachedPolicyKind;
    updatedAt: number;
  }> = []
) {
  let requests = 0;
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  const trpcClient = createTRPCClient<RootRouter>({
    links: [
      () => () => {
        requests += 1;
        return observable(() => {});
      },
    ],
  });
  const trpc = createTRPCOptionsProxy<RootRouter>({ client: trpcClient, queryClient });
  for (const entry of cached) {
    queryClient.setQueryData(
      trpc.organizations.effectivePolicies.getPermissionPolicy.queryKey({
        organizationId: entry.organizationId,
      }),
      policyResponse(entry.organizationId, entry.kind) as never,
      { updatedAt: entry.updatedAt }
    );
  }
  return {
    queryClient,
    requests: () => requests,
    render(organizationId: string | null | undefined): boolean | undefined {
      let value: boolean | undefined;
      function Probe() {
        value = useSessionDollarVisibility(organizationId);
        return null;
      }
      renderToStaticMarkup(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(TRPCProvider, {
            trpcClient,
            queryClient,
            children: createElement(Probe),
          })
        )
      );
      return value;
    },
  };
}

describe('useSessionDollarVisibility', () => {
  it('does not query for personal and unresolved scopes', () => {
    const harness = createVisibilityHarness();
    try {
      expect(harness.render(null)).toBe(false);
      expect(harness.render(undefined)).toBe(true);
      expect(harness.requests()).toBe(0);
    } finally {
      harness.queryClient.clear();
    }
  });

  it('keeps a pending organization policy hidden', () => {
    const harness = createVisibilityHarness();
    try {
      expect(harness.render('org-pending')).toBe(true);
    } finally {
      harness.queryClient.clear();
    }
  });

  it('isolates cached decisions between organizations', () => {
    const now = Date.now();
    const harness = createVisibilityHarness([
      { organizationId: 'org-restricted', kind: 'restricted', updatedAt: now },
      { organizationId: 'org-neutral', kind: 'neutral', updatedAt: now },
      { organizationId: 'org-unmanaged', kind: 'unmanaged', updatedAt: now },
    ]);
    try {
      expect(harness.render('org-restricted')).toBe(true);
      expect(harness.render('org-neutral')).toBe(false);
      expect(harness.render('org-unmanaged')).toBe(false);
      expect(harness.render('org-restricted')).toBe(true);
    } finally {
      harness.queryClient.clear();
    }
  });

  it('hides invalid or out-of-scope cached policy responses', () => {
    const now = Date.now();
    const harness = createVisibilityHarness([
      { organizationId: 'org-managed-v1', kind: 'managed-v1', updatedAt: now },
      { organizationId: 'org-wrong', kind: 'wrong-org', updatedAt: now },
    ]);
    try {
      expect(harness.render('org-managed-v1')).toBe(true);
      expect(harness.render('org-wrong')).toBe(true);
    } finally {
      harness.queryClient.clear();
    }
  });

  it('hides expired cached policies until a fresh decision is available', () => {
    const now = Date.now();
    const harness = createVisibilityHarness([
      {
        organizationId: 'org-expired',
        kind: 'neutral',
        updatedAt: now - 301_000,
      },
      {
        organizationId: 'org-fresh',
        kind: 'neutral',
        updatedAt: now - 1_000,
      },
    ]);
    try {
      expect(harness.render('org-expired')).toBe(true);
      expect(harness.render('org-fresh')).toBe(false);
    } finally {
      harness.queryClient.clear();
    }
  });
});

describe('SessionDollarVisibilityProvider', () => {
  function Probe() {
    return createElement('span', null, useHideSessionDollarValues() ? 'hidden' : 'visible');
  }

  it('defaults to visible outside a session provider', () => {
    expect(renderToStaticMarkup(createElement(Probe))).toBe('<span>visible</span>');
  });

  it('provides the hidden decision to session descendants', () => {
    expect(
      renderToStaticMarkup(
        createElement(SessionDollarVisibilityProvider, {
          hideDollarValues: true,
          children: createElement(Probe),
        })
      )
    ).toBe('<span>hidden</span>');
    expect(
      renderToStaticMarkup(
        createElement(SessionDollarVisibilityProvider, {
          hideDollarValues: false,
          children: createElement(Probe),
        })
      )
    ).toBe('<span>visible</span>');
  });
});
