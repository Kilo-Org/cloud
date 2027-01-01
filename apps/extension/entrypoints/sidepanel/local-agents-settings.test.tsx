/* eslint-disable import/first, jest/no-hooks, jest/no-untyped-mock-factory, max-lines, vitest/prefer-import-in-mock -- the WXT module mock must precede the component import; one suite covers the section's settings, status, and command paths */
// @vitest-environment jsdom

import { fireEvent, render } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fixture = vi.hoisted(() => ({
  failKeys: new Set<string>(),
  getItemCalls: [] as string[],
  items: new Map<string, unknown>(),
  permissionsAdded: new Set<(change: { permissions?: string[] }) => void>(),
  permissionsContains: vi.fn<(details: unknown) => Promise<boolean>>(),
  permissionsRemoved: new Set<(change: { permissions?: string[] }) => void>(),
  permissionsRequest: vi.fn<(details: unknown) => Promise<boolean>>(),
  sendMessage: vi.fn<(message: unknown) => Promise<unknown>>(),
  watchers: new Map<string, Set<() => void>>(),
}));

vi.mock('#imports', () => ({
  browser: {
    permissions: {
      contains: (details: unknown) => fixture.permissionsContains(details),
      onAdded: {
        addListener: (listener: (change: { permissions?: string[] }) => void) => {
          fixture.permissionsAdded.add(listener);
        },
        removeListener: (listener: (change: { permissions?: string[] }) => void) => {
          fixture.permissionsAdded.delete(listener);
        },
      },
      onRemoved: {
        addListener: (listener: (change: { permissions?: string[] }) => void) => {
          fixture.permissionsRemoved.add(listener);
        },
        removeListener: (listener: (change: { permissions?: string[] }) => void) => {
          fixture.permissionsRemoved.delete(listener);
        },
      },
      request: (details: unknown) => fixture.permissionsRequest(details),
    },
    runtime: { sendMessage: (message: unknown) => fixture.sendMessage(message) },
  },
  storage: {
    getItem: (key: string) => {
      fixture.getItemCalls.push(key);
      if (fixture.failKeys.has(key)) {
        return Promise.reject(new Error('storage read failed'));
      }

      return Promise.resolve(fixture.items.get(key) ?? null);
    },
    removeItem: (key: string) => {
      fixture.items.delete(key);

      return Promise.resolve();
    },
    setItem: (key: string, value: unknown) => {
      fixture.items.set(key, value);

      return Promise.resolve();
    },
    watch: (key: string, listener: () => void) => {
      const listeners = fixture.watchers.get(key) ?? new Set<() => void>();
      listeners.add(listener);
      fixture.watchers.set(key, listeners);

      return () => listeners.delete(listener);
    },
  },
}));

import { LOCAL_AGENT_ENDPOINTS_STORAGE_KEY } from '@/src/shared/local-agents/endpoints';
import { HUB_WS_PATH } from '@/src/shared/local-agents/pairing';
import { LOCAL_AGENT_PAIRING_NOTICE_STORAGE_KEY } from '@/src/shared/local-agents/pairing-notice';
import { LOCAL_AGENT_CONTROLLERS_STORAGE_KEY } from '@/src/shared/local-agents/registry';
import { LOCAL_AGENT_SETTINGS_STORAGE_KEY } from '@/src/shared/local-agents/settings';
import { LOCAL_AGENT_STATUS_STORAGE_KEY } from '@/src/shared/local-agents/status';
import { LocalAgentsSettings } from './local-agents-settings';

const CONTROLLER_ID = '11111111-2222-4333-8444-555555555555';
const HUB_ID = '6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f';
const KEY = 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8';
const WS = `ws://${[127, 0, 0, 1].join('.')}:47917${HUB_WS_PATH}`;
const STOP_ALL_FAILED = "Couldn't stop the agents. Try again.";
const DISCONNECT_FAILED = "Couldn't disconnect the agent. Try again.";

const storedEndpoint = (lastConnectedAt: number) => ({
  hubId: HUB_ID,
  key: KEY,
  lastConnectedAt,
  ws: WS,
});

const notifyWatchers = (key: string) => {
  const listeners = fixture.watchers.get(key);
  if (listeners !== undefined) {
    for (const notify of listeners) {
      notify();
    }
  }
};

const notifyPermissionChanged = (kind: 'added' | 'removed', permissions: string[]) => {
  const listeners = kind === 'added' ? fixture.permissionsAdded : fixture.permissionsRemoved;
  for (const notify of listeners) {
    notify({ permissions });
  }
};

const seedRunningAgent = () => {
  fixture.items.set(LOCAL_AGENT_SETTINGS_STORAGE_KEY, { enabled: true });
  fixture.items.set(LOCAL_AGENT_CONTROLLERS_STORAGE_KEY, {
    controllers: [
      {
        connectedAt: 1,
        controllerId: CONTROLLER_ID,
        sessions: [
          {
            cliVersion: '1.0.0',
            cwd: '/tmp/project',
            openedAt: 1,
            sessionHandle: '99999999-8888-4777-8666-555555555555',
            sessionId: 'ses_1',
            title: 'Fix the tests',
          },
        ],
        transport: 'loopback',
      },
    ],
  });
};

describe('local agents settings', () => {
  beforeEach(() => {
    fixture.failKeys.clear();
    fixture.getItemCalls.length = 0;
    fixture.items.clear();
    fixture.permissionsAdded.clear();
    fixture.permissionsContains.mockReset();
    fixture.permissionsContains.mockResolvedValue(true);
    fixture.permissionsRemoved.clear();
    fixture.permissionsRequest.mockReset();
    fixture.permissionsRequest.mockResolvedValue(true);
    fixture.sendMessage.mockReset();
    fixture.watchers.clear();
  });

  it('says Stop all failed when the background answers that it did not run', async () => {
    seedRunningAgent();
    fixture.sendMessage.mockResolvedValue({ ok: false });
    const view = render(<LocalAgentsSettings />);

    fireEvent.click(await view.findByRole('button', { name: 'Stop all' }));

    await expect(view.findByText(STOP_ALL_FAILED)).resolves.toBeDefined();
    expect(view.queryByText("Couldn't save the setting. Try again.")).toBeNull();
    expect(fixture.sendMessage).toHaveBeenCalledWith({
      kind: 'stop_all',
      type: 'kilo-local-agents-command',
    });
  });

  it('says Disconnect failed when nothing answers the command', async () => {
    seedRunningAgent();
    fixture.sendMessage.mockRejectedValue(new Error('Receiving end does not exist.'));
    const view = render(<LocalAgentsSettings />);

    fireEvent.click(await view.findByRole('button', { name: 'Disconnect 11111111' }));

    await expect(view.findByText(DISCONNECT_FAILED)).resolves.toBeDefined();
    expect(view.queryByText("Couldn't save the setting. Try again.")).toBeNull();
  });

  it('treats an answer it cannot read as a failure and clears the error once a retry runs', async () => {
    seedRunningAgent();
    fixture.sendMessage.mockResolvedValueOnce({}).mockResolvedValueOnce({ ok: true });
    const view = render(<LocalAgentsSettings />);
    const stopAll = await view.findByRole('button', { name: 'Stop all' });

    fireEvent.click(stopAll);
    await expect(view.findByText(STOP_ALL_FAILED)).resolves.toBeDefined();

    fireEvent.click(stopAll);
    await vi.waitFor(() => {
      expect(fixture.sendMessage).toHaveBeenCalledTimes(2);
    });
    await vi.waitFor(() => {
      expect(view.queryByText(STOP_ALL_FAILED)).toBeNull();
    });
  });

  it.each([
    ['Stop all', STOP_ALL_FAILED],
    ['Disconnect 11111111', DISCONNECT_FAILED],
  ])('shows the %s failure after the background already cleared the rows', async (button, text) => {
    seedRunningAgent();
    // The background's order: the rows go first, then the step that fails answers `{ ok: false }`.
    fixture.sendMessage.mockImplementation(async () => {
      fixture.items.set(LOCAL_AGENT_CONTROLLERS_STORAGE_KEY, { controllers: [] });
      notifyWatchers(LOCAL_AGENT_CONTROLLERS_STORAGE_KEY);
      await vi.waitFor(() => {
        expect(view.queryByRole('button', { name: 'Stop all' })).toBeNull();
      });

      return { ok: false };
    });
    const view = render(<LocalAgentsSettings />);

    fireEvent.click(await view.findByRole('button', { name: button }));

    await expect(view.findByText(text)).resolves.toBeDefined();
  });

  it('drops a command error when the switch turns off, here or elsewhere', async () => {
    seedRunningAgent();
    fixture.sendMessage.mockResolvedValue({ ok: false });
    const view = render(<LocalAgentsSettings />);
    const toggle = await view.findByRole('switch', { name: 'Allow local agents' });

    fireEvent.click(await view.findByRole('button', { name: 'Stop all' }));
    await expect(view.findByText(STOP_ALL_FAILED)).resolves.toBeDefined();
    fireEvent.click(toggle);
    await vi.waitFor(() => {
      expect(view.queryByText(STOP_ALL_FAILED)).toBeNull();
    });
    fireEvent.click(toggle);
    await vi.waitFor(() => {
      expect(toggle.getAttribute('aria-checked')).toBe('true');
    });
    expect(view.queryByText(STOP_ALL_FAILED)).toBeNull();

    fireEvent.click(await view.findByRole('button', { name: 'Stop all' }));
    await expect(view.findByText(STOP_ALL_FAILED)).resolves.toBeDefined();
    // Another surface turns the switch off: the stored setting changes under the page.
    fixture.items.set(LOCAL_AGENT_SETTINGS_STORAGE_KEY, { enabled: false });
    notifyWatchers(LOCAL_AGENT_SETTINGS_STORAGE_KEY);
    await vi.waitFor(() => {
      expect(view.queryByText(STOP_ALL_FAILED)).toBeNull();
    });
  });

  it.each([
    {
      key: LOCAL_AGENT_SETTINGS_STORAGE_KEY,
      update: () => {
        fixture.items.set(LOCAL_AGENT_SETTINGS_STORAGE_KEY, { enabled: false });
      },
      verify: async (view: ReturnType<typeof render>) => {
        const toggle = () => view.getByRole('switch', { name: 'Allow local agents' });
        await vi.waitFor(() => {
          expect(toggle().getAttribute('aria-checked')).toBe('false');
        });
        expect(fixture.getItemCalls).toStrictEqual([LOCAL_AGENT_SETTINGS_STORAGE_KEY]);

        // Re-enabling renders the status again: a reset statusReadAt would turn it Not reachable.
        fixture.getItemCalls.length = 0;
        fixture.items.set(LOCAL_AGENT_SETTINGS_STORAGE_KEY, { enabled: true });
        notifyWatchers(LOCAL_AGENT_SETTINGS_STORAGE_KEY);
        await vi.waitFor(() => {
          expect(toggle().getAttribute('aria-checked')).toBe('true');
          expect(view.getByText('Reconnecting…')).toBeDefined();
        });
        expect(fixture.getItemCalls).toStrictEqual([LOCAL_AGENT_SETTINGS_STORAGE_KEY]);
        expect(view.queryByText('Not reachable')).toBeNull();
      },
    },
    {
      key: LOCAL_AGENT_CONTROLLERS_STORAGE_KEY,
      update: seedRunningAgent,
      verify: async (view: ReturnType<typeof render>) => {
        await vi.waitFor(() => {
          expect(fixture.getItemCalls).toStrictEqual([LOCAL_AGENT_CONTROLLERS_STORAGE_KEY]);
          expect(view.getByText('Connected agents')).toBeDefined();
          expect(view.getByText('Reconnecting…')).toBeDefined();
        });
      },
    },
    {
      key: LOCAL_AGENT_PAIRING_NOTICE_STORAGE_KEY,
      update: () => {
        fixture.items.set(LOCAL_AGENT_PAIRING_NOTICE_STORAGE_KEY, { notice: 'expired' });
      },
      verify: async (view: ReturnType<typeof render>) => {
        await vi.waitFor(() => {
          expect(fixture.getItemCalls).toStrictEqual([LOCAL_AGENT_PAIRING_NOTICE_STORAGE_KEY]);
          expect(view.getByText('Pairing link expired. Run pairing again.')).toBeDefined();
          expect(view.getByText('Reconnecting…')).toBeDefined();
        });
      },
    },
    {
      key: LOCAL_AGENT_ENDPOINTS_STORAGE_KEY,
      update: () => {
        fixture.items.set(LOCAL_AGENT_ENDPOINTS_STORAGE_KEY, {
          endpoints: [storedEndpoint(1_000_000 - 30_000)],
        });
      },
      verify: async (view: ReturnType<typeof render>) => {
        await vi.waitFor(() => {
          expect(fixture.getItemCalls).toStrictEqual([LOCAL_AGENT_ENDPOINTS_STORAGE_KEY]);
          expect(view.getByText('Reconnecting…')).toBeDefined();
        });
        expect(view.queryByText('Not reachable')).toBeNull();
      },
    },
  ])(
    'reads only $key when its watcher fires without resetting statusReadAt',
    async ({ key, update, verify }) => {
      const now = 1_000_000;
      const dateNow = vi.spyOn(Date, 'now').mockReturnValue(now);
      fixture.items.set(LOCAL_AGENT_SETTINGS_STORAGE_KEY, { enabled: true });
      fixture.items.set(LOCAL_AGENT_CONTROLLERS_STORAGE_KEY, { controllers: [] });
      fixture.items.set(LOCAL_AGENT_ENDPOINTS_STORAGE_KEY, {
        endpoints: [storedEndpoint(now - 30_000)],
      });
      fixture.items.set(LOCAL_AGENT_STATUS_STORAGE_KEY, {
        endpoints: [
          {
            address: '127.0.0.1:47917',
            endpointId: HUB_ID,
            hubId: HUB_ID,
            state: { attempt: 1, kind: 'backoff', until: 0 },
            transport: 'loopback',
          },
        ],
      });
      const view = render(<LocalAgentsSettings />);

      try {
        await expect(view.findByText('Reconnecting…')).resolves.toBeDefined();
        fixture.getItemCalls.length = 0;
        dateNow.mockReturnValue(now + 120_000);
        update();
        notifyWatchers(key);

        await verify(view);
      } finally {
        dateNow.mockRestore();
      }
    }
  );

  it('keeps a load error until the failed slice itself reloads', async () => {
    fixture.failKeys.add(LOCAL_AGENT_SETTINGS_STORAGE_KEY);
    const view = render(<LocalAgentsSettings />);

    await expect(view.findByText("Couldn't load local agents. Try again.")).resolves.toBeDefined();
    expect(view.getByRole('switch', { name: 'Allow local agents' }).hasAttribute('disabled')).toBe(
      true
    );

    seedRunningAgent();
    notifyWatchers(LOCAL_AGENT_CONTROLLERS_STORAGE_KEY);
    await expect(view.findByText('Connected agents')).resolves.toBeDefined();
    expect(view.getByText("Couldn't load local agents. Try again.")).toBeDefined();
    expect(view.getByRole('switch', { name: 'Allow local agents' }).hasAttribute('disabled')).toBe(
      true
    );

    fixture.failKeys.delete(LOCAL_AGENT_SETTINGS_STORAGE_KEY);
    fixture.items.set(LOCAL_AGENT_SETTINGS_STORAGE_KEY, { enabled: true });
    notifyWatchers(LOCAL_AGENT_SETTINGS_STORAGE_KEY);
    await vi.waitFor(() => {
      expect(view.queryByText("Couldn't load local agents. Try again.")).toBeNull();
      expect(
        view.getByRole('switch', { name: 'Allow local agents' }).getAttribute('aria-checked')
      ).toBe('true');
    });
  });

  it('refreshes statusReadAt when the status watcher fires', async () => {
    const now = 1_000_000;
    const dateNow = vi.spyOn(Date, 'now').mockReturnValue(now);
    fixture.items.set(LOCAL_AGENT_SETTINGS_STORAGE_KEY, { enabled: true });
    fixture.items.set(LOCAL_AGENT_CONTROLLERS_STORAGE_KEY, { controllers: [] });
    fixture.items.set(LOCAL_AGENT_ENDPOINTS_STORAGE_KEY, {
      endpoints: [storedEndpoint(now - 30_000)],
    });
    fixture.items.set(LOCAL_AGENT_STATUS_STORAGE_KEY, {
      endpoints: [
        {
          address: '127.0.0.1:47917',
          endpointId: HUB_ID,
          hubId: HUB_ID,
          state: { attempt: 1, kind: 'backoff', until: 0 },
          transport: 'loopback',
        },
      ],
    });
    const view = render(<LocalAgentsSettings />);

    try {
      await expect(view.findByText('Reconnecting…')).resolves.toBeDefined();
      fixture.getItemCalls.length = 0;
      dateNow.mockReturnValue(now + 120_000);
      notifyWatchers(LOCAL_AGENT_STATUS_STORAGE_KEY);

      await vi.waitFor(() => {
        expect(fixture.getItemCalls).toStrictEqual([LOCAL_AGENT_STATUS_STORAGE_KEY]);
        expect(view.getByText('Not reachable')).toBeDefined();
      });
    } finally {
      dateNow.mockRestore();
    }
  });

  it('refreshes reachability when the endpoint store watcher fires', async () => {
    const now = 1_000_000;
    const dateNow = vi.spyOn(Date, 'now').mockReturnValue(now);
    fixture.items.set(LOCAL_AGENT_SETTINGS_STORAGE_KEY, { enabled: true });
    fixture.items.set(LOCAL_AGENT_CONTROLLERS_STORAGE_KEY, { controllers: [] });
    fixture.items.set(LOCAL_AGENT_ENDPOINTS_STORAGE_KEY, {
      endpoints: [storedEndpoint(now - 30_000)],
    });
    fixture.items.set(LOCAL_AGENT_STATUS_STORAGE_KEY, {
      endpoints: [
        {
          address: 'hub.example.test:47917',
          endpointId: HUB_ID,
          hubId: HUB_ID,
          state: { attempt: 1, kind: 'backoff', until: 0 },
          transport: 'loopback',
        },
      ],
    });
    const view = render(<LocalAgentsSettings />);

    try {
      await expect(view.findByText('Reconnecting…')).resolves.toBeDefined();
      fixture.getItemCalls.length = 0;
      fixture.items.set(LOCAL_AGENT_ENDPOINTS_STORAGE_KEY, {
        endpoints: [storedEndpoint(now - 120_000)],
      });
      notifyWatchers(LOCAL_AGENT_ENDPOINTS_STORAGE_KEY);

      await vi.waitFor(() => {
        expect(fixture.getItemCalls).toStrictEqual([LOCAL_AGENT_ENDPOINTS_STORAGE_KEY]);
        expect(view.getByText('Not reachable')).toBeDefined();
      });
    } finally {
      dateNow.mockRestore();
    }
  });

  it('requests local agent permissions directly without changing the setting', async () => {
    fixture.items.set(LOCAL_AGENT_SETTINGS_STORAGE_KEY, { enabled: true });
    fixture.items.set(LOCAL_AGENT_CONTROLLERS_STORAGE_KEY, { controllers: [] });
    fixture.items.set(LOCAL_AGENT_STATUS_STORAGE_KEY, {
      endpoints: [
        {
          endpointId: 'native',
          state: { kind: 'host_missing', reason: 'permission_denied' },
          transport: 'native',
        },
      ],
    });
    const view = render(<LocalAgentsSettings />);
    const allow = await view.findByRole('button', { name: 'Allow permission' });

    fireEvent.click(allow);

    await vi.waitFor(() => {
      expect(fixture.permissionsRequest).toHaveBeenCalledWith({
        permissions: ['downloads', 'nativeMessaging', 'webNavigation'],
      });
    });
    expect(fixture.items.get(LOCAL_AGENT_SETTINGS_STORAGE_KEY)).toStrictEqual({ enabled: true });
    expect(
      view.getByRole('switch', { name: 'Allow local agents' }).getAttribute('aria-checked')
    ).toBe('true');
  });

  it('offers to allow pairing links when the setting is on without the permission', async () => {
    fixture.items.set(LOCAL_AGENT_SETTINGS_STORAGE_KEY, { enabled: true });
    fixture.permissionsContains.mockResolvedValue(false);
    fixture.permissionsRequest.mockImplementation(() => {
      fixture.permissionsContains.mockResolvedValue(true);

      return Promise.resolve(true);
    });
    const view = render(<LocalAgentsSettings />);
    const allow = await view.findByRole('button', { name: 'Allow pairing links' });

    expect(fixture.permissionsContains).toHaveBeenCalledWith({
      permissions: ['webNavigation'],
    });
    fireEvent.click(allow);

    await vi.waitFor(() => {
      expect(fixture.permissionsRequest).toHaveBeenCalledWith({
        permissions: ['downloads', 'nativeMessaging', 'webNavigation'],
      });
      expect(view.queryByRole('button', { name: 'Allow pairing links' })).toBeNull();
    });
    expect(fixture.items.get(LOCAL_AGENT_SETTINGS_STORAGE_KEY)).toStrictEqual({ enabled: true });
  });

  it('updates the pairing permission prompt when the permission is granted after the request returns', async () => {
    fixture.items.set(LOCAL_AGENT_SETTINGS_STORAGE_KEY, { enabled: true });
    fixture.permissionsContains.mockResolvedValue(false);
    fixture.permissionsRequest.mockResolvedValue(false);
    const view = render(<LocalAgentsSettings />);
    const allow = await view.findByRole('button', { name: 'Allow pairing links' });

    fireEvent.click(allow);
    await vi.waitFor(() => {
      expect(fixture.permissionsRequest).toHaveBeenCalledWith({
        permissions: ['downloads', 'nativeMessaging', 'webNavigation'],
      });
    });
    expect(view.getByRole('button', { name: 'Allow pairing links' })).toBeDefined();

    fixture.permissionsContains.mockResolvedValue(true);
    notifyPermissionChanged('added', ['webNavigation']);

    await vi.waitFor(() => {
      expect(view.queryByRole('button', { name: 'Allow pairing links' })).toBeNull();
    });
  });

  it('shows the pairing permission prompt when the permission is revoked at runtime', async () => {
    fixture.items.set(LOCAL_AGENT_SETTINGS_STORAGE_KEY, { enabled: true });
    fixture.items.set(LOCAL_AGENT_PAIRING_NOTICE_STORAGE_KEY, { notice: 'permission_required' });
    const view = render(<LocalAgentsSettings />);

    await vi.waitFor(() => {
      expect(fixture.permissionsContains).toHaveBeenCalledWith({
        permissions: ['webNavigation'],
      });
    });
    expect(view.queryByRole('button', { name: 'Allow pairing links' })).toBeNull();

    fixture.permissionsContains.mockResolvedValue(false);
    notifyPermissionChanged('removed', ['webNavigation']);

    await expect(view.findByRole('button', { name: 'Allow pairing links' })).resolves.toBeDefined();
  });

  it('does not show the pairing permission prompt while local agents are disabled', async () => {
    fixture.items.set(LOCAL_AGENT_SETTINGS_STORAGE_KEY, { enabled: false });
    fixture.items.set(LOCAL_AGENT_PAIRING_NOTICE_STORAGE_KEY, { notice: 'permission_required' });
    fixture.permissionsContains.mockResolvedValue(false);
    const view = render(<LocalAgentsSettings />);

    await vi.waitFor(() => {
      expect(
        view.getByRole('switch', { name: 'Allow local agents' }).getAttribute('aria-checked')
      ).toBe('false');
    });
    expect(view.queryByRole('button', { name: 'Allow pairing links' })).toBeNull();
  });

  it('updates the pairing permission prompt from the allow-permission button', async () => {
    fixture.items.set(LOCAL_AGENT_SETTINGS_STORAGE_KEY, { enabled: true });
    fixture.items.set(LOCAL_AGENT_CONTROLLERS_STORAGE_KEY, { controllers: [] });
    fixture.items.set(LOCAL_AGENT_STATUS_STORAGE_KEY, {
      endpoints: [
        {
          endpointId: 'native',
          state: { kind: 'host_missing', reason: 'permission_denied' },
          transport: 'native',
        },
      ],
    });
    fixture.permissionsContains.mockResolvedValue(false);
    fixture.permissionsRequest.mockImplementation(() => {
      fixture.permissionsContains.mockResolvedValue(true);

      return Promise.resolve(true);
    });
    const view = render(<LocalAgentsSettings />);
    await expect(view.findByRole('button', { name: 'Allow pairing links' })).resolves.toBeDefined();

    const allowPermission = await view.findByRole('button', { name: 'Allow permission' });
    await expect(view.findByRole('button', { name: 'Allow pairing links' })).resolves.toBeDefined();
    fireEvent.click(allowPermission);
    await vi.waitFor(() => {
      expect(fixture.permissionsRequest).toHaveBeenCalledWith({
        permissions: ['downloads', 'nativeMessaging', 'webNavigation'],
      });
    });
    await vi.waitFor(() => {
      expect(view.queryByRole('button', { name: 'Allow pairing links' })).toBeNull();
    });
  });

  it('shows a paired CLI that cannot be reached instead of the native-host hint', async () => {
    fixture.items.set(LOCAL_AGENT_SETTINGS_STORAGE_KEY, { enabled: true });
    fixture.items.set(LOCAL_AGENT_ENDPOINTS_STORAGE_KEY, {
      endpoints: [storedEndpoint(0)],
    });
    fixture.items.set(LOCAL_AGENT_STATUS_STORAGE_KEY, {
      endpoints: [
        {
          endpointId: 'native',
          state: { kind: 'host_missing', reason: 'not_installed' },
          transport: 'native',
        },
        {
          address: '127.0.0.1:47917',
          endpointId: HUB_ID,
          hubId: HUB_ID,
          state: { attempt: 7, kind: 'backoff', until: 0 },
          transport: 'loopback',
        },
      ],
    });
    const view = render(<LocalAgentsSettings />);

    await expect(view.findByText('Kilo CLI · 127.0.0.1:47917')).resolves.toBeDefined();
    expect(view.getByText('Not reachable')).toBeDefined();
    expect(
      view.getByText(
        'Start the Kilo CLI again to pair this browser. An entry that stays unreachable is removed after a day.'
      )
    ).toBeDefined();
    expect(view.queryByText('Kilo CLI not found. Run any Kilo CLI command once.')).toBeNull();
  });
});
