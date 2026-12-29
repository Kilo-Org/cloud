import { type ReactNode, type Ref, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ActivityIndicator,
  Platform,
  Pressable,
  type TextInstance,
  View,
  type ViewInstance,
} from 'react-native';

import { useSheetToastHeader } from '@/components/sheet-toast-host';
import { DirectionalChevronLeft } from '@/components/ui/directional-icons';
import { Share, X } from '@/components/ui/icons';
import { Text } from '@/components/ui/text';
import {
  type SheetHeaderTopInset,
  useSettledSheetHeaderTopClearance,
  useSheetHeaderTopClearance,
} from '@/lib/form-sheet';
import { usePresentedSheetTopClearance } from '@/lib/hooks/use-presented-sheet-top-inset';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { cn } from '@/lib/utils';
import { useSideInsetStyle } from '@/lib/screen-insets';

/**
 * The padding a sheet's first row takes when the native drag handle already
 * leaves the room above it. `Sheet` paints the handle above the React content
 * unless `showHandle` is false, and the handle's own gap differs by platform
 * (Material3 ~22dp, iOS 16pt), so each platform gets its own split: the row
 * leaves the top to the host and gives the same room below the title.
 *
 * `SheetHeader` applies the `header` pair through `underHandle`: its divider
 * ends the gap below the title. A sheet that draws its own title row with no
 * divider uses the `row` pair, because there the first content's own top
 * padding adds to the gap below the title. On iOS the row pair is `pb-3.5 pt-2`:
 * the earlier `pt-3 pb-2.5` measured 33.3 pt above the title against 26.7 pt
 * below, so the pair moves 4 pt back below the title. Android measured
 * balanced with one pair for both (41 / 43 dp).
 *
 * Resolved at render, not at import: the split depends on the platform the row
 * paints on, and a module-level read freezes whatever platform the first import
 * happened under.
 */
export function sheetUnderHandlePaddingClass(surface: 'header' | 'row'): string {
  if (Platform.OS !== 'ios') {
    return 'pb-7 pt-0';
  }
  return surface === 'header' ? 'pb-4 pt-1.5' : 'pb-3.5 pt-2';
}

export function SheetHeader({
  title,
  eyebrow,
  titleRef,
  titleEllipsis = 'tail',
  onDone,
  onCancel,
  doneLabel,
  cancelLabel,
  backChevron = false,
  doneHidden = false,
  onShare,
  sharing = false,
  disabled = false,
  doneDisabled = false,
  doneBusy = false,
  variant = 'default',
  topInset = 'always',
  underHandle = false,
  padTopToBody = false,
  surfaceClassName = 'bg-background',
}: {
  title: string;
  /**
   * One line of context under the title, in the caption role — the reference a
   * form sheet edits, e.g. `owner/repo#128`. It stays on one line with a tail
   * ellipsis, so a long reference cannot grow the header.
   */
  eyebrow?: string;
  /**
   * The title Text itself, for a caller that has to drive TalkBack's reading
   * order from it (an imperative `Sheet` that moves focus to the heading on
   * open). It is the same node the title paints in.
   */
  titleRef?: Ref<TextInstance>;
  /**
   * 'middle' keeps a filename's extension visible. Android ignores middle
   * truncation past the first line and falls back to tail.
   */
  titleEllipsis?: 'tail' | 'middle';
  onDone: () => void;
  onCancel?: () => void;
  doneLabel?: string;
  /**
   * Overrides the leading control's visible text and accessibility label, so
   * an in-sheet Back is announced as Back, not Cancel.
   */
  cancelLabel?: string;
  /**
   * Draws a directional back chevron before the leading label when that
   * control navigates to a parent view instead of cancelling the sheet.
   */
  backChevron?: boolean;
  /**
   * Omits the trailing commit control, for a drill-in sub-view where choosing
   * a row commits the choice and returns to the parent view.
   */
  doneHidden?: boolean;
  onShare?: () => void;
  sharing?: boolean;
  /** Disables both controls. Use `doneDisabled` when only the commit waits. */
  disabled?: boolean;
  /**
   * Disables the Done control alone, so Cancel still closes a sheet that is
   * saving. A full-window sheet has no drag dismissal left, so Cancel is the
   * only way out while a write is in flight.
   */
  doneDisabled?: boolean;
  /**
   * The commit is in flight: Done dims, stops responding, draws a spinner in
   * its own frame and announces `busy`, so the write reads as pending instead
   * of the sheet looking stuck. Cancel keeps working (see `doneDisabled`).
   */
  doneBusy?: boolean;
  /**
   * `close` draws the single control as an X icon button that closes the sheet:
   * the header a surface with nothing to commit uses (a share gate), instead of
   * a Done label that reads as a commit. There is no leading Cancel and no
   * Share in this variant; the X calls `onDone` and is named by `doneLabel`,
   * which defaults to `common.close`.
   */
  variant?: 'default' | 'close';
  topInset?: SheetHeaderTopInset;
  /**
   * The header is the first content of a `Sheet` that paints its native drag
   * handle above the React content (`showHandle`, the default). The host
   * already spends the handle's own padding on the gap above the title
   * (Material3's is 22dp), so the header drops the `pt-4` it would add on top
   * of that padding and gives the same room below the title instead. The title
   * then sits under the handle no farther than it sits above its divider.
   */
  underHandle?: boolean;
  /**
   * The header sits on the sheet's own top edge, with nothing above it: no
   * native handle and no platform chrome. Its own padding is then the whole
   * band over the title, and the default `pt-4` leaves the title more room
   * above it than the divider leaves below it. The header takes the body's
   * `pt-3` instead, so the space either side of the title matches.
   *
   * The content-sized confirm card passes it. A page sheet or a full-window
   * surface keeps the default: there the extra 4dp reads as the gap under the
   * sheet's edge, not as a band over the title.
   */
  padTopToBody?: boolean;
  /**
   * The surface the sheet paints behind the header. A sheet that sits on the
   * raised dark surface passes `bg-card` so its top edge separates from the
   * near-black window behind it; the app canvas colour is the default.
   */
  surfaceClassName?: string;
}) {
  const { t } = useTranslation();
  const colors = useThemeColors();
  const sideInsetStyle = useSideInsetStyle();
  const surfaceRef = useRef<ViewInstance | null>(null);
  const closeOnly = variant === 'close';
  const resolvedDoneLabel = doneLabel ?? (closeOnly ? t('common.close') : t('common.done'));
  const resolvedCancelLabel = cancelLabel ?? t('common.cancel');
  const doneUnavailable = disabled || doneDisabled || doneBusy;
  // The first-frame clearance comes from the surface's mode, so a header the
  // platform places below the status bar paints once, already settled. Where
  // the platform places the sheet itself (Android), the header then covers
  // whatever the window's top inset still overlaps: the sheet can present at
  // the window top, and the keyboard can expand it back into the status bar
  // later, so the read follows the header's own layout and the keyboard too.
  const clearance = useSheetHeaderTopClearance(topInset);
  const { clearance: topInsetHeight, onLayout: handleSurfaceLayout } =
    useSettledSheetHeaderTopClearance({ topInset, clearance, surfaceRef });
  // iOS sizes a `formSheet` by its own maximum height, so on a short enough
  // phone the maximum is the window and the sheet presents at the window top
  // with its header inside the status bar. Nothing read inside the sheet can
  // see that (the presentation offset lives outside the React tree), so the
  // header asks the native side where the surface's origin sits and covers
  // only the part of the status-bar band above it. A phone whose sheet presents
  // below the inset answers nothing extra and keeps the clearance above.
  const { clearance: presentedClearance, onLayout: handlePresentedLayout } =
    usePresentedSheetTopClearance({ topInset, clearance: topInsetHeight, surfaceRef });
  // The sheet's toast sits below this header, so it never covers its actions.
  const reportToastHeaderLayout = useSheetToastHeader(surfaceRef);
  // Resolved at render so each platform reads its own pair, through the same
  // helper the sheets that draw their own title row use.
  const underHandlePadding = sheetUnderHandlePaddingClass('header');
  // What the header's own box spends above and below the title. `underHandle`
  // hands the gap below the title when a native handle already leaves one
  // above it; `padTopToBody` does the same for a card that draws its own top
  // edge, where the header's padding is the only room over the title.
  let verticalPadding = 'pb-3 pt-4';
  if (underHandle) {
    verticalPadding = underHandlePadding;
  } else if (padTopToBody) {
    verticalPadding = 'pb-3 pt-3';
  }
  const safeAreaStyle =
    presentedClearance > 0 || sideInsetStyle !== undefined
      ? {
          ...(presentedClearance > 0 ? { paddingTop: presentedClearance } : undefined),
          ...sideInsetStyle,
        }
      : undefined;
  // The busy mark takes the accent the label it replaces carried, so the frame
  // reads as the same control still working. It is the platform indicator rather
  // than the animated wrapper: the wrapper loads Reanimated and the motion
  // policy, and every sheet that paints a header would pay for that import to
  // show a mark. The control announces `busy` itself, so the reduced-motion
  // reading does not depend on the spinner.
  let doneMark: ReactNode = null;
  if (doneBusy) {
    doneMark = <ActivityIndicator size="small" color={colors.primary} />;
  } else if (closeOnly) {
    doneMark = <X size={20} color={doneUnavailable ? colors.mutedForeground : colors.foreground} />;
  } else {
    // The muted ink alone is a mid gray; the control's disabled opacity is what
    // makes it read as unavailable. The enabled label keeps the accent at full
    // strength, so the accent is the only state that reads ready.
    doneMark = (
      <Text
        className={cn(
          'text-center text-base font-semibold',
          doneUnavailable ? 'text-muted-foreground' : 'text-primary'
        )}
        numberOfLines={1}
        ellipsizeMode="clip"
      >
        {resolvedDoneLabel}
      </Text>
    );
  }
  // Native row direction and logical margin keep Cancel/Share leading and Done
  // trailing. Do not derive sides from i18n.dir() or the stale I18nManager.isRTL.
  return (
    // collapsable={false}: react-native-screens lays out a formSheet's scroll
    // view by finding the header at the screen content's subview index 0 — a
    // flattened header breaks that native pass and the list paints over it.
    <View
      ref={surfaceRef}
      onLayout={event => {
        handleSurfaceLayout();
        handlePresentedLayout(event);
        reportToastHeaderLayout?.();
      }}
      collapsable={false}
      className={cn(
        'border-b border-border px-4',
        // The centred 48dp action row leaves ~10dp of leading above the title's
        // line box and the same below it; `pb-3` puts the divider ~21dp under
        // the title, so a larger `pt-4` over it is a band the reader measures
        // against that divider. The pair resolved above says which case
        // applies: a native handle already leaves room over the content, and a
        // card with no handle above it takes the body's own inset. Measured
        // 33.9dp above and 35.9dp below on the Android emulator, and 26.3pt
        // above and 33.7pt below on iOS with `pb-5 pt-1`. `pb-4 pt-1.5`
        // predicts 28.3pt and 29.7pt, so the gap over the title is no larger
        // than the gap below it.
        verticalPadding,
        surfaceClassName
      )}
    >
      <View style={safeAreaStyle}>
        <View className="min-h-[48px] flex-row items-center gap-x-3">
          {onShare !== undefined && !closeOnly ? (
            <Pressable
              onPress={onShare}
              disabled={sharing || disabled}
              hitSlop={8}
              accessibilityRole="button"
              accessibilityLabel={t('common.share', { title })}
              accessibilityState={{ disabled: sharing || disabled, busy: sharing }}
              className="min-h-[48px] min-w-[48px] shrink-0 items-center justify-center px-2 py-2 active:opacity-70 disabled:opacity-50"
            >
              <Share size={20} color={colors.foreground} />
            </Pressable>
          ) : null}
          {onCancel && !closeOnly ? (
            <Pressable
              onPress={onCancel}
              disabled={disabled}
              hitSlop={8}
              accessibilityRole="button"
              accessibilityLabel={resolvedCancelLabel}
              className={cn(
                'min-h-[48px] min-w-[48px] shrink-0 justify-center rounded-md pe-2 py-2 active:opacity-70 disabled:opacity-50',
                backChevron ? 'flex-row items-center gap-1' : 'items-start'
              )}
            >
              {backChevron ? <DirectionalChevronLeft size={20} color={colors.foreground} /> : null}
              <Text
                className="text-center text-base font-medium text-foreground"
                numberOfLines={1}
                ellipsizeMode="clip"
              >
                {resolvedCancelLabel}
              </Text>
            </Pressable>
          ) : null}
          {/* min-w-0 lets the title shrink below its content width so it truncates
            instead of pushing the trailing action out of the row. Cancel and
            Done bracket the title, so center it between them; without Cancel the
            title stays leading against the sheet edge. */}
          <View className="min-w-0 shrink grow">
            <Text
              ref={titleRef}
              className={cn(
                'text-lg font-semibold text-foreground',
                onCancel && !closeOnly && !doneHidden && 'text-center'
              )}
              numberOfLines={2}
              ellipsizeMode={titleEllipsis}
              accessibilityRole="header"
              accessibilityLabel={title}
            >
              {title}
            </Text>
            {eyebrow === undefined ? null : (
              <Text
                variant="caption"
                className={cn('mt-0.5', onCancel && !closeOnly && !doneHidden && 'text-center')}
                numberOfLines={1}
                ellipsizeMode="tail"
              >
                {eyebrow}
              </Text>
            )}
          </View>
          {/* The trailing control commits what the sheet holds, so it carries
              the accent weight and colour while the leading Cancel stays a
              neutral label. Both keep the same hit box. */}
          {doneHidden ? null : (
            <Pressable
              onPress={onDone}
              disabled={doneUnavailable}
              hitSlop={8}
              accessibilityRole="button"
              accessibilityLabel={resolvedDoneLabel}
              accessibilityState={{ disabled: doneUnavailable, busy: doneBusy }}
              className="ms-auto min-h-[48px] min-w-[48px] shrink-0 items-end justify-center rounded-md ps-2 py-2 active:opacity-70 disabled:opacity-50 will-change-pressable"
            >
              {doneMark}
            </Pressable>
          )}
        </View>
      </View>
    </View>
  );
}
