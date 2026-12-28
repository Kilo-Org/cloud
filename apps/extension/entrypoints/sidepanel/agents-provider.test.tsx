/* eslint-disable import/first, jest/max-expects, jest/no-hooks, jest/no-untyped-mock-factory, vitest/no-conditional-in-test, vitest/no-hooks, vitest/prefer-called-once, vitest/prefer-import-in-mock, vitest/prefer-lowercase-title -- test fixture constraints */
// @vitest-environment jsdom

import { StrictMode } from 'react';
import { act, render } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  createManager: vi.fn(),
  createTrpcClient: vi.fn(),
  createWebConnection: vi.fn(),
  destroyManager: vi.fn(),
  destroyWebConnection: vi.fn(),
  releaseConnection: vi.fn(),
  retainConnection: vi.fn(),
}));
mocks.retainConnection.mockReturnValue(mocks.releaseConnection);

vi.mock('@kilocode/cloud-agent-sdk', () => ({
  createBrowserLifecycleHooks: () => ({}),
  createUserWebConnection: () => {
    mocks.createWebConnection();
    return {
      destroy: mocks.destroyWebConnection,
      retain: mocks.retainConnection,
    };
  },
}));

vi.mock('@/src/shared/extension-agent-session-manager', () => ({
  createExtensionAgentSessionManager: (options: unknown) => {
    mocks.createManager(options);
    return {
      destroy: mocks.destroyManager,
    };
  },
}));

vi.mock('@/src/shared/extension-trpc-client', () => ({
  createExtensionTrpcClient: () => {
    mocks.createTrpcClient();
    return {};
  },
}));

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { AccountCredential } from '@/src/shared/account-credential';
import { activeSessionsQueryKey } from '@/src/shared/side-panel-query-options';
import { ExtensionAgentsProvider, useExtensionAgents } from './agents-provider';
import type { ExtensionAgentsContextValue } from './agents-provider';

function isActiveSessionsGetter(value: unknown): value is () => unknown {
  return typeof value === 'function';
}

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

const Consumer = ({ capture }: { capture: (value: ExtensionAgentsContextValue) => void }) => {
  capture(useExtensionAgents());
  return <div />;
};

describe('ExtensionAgentsProvider teardown', () => {
  beforeEach(() => {
    mocks.createManager.mockReset();
    mocks.createTrpcClient.mockReset();
    mocks.createWebConnection.mockReset();
    mocks.destroyManager.mockReset();
    mocks.destroyWebConnection.mockReset();
    mocks.releaseConnection.mockReset();
    mocks.retainConnection.mockReset();
    mocks.retainConnection.mockReturnValue(mocks.releaseConnection);
  });

  it('defers resource allocation and child mounting until first activation', async () => {
    const { container, rerender, unmount } = render(
      <ExtensionAgentsProvider credential={credential} isActive={false} organizationId={null}>
        <div data-testid="child" />
      </ExtensionAgentsProvider>
    );
    await flushMicrotasks();

    expect(container.innerHTML).toBe('');
    expect(mocks.createTrpcClient).not.toHaveBeenCalled();
    expect(mocks.createWebConnection).not.toHaveBeenCalled();
    expect(mocks.createManager).not.toHaveBeenCalled();
    expect(mocks.retainConnection).not.toHaveBeenCalled();

    rerender(
      <ExtensionAgentsProvider credential={credential} isActive organizationId={null}>
        <div data-testid="child" />
      </ExtensionAgentsProvider>
    );
    await flushMicrotasks();

    expect(container.querySelector('[data-testid="child"]')).not.toBeNull();
    expect(mocks.createTrpcClient).toHaveBeenCalledTimes(1);
    expect(mocks.createWebConnection).toHaveBeenCalledTimes(1);
    expect(mocks.createManager).toHaveBeenCalledTimes(1);
    expect(mocks.retainConnection).toHaveBeenCalledTimes(1);

    rerender(
      <ExtensionAgentsProvider credential={credential} isActive={false} organizationId={null}>
        <div data-testid="child" />
      </ExtensionAgentsProvider>
    );
    await flushMicrotasks();

    expect(container.querySelector('[data-testid="child"]')).not.toBeNull();
    expect(mocks.createTrpcClient).toHaveBeenCalledTimes(1);
    expect(mocks.createWebConnection).toHaveBeenCalledTimes(1);
    expect(mocks.createManager).toHaveBeenCalledTimes(1);
    expect(mocks.releaseConnection).toHaveBeenCalledTimes(1);

    unmount();
    await flushMicrotasks();
    expect(mocks.destroyManager).toHaveBeenCalledTimes(1);
    expect(mocks.destroyWebConnection).toHaveBeenCalledTimes(1);
  });

  it('tears down nothing when unmounted before first activation', async () => {
    const { unmount } = render(
      <ExtensionAgentsProvider credential={credential} isActive={false} organizationId={null}>
        <div />
      </ExtensionAgentsProvider>
    );
    await flushMicrotasks();

    unmount();
    await flushMicrotasks();

    expect(mocks.createManager).not.toHaveBeenCalled();
    expect(mocks.destroyManager).not.toHaveBeenCalled();
    expect(mocks.destroyWebConnection).not.toHaveBeenCalled();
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

  it('exposes reactive isActive without recreating provider resources', async () => {
    const captured: ExtensionAgentsContextValue[] = [];
    const capture = (value: ExtensionAgentsContextValue): void => {
      captured.push(value);
    };
    const { rerender, unmount } = render(
      <ExtensionAgentsProvider credential={credential} isActive organizationId={null}>
        <Consumer capture={capture} />
      </ExtensionAgentsProvider>
    );
    await flushMicrotasks();

    const active = captured.at(-1)!;
    expect(active.isActive).toBe(true);
    expect(mocks.retainConnection).toHaveBeenCalledTimes(1);

    rerender(
      <ExtensionAgentsProvider credential={credential} isActive={false} organizationId={null}>
        <Consumer capture={capture} />
      </ExtensionAgentsProvider>
    );
    await flushMicrotasks();

    const inactive = captured.at(-1)!;
    expect(inactive.isActive).toBe(false);
    expect(inactive.manager).toBe(active.manager);
    expect(inactive.store).toBe(active.store);
    expect(inactive.trpcClient).toBe(active.trpcClient);
    expect(inactive.userWebConnection).toBe(active.userWebConnection);
    expect(mocks.releaseConnection).toHaveBeenCalledTimes(1);

    rerender(
      <ExtensionAgentsProvider credential={credential} isActive organizationId={null}>
        <Consumer capture={capture} />
      </ExtensionAgentsProvider>
    );
    await flushMicrotasks();
    expect(captured.at(-1)!.isActive).toBe(true);
    expect(captured.at(-1)!.manager).toBe(active.manager);
    expect(mocks.retainConnection).toHaveBeenCalledTimes(2);

    unmount();
    await flushMicrotasks();
  });

  it('supplies fresh non-invalidated active-sessions data from QueryClientContext', async () => {
    const queryClient = new QueryClient();
    const queryKey = activeSessionsQueryKey({
      organizationId: null,
      token: credential.identity,
    });
    const activeSessions = { sessions: [{ id: 'ses_cached', status: 'busy' }] };
    queryClient.setQueryData(queryKey, activeSessions);

    const { unmount } = render(
      <QueryClientProvider client={queryClient}>
        <ExtensionAgentsProvider credential={credential} organizationId={null}>
          <div />
        </ExtensionAgentsProvider>
      </QueryClientProvider>
    );
    await flushMicrotasks();

    const options: unknown = mocks.createManager.mock.calls.at(-1)?.[0];
    const getCachedActiveSessions =
      typeof options === 'object' &&
      options !== null &&
      'getCachedActiveSessions' in options &&
      isActiveSessionsGetter(options.getCachedActiveSessions)
        ? options.getCachedActiveSessions
        : undefined;
    expect(getCachedActiveSessions).toBeTypeOf('function');
    if (getCachedActiveSessions === undefined) {
      throw new Error('expected getCachedActiveSessions');
    }
    expect(getCachedActiveSessions()).toStrictEqual(activeSessions);

    await queryClient.invalidateQueries({ exact: true, queryKey });
    expect(getCachedActiveSessions()).toBeNull();

    unmount();
    await flushMicrotasks();
  });
});
