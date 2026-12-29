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
  SessionDollarVisibilityProvider,
  sessionDollarVisibilityOrganization,
  useHideSessionDollarValues,
  useSessionDollarVisibility,
  type SessionDollarPolicySnapshot,
} from './session-dollar-visibility';

const fetchedAtMs = 1_000_000;

function restrictedPolicy(maxAgeSeconds = 300): SessionDollarPolicySnapshot {
  return {
    managed: true,
    max_age_seconds: maxAgeSeconds,
    policy: { client_configuration: { hide_session_dollar_values: true } },
  };
}

function neutralPolicy(maxAgeSeconds = 300): SessionDollarPolicySnapshot {
  return { managed: true, max_age_seconds: maxAgeSeconds, policy: {} };
}

function unmanagedPolicy(maxAgeSeconds = 300): SessionDollarPolicySnapshot {
  return { managed: false, max_age_seconds: maxAgeSeconds, policy: {} };
}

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
        organizationId: 'org-1',
        policy: undefined,
        fetchedAtMs: undefined,
        nowMs: fetchedAtMs,
      })
    ).toBe(true);
    expect(
      areSessionDollarValuesHidden({
        organizationId: 'org-1',
        policy: neutralPolicy(),
        fetchedAtMs: undefined,
        nowMs: fetchedAtMs,
      })
    ).toBe(true);
  });

  it('hides fresh managed policies that set the flag', () => {
    expect(
      areSessionDollarValuesHidden({
        organizationId: 'org-1',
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
        managed: true,
        max_age_seconds: 300,
        policy: { client_configuration: { hide_session_dollar_values: false } },
      },
      unmanagedPolicy(),
    ] satisfies SessionDollarPolicySnapshot[]) {
      expect(
        areSessionDollarValuesHidden({
          organizationId: 'org-1',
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
          organizationId: 'org-1',
          policy,
          fetchedAtMs,
          nowMs: fetchedAtMs + 300_000,
        })
      ).toBe(true);
    }
  });

  it('treats a zero max age as immediately expired', () => {
    expect(
      areSessionDollarValuesHidden({
        organizationId: 'org-1',
        policy: neutralPolicy(0),
        fetchedAtMs,
        nowMs: fetchedAtMs,
      })
    ).toBe(true);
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

function policyResponse(organizationId: string, kind: 'restricted' | 'neutral' | 'unmanaged') {
  return {
    schema_version: kind === 'unmanaged' ? 1 : 2,
    organization_id: organizationId,
    managed: kind !== 'unmanaged',
    revision: kind === 'unmanaged' ? 0 : 1,
    max_age_seconds: 300,
    policy:
      kind === 'restricted'
        ? { client_configuration: { hide_session_dollar_values: true } }
        : kind === 'neutral'
          ? { agent_permissions: { layers: [{ version: 2, rules: {} }] }, client_configuration: {} }
          : {},
  };
}

function createVisibilityHarness(
  cached: Array<{
    organizationId: string;
    kind: 'restricted' | 'neutral' | 'unmanaged';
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
