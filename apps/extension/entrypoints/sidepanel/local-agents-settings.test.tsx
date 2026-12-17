/* eslint-disable import/first, jest/no-hooks, jest/no-untyped-mock-factory, vitest/prefer-import-in-mock -- the WXT module mock must precede the component import */
// @vitest-environment jsdom

import { act, fireEvent, render } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fixture = vi.hoisted(() => ({
  getItemCalls: [] as string[],
  items: new Map<string, unknown>(),
  sendMessage: vi.fn<(message: unknown) => Promise<unknown>>(),
  watchers: new Map<string, Set<() => void>>(),
}));

vi.mock('#imports', () => ({
  browser: {
    permissions: { request: () => Promise.resolve(true) },
    runtime: { sendMessage: (message: unknown) => fixture.sendMessage(message) },
  },
  storage: {
    getItem: (key: string) => {
      fixture.getItemCalls.push(key);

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

import { LocalAgentsSettings } from './local-agents-settings';

const CONTROLLER_ID = '11111111-2222-4333-8444-555555555555';
const HUB_ID = '6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f';
const STOP_ALL_FAILED = "Couldn't stop the agents. Try again.";
const DISCONNECT_FAILED = "Couldn't disconnect the agent. Try again.";

const seedRunningAgent = () => {
  fixture.items.set('local:kiloLocalAgentSettings', { enabled: true });
  fixture.items.set('session:kiloLocalAgentControllers', {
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
    fixture.getItemCalls.length = 0;
    fixture.items.clear();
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
      fixture.items.set('session:kiloLocalAgentControllers', { controllers: [] });
      for (const notify of fixture.watchers.get('session:kiloLocalAgentControllers') ?? []) {
        notify();
      }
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
    fixture.items.set('local:kiloLocalAgentSettings', { enabled: false });
    for (const notify of fixture.watchers.get('local:kiloLocalAgentSettings') ?? []) {
      notify();
    }
    await vi.waitFor(() => {
      expect(view.queryByText(STOP_ALL_FAILED)).toBeNull();
    });
  });

  it.each([
    {
      key: 'local:kiloLocalAgentSettings',
      update: () => {
        fixture.items.set('local:kiloLocalAgentSettings', { enabled: true });
      },
    },
    {
      key: 'session:kiloLocalAgentControllers',
      update: seedRunningAgent,
    },
    {
      key: 'session:kiloLocalAgentPairingNotice',
      update: () => {
        fixture.items.set('session:kiloLocalAgentPairingNotice', { notice: 'expired' });
      },
    },
  ])(
    'reads only $key when its watcher fires without resetting statusReadAt',
    async ({ key, update }) => {
      const now = 1_000_000;
      const dateNow = vi.spyOn(Date, 'now').mockReturnValue(now);
      fixture.items.set('local:kiloLocalAgentSettings', { enabled: true });
      fixture.items.set('session:kiloLocalAgentControllers', { controllers: [] });
      fixture.items.set('session:kiloLocalAgentStatus', {
        endpoints: [
          {
            address: '127.0.0.1:47917',
            endpointId: HUB_ID,
            hubId: HUB_ID,
            lastConnectedAt: now - 30_000,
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
        await act(async () => {
          update();
          for (const notify of fixture.watchers.get(key) ?? []) {
            notify();
          }
          // Let the watcher's read settle and React commit its state update before asserting.
          await new Promise(resolve => setTimeout(resolve, 0));
        });

        expect(fixture.getItemCalls).toEqual([key]);
        expect(view.getByText('Reconnecting…')).toBeDefined();
        if (key === 'session:kiloLocalAgentControllers') {
          expect(view.getByText('Connected agents')).toBeDefined();
        }
        if (key === 'session:kiloLocalAgentPairingNotice') {
          expect(view.getByText('Pairing link expired. Run pairing again.')).toBeDefined();
        }
      } finally {
        dateNow.mockRestore();
      }
    }
  );

  it('refreshes statusReadAt when the status watcher fires', async () => {
    const now = 1_000_000;
    const dateNow = vi.spyOn(Date, 'now').mockReturnValue(now);
    fixture.items.set('local:kiloLocalAgentSettings', { enabled: true });
    fixture.items.set('session:kiloLocalAgentControllers', { controllers: [] });
    fixture.items.set('session:kiloLocalAgentStatus', {
      endpoints: [
        {
          address: '127.0.0.1:47917',
          endpointId: HUB_ID,
          hubId: HUB_ID,
          lastConnectedAt: now - 30_000,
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
      for (const notify of fixture.watchers.get('session:kiloLocalAgentStatus') ?? []) {
        notify();
      }

      await vi.waitFor(() => {
        expect(fixture.getItemCalls).toEqual(['session:kiloLocalAgentStatus']);
        expect(view.getByText('Not reachable')).toBeDefined();
      });
    } finally {
      dateNow.mockRestore();
    }
  });

  it('shows a paired CLI that cannot be reached instead of the native-host hint', async () => {
    fixture.items.set('local:kiloLocalAgentSettings', { enabled: true });
    fixture.items.set('session:kiloLocalAgentStatus', {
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
          lastConnectedAt: 0,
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
