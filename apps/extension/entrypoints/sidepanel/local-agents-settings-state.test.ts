import { describe, expect, it } from 'vitest';
import type { LocalAgentController, LocalAgentSession } from '@/src/shared/local-agents/registry';
import type { LocalAgentEndpointStatus } from '@/src/shared/local-agents/status';
import {
  LOOPBACK_RECONNECT_GRACE_MS,
  deriveLocalAgentsSettingsView,
} from './local-agents-settings-state';

const NOW = 10_000_000;
const HUB_ID = '6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f';

const session = (sessionId: string): LocalAgentSession => ({
  cliVersion: '1.0.0',
  cwd: '/tmp',
  openedAt: 1,
  sessionHandle: `${sessionId}-handle`,
  sessionId,
  title: sessionId,
});

const controller = (controllerId: string, sessions: LocalAgentSession[]): LocalAgentController => ({
  connectedAt: 1,
  controllerId,
  sessions,
  transport: 'loopback',
});

const endpoint = (state: LocalAgentEndpointStatus['state']): LocalAgentEndpointStatus => ({
  endpointId: 'native',
  state,
  transport: 'native',
});

const loopback = (state: LocalAgentEndpointStatus['state']): LocalAgentEndpointStatus => ({
  address: '127.0.0.1:47917',
  endpointId: HUB_ID,
  hubId: HUB_ID,
  state,
  transport: 'loopback',
});

const storedEndpoint = (lastConnectedAt?: number) => ({
  hubId: HUB_ID,
  ...(lastConnectedAt === undefined ? {} : { lastConnectedAt }),
});

const viewOf = (
  status: LocalAgentEndpointStatus[],
  enabled: boolean | undefined,
  endpoints: ReturnType<typeof storedEndpoint>[] = []
) => deriveLocalAgentsSettingsView({ controllers: [], enabled, endpoints, now: NOW, status });

describe('local agents settings view', () => {
  it('shows nothing while the switch value is unknown or off', () => {
    const unknown = deriveLocalAgentsSettingsView({
      controllers: [],
      enabled: undefined,
      endpoints: [],
      now: NOW,
      status: [loopback({ attempt: 1, kind: 'connected' })],
    });

    expect(unknown.emptyState).toBe('none');
    expect(viewOf([], false).emptyState).toBe('none');
    expect(viewOf([loopback({ attempt: 1, kind: 'connected' })], false)).toStrictEqual({
      controllers: [],
      emptyState: 'none',
      enabled: false,
      loopbackEndpoints: [],
    });
  });

  it('lists controllers and hides every empty state once agents exist', () => {
    const view = deriveLocalAgentsSettingsView({
      controllers: [
        controller('a', [session('s1'), session('s2')]),
        controller('b', [session('s3')]),
      ],
      enabled: true,
      endpoints: [],
      now: NOW,
      status: [endpoint({ kind: 'host_missing', reason: 'not_installed' })],
    });

    expect(view.emptyState).toBe('none');
    expect(view.controllers).toHaveLength(2);
    expect(view.controllers[0]?.sessions).toHaveLength(2);
  });

  it('omits controllers with no open sessions and keeps the empty state', () => {
    const view = deriveLocalAgentsSettingsView({
      controllers: [controller('empty', [])],
      enabled: true,
      endpoints: [],
      now: NOW,
      status: [loopback({ attempt: 1, kind: 'connected' })],
    });

    expect(view.controllers).toStrictEqual([]);
    expect(view.emptyState).toBe('connected');
  });

  it('prefers a live connection over a missing native host', () => {
    expect(
      viewOf(
        [
          endpoint({ kind: 'host_missing', reason: 'not_installed' }),
          endpoint({ attempt: 1, kind: 'connected' }),
        ],
        true
      ).emptyState
    ).toBe('connected');
  });

  it('keeps the missing-host reason so the hint matches the cause', () => {
    expect(
      viewOf([endpoint({ kind: 'host_missing', reason: 'not_installed' })], true).emptyState
    ).toBe('host_missing_not_installed');
    expect(
      viewOf([endpoint({ kind: 'host_missing', reason: 'permission_denied' })], true).emptyState
    ).toBe('host_missing_permission');
  });

  it('waits while the transport is still dialing', () => {
    expect(viewOf([endpoint({ attempt: 1, kind: 'connecting' })], true).emptyState).toBe('waiting');
  });

  it('shows a paired CLI that dropped instead of the native-host hint', () => {
    const view = viewOf(
      [
        endpoint({ kind: 'host_missing', reason: 'not_installed' }),
        loopback({ attempt: 3, kind: 'backoff', until: NOW + 4000 }),
      ],
      true,
      [storedEndpoint(NOW - 10_000)]
    );

    expect(view.emptyState).toBe('none');
    expect(view.loopbackEndpoints).toStrictEqual([
      { address: '127.0.0.1:47917', endpointId: HUB_ID, reachability: 'reconnecting' },
    ]);
  });

  it('calls a paired CLI unreachable once it has been gone longer than the grace period', () => {
    const backoff: LocalAgentEndpointStatus['state'] = {
      attempt: 7,
      kind: 'backoff',
      until: NOW + 60_000,
    };

    expect(
      viewOf([loopback(backoff)], true, [storedEndpoint(NOW - LOOPBACK_RECONNECT_GRACE_MS - 1)])
        .loopbackEndpoints[0]?.reachability
    ).toBe('unreachable');
    expect(
      viewOf([loopback(backoff)], true, [storedEndpoint(NOW - LOOPBACK_RECONNECT_GRACE_MS + 1)])
        .loopbackEndpoints[0]?.reachability
    ).toBe('reconnecting');
    // No record of it ever being reachable in this browser session.
    expect(viewOf([loopback(backoff)], true).loopbackEndpoints[0]?.reachability).toBe(
      'unreachable'
    );
  });

  it('shows a connected CLI as connected, with the idle hint', () => {
    const view = viewOf([loopback({ attempt: 1, kind: 'connected' })], true, [
      storedEndpoint(NOW - 3_600_000),
    ]);

    expect(view.emptyState).toBe('connected');
    expect(view.loopbackEndpoints[0]?.reachability).toBe('connected');
  });
});
