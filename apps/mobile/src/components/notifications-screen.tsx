/* eslint-disable max-lines -- notification settings keep OS permission, registration, and preference mutations together. */
import {
  NOTIFICATION_PREFERENCE_DEFAULTS,
  NOTIFICATION_PREVIEW_MODES,
  type NotificationPreviews,
} from '@kilocode/notifications';
import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';
import { hashKey, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import * as Application from 'expo-application';
import * as Notifications from 'expo-notifications';
import {
  Bell,
  BellOff,
  Bot,
  KeyRound,
  ListTodo,
  MessageSquare,
  RefreshCw,
  ShieldAlert,
  Smartphone,
  Wallet,
} from '@/components/ui/icons';
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Alert, Linking, Platform, Pressable, View } from 'react-native';
import { ActivityIndicator } from '@/components/ui/activity-indicator';
import { toast } from 'sonner-native';

import { deriveMasterGateLeadingPresentation } from '@/components/notifications-master-gate';
import { BriefingNotificationCategoryRow } from '@/components/agent-briefing/briefing-notification-toggle';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { ConfigureRow } from '@/components/ui/configure-row';
import { PreferenceRow } from '@/components/ui/preference-row';
import { RowGroup } from '@/components/ui/row-group';
import { RowFrame } from '@/components/ui/row-frame';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { renderRowTrailing } from '@/components/ui/row-trailing';
import { Section } from '@/components/ui/section';
import {
  invalidateLiveActivitiesSystemSwitchCache,
  liveActivitiesAllowedBySystem,
} from '@/glanceable-ios/system-switch';
import { createSubmitLock } from '@/lib/submit-lock';
import { ScreenHeader } from '@/components/screen-header';
import {
  SettingsSearchScrollView,
  SettingsTarget,
} from '@/components/settings-search/settings-target';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import { useAuth } from '@/lib/auth/auth-context';
import { currentAuthEpoch } from '@/lib/auth/auth-epoch';
import {
  awaitLogoutReconciliationSettled,
  hasPendingPushUnregister,
} from '@/lib/auth/logout-reconciliation';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { STATE_ACTION_CLASS } from '@/lib/a11y/tap-target';
import {
  applyAgentPushOptimistic,
  deriveAgentPushEditable,
  deriveShowEnableCta,
  NOTIFICATION_CATEGORY_KEYS,
  type NotificationCategoryKey,
  type NotificationPreferences,
  readAgentPushPreference,
  rollbackAgentPushOptimistic,
} from '@/lib/hooks/agent-push-preference';
import {
  NOTIFICATION_PERMISSION_QUERY_KEY,
  type PushTokenEntry,
  useNotificationMasterGate,
} from '@/lib/hooks/use-notification-master-gate';
import { useAppLifecycle } from '@/lib/hooks/use-app-lifecycle';
import {
  assertCurrentMutationEpoch,
  ensureMutationEpoch,
  getMutationEpoch,
  isCurrentMutationEpoch,
  recordMutationEpoch,
  withMutationAuthFence,
} from '@/lib/hooks/mutation-auth-fence';
import {
  isLatestMutationGeneration,
  nextMutationGeneration,
} from '@/lib/hooks/mutation-generations';
import { useLiveActivityPreference } from '@/lib/hooks/use-live-activity-preference';
import { getResolvedLanguage } from '@/lib/hooks/use-language-preference';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import {
  DEVICE_PUSH_TOKEN_QUERY_KEY,
  emitNotificationPermissionResponded,
  emitNotificationTokenUpdated,
  getNotificationPermissionStatus,
  getPlatform,
  registerForPushNotifications,
} from '@/lib/notifications';
import { useTRPC } from '@/lib/trpc';
import { readTrpcErrorField } from '@/lib/trpc-error';
import {
  NOTIFICATION_AGENT_BRIEF_SETTING,
  NOTIFICATION_CATEGORY_SETTINGS,
  NOTIFICATION_DEVICE_SETTING,
  NOTIFICATION_GLANCEABLE_SETTING,
  NOTIFICATION_PREVIEW_SETTING,
} from '@/lib/settings-search/notification-sources';
import { type SettingsTargetProps } from '@/lib/settings-search/definitions';
import { cn } from '@/lib/utils';

/**
 * Opens the page where this app's notifications are turned on and off.
 *
 * Android has a page for exactly that, and `openSettings` lands on App info, a
 * tap away from it. iOS lets an app open only its own settings page, which
 * holds the notification switch. A device that refuses the intent falls back to
 * App info, which still leads there.
 */
async function openNotificationSettings(): Promise<void> {
  const packageName = Application.applicationId;
  if (Platform.OS === 'android' && packageName !== null) {
    try {
      await Linking.sendIntent('android.settings.APP_NOTIFICATION_SETTINGS', [
        { key: 'android.provider.extra.APP_PACKAGE', value: packageName },
      ]);
      return;
    } catch {
      // Fall back to App info below.
    }
  }
  await Linking.openSettings();
}

/**
 * The master gate's bell, by its settled presentation. The neutral state reads
 * nothing yet, so it keeps the tile's frame with a loading mark instead of one
 * of these.
 */
const MASTER_GATE_ICON = { on: Bell, off: BellOff } as const;

/**
 * The master row's subtitle, by its settled presentation: the neutral state
 * says nothing yet, so it has no key.
 */
const MASTER_GATE_SUBTITLE_KEYS = {
  neutral: undefined,
  on: 'notifications.onDescription',
  off: 'notifications.offDescription',
} as const;

/**
 * Read the system live-activities switch, bypassing any cached answer so a
 * return from Settings observes the switch immediately instead of waiting for
 * the cache TTL.
 */
function readSystemLiveActivitiesAllowed(): boolean {
  invalidateLiveActivitiesSystemSwitchCache();
  return liveActivitiesAllowedBySystem();
}

/**
 * The glanceable row's subtitle: what it promises while the OS allows it, and
 * what to do about it when the OS does not. Each platform names its own surface
 * and its own setting.
 */
function glanceableSubtitleKey(allowed: boolean, isIos: boolean): string {
  if (!allowed) {
    return isIos ? 'glanceable.activityKitDisabledBody' : 'notifications.disabledMessage';
  }
  return isIos ? 'notifications.liveActivitySubtitle' : 'notifications.liveUpdateSubtitle';
}

/**
 * Resolve which category a `setNotificationPreferences` mutation invocation was
 * for from its `{ [category]: next }` payload. Each row sends exactly one
 * category key, so each mutation callback can scope its pending/optimistic
 * bookkeeping to its own category instead of a shared, race-prone ref.
 */
function categoryFromVariables(
  variables: Partial<Record<string, unknown>>
): NotificationCategoryKey | undefined {
  return NOTIFICATION_CATEGORY_KEYS.find(key => key in variables);
}

type InlineRetryProps = Readonly<{ label: string; color: string; onPress: () => void }>;

function InlineRetry({ label, color, onPress }: InlineRetryProps) {
  const { t } = useTranslation();
  return (
    <Pressable
      className={cn(STATE_ACTION_CLASS, 'flex-row items-center gap-1 active:opacity-70')}
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={label}
    >
      <RefreshCw size={14} color={color} />
      <Text className="text-xs font-medium text-destructive">{t('common.retry')}</Text>
    </Pressable>
  );
}

type CategoryMeta = Readonly<{
  key: NotificationCategoryKey;
  subtitleKey: string;
  icon: typeof KeyRound;
  accessibilityLabelKey?: string;
}>;

const CATEGORY_META_BY_KEY = {
  agentAttention: {
    subtitleKey: 'notifications.category.agentAttentionSubtitle',
    icon: KeyRound,
  },
  agentUpdates: {
    subtitleKey: 'notifications.category.agentUpdatesSubtitle',
    icon: Bot,
  },
  sessionStatus: {
    subtitleKey: 'notifications.category.sessionStatusSubtitle',
    icon: ListTodo,
  },
  balanceAlerts: {
    subtitleKey: 'notifications.category.balanceAlertsSubtitle',
    icon: Wallet,
  },
  spendAlerts: {
    subtitleKey: 'notifications.category.spendAlertsSubtitle',
    icon: Wallet,
    // A dedicated label for the device scene: the spend view owns a switch with
    // the same visible wording, so this row's control must be addressable on
    // its own. The low-balance sheet uses the same `*A11y` pattern.
    accessibilityLabelKey: 'notifications.category.spendAlertsToggle',
  },
  securityFindings: {
    subtitleKey: 'notifications.category.securityFindingsSubtitle',
    icon: ShieldAlert,
  },
} as const satisfies Record<NotificationCategoryKey, Omit<CategoryMeta, 'key'>>;

const toMeta = (key: NotificationCategoryKey): CategoryMeta => ({
  key,
  ...CATEGORY_META_BY_KEY[key],
});
const CATEGORY_META: readonly CategoryMeta[] = NOTIFICATION_CATEGORY_KEYS.map(key => toMeta(key));

/**
 * The reason each gated category shows while the server marks it unavailable.
 * The response's old `unavailableReason` was an English sentence, so the row
 * renders mobile copy instead: the reason must read in the user's language.
 * Of the categories mobile renders, only balance alerts and security findings
 * carry a gate in the server's capability map
 * (`apps/web/src/routers/user-router.ts: computeNotificationCapabilities`); the
 * other four are always available there.
 *
 * This is the fallback for a response that carries no reason code at all — a
 * server predating the code sent the very sentence this copy translates — so
 * such a row keeps the same meaning in the reader's language.
 */
const CATEGORY_UNAVAILABLE_SUBTITLE_KEYS: ReadonlyMap<NotificationCategoryKey, string> = new Map([
  ['balanceAlerts', 'notifications.category.balanceAlertsUnavailable'],
  ['securityFindings', 'notifications.category.securityFindingsUnavailable'],
]);

/** Per-category availability from the preferences response `capabilities` map. */
type NotificationPreferencesResponse =
  inferRouterOutputs<MobileRouter>['user']['getNotificationPreferences'];
type NotificationCategoryCapability =
  NotificationPreferencesResponse['capabilities'][NotificationCategoryKey];
type UnavailableReasonCode = NonNullable<NotificationCategoryCapability['unavailableReasonCode']>;

/**
 * The server sends a machine-readable reason code, never a sentence: each code
 * maps to a catalog key so the row reads in the reader's language. Literal
 * values, never a template, so the catalog check can see the keys.
 */
const UNAVAILABLE_REASON_KEY = {
  organizationRequired: 'notifications.category.balanceAlertsUnavailable',
  securityAgentRequired: 'notifications.category.securityFindingsUnavailable',
} satisfies Partial<Record<UnavailableReasonCode, string>>;

/** A code from a newer server must fall back, never render raw. */
function unavailableReasonKey(code: string | null | undefined): string | undefined {
  // Object.hasOwn (not `in`) so an inherited member like 'constructor' falls
  // back to the subtitle instead of handing a prototype member to `t()`.
  if (code == null || !Object.hasOwn(UNAVAILABLE_REASON_KEY, code)) {
    return undefined;
  }
  return UNAVAILABLE_REASON_KEY[code as keyof typeof UNAVAILABLE_REASON_KEY];
}

type CategoryRowProps = Readonly<{
  meta: CategoryMeta;
  queryKey: readonly unknown[];
  queryClient: ReturnType<typeof useQueryClient>;
  preferences: NotificationPreferences | undefined;
  capability: NotificationCategoryCapability | undefined;
  disabled: boolean;
  isPending: boolean;
  onChange: (next: boolean) => void;
}>;

function CategoryRow({
  meta,
  queryKey,
  queryClient,
  preferences,
  capability,
  disabled,
  isPending,
  onChange,
}: CategoryRowProps) {
  const { t } = useTranslation();
  const Icon = meta.icon;
  // Display the optimistic value while a mutation is in flight; otherwise
  // fall back to the persisted value (or the default-ON semantics when the
  // query has not yet resolved).
  const displayedValue = isPending
    ? readAgentPushPreference(queryClient, queryKey, meta.key)
    : (preferences?.[meta.key] ?? readAgentPushPreference(queryClient, queryKey, meta.key));
  const editable = deriveAgentPushEditable({ hasData: preferences != null, isPending });
  // An unavailable category is a terminal, non-retryable state: the switch is
  // disabled and the row explains itself in the reader's language. The server's
  // old `unavailableReason` sentence is English prose and must never render — it
  // cannot be translated — so the reason comes from the code map, or from
  // `CATEGORY_UNAVAILABLE_SUBTITLE_KEYS` when the response carries no code. A
  // missing entry (the `noUncheckedIndexedAccess` widening) defaults to
  // available.
  const unavailable = capability?.available === false;
  const unavailableReasonCode = capability?.unavailableReasonCode;
  const isDisabled = disabled || !editable || unavailable;
  const setting = NOTIFICATION_CATEGORY_SETTINGS[meta.key];
  const title = t(setting.label);
  // The server names the reason with a code, never a sentence: a known code
  // resolves to catalog copy, and an unknown one falls back to the category's
  // own localized subtitle.
  const reasonKey = unavailable ? unavailableReasonKey(unavailableReasonCode) : undefined;
  // A response with no code at all comes from a server that predates the code
  // contract, which sent the sentence the category's catalog reason translates:
  // the row keeps that meaning in the reader's language.
  const noCodeFallbackKey =
    unavailable && unavailableReasonCode == null
      ? (CATEGORY_UNAVAILABLE_SUBTITLE_KEYS.get(meta.key) ?? meta.subtitleKey)
      : meta.subtitleKey;
  const subtitle = t(reasonKey ?? noCodeFallbackKey);
  // Most rows take the visible title as their control label; the spend row
  // carries its own so the device scene can address it unambiguously.
  const accessibilityLabel = meta.accessibilityLabelKey ? t(meta.accessibilityLabelKey) : title;
  return (
    <SettingsTarget item={setting}>
      <PreferenceRow
        icon={Icon}
        title={title}
        subtitle={subtitle}
        value={displayedValue}
        disabled={isDisabled}
        busy={isPending}
        resolveValue={() => readAgentPushPreference(queryClient, queryKey, meta.key)}
        // The switch cell is the one the LIVE UPDATES and PUSH rows use, so the
        // three sections share one switch column instead of the category rows
        // landing a few points nearer the screen edge.
        accessibilityLabel={accessibilityLabel}
        onValueChange={value => {
          if (isDisabled) {
            return;
          }
          onChange(value);
        }}
      />
    </SettingsTarget>
  );
}

/**
 * The master push gate's enable flow: one step at a time, so no second tap can
 * start the OS permission request or the token registration the first one owns.
 */
type EnablePhase = 'requesting-permission' | 'registering-token' | null;

export function NotificationsScreen({ settingsTarget }: Readonly<SettingsTargetProps>) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const colors = useThemeColors();
  const { t } = useTranslation();
  const { hasSession, utsUserId } = useAuth();
  const isAuthenticated = hasSession;

  const [enablePhase, setEnablePhase] = useState<EnablePhase>(null);
  // The permission read is a native round trip, and the busy flag renders only
  // after it: a second tap in that window would request the permission and
  // register the token twice. Only a synchronous lock closes it.
  const enableLock = useRef(createSubmitLock());
  // The `setNotificationPreferences` mutation object is shared across every
  // category row, and its `isPending` is a single flag for the whole procedure. Two
  // category flips can therefore be in flight at once, so we track the set of
  // in-flight categories explicitly and scope each row's busy state to its own
  // key. Each mutation callback resolves its own category from `variables`
  // (the single `{ [category]: next }` payload) rather than a shared ref, so a
  // later flip can never clear an earlier flip's pending/optimistic state. The
  // stored epoch lets a stale settlement clear only the entry its own call
  // created, never a newer account's pending row.
  const [pendingCategories, setPendingCategories] = useState<
    ReadonlyMap<NotificationCategoryKey, number>
  >(() => new Map());

  // The preview row is a single string-enum control (not a boolean category),
  // so its in-flight, error, and last-intent state is tracked separately from
  // `pendingCategories`. `previewIntent` remembers the value the user last
  // tried to set so the inline retry can re-attempt it.
  const [pendingPreviewEpoch, setPendingPreviewEpoch] = useState<number | undefined>(undefined);
  const isPreviewPending =
    pendingPreviewEpoch !== undefined && isCurrentMutationEpoch(pendingPreviewEpoch);
  const isCategoryPending = (category: NotificationCategoryKey) => {
    const epoch = pendingCategories.get(category);
    return epoch !== undefined && isCurrentMutationEpoch(epoch);
  };
  const [previewErrorCode, setPreviewErrorCode] = useState<string | undefined>(undefined);
  const [previewIntent, setPreviewIntent] = useState<NotificationPreviews>(
    NOTIFICATION_PREFERENCE_DEFAULTS.notificationPreviews
  );

  const {
    settled: gateSettled,
    permissionGranted,
    pushEnabled: notificationsEnabled,
    permissionLoading,
    permissionError,
    refetchPermission,
    deviceToken,
    deviceTokenError,
    refetchDeviceToken,
    pushTokensError,
    refetchPushTokens,
    pushTokensQueryKey,
  } = useNotificationMasterGate();

  const {
    data: preferences,
    isLoading: preferencesLoading,
    isError: preferencesError,
    refetch: refetchPreferences,
  } = useQuery({
    ...trpc.user.getNotificationPreferences.queryOptions(),
    enabled: isAuthenticated,
  });
  const preferencesQueryKey = trpc.user.getNotificationPreferences.queryOptions().queryKey;

  // Master gate: OS permission granted AND device push token registered on backend.
  const showEnableCta = deriveShowEnableCta(notificationsEnabled);

  const {
    liveActivityEnabled,
    hasLoaded: liveActivityLoaded,
    setLiveActivityEnabled,
  } = useLiveActivityPreference();
  // ActivityKit's own switch. Read on mount and again on every foreground,
  // because the only way to change it is to leave for Settings and come back.
  const [systemAllowsLiveActivities, setSystemAllowsLiveActivities] = useState(
    readSystemLiveActivitiesAllowed
  );
  const isIos = Platform.OS === 'ios';
  // The OS switch that governs the glanceable surface: ActivityKit's own on
  // iOS, the notification permission on Android, which is what a Live Update
  // posts through.
  const systemAllowsGlanceable = isIos ? systemAllowsLiveActivities : permissionGranted;
  // Off in Settings, or a state the screen has not read yet: either way the
  // switch must not accept a change it cannot honor.
  const liveActivityRowDisabled =
    !liveActivityLoaded || !systemAllowsGlanceable || (!isIos && permissionLoading);

  // Re-check permission on foreground resume
  const { isActive } = useAppLifecycle();
  const wasActiveRef = useRef(isActive);
  useEffect(() => {
    if (!wasActiveRef.current && isActive) {
      void queryClient.invalidateQueries({ queryKey: NOTIFICATION_PERMISSION_QUERY_KEY });
      setSystemAllowsLiveActivities(readSystemLiveActivitiesAllowed());
    }
    wasActiveRef.current = isActive;
  }, [isActive, queryClient]);

  // onError policy: roll back the onMutate snapshot (latest generation only)
  // and toast error.message.
  const registerToken = useMutation(
    trpc.user.registerPushToken.mutationOptions({
      onMutate: async () => {
        await queryClient.cancelQueries({ queryKey: pushTokensQueryKey });
        const generation = nextMutationGeneration(hashKey(pushTokensQueryKey));
        const previous = queryClient.getQueryData<PushTokenEntry[]>(pushTokensQueryKey);
        if (deviceToken) {
          queryClient.setQueryData<PushTokenEntry[]>(pushTokensQueryKey, old => [
            ...(old ?? []),
            {
              token: deviceToken,
              platform: getPlatform(),
              locale: getResolvedLanguage(),
              appVersion: Application.nativeApplicationVersion ?? null,
            },
          ]);
        }
        return { previous, generation };
      },
      onError: (error, _vars, context) => {
        if (
          context?.previous &&
          isLatestMutationGeneration(hashKey(pushTokensQueryKey), context.generation)
        ) {
          queryClient.setQueryData(pushTokensQueryKey, context.previous);
        }
        toast.error(error.message);
      },
      onSettled: () => {
        void queryClient.invalidateQueries({ queryKey: pushTokensQueryKey });
        void queryClient.invalidateQueries({ queryKey: DEVICE_PUSH_TOKEN_QUERY_KEY });
      },
      // One fixed cache entry, so a single static scope id serializes the
      // network call (rule 2).
      scope: { id: 'push-tokens' },
    })
  );

  // A single shared `setNotificationPreferences` mutation reused for every
  // category. We pass ONE key per call so the server-side partial update
  // only touches the column the user is flipping; the optimistic helper
  // scopes its in-memory flip to that same key.
  // onError policy: reconcile only the category this call flipped (so a
  // concurrent mutation's category or field survives), leaving the cache
  // untouched after an account switch or sign-out, and toast error.message.
  const setPreferenceOptions = trpc.user.setNotificationPreferences.mutationOptions({
    // async so the optimistic write commits before the mutation body runs.
    onMutate: async variables => {
      const epoch = ensureMutationEpoch(variables);
      assertCurrentMutationEpoch(epoch);
      const category = categoryFromVariables(variables);
      if (category == null) {
        return undefined;
      }
      const next = variables[category];
      if (next === undefined) {
        return undefined;
      }
      // The helper stamps its own generation after its `cancelQueries`
      // await, so the stamp cannot drift from the cache write it guards.
      const context = await applyAgentPushOptimistic({
        queryClient,
        queryKey: preferencesQueryKey,
        next,
        category,
        epoch,
      });
      return context;
    },
    onError: (error, variables, context) => {
      if (context) {
        rollbackAgentPushOptimistic({
          queryClient,
          queryKey: preferencesQueryKey,
          context,
        });
      }
      if (!isCurrentMutationEpoch(context?.epoch ?? getMutationEpoch(variables))) {
        return;
      }
      toast.error(error.message);
      if (variables.notificationPreviews !== undefined) {
        setPreviewErrorCode(readTrpcErrorField(error, 'code'));
      }
    },
    onSuccess: (data, variables, context) => {
      if (!isCurrentMutationEpoch(context?.epoch ?? getMutationEpoch(variables))) {
        return;
      }
      const cached = queryClient.getQueryData<NotificationPreferencesResponse>(preferencesQueryKey);
      if (cached === undefined) {
        void queryClient.invalidateQueries({ queryKey: preferencesQueryKey });
        return;
      }
      if (variables.notificationPreviews !== undefined) {
        queryClient.setQueryData(preferencesQueryKey, {
          ...cached,
          notificationPreviews: data.notificationPreviews,
        });
        return;
      }
      const category = categoryFromVariables(variables);
      if (category != null) {
        if (
          !context ||
          !isLatestMutationGeneration(hashKey(preferencesQueryKey), context.generation)
        ) {
          return;
        }
        // The optimistic write seeded a missing cache entry; refetch so the
        // server-provided capabilities are loaded.
        if (context.previous === undefined) {
          void queryClient.invalidateQueries({ queryKey: preferencesQueryKey });
          return;
        }
      }
      queryClient.setQueryData(preferencesQueryKey, {
        ...cached,
        ...data,
        capabilities: cached.capabilities,
      });
    },
    // eslint-disable-next-line max-params
    onSettled: (_data, _error, variables, context) => {
      const epoch = context?.epoch ?? getMutationEpoch(variables);
      const category = categoryFromVariables(variables);
      if (category != null) {
        setPendingCategories(prev => {
          if (prev.get(category) !== epoch) {
            return prev;
          }
          const next = new Map(prev);
          next.delete(category);
          return next;
        });
      }
      if (variables.notificationPreviews !== undefined) {
        setPendingPreviewEpoch(prev => (prev === epoch ? undefined : prev));
      }
    },
    // One fixed cache entry, so a single static scope id serializes the
    // network call (rule 2).
    scope: { id: 'notification-preferences' },
  });

  const setPreference = useMutation({
    ...setPreferenceOptions,
    mutationFn: (variables, context) =>
      withMutationAuthFence(variables, context, {
        mutationFn: setPreferenceOptions.mutationFn,
      }),
  });

  const handleCategoryChange = useCallback(
    (category: NotificationCategoryKey, next: boolean) => {
      const epoch = currentAuthEpoch();
      if (!isCurrentMutationEpoch(epoch)) {
        return;
      }
      setPendingCategories(prev => new Map(prev).set(category, epoch));
      setPreference.mutate(recordMutationEpoch({ [category]: next }, epoch));
    },
    [setPreference]
  );

  const handlePreviewChange = useCallback(
    (next: NotificationPreviews) => {
      const epoch = currentAuthEpoch();
      if (!isCurrentMutationEpoch(epoch)) {
        return;
      }
      setPreviewErrorCode(undefined);
      setPreviewIntent(next);
      setPendingPreviewEpoch(epoch);
      setPreference.mutate(recordMutationEpoch({ notificationPreviews: next }, epoch));
    },
    [setPreference]
  );

  const handleEnableNotifications = useCallback(async () => {
    const lock = enableLock.current;
    if (!lock.acquire()) {
      return;
    }
    setEnablePhase('requesting-permission');
    try {
      const currentStatus = await getNotificationPermissionStatus();
      if (currentStatus === 'denied') {
        Alert.alert(
          t('notifications.disabledTitle'),
          t('notifications.disabledMessage'),
          [
            { text: t('common.cancel'), style: 'cancel' },
            { text: t('common.openSettings'), onPress: () => void openNotificationSettings() },
          ],
          // Android back dismisses, which equals the no-op Cancel.
          { cancelable: true }
        );
        return;
      }
      const result = await Notifications.requestPermissionsAsync();
      const granted = result.status === Notifications.PermissionStatus.GRANTED || result.granted;
      // Only a live permission request emits an outcome. A pre-granted status
      // returns without prompting, so emitting here would report a spurious
      // `notification_permission_responded: granted`. This matches the
      // invariant `registerForPushNotifications` enforces for its own request.
      if (currentStatus !== 'granted') {
        emitNotificationPermissionResponded(granted);
      }
      void queryClient.invalidateQueries({ queryKey: NOTIFICATION_PERMISSION_QUERY_KEY });
      if (!granted) {
        return;
      }
      const token = await registerForPushNotifications();
      if (!token) {
        toast.error(t('notifications.registrationFailed'));
        return;
      }
      // A cleanup record that still owes this token an unregister owns its
      // row: registering now would let that retry delete the fresh row, the
      // same race the automatic reconciliation parks on. Wait out any
      // in-flight cleanup first, then check what is still owed.
      await awaitLogoutReconciliationSettled();
      if (utsUserId !== undefined && (await hasPendingPushUnregister(utsUserId, token))) {
        toast.error(t('notifications.registrationFailed'));
        return;
      }
      // The switch stays busy through token registration: the phase never leaves
      // `requesting-permission` while the token is being written.
      setEnablePhase('registering-token');
      try {
        await registerToken.mutateAsync({
          token,
          platform: getPlatform(),
          appVersion: Application.nativeApplicationVersion ?? undefined,
          // Without this the row is written with a null locale, so every push
          // to a device enrolled from this screen arrives in English.
          locale: getResolvedLanguage(),
        });
        emitNotificationTokenUpdated('registered');
      } catch {
        // registerToken's onError already surfaced the toast; swallow here so
        // the outer catch does not double-report the same failure.
      }
    } catch {
      // A failure here comes from requestPermissionsAsync or
      // registerForPushNotifications (the registration mutation reports its own
      // error above), so surface the feedback the previous card also showed.
      toast.error(t('notifications.couldNotEnable'));
    } finally {
      setEnablePhase(null);
      lock.release();
    }
  }, [queryClient, registerToken, t, utsUserId]);

  const handleDisableNotifications = useCallback(() => {
    Alert.alert(
      t('notifications.disableTitle'),
      t('notifications.disableMessage'),
      [
        { text: t('common.cancel'), style: 'cancel' },
        { text: t('common.openSettings'), onPress: () => void openNotificationSettings() },
      ],
      // Android back dismisses, which equals the no-op Cancel.
      { cancelable: true }
    );
  }, [t]);

  const isMasterBusy = enablePhase !== null;
  const masterLeading = deriveMasterGateLeadingPresentation({
    permissionLoading,
    permissionError,
    gateSettled,
    notificationsEnabled,
  });

  // Message-preview row: a single string-enum control rendered from the server
  // value with no optimistic flip. UNAUTHORIZED is a terminal failure (the row
  // stays disabled with no retry); any other mutation error is retryable.
  const previewValue =
    preferences?.notificationPreviews ?? NOTIFICATION_PREFERENCE_DEFAULTS.notificationPreviews;
  const previewIsFull = previewValue === NOTIFICATION_PREVIEW_MODES[1];
  const previewTerminal = previewErrorCode === 'UNAUTHORIZED';
  const previewDisabled = !notificationsEnabled || isPreviewPending || previewTerminal;

  const masterSubtitleKey = MASTER_GATE_SUBTITLE_KEYS[masterLeading];
  const masterSubtitle = masterSubtitleKey === undefined ? undefined : t(masterSubtitleKey);

  // Master trailing slot — first match wins: a settling permission read or a
  // token query still in flight shows its skeleton, a permission read that
  // failed offers the retry, and only a settled gate draws the real switch.
  let masterTrailing: ReactNode = null;
  if (permissionLoading) {
    masterTrailing = <Skeleton className="h-8 w-14 rounded-full" />;
  } else if (permissionError) {
    masterTrailing = (
      <InlineRetry
        label={t('notifications.retryPermission')}
        color={colors.destructive}
        onPress={() => void refetchPermission()}
      />
    );
  } else if (!gateSettled) {
    masterTrailing = <Skeleton className="h-8 w-14 rounded-full" />;
  } else {
    // The switch and the Enable notice below are one control, not two: while
    // push cannot work, the notice carries the action, and the switch appears
    // only once it does. Painting a dead switch beside the card offered the
    // same state twice (`h-11` greys, 2026-11-18).
    masterTrailing = notificationsEnabled ? (
      <View className="flex-row items-center gap-2">
        {isMasterBusy && <ActivityIndicator size="small" color={colors.mutedForeground} />}
        {renderRowTrailing({
          kind: 'switch',
          value: notificationsEnabled,
          disabled: isMasterBusy,
          accessibilityLabel: t(NOTIFICATION_DEVICE_SETTING.label),
          accessibilityState: { disabled: isMasterBusy, busy: isMasterBusy },
          onValueChange: value => {
            if (value) {
              void handleEnableNotifications();
            } else {
              handleDisableNotifications();
            }
          },
        })}
      </View>
    ) : null;
  }
  // While the gate is settled and off, the row and the Enable card say the same
  // state twice, so the section renders one notice instead: the row's title,
  // subtitle and dead switch collapse into the card that owns the action.
  const showEnableNotice = showEnableCta && gateSettled && !permissionLoading && !permissionError;

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('common.notifications')} />
      <SettingsSearchScrollView
        settingsTarget={settingsTarget}
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        {/* The glanceable surface. First on the screen because it is what the
            user sees without opening the app, and it must not sit below eight
            category rows. Each platform names it the way its own OS does:
            a Live Activity on iOS, a Live Update on Android. */}
        <Section label={isIos ? t('notifications.liveActivities') : t('notifications.liveUpdates')}>
          <RowGroup>
            <SettingsTarget item={NOTIFICATION_GLANCEABLE_SETTING}>
              <PreferenceRow
                icon={Smartphone}
                title={t(NOTIFICATION_GLANCEABLE_SETTING.label)}
                subtitle={t(glanceableSubtitleKey(systemAllowsGlanceable, isIos))}
                value={systemAllowsGlanceable && liveActivityEnabled}
                disabled={liveActivityRowDisabled}
                onValueChange={setLiveActivityEnabled}
              />
            </SettingsTarget>
          </RowGroup>
          {/* Our switch cannot turn ActivityKit's back on, so the row offers
              the only thing that can instead of pretending otherwise. Android
              needs no button here: the master gate below already enables the
              same permission. */}
          {isIos && !systemAllowsLiveActivities && (
            <Button
              variant="outline"
              className="w-full"
              accessibilityLabel={t('common.openSettings')}
              onPress={() => void Linking.openSettings()}
            >
              <Text>{t('common.openSettings')}</Text>
            </Button>
          )}
        </Section>

        {/* Master gate */}
        <Section label={t('notifications.push')}>
          {/* While the gate reads, fails or is on, the row carries that state.
              Once it has settled off, the row and the card below would describe
              one state twice, so the card alone stands as the notice. One
              target wraps whichever control the gate shows: the row while push
              works, the card's action while it does not. */}
          <SettingsTarget item={NOTIFICATION_DEVICE_SETTING}>
            {showEnableNotice ? (
              <Card>
                <Text variant="caption">{t('notifications.enableDescription')}</Text>
                <Button
                  className="w-full"
                  loading={isMasterBusy}
                  accessibilityLabel={t('notifications.enable')}
                  onPress={() => void handleEnableNotifications()}
                >
                  <Text>{t('notifications.enable')}</Text>
                </Button>
              </Card>
            ) : (
              <RowGroup>
                <RowFrame
                  // The leading tile keeps its 30 dp frame in all three states, so
                  // the title never moves when the permission settles into "on" or
                  // "off". While it is unsettled the tile holds a neutral mark
                  // instead of the off bell: painting "off" before the answer would
                  // assert a state nobody has read yet.
                  icon={masterLeading === 'neutral' ? undefined : MASTER_GATE_ICON[masterLeading]}
                  iconContent={
                    masterLeading === 'neutral' ? (
                      <Skeleton className="h-4 w-4 rounded" />
                    ) : undefined
                  }
                  title={t(NOTIFICATION_DEVICE_SETTING.label)}
                  subtitle={masterSubtitle === undefined ? undefined : { text: masterSubtitle }}
                  subtitlePlaceholder={
                    masterLeading === 'neutral' ? (
                      <Skeleton className="mt-0.5 h-4 w-52" />
                    ) : undefined
                  }
                  trailing={{ kind: 'node', node: masterTrailing }}
                />
              </RowGroup>
            )}
          </SettingsTarget>
        </Section>

        {/* Everything below waits for the master gate. The gate's settled
            height is only known once it settles: the Push row grows by its
            description line and the Enable card mounts when push is off, which
            is about 111 dp of content that would otherwise arrive after the
            reader has already seen the sections below it (design gate
            `layout-shift` on this screen). Holding them for the gate keeps the
            first frame that can rest identical to the final one. */}
        {gateSettled && (
          <>
            {/* Categories */}
            <Section label={t('notifications.categories')}>
              {preferencesLoading && (
                <RowGroup leadingTile>
                  {CATEGORY_META.map(meta => (
                    <RowSkeleton key={meta.key} tile subtitle />
                  ))}
                </RowGroup>
              )}
              {preferencesError && (
                <Card>
                  <InlineRetry
                    label={t('notifications.retryCategories')}
                    color={colors.destructive}
                    onPress={() => void refetchPreferences()}
                  />
                </Card>
              )}
              {preferences ? (
                <RowGroup leadingTile>
                  {CATEGORY_META.map(meta => (
                    <CategoryRow
                      key={meta.key}
                      meta={meta}
                      queryKey={preferencesQueryKey}
                      queryClient={queryClient}
                      preferences={preferences}
                      capability={
                        // The server type marks `capabilities` required, but a
                        // backend that predates the field returns none. The guard
                        // keeps the old response on the always-available path.
                        // eslint-disable-next-line typescript-eslint/no-unnecessary-condition
                        preferences.capabilities?.[meta.key] ?? {
                          available: true,
                          unavailableReasonCode: null,
                        }
                      }
                      disabled={!notificationsEnabled}
                      isPending={isCategoryPending(meta.key)}
                      onChange={next => {
                        handleCategoryChange(meta.key, next);
                      }}
                    />
                  ))}
                  <SettingsTarget item={NOTIFICATION_AGENT_BRIEF_SETTING}>
                    <BriefingNotificationCategoryRow disabled={!notificationsEnabled} />
                  </SettingsTarget>
                </RowGroup>
              ) : (
                <SettingsTarget item={NOTIFICATION_AGENT_BRIEF_SETTING}>
                  <BriefingNotificationCategoryRow disabled={!notificationsEnabled} />
                </SettingsTarget>
              )}
            </Section>

            {/* Message previews */}
            <Section label={t('notifications.messagePreviews')}>
              {preferencesLoading && (
                <RowGroup leadingTile>
                  <RowSkeleton tile subtitle />
                </RowGroup>
              )}
              {preferencesError && (
                <Card>
                  <InlineRetry
                    label={t('notifications.retryPreviews')}
                    color={colors.destructive}
                    onPress={() => void refetchPreferences()}
                  />
                </Card>
              )}
              {preferences && (
                <RowGroup>
                  <SettingsTarget item={NOTIFICATION_PREVIEW_SETTING}>
                    <ConfigureRow
                      icon={MessageSquare}
                      title={
                        previewIsFull
                          ? t('notifications.previewAlways')
                          : t('notifications.previewWhenUnlocked')
                      }
                      subtitle={
                        previewIsFull
                          ? t('notifications.previewFullDescription')
                          : t('notifications.previewGenericDescription')
                      }
                      subtitleNumberOfLines={2}
                      variant="action"
                      disabled={previewDisabled}
                      trailing={
                        <View className="flex-row items-center gap-2">
                          {isPreviewPending && (
                            <ActivityIndicator size="small" color={colors.mutedForeground} />
                          )}
                          {previewErrorCode !== undefined && !previewTerminal && (
                            <InlineRetry
                              label={t('notifications.retrySavingPreviews')}
                              color={colors.destructive}
                              onPress={() => {
                                handlePreviewChange(previewIntent);
                              }}
                            />
                          )}
                          {renderRowTrailing({
                            kind: 'switch',
                            value: previewIsFull,
                            disabled: previewDisabled,
                            accessibilityLabel: t(NOTIFICATION_PREVIEW_SETTING.label),
                            accessibilityState: {
                              disabled: previewDisabled,
                              busy: isPreviewPending,
                            },
                            onValueChange: value => {
                              if (previewDisabled) {
                                return;
                              }
                              handlePreviewChange(
                                value
                                  ? NOTIFICATION_PREVIEW_MODES[1]
                                  : NOTIFICATION_PREFERENCE_DEFAULTS.notificationPreviews
                              );
                            },
                          })}
                        </View>
                      }
                    />
                  </SettingsTarget>
                </RowGroup>
              )}
            </Section>

            {/* Device-token / pushTokens error retry block */}
            {(deviceTokenError || pushTokensError) && !permissionError && (
              <Card>
                <InlineRetry
                  label={t('notifications.retryDeviceRegistration')}
                  color={colors.destructive}
                  onPress={() => {
                    void refetchDeviceToken();
                    void refetchPushTokens();
                  }}
                />
              </Card>
            )}
          </>
        )}
      </SettingsSearchScrollView>
    </View>
  );
}
