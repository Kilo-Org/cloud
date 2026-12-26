import { beforeEach, describe, expect, it, vi } from 'vitest';

import { bumpAuthEpoch } from '@/lib/auth/auth-epoch';
import { setSignOutActive } from '@/lib/auth/sign-out-state';
import {
  beginAuthenticatedOwner,
  confirmAuthenticatedOwner,
  getAuthenticatedOwner,
} from '@/lib/context-scope';
import { createMobileUserWebConnection } from '@/lib/user-web-connection-factory';

type ConnectionConfig = {
  websocketUrl: string;
  getAuthToken: () => Promise<string>;
  lifecycleHooks: unknown;
};

const mocks = vi.hoisted(() => ({
  createUserWebConnection: vi.fn((_config: ConnectionConfig) => ({
    retain: () => vi.fn(),
    destroy: vi.fn(),
  })),
  getMe: vi.fn(),
  createWebTicket: vi.fn(),
  getToken: vi.fn(),
  ensureMobileGrantRestored: vi.fn(),
}));

vi.mock('@kilocode/cloud-agent-sdk/user-web-connection', () => ({
  createUserWebConnection: mocks.createUserWebConnection,
}));
vi.mock('@/lib/config', () => ({ SESSION_INGEST_WS_URL: 'wss://ingest.example.com' }));
vi.mock('@/lib/user-web-connection-lifecycle', () => ({
  createNativeUserWebConnectionLifecycleHooks: () => ({}),
}));
vi.mock('@/lib/auth/uts-session', () => ({
  ensureMobileGrantRestored: mocks.ensureMobileGrantRestored,
}));
vi.mock('@/lib/trpc', () => ({
  trpcClient: {
    user: { getMe: { query: mocks.getMe } },
    activeSessions: {
      createWebTicket: { mutate: mocks.createWebTicket },
      getToken: { query: mocks.getToken },
    },
  },
}));

function capturedConfig(): ConnectionConfig {
  const config = mocks.createUserWebConnection.mock.calls.at(-1)?.[0];
  if (!config) {
    throw new Error('createUserWebConnection was not called');
  }
  return config;
}

describe('createMobileUserWebConnection', () => {
  beforeEach(() => {
    setSignOutActive(false);
    bumpAuthEpoch();
    beginAuthenticatedOwner();
    mocks.createUserWebConnection.mockClear();
    mocks.getMe.mockReset();
    mocks.createWebTicket.mockReset();
    mocks.getToken.mockClear();
    mocks.ensureMobileGrantRestored.mockReset();
  });

  it('restores the headless grant before confirming the cold-start owner and minting', async () => {
    const calls: string[] = [];
    mocks.ensureMobileGrantRestored.mockImplementation(() => {
      calls.push('restore');
      return Promise.resolve(true);
    });
    mocks.getMe.mockImplementation(() => {
      calls.push('getMe');
      return Promise.resolve({ id: 'user-1' });
    });
    mocks.createWebTicket.mockImplementation(() => {
      calls.push('ticket');
      return Promise.resolve({ token: 'ticket-1' });
    });

    const connection = createMobileUserWebConnection({ restoreGrant: true });
    const token = await capturedConfig().getAuthToken();

    expect(connection).toBeDefined();
    expect(token).toBe('ticket-1');
    expect(capturedConfig().websocketUrl).toBe('wss://ingest.example.com/api/user/web');
    expect(calls).toEqual(['restore', 'getMe', 'ticket']);
    expect(mocks.getToken).not.toHaveBeenCalled();
  });

  it('rejects without confirming identity or minting when the grant restore is refused', async () => {
    mocks.ensureMobileGrantRestored.mockResolvedValue(false);

    createMobileUserWebConnection({ restoreGrant: true });
    await expect(capturedConfig().getAuthToken()).rejects.toThrow('Authenticated owner changed');

    expect(mocks.getMe).not.toHaveBeenCalled();
    expect(mocks.createWebTicket).not.toHaveBeenCalled();
  });

  it('rejects after grant restoration when the owner changes mid-restore', async () => {
    mocks.ensureMobileGrantRestored.mockImplementation(() => {
      bumpAuthEpoch();
      return Promise.resolve(true);
    });

    createMobileUserWebConnection({ restoreGrant: true });
    await expect(capturedConfig().getAuthToken()).rejects.toThrow('Authenticated owner changed');

    expect(mocks.getMe).not.toHaveBeenCalled();
    expect(mocks.createWebTicket).not.toHaveBeenCalled();
  });

  it('rejects a ticket whose owner changed while createWebTicket was in flight', async () => {
    confirmAuthenticatedOwner(getAuthenticatedOwner(), 'user-1');
    const ticket = Promise.withResolvers<{ token: string; expiresAt: number }>();
    let started: () => void = () => {
      throw new Error('createWebTicket did not start');
    };
    const ticketStarted = new Promise<void>(resolve => {
      started = resolve;
    });
    mocks.createWebTicket.mockImplementationOnce(() => {
      started();
      return ticket.promise;
    });

    createMobileUserWebConnection();
    const minting = capturedConfig().getAuthToken();
    await ticketStarted;
    bumpAuthEpoch();
    ticket.resolve({ token: 'retired-ticket', expiresAt: 1_700_000_060 });

    await expect(minting).rejects.toThrow('Authenticated owner changed');
    expect(mocks.getMe).not.toHaveBeenCalled();
  });
});
