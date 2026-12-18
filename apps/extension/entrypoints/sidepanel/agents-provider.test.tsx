/* eslint-disable import/first, jest/no-hooks, jest/no-untyped-mock-factory, vitest/no-conditional-in-test, vitest/no-hooks, vitest/prefer-called-once, vitest/prefer-import-in-mock, vitest/prefer-lowercase-title -- test fixture constraints */
// @vitest-environment jsdom

import { StrictMode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

interface TestManagerOptions {
  readonly readCachedActiveSessions?: (
    organizationId: string | null,
    options?: { readonly freshSince?: number | undefined }
  ) => unknown;
  readonly readCachedCloudSessionId?: (
    kiloSessionId: string,
    options?: { readonly freshSince?: number | undefined }
  ) => unknown;
}

const mocks = vi.hoisted(() => ({
  createManager: vi.fn<(options: TestManagerOptions) => void>(),
  destroyManager: vi.fn(),
  destroyWebConnection: vi.fn(),
  retainConnection: vi.fn(() => () => {}),
}));

vi.mock('@kilocode/cloud-agent-sdk', () => ({
  createBrowserLifecycleHooks: () => ({}),
  createUserWebConnection: () => ({
    destroy: mocks.destroyWebConnection,
    retain: mocks.retainConnection,
  }),
}));

vi.mock('@/src/shared/extension-agent-session-manager', () => ({
  createExtensionAgentSessionManager: (options: TestManagerOptions) => {
    mocks.createManager(options);
    return {
      destroy: mocks.destroyManager,
    };
  },
}));

vi.mock('@/src/shared/extension-trpc-client', () => ({
  createExtensionTrpcClient: () => ({}),
}));

import type { AccountCredential } from '@/src/shared/account-credential';
import {
  activeSessionsQueryKey,
  sessionHistoryQueryKey,
} from '@/src/shared/side-panel-query-options';
import { ExtensionAgentsProvider } from './agents-provider';

const credential: AccountCredential = {
  apiBaseUrl: 'https://app.kilo.test',
  identity: 'account-1',
  tokenFor: () => Promise.resolve('token'),
};

const flushMicrotasks = async () => {
  await act(async () => {
    await Promise.resolve();
  });
};

describe('ExtensionAgentsProvider teardown', () => {
  beforeEach(() => {
    mocks.createManager.mockReset();
    mocks.destroyManager.mockReset();
    mocks.destroyWebConnection.mockReset();
  });

  it('destroys the manager before the web connection on unmount', async () => {
    const { unmount } = render(
      <ExtensionAgentsProvider credential={credential} organizationId={null}>
        <div />
      </ExtensionAgentsProvider>
    );

    unmount();
    await flushMicrotasks();

    expect(mocks.destroyManager).toHaveBeenCalledTimes(1);
    expect(mocks.destroyWebConnection).toHaveBeenCalledTimes(1);
    expect(mocks.destroyManager.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.destroyWebConnection.mock.invocationCallOrder[0] ?? 0
    );
  });

  it('keeps resources alive across a StrictMode simulated unmount', async () => {
    const { unmount } = render(
      <StrictMode>
        <ExtensionAgentsProvider credential={credential} organizationId={null}>
          <div />
        </ExtensionAgentsProvider>
      </StrictMode>
    );

    await flushMicrotasks();
    expect(mocks.destroyManager).not.toHaveBeenCalled();
    expect(mocks.destroyWebConnection).not.toHaveBeenCalled();

    unmount();
    await flushMicrotasks();
    expect(mocks.destroyManager).toHaveBeenCalledTimes(1);
    expect(mocks.destroyWebConnection).toHaveBeenCalledTimes(1);
  });

  it('wires fresh cached session and active-session readers through QueryClientContext', () => {
    const queryClient = new QueryClient();
    const scope = { organizationId: null, token: credential.identity };
    queryClient.setQueryData(sessionHistoryQueryKey(scope), {
      pages: [
        {
          cliSessions: [
            {
              cloud_agent_session_id: 'workspace_12345678-1234-4234-9234-123456789abc',
              session_id: 'ses_12345678901234567890123456',
            },
          ],
        },
      ],
    });
    const activeSessions = { sessions: [{ id: 'ses_12345678901234567890123456' }] };
    queryClient.setQueryData(activeSessionsQueryKey(scope), activeSessions);

    render(
      <QueryClientProvider client={queryClient}>
        <ExtensionAgentsProvider credential={credential} organizationId={null}>
          <div />
        </ExtensionAgentsProvider>
      </QueryClientProvider>
    );

    const options = mocks.createManager.mock.calls.at(-1)?.[0];
    expect(options?.readCachedCloudSessionId?.('ses_12345678901234567890123456')).toBe(
      'workspace_12345678-1234-4234-9234-123456789abc'
    );
    expect(options?.readCachedCloudSessionId?.('ses_unknown')).toBeUndefined();
    expect(options?.readCachedActiveSessions?.(null)).toStrictEqual(activeSessions);
    // Data refreshed before a session-invalidation event is not reused.
    expect(
      options?.readCachedActiveSessions?.(null, { freshSince: Date.now() + 1000 })
    ).toBeUndefined();
  });

  it('treats null history cloud ids as unknown and respects freshSince on cached history reads', () => {
    const queryClient = new QueryClient();
    const scope = { organizationId: null, token: credential.identity };
    queryClient.setQueryData(sessionHistoryQueryKey(scope), {
      pages: [
        {
          cliSessions: [
            {
              cloud_agent_session_id: 'workspace_12345678-1234-4234-9234-123456789abc',
              session_id: 'ses_hosted_known_00000000000001',
            },
            {
              cloud_agent_session_id: null,
              session_id: 'ses_hosted_null_000000000000002',
            },
          ],
        },
      ],
    });

    render(
      <QueryClientProvider client={queryClient}>
        <ExtensionAgentsProvider credential={credential} organizationId={null}>
          <div />
        </ExtensionAgentsProvider>
      </QueryClientProvider>
    );

    const options = mocks.createManager.mock.calls.at(-1)?.[0];
    expect(options?.readCachedCloudSessionId?.('ses_hosted_null_000000000000002')).toBeUndefined();
    expect(
      options?.readCachedCloudSessionId?.('ses_hosted_known_00000000000001', {
        freshSince: Date.now() + 1000,
      })
    ).toBeUndefined();
  });

  it('leaves cached readers safe without a QueryClientProvider', () => {
    render(
      <ExtensionAgentsProvider credential={credential} organizationId={null}>
        <div />
      </ExtensionAgentsProvider>
    );

    const options = mocks.createManager.mock.calls.at(-1)?.[0];
    expect(options?.readCachedCloudSessionId?.('ses_12345678901234567890123456')).toBeUndefined();
    expect(options?.readCachedActiveSessions?.(null)).toBeUndefined();
  });
});
