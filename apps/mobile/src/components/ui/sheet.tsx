/* eslint-disable max-lines -- one state machine owns the native sheet's presentation, settled dismissal guard, touch hold and app-lock dormancy */
import { BottomSheet, type BottomSheetMethods } from '@expo/ui/community/bottom-sheet';
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { BackHandler, Platform, View } from 'react-native';

import { SheetToastScope } from '@/components/sheet-toast-host';
import { useAppUnlocked } from '@/lib/app-unlock-status-context';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { SurfaceClearsSideInsets } from '@/lib/screen-insets';
import { holdSheetTouch, SHEET_TOUCH_SETTLE_MS, useSheetTouchHold } from '@/lib/sheet-touch-guard';

/**
 * How long a dismissal may stay unreported before the app ends it itself. The
 * native sheet reports the finished animation; a presentation torn down by the OS,
 * or an Android `hide()` that never resolves (BottomSheet.android.tsx), never
 * does. Longer than SHEET_TOUCH_HOLD_MS (800), so a slow device reports first.
 */
const DISMISS_REPORT_TIMEOUT_MS = 1000;

/** Keeps the content wrapper layout-neutral beside the sheet's own sizing. */
const SHEET_CONTENT_STYLE = { flexGrow: 1 } as const;
/** Hides dormant content without unmounting it, so in-progress drafts survive. */
const SHEET_CONTENT_HIDDEN_STYLE = { flexGrow: 1, opacity: 0 } as const;

/**
 * The app's sheet surface. This file is the only place that imports
 * `@expo/ui/community/bottom-sheet`. See the "Unified Elements" table in
 * `apps/mobile/AGENTS.md`.
 *
 * Use a route with `useFormSheetScreenOptions()` instead when the surface needs
 * a URL or its own screen — a route sheet is a real native sheet too.
 */

type SheetProps = {
  visible: boolean;
  onClose: () => void;
  /** Fires after the native dismiss animation completes. */
  onDismiss?: () => void;
  /**
   * Detents, lowest first, as a percentage string (`'50%'`) or a pixel height.
   * Omit for a content-sized sheet. `['100%']` is the full-window surface.
   * Android supports two states only and maps them to the first and last entry.
   */
  snapPoints?: (string | number)[];
  /**
   * Show the native drag indicator. A sheet whose content owns the top of its
   * own window (a full-height surface with its own header bar) passes false.
   */
  showHandle?: boolean;
  /**
   * The sheet's own background. Defaults to the app's card surface. A
   * full-window surface that owns its whole window passes the colour it paints
   * so the sheet's edge never shows the card behind it.
   */
  background?: string;
  /**
   * Whether a downward drag on the sheet dismisses it, and, on iOS, a backdrop
   * tap too. Defaults to true. A sheet whose content scrolls passes false: the
   * native sheet claims every downward drag that starts over a React Native
   * scroll view on iOS, so dragging the content back up would dismiss the sheet
   * and drop its values, and a form keeps its backdrop for the same reason. On
   * Android the backdrop is the scrim, which `enablePanDownToClose` governs
   * beside Android Back, and this wrapper always keeps that on.
   */
  dismissGestures?: boolean;
  /**
   * Asked before a dismissal the sheet received by itself — Android Back, the
   * Android scrim, or an iOS backdrop tap. Return false to keep the sheet open,
   * which is how a form asks its own "Keep editing / Discard" question first.
   * An iOS backdrop tap can only be reported after it happened, so the caller
   * refusing one is what keeps the sheet open.
   */
  onRequestDismiss?: () => boolean;
  /**
   * Whether the content clears the status bar itself, so the sheet does not
   * reserve that inset for it. On Android the sheet is a dialog window, and the
   * window reports its insets only after the sheet was measured: the sheet then
   * first spans the whole window and shrinks by the status bar once that report
   * arrives, moving everything it holds down by that height after it appeared.
   * A full-window surface that pads its own top inset passes true from values
   * it knows before the first frame, and its first painted frame is the settled
   * one. iOS presents its sheet below the status bar and ignores this.
   */
  contentOwnsTopInset?: boolean;
  children: ReactNode;
};

/**
 * Native bottom sheet, presented over the whole app. It presents a separate
 * native window, so it stacks above a `formSheet` route and above another
 * native sheet — unlike a JS sheet or a `@rn-primitives/portal` overlay, which
 * render inside the app's React tree and disappear behind it.
 *
 * Dismissal follows what the sheet holds, not how tall it is. A sheet that
 * shows data (a message, a run, a detail) keeps the swipe, the backdrop tap and
 * Android Back, so the drag is one more way out beside Done. A sheet that holds
 * a draft — a form, a filter, a composer — turns the swipe and the iOS backdrop
 * tap off with `dismissGestures={false}`, keeps Android Back and the Android
 * scrim, and answers it through `onRequestDismiss`: either gesture would
 * otherwise throw the draft away while the user was still working on it.
 */
export function Sheet({
  visible,
  onClose,
  onDismiss,
  snapPoints,
  showHandle = true,
  background,
  dismissGestures = true,
  onRequestDismiss,
  contentOwnsTopInset = false,
  children,
}: Readonly<SheetProps>) {
  const colors = useThemeColors();
  // Keep the native prop identity stable across unrelated rerenders so the
  // sheet's presentation modifiers keep their memoization.
  const backgroundColor = background ?? colors.card;
  const backgroundStyle = useMemo(() => ({ backgroundColor }), [backgroundColor]);
  // The sheet presents its own native window above the app's React tree, so
  // hiding the app's screens behind the Biometric App Lock does not hide this
  // window. Follow the lock status here: never present while loading or locked.
  const appUnlocked = useAppUnlocked();
  const effectiveVisible = visible && appUnlocked;
  // The native sheet paints a few strings of its own — the backdrop's dismiss
  // label, the drag handle and the sheet's pane title. They resolve against the
  // device locale unless it is told the app's, so a device in Portuguese
  // announced Portuguese controls inside an Arabic app.
  const { i18n } = useTranslation();
  // Stay mounted through the dismiss animation. `index` -1 starts the animation
  // and the native dismiss event ends it, so unmounting here would cut the sheet
  // off mid-flight.
  const [mounted, setMounted] = useState(effectiveVisible);
  // The app-wide touch gate stays shut in the two windows where this sheet's
  // own window does not take touch: while it opens, and while it dismisses.
  // During the dismissal the native sheet has already let go of touch but has
  // not reported the finished animation, so the tap a double press aimed at the
  // sheet's Apply would otherwise reach the screen behind it.
  const [selfDismissalStarted, setSelfDismissalStarted] = useState(false);
  // A dismissal the caller asked for: `visible` is false while the sheet is
  // still mounted waiting for the native report.
  const dismissing = (!effectiveVisible && mounted) || selfDismissalStarted;
  useSheetTouchHold({ opening: effectiveVisible, dismissing });
  // The settle hold's release from the latest report; a ref keeps `onDismiss`
  // free of state and `holdSheetTouch` off the render path. Re-arming on the
  // next report replaces the previous one, so two reports never double-arm.
  const settleReleaseRef = useRef<(() => void) | null>(null);
  // The bound covers the report that never comes; unmount drops what is left,
  // so a removed sheet cannot outlive its own window's settle.
  useEffect(
    () => () => {
      settleReleaseRef.current?.();
      settleReleaseRef.current = null;
    },
    []
  );

  // The caller can reopen (`visible` true) while the dismiss animation is still
  // running, and the native dismissal then reports after the fact. Handing the
  // library `index` 0 at that moment races its own dismissal transition —
  // SwiftUI/UIKit drop the presentation and the sheet never comes back (observed
  // on device: host remounted, `presented` still false 15s later) — so the index
  // stays -1 until the dismissal reports. `onDismiss` then flips it to 0, the
  // transition the library's own note calls safe because the dismiss event only
  // fires once the transition finished.
  const mountedRef = useRef(mounted);
  mountedRef.current = mounted;
  // A dismissal handed to the native sheet that has not reported back yet.
  const [dismissalPending, setDismissalPending] = useState(false);

  /**
   * The reports the current dismissal still owes. A dismissal becomes owed the
   * moment it is handed to the native sheet — a caller close (`visible` false
   * while mounted), or an accepted self-dismissal — and stops being owed when the
   * app ends it: by a native report, or by `DISMISS_REPORT_TIMEOUT_MS`. Every
   * native report is matched against it, because the adapter dispatches through
   * its latest props and re-arms its own guard when the index returns to 0
   * (BottomSheet.ios.tsx), so a report for a presentation that is gone would
   * close the one that replaced it.
   */
  const owedReportsRef = useRef({ close: false, dismiss: false, presentation: 0 });
  /** The presentation generation the mounted native instance represents. */
  const [presentation, setPresentation] = useState(0);
  const presentationRef = useRef(presentation);
  presentationRef.current = presentation;
  // The latest committed state, read by the callback-typed report handlers the
  // adapter keeps a ref to. `unlocked` distinguishes a caller close from a
  // dismissal caused by the lock engaging while the caller still wants it open.
  const stateRef = useRef({ visible, unlocked: appUnlocked, dismissalPending });
  stateRef.current = { visible, unlocked: appUnlocked, dismissalPending };
  // This dismissal belongs to the lock dismissing a sheet the caller still
  // holds open, rather than to a caller close.
  const lockDismissalRef = useRef(false);
  // The lock already dismissed the native sheet while the caller still holds it
  // open: the host and its children stay mounted but hidden until unlock.
  const dormantRef = useRef(false);
  // A lock dismissal the app settles by timeout keeps its host and content for
  // the unlock presentation, so the same native instance can still report that
  // settled dismissal later. That report belongs to a presentation the app has
  // already ended: while the fence is armed, one late close/dismiss pair is
  // ignored and consumed instead of ending the dormant host or the sheet
  // re-presented for unlock. Android's asynchronous hide can resolve after the
  // timeout, so its fence stays armed across unlock until the late report
  // consumes it; a genuine Android dismissal clears it through the
  // request-dismiss path first. On iOS a native swipe reports directly, so
  // unlock clears the fence before the user can dismiss the re-presented sheet.
  const dormantReportGuardRef = useRef(false);
  // The close and dismiss edges the settled dismissal still owes; consuming both
  // disarms the fence so the next report belongs to a live dismissal.
  const dormantReportEdgesRef = useRef({ close: false, dismiss: false });
  const nativeSheetRef = useRef<BottomSheetMethods>(null);
  const [recoveringPresentation, setRecoveringPresentation] = useState(false);
  const previousEffectiveVisibleRef = useRef(effectiveVisible);

  const clearDormantReportGuard = useCallback(() => {
    dormantReportGuardRef.current = false;
    dormantReportEdgesRef.current = { close: false, dismiss: false };
  }, []);

  // A new dismissal occurrence or a caller close supersedes the settled lock
  // dismissal. Clear the fence synchronously during render so a report fired
  // from the native host's own effect cannot be mistaken for the stale one.
  if (!visible) {
    clearDormantReportGuard();
  }
  const wasEffectiveVisible = previousEffectiveVisibleRef.current;
  previousEffectiveVisibleRef.current = effectiveVisible;
  if (wasEffectiveVisible && !effectiveVisible) {
    clearDormantReportGuard();
  }
  if (!wasEffectiveVisible && effectiveVisible && Platform.OS !== 'android') {
    clearDormantReportGuard();
  }

  useEffect(() => {
    if (recoveringPresentation) {
      setRecoveringPresentation(false);
    }
  }, [recoveringPresentation]);

  useEffect(() => {
    if (effectiveVisible) {
      setMounted(true);
      if (!stateRef.current.dismissalPending) {
        lockDismissalRef.current = false;
        dormantRef.current = false;
      }
      // A caller turning the sheet back on re-presents it, so its earlier
      // dismissal was superseded: the next self-dismissal reports again.
      forwardedSelfDismissRef.current = false;
      return;
    }
    // The host is up, so this hands the library its dismissal. Android reports
    // that dismissal from the host's own effect, which runs before this one;
    // `onDismiss` clears `mountedRef` in time for this check to see it. A lock
    // that engages while the sheet is open has the same in-flight dismissal,
    // without telling the caller its sheet was closed.
    if (mountedRef.current) {
      clearDormantReportGuard();
      lockDismissalRef.current = stateRef.current.visible && !stateRef.current.unlocked;
      owedReportsRef.current = {
        close: true,
        dismiss: true,
        presentation: presentationRef.current,
      };
      setDismissalPending(true);
    }
  }, [clearDormantReportGuard, effectiveVisible]);

  // A dismissal the sheet starts itself — a downward drag, the backdrop or
  // Android Back — is granted here and reported later, so the settle window is
  // armed while the caller still has `visible` true. A refused request keeps
  // the sheet up and must not arm the gate.
  const selfDismissRef = useRef<() => boolean>(() => true);
  selfDismissRef.current = (): boolean => {
    // The lock owns the sheet's visibility while it is up; a self-dismissal
    // must neither run the caller's confirm nor start a dismissal.
    if (!stateRef.current.unlocked) {
      return false;
    }
    if (onRequestDismiss?.() === false) {
      return false;
    }
    clearDormantReportGuard();
    owedReportsRef.current = {
      close: true,
      dismiss: true,
      presentation: presentationRef.current,
    };
    setSelfDismissalStarted(true);
    return true;
  };
  // Before the sheet's own window takes focus, Android Back reaches the app
  // instead of the sheet's native handler, so a press in that window of the
  // opening animation is answered here. Once the window has focus the sheet
  // receives Back natively and this listener does not run.
  //
  // That window starts when the caller flips `visible`, before this sheet has
  // mounted its content or its dialog, so the listener is armed for this
  // component's life and decides at press time. Armed with the presentation it
  // would miss a press during that mount, and the navigator would spend the
  // press on the screen beneath: one Back would close the sheet and the screen
  // it was opened from.
  // Still set when the previous self-dismiss call already handed the caller the
  // close and that close has not been superseded: the dismissal the caller then
  // starts forwards to the library's `onClose` as soon as `visible` is false,
  // which must not reach the caller a second time. Cleared by the caller
  // reopening while the dismissal is in flight, so a re-presented sheet asks
  // fresh instead of swallowing its next self-dismissal.
  const forwardedSelfDismissRef = useRef(false);
  const requestSelfDismissRef = useRef<() => void>(() => undefined);
  requestSelfDismissRef.current = () => {
    if (!stateRef.current.unlocked || !stateRef.current.visible) {
      return;
    }
    // A dismissal the caller superseded is already on its way out; asking again
    // would raise the caller's own confirm a second time for one press.
    if (visible && dismissalPending) {
      return;
    }
    if (onRequestDismiss?.() === false) {
      return;
    }
    clearDormantReportGuard();
    forwardedSelfDismissRef.current = true;
    onClose();
  };
  useEffect(() => {
    if (Platform.OS !== 'android') {
      return undefined;
    }
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      // Read at press time, not from the render that armed the listener: the
      // caller owns whether a sheet is open, and it may have asked for one in
      // the commit this listener already covers. While the lock is up the
      // sheet is hidden, so Back belongs to the lock surface.
      if (!stateRef.current.visible || !stateRef.current.unlocked) {
        return false;
      }
      requestSelfDismissRef.current();
      return true;
    });
    return () => {
      subscription.remove();
    };
  }, []);

  // The caller's two handlers, read through refs: `settleClose` and
  // `settleDismiss` must keep one identity, or every parent render that hands
  // the sheet a fresh arrow re-arms the deadline below and a parent publishing
  // faster than once a second postpones it forever.
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const onDismissRef = useRef(onDismiss);
  onDismissRef.current = onDismiss;

  /** Re-present the same native instance after ignoring its settled report. */
  const recoverPresentation = useCallback(() => {
    const { visible: isVisible, unlocked } = stateRef.current;
    if (!isVisible || !unlocked) {
      return;
    }
    const present = nativeSheetRef.current?.present;
    if (present) {
      present.call(nativeSheetRef.current);
      return;
    }
    // A host without the imperative handle still recovers by moving its index
    // off and back on, which replays the presentation without remounting the
    // content it holds.
    setRecoveringPresentation(true);
  }, []);

  /** The caller's close edge, forwarded at most once per handed-over dismissal. */
  const settleClose = useCallback(
    (generation: number) => {
      // A report from a presentation this one replaced describes a dismissal
      // that is over; it must not end the presentation that took its place.
      if (generation !== presentationRef.current) {
        return;
      }
      if (dormantReportGuardRef.current) {
        const edges = dormantReportEdgesRef.current;
        edges.close = false;
        if (!edges.dismiss) {
          dormantReportGuardRef.current = false;
        }
        recoverPresentation();
        return;
      }
      const owed = owedReportsRef.current;
      if (!owed.close) {
        if (owed.dismiss) {
          // This occurrence's close edge already landed.
          return;
        }
        // Nothing was handed over: the native sheet dismissed itself (a swipe),
        // and this close edge belongs to the live presentation.
        owedReportsRef.current = { close: true, dismiss: true, presentation: generation };
      }
      owedReportsRef.current.close = false;
      const { visible: isVisible, unlocked, dismissalPending: isPending } = stateRef.current;
      // A dismissal the caller already reopened past must not close the sheet
      // again through the caller's own handler.
      if (isVisible && unlocked && isPending) {
        return;
      }
      // The lock dismissed a sheet the caller still holds open: that dismissal is
      // ours, not a user close, so the caller must not hear about it.
      if (isVisible && (lockDismissalRef.current || !unlocked)) {
        owedReportsRef.current = {
          close: false,
          dismiss: false,
          presentation: generation,
        };
        return;
      }
      // A reported self-dismissal that already handed the caller the close
      // must not arrive a second time once the caller dropped `visible`.
      if (forwardedSelfDismissRef.current) {
        forwardedSelfDismissRef.current = false;
        return;
      }
      onCloseRef.current();
    },
    [recoverPresentation]
  );

  /** The finished-dismissal edge: unmounts the presentation and tells the caller once. */
  const settleDismiss = useCallback(
    (generation: number) => {
      if (generation !== presentationRef.current) {
        return;
      }
      if (dormantReportGuardRef.current) {
        const edges = dormantReportEdgesRef.current;
        edges.dismiss = false;
        if (!edges.close) {
          dormantReportGuardRef.current = false;
        }
        recoverPresentation();
        return;
      }
      const owed = owedReportsRef.current;
      if (!owed.dismiss) {
        if (owed.close) {
          // This occurrence's dismissal edge already landed.
          return;
        }
        owedReportsRef.current = { close: true, dismiss: true, presentation: generation };
      }
      owedReportsRef.current.dismiss = false;
      // Whatever started the dismissal, the finished report ends the close
      // request lease. It also arms the settle hold directly here: the host
      // tears the sheet's window down in the frames around this report,
      // measured on the emulator (the window went before the report reached
      // this tree, and a touch between the two opened the row behind it), so
      // the lease ending together with the window's teardown leaves exactly
      // the frames no window shields unprotected. Holding here instead of in
      // the hook keeps the settle off the reopen path.
      settleReleaseRef.current?.();
      settleReleaseRef.current = holdSheetTouch(SHEET_TOUCH_SETTLE_MS);
      setSelfDismissalStarted(false);
      setDismissalPending(false);
      const { visible: isVisible, unlocked, dismissalPending: isPending } = stateRef.current;
      if (isVisible && unlocked && isPending) {
        // Superseded: the caller reopened (or unlocked) while this dismissal was
        // in flight. The next render hands the library `index` 0, re-presenting
        // the sheet the dismissal had taken down; the sheet stays mounted, so its
        // content never unmounts.
        owedReportsRef.current = {
          close: false,
          dismiss: false,
          presentation: presentationRef.current,
        };
        lockDismissalRef.current = false;
        return;
      }
      // A lock-induced dismissal must not reach the caller's onDismiss. Keep the
      // host and its children mounted but hidden while the caller still wants the
      // sheet open, so unlocking re-presents the same draft. Clear the owed
      // bookkeeping so a later presentation starts fresh.
      if (isVisible && (lockDismissalRef.current || !unlocked)) {
        dormantRef.current = !unlocked;
        lockDismissalRef.current = lockDismissalRef.current && !unlocked;
        owedReportsRef.current = {
          close: false,
          dismiss: false,
          presentation: presentationRef.current,
        };
        return;
      }
      // Clear the host flag before queueing, not just with `setMounted`: on
      // Android this report runs from the host's effect, ahead of this
      // component's `[visible]` effect, which reads the flag to decide whether
      // a dismissal is still outstanding. Otherwise it re-arms
      // `dismissalPending` for a dismissal that already reported and the next
      // reopen passes -1 and never presents.
      lockDismissalRef.current = false;
      dormantRef.current = false;
      mountedRef.current = false;
      setMounted(false);
      onDismissRef.current?.();
    },
    [recoverPresentation]
  );

  // A caller close while the lock holds the sheet dormant has no native host
  // presentation left to report the close and dismissal edges. Deliver both
  // once for that caller close, but only when this visible occurrence really
  // presented and its lock dismissal settled.
  const previousVisibleRef = useRef(visible);
  useEffect(() => {
    const wasVisible = previousVisibleRef.current;
    previousVisibleRef.current = visible;
    if (wasVisible && !visible && dormantRef.current) {
      dormantRef.current = false;
      lockDismissalRef.current = false;
      settleClose(presentationRef.current);
      settleDismiss(presentationRef.current);
    }
  }, [visible, settleClose, settleDismiss]);

  // A dismissal torn down out of band (the OS removed the presentation) or an
  // Android `hide()` that never resolves leaves the report owed forever: bound it,
  // so the next presentation is not stuck waiting for one.
  useEffect(() => {
    if (!dismissalPending && !selfDismissalStarted) {
      return undefined;
    }
    const timeout = setTimeout(() => {
      // The close edge goes first, in the order the adapter reports them: the
      // caller's `close` is a no-op against the phase it already dismissed, so a
      // part queued behind this dismissal is not dismissed again by the close that
      // follows the settled one. Both run in one flush, and the dismissal clears
      // `mountedRef` before the close's re-render can re-arm another occurrence.
      settleClose(presentationRef.current);
      settleDismiss(presentationRef.current);
      // A dormant lock dismissal keeps its host and content for the unlock
      // presentation; replacing the instance would remount the draft. Fence the
      // settled dismissal so its late close/dismiss pair is ignored and consumed
      // instead of ending the dormant host or the sheet re-presented for unlock.
      if (dormantRef.current && stateRef.current.visible) {
        dormantReportGuardRef.current = true;
        dormantReportEdgesRef.current = { close: true, dismiss: true };
        return;
      }
      clearDormantReportGuard();
      // The instance that still holds this dismissal is replaced: its own teardown
      // state would refuse to present from an unchanged index, and its late report
      // belongs to a presentation that is over. The fresh instance presents from
      // index 0, so a reopened sheet is really on screen again.
      const next = presentationRef.current + 1;
      owedReportsRef.current = { close: false, dismiss: false, presentation: next };
      presentationRef.current = next;
      setPresentation(next);
    }, DISMISS_REPORT_TIMEOUT_MS);
    return () => {
      clearTimeout(timeout);
    };
  }, [clearDormantReportGuard, dismissalPending, selfDismissalStarted, settleDismiss, settleClose]);

  if (!mounted) {
    return null;
  }

  const wrapForAndroid = Platform.OS === 'android' && !snapPoints?.length;
  // Keep one stable wrapper around the children across lock changes: toggling
  // it hidden must not remount a draft. Material3 caps the sheet at 640dp;
  // Expo UI sizes its content host to the window.
  const content = (
    <View
      style={appUnlocked ? SHEET_CONTENT_STYLE : SHEET_CONTENT_HIDDEN_STYLE}
      className={wrapForAndroid ? 'w-full max-w-[640px] self-center' : undefined}
      pointerEvents={appUnlocked ? 'auto' : 'none'}
      accessibilityElementsHidden={!appUnlocked}
      importantForAccessibility={appUnlocked ? 'auto' : 'no-hide-descendants'}
    >
      {children}
    </View>
  );

  return (
    // The sheet clears the window's side insets on Android: its own dialog
    // window is capped and centred, so its content takes only the gutter.
    <SurfaceClearsSideInsets value>
      <BottomSheet
        key={presentation}
        ref={nativeSheetRef}
        index={effectiveVisible && !dismissalPending && !recoveringPresentation ? 0 : -1}
        snapPoints={snapPoints}
        // The native sheet paints the platform surface color: without this a
        // forced in-app dark theme still shows a light sheet behind themed text.
        backgroundStyle={backgroundStyle}
        handleComponent={showHandle ? undefined : null}
        enablePanDownToClose
        dismissGestures={dismissGestures}
        contentOwnsTopInset={contentOwnsTopInset}
        // The iOS sheet draws the dimmed backdrop through its presentation, so the
        // app's view tree cannot see that tap: the library reports it and this
        // wrapper answers it the way Android Back is answered, `onRequestDismiss`
        // included. The library only reports while `dismissGestures` is on, which
        // keeps a draft-holding sheet's backdrop inert.
        onBackdropTap={() => {
          requestSelfDismissRef.current();
        }}
        onRequestDismiss={() => selfDismissRef.current()}
        locale={i18n.language}
        onClose={() => {
          settleClose(presentation);
        }}
        onDismiss={() => {
          settleDismiss(presentation);
        }}
      >
        {/* The sheet's own window covers the root Toaster, so the toasts raised
          while it is presented draw in here. A dismissing sheet hands them
          back, so a toast raised as it closes is not carried away with it. */}
        <SheetToastScope hosting={!dismissing && !dismissalPending}>{content}</SheetToastScope>
      </BottomSheet>
    </SurfaceClearsSideInsets>
  );
}
