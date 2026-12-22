import { Stack } from 'expo-router';
import { appScreenLayout } from '@/components/app-screen-layout';
import { useEffect, useRef } from 'react';
import { Platform, useWindowDimensions } from 'react-native';

import { UserWebConnectionProvider } from '@/components/agents/user-web-connection-provider';
import { EventServiceProvider } from '@/components/event-service-provider';
import { PickerLaunchRestoreMount } from '@/components/agents/picker-launch-restore-mount';
import { BriefingSyncMount } from '@/components/agent-briefing/briefing-sync-mount';
import { LauncherSurfacesMount } from '@/components/launcher-surfaces-mount';
import { ScreenErrorBoundary } from '@/components/screen-error-boundary';
import { SharePayloadNavigator } from '@/components/share/share-payload-navigator';
import { SshSessionRuntime } from '@/components/ssh/session/ssh-session-runtime';
import { TourAutoOpen } from '@/components/tour/tour-auto-open';
import { ActiveSessionsLiveSyncMount } from '@/lib/active-sessions-live-sync-mount';
import { StorePurchaseRecoveryMount } from '@/lib/iap/store-purchase-recovery-mount';
import { ArtifactMirrorSyncMount } from '@/lib/artifacts/artifact-mirror-sync-mount';
import { attemptLogoutReconciliation } from '@/lib/auth/logout-reconciliation';
import { GlanceablePublisherMount } from '@/lib/glanceable/mount';
import { useGlanceableOrgFence } from '@/lib/glanceable/org-fence';
import {
  attemptPushRegistrationReconciliation,
  subscribeToPushTokenRotation,
} from '@/lib/auth/push-registration-reconciliation';
import { searchPickerHeaderInList } from '@/lib/form-sheet-detents';
import { useFormSheetScreenOptions } from '@/lib/form-sheet';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { getProfileRouteNames } from '@/lib/profile-agent-navigation';
import { profileStackRepairScreenOptions } from '@/lib/profile-route-stack';
import { useCurrentUserId } from '@/lib/hooks/use-current-user-id';
import { useAppLifecycle } from '@/lib/hooks/use-app-lifecycle';
import { useAppWideForegroundRefresh } from '@/lib/hooks/use-route-foreground-refresh';
import { useSecurityLifecycleInvalidation } from '@/lib/hooks/use-security-lifecycle-invalidation';
import { CachePersistenceMount } from '@/lib/persist/cache-persistence-mount';
import { LeaveSettleMount } from '@/lib/navigation/leave-settle-mount';
import { SystemSearchIndexMount } from '@/lib/system-search-index-mount';
import { ToolSummaryTranslationRetryMount } from '@/lib/tool-summary-translation/tool-summary-translation-retry-mount';
import { TabBarLabelContext } from '@/lib/tab-bar-clearance';
import { useTRPC } from '@/lib/trpc';
import { useSshClientEnabled } from '@/lib/ssh/use-ssh-client-enabled';

/**
 * The single owner of the app's authenticated foreground reconciliation work,
 * replacing the two independent `AppState` listeners the logout and push
 * mounts used to register. Every pass runs the same ordered queue: failed
 * logout cleanup first, then push-token ownership.
 *
 * It fires on the same triggers as before — once `user.getMe` has resolved on
 * the authenticated mount (plus the push-token rotation subscription), and on
 * each return to the foreground — but the foreground path is the app's shared
 * `useAppLifecycle()` store, so the whole tree keeps one `AppState` listener
 * and the pair runs only on the background -> active edge. The store seeds
 * `isActive` as `true`, so a mount while already active is not an edge and
 * only the mount attempt runs.
 *
 * No minimum interval is added at this layer: both attempts are already
 * single-flight with 60 s spacing, and
 * `attemptPushRegistrationReconciliation` additionally skips when the stored
 * token, locale and app version already match the device
 * (`src/lib/auth/push-registration-reconciliation.ts`). Re-gating them here
 * would duplicate that contract without adding a skip.
 */
function ForegroundReconciliationMount() {
  const { userId, isLoading, isError } = useCurrentUserId();
  const { isActive } = useAppLifecycle();
  const wasActiveRef = useRef(isActive);

  // Mount attempt and push-token rotation subscription.
  useEffect(() => {
    if (!userId || isLoading || isError) {
      return undefined;
    }

    void attemptLogoutReconciliation(userId);
    void attemptPushRegistrationReconciliation(userId);
    const unsubscribeRotation = subscribeToPushTokenRotation(userId);

    return () => {
      unsubscribeRotation();
    };
  }, [userId, isLoading, isError]);

  // Foreground regain: the false -> true edge only, so an active -> active
  // echo (or a duplicate `active` from the OS) never re-runs the pair.
  useEffect(() => {
    if (!wasActiveRef.current && isActive && userId && !isLoading && !isError) {
      void attemptLogoutReconciliation(userId);
      void attemptPushRegistrationReconciliation(userId);
    }
    wasActiveRef.current = isActive;
  }, [isActive, userId, isLoading, isError]);

  return null;
}

/**
 * Refreshes app-wide freshness on foreground regain: the signed-in user
 * and their organizations. The root `(app)` layout
 * is always focused, so the hook's focus gate never blocks this mount.
 */
function AppWideFreshnessMount() {
  const trpc = useTRPC();
  useAppWideForegroundRefresh([trpc.user.getMe.queryKey(), trpc.organizations.list.queryKey()]);
  return null;
}

export const unstable_settings = {
  // The anchor a `withAnchor` navigation into `(app)` starts from (the relaunch
  // repair and the pending-deep-link navigator both use it). Without it those
  // navigations build the target as the group's only route, so the restored
  // screen has no back stack: no back control in its header and no tab to
  // return to. `/` itself resolves straight to this anchor: it seeds the tab
  // navigator, so the group needs no `index` redirect of its own.
  anchor: '(tabs)',
  // A throw while a route screen of this stack renders degrades to that
  // screen's own retryable state instead of replacing the app: expo-router
  // wraps each screen in this boundary inside its navigator, so the header, the
  // back stack and every other screen survive. Nested layouts inherit it; the
  // tab stacks that own `TabStackErrorBoundary` opt out in their own layouts
  // and keep that recovery.
  screenErrorBoundary: ScreenErrorBoundary,
};

export default function AppLayout() {
  const colors = useThemeColors();
  const sheetOptions = useFormSheetScreenOptions();
  const sshEnabled = useSshClientEnabled();
  // The Android presentation of a route that holds a guarded draft. A `modal`
  // surface has no drag dismissal at all (unlike the tour and consent routes,
  // which also disable the gesture), so Android Back is the one removal
  // `usePreventRemove` has to answer. The screen draws its own header, which is
  // what carries the visible close control.
  const guardedModalOptions = {
    presentation: 'modal' as const,
    headerShown: false,
    contentStyle: { backgroundColor: colors.background },
  };
  // Android's half-height search sheets leave their results behind the IME, so
  // they keep the existing safe-area-capped full detent. iOS keeps its native
  // detent expansion on focus, except in a short window: there the half detent
  // sizes the sheet to its header (measured: a 213pt sheet in a 501pt window,
  // first row clipped at the sheet edge), so a searchable picker presents full
  // height and the shared `searchPickerHeaderInList` rule moves its search
  // field into the list.
  const shortWindow = searchPickerHeaderInList({ windowHeight: useWindowDimensions().height });
  const searchSheetOptions =
    Platform.OS === 'android' || shortWindow
      ? { ...sheetOptions, sheetAllowedDetents: [sheetOptions.sheetAllowedDetents[1]] }
      : sheetOptions;
  // Android lays a formSheet route's content out at the sheet's largest
  // detent, not at the detent it presents: the run-target list measured 789dp
  // inside a sheet whose presented body is 384dp, so whatever overflowed the
  // sheet could be scrolled neither into view nor tapped, and a drag on a row
  // fired that row instead of scrolling. One detent bounds the content host to
  // the presented height, so these sheets always present at half height and
  // their lists scroll inside it; a second detent would leave the overflow of
  // the smaller one unreachable and the larger one empty once its list is
  // bounded. Searchable sheets keep the full detent below, because the IME
  // covers the half one.
  const pickerSheetOptions =
    Platform.OS === 'android' ? { ...sheetOptions, sheetAllowedDetents: [0.5] } : sheetOptions;
  useSecurityLifecycleInvalidation();
  useGlanceableOrgFence();

  return (
    <UserWebConnectionProvider>
      <ActiveSessionsLiveSyncMount />
      <ArtifactMirrorSyncMount />
      <SystemSearchIndexMount />
      <GlanceablePublisherMount />
      <LauncherSurfacesMount />
      <CachePersistenceMount />
      <LeaveSettleMount />
      <BriefingSyncMount />
      <ToolSummaryTranslationRetryMount />
      <StorePurchaseRecoveryMount />
      <ForegroundReconciliationMount />
      {sshEnabled ? <SshSessionRuntime /> : null}
      <AppWideFreshnessMount />
      <SharePayloadNavigator />
      <PickerLaunchRestoreMount />
      <TourAutoOpen />
      <EventServiceProvider>
        {/* The root stack draws no tab bar: the tabs live inside `(tabs)`,
              whose layout publishes its own decision for every tab screen. */}
        <TabBarLabelContext value={null}>
          <Stack
            screenLayout={appScreenLayout}
            screenOptions={{
              contentStyle: { backgroundColor: colors.background },
              headerShown: false,
              headerStyle: { backgroundColor: colors.background },
              headerTintColor: colors.foreground,
            }}
          >
            <Stack.Screen name="(tabs)" />
            {/* The profile tree's screens land without a transition when the
                  stack repair pushes them (`profile-route-stack.ts`), so a
                  profile link opened without its parents does not slide the
                  rebuilt screens past the reader. */}
            {getProfileRouteNames('app').map(name => (
              <Stack.Screen key={name} name={name} options={profileStackRepairScreenOptions} />
            ))}
            <Stack.Screen
              name="model-catalog/[owner]/[repo]"
              options={{
                // Back from a model detail belongs to the catalog list, and
                // the screen's own rule names it (`lib/chat/model-catalog-back`).
                // A native swipe pop bypasses that rule and reveals whatever
                // route sits beneath a detail opened without the list, so the
                // header control is this screen's only Back affordance.
                gestureEnabled: false,
              }}
            />
            <Stack.Screen name="pr-review/index" options={{ headerShown: false }} />
            <Stack.Screen
              name="pr-review/[owner]/[repo]/[number]"
              options={{ headerShown: false }}
            />
            <Stack.Screen name="agent-chat/new" options={{ headerShown: false }} />
            <Stack.Screen name="agent-chat/[session-id]" />
            <Stack.Screen name="native-remote" />
            <Stack.Protected guard={sshEnabled}>
              <Stack.Screen name="ssh/index" />
              <Stack.Screen name="ssh/host/new" />
              <Stack.Screen name="ssh/host/[host-id]" />
              <Stack.Screen name="ssh/import" />
              <Stack.Screen name="ssh/backup/export" />
              <Stack.Screen name="ssh/backup/import" />
              <Stack.Screen name="ssh/key/new" />
              <Stack.Screen name="ssh/key/import" />
              <Stack.Screen name="ssh/known-hosts" />
              <Stack.Screen name="ssh/snippets" />
              {/* A sandbox terminal is a live shell too: a swipe back would end
                its pty, and the session it belongs to is where it is reopened. */}
              <Stack.Screen
                name="ssh/sandbox/[session-id]"
                options={{ gestureEnabled: false, headerShown: false }}
              />
              {/* A session screen is a live shell: a swipe back would hide it,
                not end it, and the switcher is how a person leaves one. */}
              <Stack.Screen
                name="ssh/session/[session-id]/index"
                options={{ gestureEnabled: false, headerShown: false }}
              />
              {/* The file browser is a view of the same live session: leaving it
                returns to the terminal, and a swipe back must not end it. */}
              <Stack.Screen
                name="ssh/session/[session-id]/files"
                options={{ gestureEnabled: false, headerShown: false }}
              />
              {/* A prompt is a question the connection cannot proceed without, so
                it presents as a sheet that cannot be swiped away. */}
              <Stack.Screen
                name="ssh/prompt/[session-id]"
                options={{ ...sheetOptions, gestureEnabled: false }}
              />
            </Stack.Protected>
            <Stack.Screen name="session-changes/[session-id]" options={{ headerShown: false }} />
            <Stack.Screen name="shared/[token]" options={{ headerShown: false }} />
            <Stack.Screen name="agent-chat/model-picker" options={searchSheetOptions} />
            <Stack.Screen name="agent-chat/repo-picker" options={searchSheetOptions} />
            <Stack.Screen name="agent-chat/branch-picker" options={pickerSheetOptions} />
            {/* The mode picker has always pinned its one detent on both
                  platforms; only the other pickers move to it on Android. */}
            <Stack.Screen
              name="agent-chat/mode-picker"
              options={{ ...sheetOptions, sheetAllowedDetents: [0.5] }}
            />
            <Stack.Screen name="agent-chat/instance-picker" options={pickerSheetOptions} />
            <Stack.Screen name="agent-chat/folder-picker" options={pickerSheetOptions} />
            <Stack.Screen name="agent-chat/profile-picker" options={pickerSheetOptions} />
            <Stack.Screen name="context-picker" options={pickerSheetOptions} />
            <Stack.Screen name="todos/[list-id]" />
            <Stack.Screen name="todos/item/[item-id]" />
            <Stack.Screen
              name="todos/list-settings"
              options={{ ...sheetOptions, gestureEnabled: false }}
            />
            <Stack.Screen name="agent-briefing/index" />
            <Stack.Screen name="agent-briefing/[report-id]" />
            <Stack.Screen name="agent-briefing/settings" />
            <Stack.Screen name="share-gate" options={sheetOptions} />
            {/* The token form's leave guard must see the dismissal before the
                native surface tears down. A formSheet's swipe-down dismissal
                starts natively and races usePreventRemove (measured on the
                emulator: the screen is removed natively before the guard's
                route pop), so the sheet presents as a modal on Android and
                Back is the one dismissal the guard answers. iOS keeps the
                formSheet, where preventNativeDismiss holds the swipe. */}
            <Stack.Screen
              name="bitbucket-connect"
              options={Platform.OS === 'android' ? guardedModalOptions : sheetOptions}
            />
            <Stack.Screen name="language-picker" options={searchSheetOptions} />
            <Stack.Screen name="transcription-model-picker" options={pickerSheetOptions} />
            <Stack.Screen name="voice-language-picker" options={searchSheetOptions} />
            <Stack.Screen
              name="kilo-pass"
              options={{
                presentation: 'modal',
                headerShown: false,
              }}
            />
            <Stack.Screen
              name="credits"
              options={{
                presentation: 'modal',
                headerShown: false,
              }}
            />
            {/* The development-only Buy credits fixture renders the same screen
                  as `credits`, so it takes the same presentation. Pushed, it
                  would paint the sheet header at the window top — inside the
                  top inset — and the design gate would measure that instead of
                  the page sheet a reader actually gets from Profile. */}
            <Stack.Screen
              name="credits-pack-prices-fixture"
              options={{
                presentation: 'modal',
                headerShown: false,
              }}
            />
            {/* Full-screen card, not `modal`: keeps `tour` aligned with
                `consent` so external deep links arriving while the tour is
                open are never promoted into stacked iOS page sheets. */}
            <Stack.Screen
              name="tour"
              options={{
                headerShown: false,
                // A swipe-back dismissal would bypass the tour's own dismissal
                // (which records the per-account decision). Match `consent`:
                // the only exits are the tour's own controls and
                // Android hardware Back, both of which record first.
                gestureEnabled: false,
              }}
            />
            {/* Full-screen card, not `modal`: onboarding is the stack's first
                route and review mode renders a pushed `ScreenHeader`. Marking
                it `modal` promotes routes pushed above it on iOS regular-width
                displays (iPad, unfolded iPhone Duo) into floating page sheets. */}
            <Stack.Screen
              name="consent"
              options={{
                headerShown: false,
                gestureEnabled: false,
              }}
            />

            <Stack.Screen
              name="consent-details"
              options={{
                headerShown: false,
              }}
            />
            <Stack.Screen name="legal/[document]" options={{ headerShown: false }} />
            <Stack.Screen name="changelog" options={{ headerShown: false }} />
          </Stack>
        </TabBarLabelContext>
      </EventServiceProvider>
    </UserWebConnectionProvider>
  );
}
