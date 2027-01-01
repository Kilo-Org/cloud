/* eslint-disable max-lines -- one preview surface: the backdrop, the card's open/close gesture, the polled live row, the action menu and the delete/rename confirmations read as one component */
import { type StoredMessage } from '@kilocode/cloud-agent-sdk';
import { Portal } from '@rn-primitives/portal';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { BlurView } from 'expo-blur';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  BackHandler,
  Platform,
  Pressable,
  useColorScheme,
  useWindowDimensions,
  View,
  type ViewInstance,
} from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import Animated, { useAnimatedStyle, useSharedValue, withTiming } from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { scheduleOnRN } from 'react-native-worklets';

import { RenameModal } from '@/components/rename-modal';
import { Card } from '@/components/ui/card';
import { Text } from '@/components/ui/text';
import { requestA11yFocus } from '@/lib/a11y/announce';
import { useAppUnlocked } from '@/lib/app-unlock-status-context';
import { SESSION_TRANSCRIPT_STALE_TIME_MS } from '@/lib/agent-session-cache';
import { useModalSurfaceHold } from '@/lib/modal-surface-veil';
import { useTRPC } from '@/lib/trpc';

import { SessionPreviewActionPanel } from './session-preview-action-panel';
import { SessionPreviewHeaderMeta } from './session-preview-header';
import {
  clearSessionPreviewStore,
  closeSessionPreviewStore,
  getSessionPreviewOpenEpoch,
  getSessionPreviewSnapshot,
  releaseSessionPreviewStore,
  type SessionPreviewTarget,
  useSessionPreview,
} from './session-preview-state';
import {
  SessionPreviewTranscript,
  type SessionPreviewTranscriptState,
} from './session-preview-transcript';
import { SESSION_TITLE_MAX_LENGTH } from './session-detail-rename-state';
import {
  liveRowActivityKey,
  liveRowActivityRefetch,
  liveRowPollInterval,
} from './session-preview-polling';
import { sessionTranscriptQueryOptions } from './session-transcript-page';
import {
  buildSessionActionMenuItems,
  showRenamePrompt,
  useSessionDeleteConfirm,
} from './session-row-actions';

const OPEN_DURATION_MS = 180;
const CLOSE_DURATION_MS = 160;
/** Vertical travel on the header strip that dismisses the preview. */
const DRAG_DISMISS_THRESHOLD = 120;
/** Card and panel gutter from the safe-area edges. */
const EDGE_INSET = 12;
/** The card never grows past this share of the window, so the panel stays on screen. */
const CARD_MAX_HEIGHT_RATIO = 0.62;

const EMPTY_MESSAGES: readonly StoredMessage[] = [];

/**
 * The long-press session preview: a floating card with a read-only transcript,
 * and the session action menu in a rounded panel below it. Renders nothing
 * while the preview store is closed, so the app root pays only the store
 * subscription until a long-press opens a target.
 *
 * The whole overlay lives in a `Portal`, not an RN Modal: the app-root
 * `PortalHost` sits above the tab bar, so the dim/blur recedes the entire
 * screen the way the owner's reference shows.
 */
export function SessionPreviewOverlay() {
  const appUnlocked = useAppUnlocked();
  const { target, visible } = useSessionPreview();
  useEffect(() => {
    if (!appUnlocked && target) {
      clearSessionPreviewStore();
    }
  }, [appUnlocked, target]);
  if (!appUnlocked || !target) {
    return null;
  }
  // Keyed on the session: a preview opened over another one starts from a
  // fresh open animation and a clean rename state.
  return <SessionPreviewContent key={target.sessionId} target={target} visible={visible} />;
}

function SessionPreviewContent({
  target,
  visible,
}: Readonly<{ target: SessionPreviewTarget; visible: boolean }>) {
  const { t } = useTranslation();
  // The preview is a portal overlay inside the app window, so the list and the
  // tab bar it dims must leave the accessibility tree while it is up; the root
  // applies the veil (the `accessibilityViewIsModal` on the column below is
  // ignored by Android).
  useModalSurfaceHold();
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const insets = useSafeAreaInsets();
  const { height: windowHeight } = useWindowDimensions();
  const scheme = useColorScheme();
  const { sessionId, live } = target;
  const transcriptQueryOptions = useMemo(
    () => sessionTranscriptQueryOptions(sessionId),
    [sessionId]
  );
  const transcriptQueryKey = transcriptQueryOptions.queryKey;

  const transcriptQuery = useQuery({
    ...transcriptQueryOptions,
    // Shared with the gesture-start prefetch, so a reopen paints from cache.
    staleTime: SESSION_TRANSCRIPT_STALE_TIME_MS,
    // A failed read shows its error state; it is never retried without bound.
    retry: false,
    // Hidden previews stop fetching; the transcript is refetched when the
    // polled row is first observed or reports new activity (or the user retries
    // explicitly).
    enabled: visible,
    refetchInterval: false,
    refetchIntervalInBackground: false,
  });
  // The DB row carries the status and cost a live preview keeps updating. A
  // non-live, hidden, or finished target polls nothing.
  const liveRowQuery = useQuery({
    ...trpc.cliSessionsV2.getPreviewStatus.queryOptions({ session_id: sessionId }),
    // A failed status poll stops polling; it is never retried without bound.
    retry: false,
    enabled: live && visible,
    refetchInterval: query =>
      liveRowPollInterval({
        live,
        visible,
        row: query.state.data,
        hasError: query.state.status === 'error',
      }),
    refetchIntervalInBackground: false,
  });
  const liveRow = live ? liveRowQuery.data : undefined;
  const activityKey = liveRowActivityKey(liveRow);
  const lastActivityKeyRef = useRef<string | null>(null);
  // Activity observed while a transcript read is already in flight is
  // reconciled once that read settles instead of canceling and restarting it.
  const pendingReconcileRef = useRef<string | null>(null);
  const { refetch: refetchTranscript } = transcriptQuery;
  const transcriptFetching = transcriptQuery.isFetching;
  const transcriptError = transcriptQuery.isError;
  const transcriptSuccess = transcriptQuery.isSuccess;

  useEffect(() => {
    if (!visible || !live) {
      pendingReconcileRef.current = null;
    }
  }, [visible, live]);

  useEffect(() => {
    const previousKey = lastActivityKeyRef.current;
    const decision = liveRowActivityRefetch({
      previousKey,
      nextKey: activityKey,
      live,
      visible,
    });
    lastActivityKeyRef.current = decision.nextKey;
    if (!decision.refetch) {
      return;
    }
    if (
      transcriptFetching ||
      queryClient.getQueryState(transcriptQueryKey)?.fetchStatus === 'fetching'
    ) {
      pendingReconcileRef.current = decision.nextKey;
      return;
    }
    // A failed initial read is surfaced to the user, not retried just because
    // the first live row arrived.
    if (previousKey === null && transcriptError) {
      pendingReconcileRef.current = null;
      return;
    }
    pendingReconcileRef.current = null;
    void refetchTranscript();
  }, [
    activityKey,
    live,
    visible,
    transcriptFetching,
    transcriptError,
    refetchTranscript,
    queryClient,
    transcriptQueryKey,
  ]);

  useEffect(() => {
    if (
      transcriptFetching ||
      pendingReconcileRef.current === null ||
      queryClient.getQueryState(transcriptQueryKey)?.fetchStatus === 'fetching'
    ) {
      return;
    }
    pendingReconcileRef.current = null;
    if (!live || !visible || !transcriptSuccess) {
      return;
    }
    // The pending activity raced the settled read; read once more, serially.
    void refetchTranscript();
  }, [
    transcriptFetching,
    transcriptSuccess,
    live,
    visible,
    refetchTranscript,
    queryClient,
    transcriptQueryKey,
  ]);

  // The paged read returns the same `StoredMessage` rows the full snapshot did.
  const messages = transcriptQuery.data ?? EMPTY_MESSAGES;
  const transcriptState: SessionPreviewTranscriptState = {
    sessionId,
    messages,
    isLoading: transcriptQuery.isLoading,
    isError: transcriptQuery.isError,
    error: transcriptQuery.error,
    onRetry: () => {
      void transcriptQuery.refetch();
    },
  };

  const progress = useSharedValue(0);
  const dragY = useSharedValue(0);
  const menuFirstItemRef = useRef<ViewInstance>(null);
  // Read by the first row's ref callback so the callback can keep a stable
  // identity across renders (a new identity would re-fire it on every commit).
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const [renameVisible, setRenameVisible] = useState(false);
  const renameVisibleRef = useRef(false);
  const closeCompletedRef = useRef(false);
  // Only an explicit dismissal returns focus to the invoking row. Capture the
  // callback with the open epoch at dismissal so a preview opened before the
  // deferred task runs keeps focus instead of having it pulled back underneath
  // it.
  const restoreFocusRef = useRef<{ focus: () => void; epoch: number } | null>(null);
  const { confirmDelete, deleteDialog } = useSessionDeleteConfirm();
  // The delete confirm is a native `Modal`: it stays on screen after the
  // preview's exit animation, so the release waits for it the same way it
  // waits for the rename modal. Read during render like `visibleRef` above,
  // because the animation callback runs outside React.
  const deleteDialogOpenRef = useRef(false);
  deleteDialogOpenRef.current = deleteDialog !== null;

  const releasePreview = useCallback(() => {
    const restoreFocus = restoreFocusRef.current;
    restoreFocusRef.current = null;
    releaseSessionPreviewStore();
    if (!restoreFocus) {
      return;
    }
    // Defer one task so the overlay has unmounted and the root modal veil has
    // lifted before focus returns to the row underneath it.
    setTimeout(() => {
      if (getSessionPreviewOpenEpoch() !== restoreFocus.epoch) {
        return;
      }
      if (getSessionPreviewSnapshot().target !== null) {
        return;
      }
      restoreFocus.focus();
    }, 0);
  }, []);

  const releaseAfterClose = useCallback(() => {
    closeCompletedRef.current = true;
    if (renameVisibleRef.current || deleteDialogOpenRef.current) {
      // The Android rename dialog — or the delete confirm — is still on
      // screen and owns the tree; its close handler releases the preview
      // instead.
      return;
    }
    releasePreview();
  }, [releasePreview]);

  // The delete confirm can outlive the preview's exit animation; once it
  // closes, the deferred release runs.
  useEffect(() => {
    if (deleteDialog !== null) {
      return;
    }
    if (closeCompletedRef.current && !renameVisibleRef.current) {
      releasePreview();
    }
  }, [deleteDialog, releasePreview]);

  const closePreview = useCallback(() => {
    // A menu action takes over from any dismissal already in flight (the menu
    // rows stay pressable during the exit animation), so cancel a pending focus
    // restore instead of pulling focus back after navigation.
    restoreFocusRef.current = null;
    closeSessionPreviewStore();
  }, []);
  const dismissPreview = useCallback(() => {
    restoreFocusRef.current = target.restoreFocus
      ? { focus: target.restoreFocus, epoch: getSessionPreviewOpenEpoch() }
      : null;
    closeSessionPreviewStore();
  }, [target.restoreFocus]);

  // One prop drives both directions: `visible` starts true (open) and flips
  // false (close). The target stays mounted until the exit animation reports
  // back, which is what lets the card animate out before it is released.
  useEffect(() => {
    if (visible) {
      restoreFocusRef.current = null;
      progress.value = withTiming(1, { duration: OPEN_DURATION_MS });
      return;
    }
    progress.value = withTiming(0, { duration: CLOSE_DURATION_MS }, finished => {
      if (finished) {
        scheduleOnRN(releaseAfterClose);
      }
    });
  }, [visible, progress, releaseAfterClose]);

  // VoiceOver containment: the container below is `accessibilityViewIsModal`,
  // so the dimmed list behind the overlay is ignored, and focus has to land on
  // the first action row the `manage` gesture promised rather than the list.
  //
  // The portal renders `null` on its first commit and only mounts the card and
  // panel on the next one (see `@rn-primitives/portal`), so an effect keyed on
  // `visible` runs before the row exists and `menuFirstItemRef.current` is
  // still null. The row's own ref callback fires exactly when the portal has
  // attached a node; the `visibleRef` guard keeps a later re-render from
  // stealing focus back after the user has moved on.
  const setMenuFirstItem = useCallback((node: ViewInstance | null) => {
    menuFirstItemRef.current = node;
    if (node && visibleRef.current) {
      requestA11yFocus(menuFirstItemRef);
    }
  }, []);

  // Reopening the same session while its close animation is still running keeps
  // the panel mounted, so no ref callback fires; move focus on the transition
  // instead. The initial open leaves this a no-op because the row is not
  // mounted yet — the ref callback above owns that case.
  useEffect(() => {
    if (visible && menuFirstItemRef.current) {
      requestA11yFocus(menuFirstItemRef);
    }
  }, [visible]);

  // Android back dismisses the preview before it can pop the screen.
  useEffect(() => {
    if (!visible) {
      return undefined;
    }
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      dismissPreview();
      return true;
    });
    return () => {
      subscription.remove();
    };
  }, [visible, dismissPreview]);

  const handleRename = useCallback(() => {
    if (!target.onRename) {
      return;
    }
    if (Platform.OS === 'ios') {
      showRenamePrompt(target.initialRenameValue, newTitle => {
        target.onRename?.(newTitle);
      });
      return;
    }
    // The rename dialog renders from this component, so the release has to wait
    // for it (see `releaseAfterClose`). The ref is set synchronously because the
    // close animation may finish before React commits the state.
    renameVisibleRef.current = true;
    setRenameVisible(true);
  }, [target]);

  const handleCloseRename = useCallback(() => {
    renameVisibleRef.current = false;
    setRenameVisible(false);
    if (closeCompletedRef.current) {
      releasePreview();
    }
  }, [releasePreview]);

  const { onOpen, onCopySessionId, onViewPr, onRename, onExit, onDelete } = target;
  // One source for the panel's rows: the same builder the action sheet uses, so
  // order, copy and the destructive row cannot diverge.
  const menu = useMemo(
    () =>
      buildSessionActionMenuItems({
        onOpen,
        onCopySessionId,
        onViewPr,
        onRename: onRename ? handleRename : undefined,
        onExit,
        onDelete: onDelete
          ? () => {
              confirmDelete(onDelete);
            }
          : undefined,
      }),
    [onOpen, onCopySessionId, onViewPr, onRename, onExit, onDelete, handleRename, confirmDelete]
  );

  // The header strip alone owns the pan, so the transcript keeps its own scroll.
  // eslint-disable-next-line new-cap -- RNGH's gesture builder API is Gesture.Pan().
  const pan = Gesture.Pan()
    .onUpdate(event => {
      dragY.value = event.translationY;
    })
    .onEnd(() => {
      if (Math.abs(dragY.value) > DRAG_DISMISS_THRESHOLD) {
        dragY.value = withTiming(0);
        scheduleOnRN(dismissPreview);
        return;
      }
      dragY.value = withTiming(0);
    });

  const backdropStyle = useAnimatedStyle(() => ({ opacity: progress.value }));
  const cardStyle = useAnimatedStyle(() => ({
    opacity: progress.value,
    transform: [
      { translateY: (1 - progress.value) * 12 + dragY.value },
      { scale: 0.96 + 0.04 * progress.value },
    ],
  }));
  const containerStyle = useMemo(
    () => ({
      paddingTop: insets.top + EDGE_INSET,
      paddingBottom: insets.bottom + EDGE_INSET,
      paddingLeft: EDGE_INSET,
      paddingRight: EDGE_INSET,
    }),
    [insets.top, insets.bottom]
  );
  // The card keeps the panel on screen by never growing past most of the
  // window; the transcript area inside it is the flex child that absorbs the
  // remaining height.
  //
  // `flexGrow` is what actually gives that transcript a bounded height: the
  // card is the column's only flexible child, so it takes the free space the
  // centered column leaves and the cap keeps the menu panel visible. Without
  // it the card would be content-sized, and a `flex-1` transcript (zero basis)
  // inside an auto-height card collapses to nothing — the FlashList would
  // never lay out.
  const cardHeightStyle = useMemo(
    () => ({
      maxHeight: windowHeight * CARD_MAX_HEIGHT_RATIO,
      flexGrow: 1,
      flexShrink: 1,
    }),
    [windowHeight]
  );

  return (
    <Portal name="session-preview">
      <Animated.View style={backdropStyle} className="absolute inset-0 bg-[#00000066]">
        {/* Android has no dependable BlurView: `expo-blur` is unreliable on
            low-end Android devices (see `components/ui/blur-bar.tsx`), so the
            backdrop is dim-only there and blurred on iOS. This is a hard
            platform constraint, not a preference. */}
        {Platform.OS === 'ios' ? (
          <BlurView
            intensity={20}
            tint={scheme === 'dark' ? 'dark' : 'light'}
            className="absolute inset-0"
          />
        ) : null}
        {/* The whole backdrop is the dismiss target: it sits behind the card
            and the panel, and the centered column above it is `box-none`, so a
            tap on any free space — above, below or beside either surface —
            reaches this Pressable. */}
        <Pressable
          className="flex-1"
          accessibilityRole="button"
          accessibilityLabel={t('common.close')}
          onPress={dismissPreview}
        />
        <View
          accessibilityViewIsModal
          pointerEvents="box-none"
          className="absolute inset-0 justify-center"
          style={containerStyle}
        >
          <Animated.View style={[cardStyle, cardHeightStyle]}>
            <Card padding="none" className="flex-1">
              <GestureDetector gesture={pan}>
                {/* The header owns its inset inside the card surface; the
                    transcript below brings its own row padding. */}
                <View className="flex-row items-center gap-3 px-4 py-3">
                  <SessionPreviewHeaderMeta target={target} liveRow={liveRow} />
                </View>
              </GestureDetector>
              <View className="flex-1 justify-center">
                <Text
                  accessible
                  accessibilityLabel={t('agentChat.session.transcriptAccessibility')}
                  pointerEvents="none"
                  className="absolute inset-0 opacity-0"
                />
                <SessionPreviewTranscript {...transcriptState} />
              </View>
            </Card>
          </Animated.View>
          <SessionPreviewActionPanel
            menu={menu}
            firstItemRef={setMenuFirstItem}
            onSelect={item => {
              // Dismiss first, then act: the menu belongs to the preview, and a
              // rename/delete prompt must not stack on top of it.
              closePreview();
              item.run();
            }}
            onCancel={dismissPreview}
          />
        </View>
      </Animated.View>
      {renameVisible ? (
        <RenameModal
          title={t('agentChat.session.renameSession')}
          placeholder={t('agentChat.session.renamePlaceholder')}
          initialValue={target.initialRenameValue}
          maxLength={SESSION_TITLE_MAX_LENGTH}
          onClose={handleCloseRename}
          onSave={async name => {
            // Resolve immediately so RenameModal closes like today's list flow;
            // mutation errors toast + roll back outside the modal.
            target.onRename?.(name);
            await Promise.resolve();
          }}
        />
      ) : null}
      {deleteDialog}
    </Portal>
  );
}
