import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';
import { useQuery } from '@tanstack/react-query';

import { useAuth } from '@/lib/auth/auth-context';
import { getDevicePushToken, getNotificationPermissionStatus } from '@/lib/notifications';
import { SETTLE_WHILE_OFFLINE } from '@/lib/query/settle-while-offline';
import { useTRPC } from '@/lib/trpc';

import { deriveGateSettled } from './agent-push-preference';

/** The single cache key every surface reads and invalidates for OS permission. */
export const NOTIFICATION_PERMISSION_QUERY_KEY = ['notificationPermission'] as const;
/** The single cache key every surface reads and invalidates for the device push token. */
export const DEVICE_PUSH_TOKEN_QUERY_KEY = ['devicePushToken'] as const;

export type PushTokenEntry = inferRouterOutputs<MobileRouter>['user']['getMyPushTokens'][number];

export type NotificationMasterGate = Readonly<{
  /** No answer yet: do not render an enabled/disabled claim. */
  loading: boolean;
  /** Every input answered, including by failing. */
  settled: boolean;
  /**
   * Every input answered with data rather than failing. A surface may only
   * claim pushes are off when this is true: a read that failed leaves the
   * answer unknown.
   */
  answered: boolean;
  /** The OS allows this app to post notifications. */
  permissionGranted: boolean;
  /** OS permission granted and this device's token is registered on the account. */
  pushEnabled: boolean;
  /** The OS permission read's pending state, for the settings retry and skeleton. */
  permissionLoading: boolean;
  /** The OS permission read failed, keeping the settled-off presentation with retry. */
  permissionError: boolean;
  refetchPermission: () => Promise<void>;
  /** This device's current push token, or null before one is minted. */
  deviceToken: string | null;
  deviceTokenError: boolean;
  refetchDeviceToken: () => Promise<void>;
  pushTokensError: boolean;
  refetchPushTokens: () => Promise<void>;
  /** The push-token cache key mutations invalidate and optimistically update. */
  pushTokensQueryKey: readonly unknown[];
}>;

/**
 * Whether pushes can reach this device: the OS permission plus a token the
 * account holds. The settings screen's master switch is the same pair, so a
 * screen that says "push is off" and the switch that turns it back on cannot
 * disagree.
 *
 * This hook is the single source of truth for the gate's queries, cache keys,
 * offline-settling policy, and derived registration state. Every read settles
 * while offline so neither the settings screen nor notification history stays
 * on its skeleton when the online manager disagrees with reachability.
 *
 * A permission read that fails counts as not granted, which is what
 * `deriveGateSettled` short-circuits on: neither token query can enable pushes
 * while the gate is closed, so both are disabled until permission is granted.
 */
export function useNotificationMasterGate(): NotificationMasterGate {
  const trpc = useTRPC();
  const { hasSession } = useAuth();

  const permission = useQuery({
    queryKey: NOTIFICATION_PERMISSION_QUERY_KEY,
    queryFn: async () => (await getNotificationPermissionStatus()) === 'granted',
    ...SETTLE_WHILE_OFFLINE,
  });
  const permissionGranted = permission.data === true;

  const deviceToken = useQuery({
    queryKey: DEVICE_PUSH_TOKEN_QUERY_KEY,
    queryFn: getDevicePushToken,
    enabled: permissionGranted,
    ...SETTLE_WHILE_OFFLINE,
  });
  const pushTokenOptions = trpc.user.getMyPushTokens.queryOptions();
  const pushTokens = useQuery({
    ...pushTokenOptions,
    enabled: hasSession && permissionGranted,
    // The history screen waits for this gate, so a paused read would hold its
    // content behind a gate that never answers.
    ...SETTLE_WHILE_OFFLINE,
  });

  const settled = deriveGateSettled({
    permissionSettled: permission.isFetched || permission.isError,
    permissionGranted,
    pushTokensSettled: pushTokens.isFetched || pushTokens.isError,
    deviceTokenSettled: deviceToken.isFetched || deviceToken.isError,
  });
  const registeredToken = deviceToken.data ?? null;
  const serverRegistered =
    registeredToken !== null &&
    (pushTokens.data ?? []).some(entry => entry.token === registeredToken);

  return {
    loading: !settled,
    settled,
    answered:
      permission.isSuccess &&
      (!permissionGranted || (pushTokens.isSuccess && deviceToken.isSuccess)),
    permissionGranted,
    pushEnabled: permissionGranted && serverRegistered,
    permissionLoading: permission.isLoading,
    permissionError: permission.isError,
    refetchPermission: async () => {
      await permission.refetch();
    },
    deviceToken: registeredToken,
    deviceTokenError: deviceToken.isError,
    refetchDeviceToken: async () => {
      await deviceToken.refetch();
    },
    pushTokensError: pushTokens.isError,
    refetchPushTokens: async () => {
      await pushTokens.refetch();
    },
    pushTokensQueryKey: pushTokenOptions.queryKey,
  };
}
