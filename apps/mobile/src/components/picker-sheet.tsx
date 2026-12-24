import { Info } from '@/components/ui/icons';
import { useRouter } from 'expo-router';
import { type ReactNode, useCallback, useContext, useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { BackHandler, ScrollView, View } from 'react-native';

import { EmptyState } from '@/components/empty-state';
import { SheetHeader } from '@/components/sheet-header';
import { type SheetHeaderTopInset } from '@/lib/form-sheet';
import { NavigationContext } from '@/lib/navigation/navigation-context';
import { useRouteFocused } from '@/lib/navigation/route-focus';
import {
  useDetailScreenBottomPadding,
  useSideInsetMarginStyle,
  useSideInsetStyle,
} from '@/lib/screen-insets';

export function PickerSheet({
  title,
  eyebrow,
  onDone,
  onCancel,
  doneLabel,
  cancelLabel,
  children,
  headerContent,
  expired = false,
  scrollable = true,
  headerInBody = false,
  disabled = false,
  onHardwareBack,
  doneDisabled = false,
  /**
   * Half-detent-only shells (mode-picker pins `sheetAllowedDetents: [0.5]`)
   * can never reach the window top, so their header must not reserve the
   * status-bar inset — it would only be a dead band above the title.
   */
  topInset = 'bottom-form-sheet',
}: {
  title: string;
  /** One line of context under the title, e.g. the account scope the sheet edits. */
  eyebrow?: string;
  onDone: () => void;
  onCancel?: () => void;
  doneLabel?: string;
  /** Overrides the leading control's text and accessibility label (nested Back). */
  cancelLabel?: string;
  children?: ReactNode;
  headerContent?: ReactNode;
  /**
   * Set when the caller's data source (picker bridge) is gone — renders the
   * standard "Options expired" empty state instead of children. An expired
   * shell that has a Cancel disables Done, because there is nothing left to
   * commit, so the leading Cancel is its one way out; a shell with no Cancel
   * keeps Done as its only exit.
   */
  expired?: boolean;
  /**
   * Set to false when children manage their own scrolling (e.g. a FlatList
   * with search-as-you-type rows) — the shell then just renders them below
   * the header instead of nesting them in a ScrollView.
   */
  scrollable?: boolean;
  /**
   * Set when the caller renders `headerContent` as the first item of its own
   * scrolling body instead of pinning it under the title row. A sheet whose
   * presented height is smaller than the pinned header plus one row (a short
   * window, and the keyboard takes more of it) keeps the title row and its
   * actions, and lets everything else scroll.
   */
  headerInBody?: boolean;
  /** Disables the header Done/Cancel controls while the caller applies a choice. */
  disabled?: boolean;
  /**
   * Hardware Back override (Android; RN ships BackHandler as a no-op on iOS).
   * Return `true` after consuming a step (e.g. popping a drill frame) to keep
   * the sheet open; return `false` to let the shell dismiss. When absent, Back
   * dismisses the route with `router.back()` — never `onDone`, which several
   * sheets use to commit a choice (save, apply, reload). Arming this listener
   * keeps Back during the sheet's opening transition on the same JS-driven
   * dismiss path as the header controls instead of racing the native
   * BottomSheetBehavior dismissal.
   */
  onHardwareBack?: () => boolean;
  /** Disables Done alone, so Cancel stays usable while the choice is invalid. */
  doneDisabled?: boolean;
  topInset?: SheetHeaderTopInset;
}) {
  const { t } = useTranslation();
  const bottomClearance = useDetailScreenBottomPadding();
  const sideInsetStyle = useSideInsetStyle();
  const sideInsetMarginStyle = useSideInsetMarginStyle();
  const routeFocused = useRouteFocused();
  // Back reads focus at press time, not from the render-time value: the native
  // dismissal can blur the route after the last render and before the key
  // event. Same context object as `useRouteFocused`, read directly so a
  // caller outside a navigator (an excluded feature's chat sheet) and a
  // harness with a partial expo-router mock keep mounting unchanged — there
  // the read is `undefined` and the listener degrades to nothing.
  const navigation = useContext(NavigationContext) as { isFocused?: () => boolean } | undefined;
  const isRouteFocused = useCallback(() => navigation?.isFocused?.() ?? false, [navigation]);
  const router = useRouter();

  // Latest-callback refs: the listener is armed once per mount and must run
  // the CURRENT render's callback (a stale closure would re-read the first
  // render's drill stack).
  const onHardwareBackRef = useRef(onHardwareBack);
  onHardwareBackRef.current = onHardwareBack;

  useEffect(() => {
    // RN's BackHandler is a real emitter on Android and a no-op module on iOS.
    // A partial react-native mock may omit the export entirely, and vitest's
    // module mock throws on the property ACCESS itself — so read it inside a
    // guard that degrades to "no listener" instead of failing the mount.
    const readBackHandler = (): typeof BackHandler | undefined => {
      try {
        return BackHandler;
      } catch {
        return undefined;
      }
    };
    const backHandler = readBackHandler();
    if (!backHandler?.addEventListener || !navigation?.isFocused) {
      return undefined;
    }
    const subscription = backHandler.addEventListener('hardwareBackPress', () => {
      // A sheet whose route lost focus (another screen pushed above it, or the
      // native dismissal already popped it) must not pop the stack again: the
      // focus-aware guard collapses the double-dismissal race (native hide →
      // JS pop, user Back → JS pop) into one pop.
      if (!isRouteFocused()) {
        return false;
      }
      if (onHardwareBackRef.current?.()) {
        // The sheet handled Back internally (e.g. drilled one level up): it
        // stays open.
        return true;
      }
      router.back();
      return true;
    });
    return () => {
      subscription.remove();
    };
  }, [isRouteFocused, navigation, router]);

  // A picker whose caller bridge is gone is a dead shell. It must only say so
  // while its own route is the one on screen: painted over another screen it
  // is a modal the user cannot leave through the screen they think they are on.
  if (expired && !routeFocused) {
    return null;
  }
  const body = expired ? (
    <EmptyState
      icon={Info}
      title={t('picker.optionsExpired')}
      description={t('picker.optionsExpiredDescription')}
    />
  ) : (
    children
  );

  // No wrapping View: react-native-screens sizes a formSheet's scroll view
  // natively and only honors a header when [header, scroll view] are the
  // screen content's direct children. An extra wrapper makes it fall back to
  // pinning the scroll view to the full sheet, painting it over the header.
  return (
    <>
      <View collapsable={false}>
        <SheetHeader
          title={title}
          eyebrow={eyebrow}
          onDone={onDone}
          onCancel={onCancel}
          doneLabel={doneLabel}
          cancelLabel={cancelLabel}
          disabled={disabled}
          doneDisabled={doneDisabled || (expired && onCancel !== undefined)}
          topInset={topInset}
        />
        {!headerInBody && headerContent != null ? (
          <View style={sideInsetStyle}>{headerContent}</View>
        ) : null}
      </View>
      {scrollable && !expired ? (
        // "handled" is the shell's own rule for the sheets that live in it: a
        // form's tap outside its field dismisses the keyboard. A picker whose
        // rows answer a search field must not rely on it — it owns its list and
        // carries the shared contract from `@/lib/picker-list` instead.
        <ScrollView
          nestedScrollEnabled
          keyboardShouldPersistTaps="handled"
          style={sideInsetMarginStyle}
          contentContainerStyle={{ paddingBottom: bottomClearance }}
        >
          {body}
        </ScrollView>
      ) : (
        body
      )}
    </>
  );
}
