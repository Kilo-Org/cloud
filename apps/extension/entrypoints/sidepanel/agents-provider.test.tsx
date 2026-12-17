/* eslint-disable import/first, jest/no-hooks, jest/no-untyped-mock-factory, vitest/no-conditional-in-test, vitest/no-hooks, vitest/prefer-called-once, vitest/prefer-import-in-mock, vitest/prefer-lowercase-title -- test fixture constraints */
// @vitest-environment jsdom

import { StrictMode } from 'react';
import { act, render } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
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
  createExtensionAgentSessionManager: () => ({
    destroy: mocks.destroyManager,
  }),
}));

vi.mock('@/src/shared/extension-trpc-client', () => ({
  createExtensionTrpcClient: () => ({}),
}));

import type { AccountCredential } from '@/src/shared/account-credential';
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
});
