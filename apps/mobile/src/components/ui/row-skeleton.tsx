import { View } from 'react-native';

import { ROW_FRAME_CLASS, ROW_FRAME_STACK_CLASS, ROW_TILE_CLASS } from '@/components/ui/row-frame';
import { Skeleton } from '@/components/ui/skeleton';
import { COMPACT_CONTROL_BOX_CLASS, SWITCH_HOST_CLASS } from '@/lib/a11y/tap-target';
import { cn } from '@/lib/utils';

/** The hue strip, at the 3pt bar the session row draws. */
const STRIP_CLASS = 'w-[3px] self-stretch rounded-[2px] bg-muted-soft';
/** The bars hold the height of the lines they stand in for (`text-sm` 17.5pt, `text-xs` 14pt), so the swap to real rows never shifts the screen. */
const TITLE_BAR_CLASS = 'h-5 w-40 max-w-full rounded bg-muted-soft';
/**
 * The distance between a title and the subtitle it becomes under a `RowFrame`
 * row: that subtitle carries its own `mt-0.5` (1.75 dp), so a `gap-1` column
 * stacks the bars 1.75 dp further apart than the loaded row. Only a caller that
 * passes `rowFrame` — one whose loaded row is a `RowFrame` and was measured —
 * gets it; every other placeholder keeps the one-step gap main draws.
 */
const ROW_FRAME_LINE_GAP_CLASS = 'gap-0.5';
/** The one-step gap main draws between a placeholder's two lines. */
const LINE_STEP_GAP_CLASS = 'gap-1';
const SUBTITLE_BAR_CLASS = 'h-4 w-56 max-w-full rounded bg-muted-soft';
const SECOND_SUBTITLE_BAR_CLASS = 'h-4 w-32 max-w-full rounded bg-muted-soft';
const EYEBROW_BAR_CLASS = 'h-2 w-24 max-w-full rounded bg-muted-soft';
const META_BAR_CLASS = 'h-3 w-20 shrink-0 rounded bg-muted-soft';
/** Key-value rows lift the placeholder off a card in dark mode the same way the row labels do. */
const VALUE_BAR_TONE_CLASS = 'bg-muted-soft dark:bg-muted-foreground';
const VALUE_BAR_CLASS = 'h-4 w-14 shrink-0 rounded';
const SHARE_BAR_CLASS = 'h-3 w-12 shrink-0 rounded';
/** The compact box a row's trailing icon control occupies, so the loaded row is no taller than its placeholder. */
const TRAILING_CONTROL_CLASS = 'shrink-0 rounded-lg bg-muted-soft';
/**
 * The switch's own pill, painted inside {@link SWITCH_HOST_CLASS}. The host
 * reserves the loaded control's 44pt node and cancels the same overhang, so the
 * placeholder hands the row the 27pt content band the loaded switch does
 * instead of setting a 52pt row from the pill's 31pt height.
 */
const TRAILING_SWITCH_CLASS = 'h-[31px] w-[51px] shrink-0 rounded-full bg-muted-soft';

type SwitchPlaceholderProps = {
  /** Layout only: never another background, radius or size. */
  className?: string;
};

/**
 * Reserves the loaded switch's layout band with the control's own pill shape.
 *
 * The host is the frame the switch contributes to the row's layout, so a row
 * that waits for a preference value keeps the height it takes once the value
 * lands; the pill inside paints the control's own 51x31pt shape in that frame.
 */
export function SwitchPlaceholder({ className }: Readonly<SwitchPlaceholderProps>) {
  return (
    <View className={cn(SWITCH_HOST_CLASS, className)}>
      <Skeleton className={TRAILING_SWITCH_CLASS} />
    </View>
  );
}

type RowSkeletonProps = {
  /** Reserve the 30pt leading tile of a row that leads with an icon. */
  tile?: boolean;
  /** Reserve the subtitle line under the title. */
  subtitle?: boolean;
  /**
   * The number of text bars to reserve: `1` a title-only row, `2` title and
   * subtitle, `3` title and two subtitle lines. Defaults to `subtitle ? 2 : 1`.
   */
  lines?: 1 | 2 | 3;
  /** Reserve the 48pt box of a trailing icon control (edit, delete, reorder). */
  trailingControl?: boolean;
  /** Reserve the switch a preference row ends in. */
  trailing?: 'switch';
  /**
   * Reserve the value and trailing share columns of a key-value row, so a
   * loading breakdown row matches its loaded amount and percentage columns
   * instead of ending at the label.
   */
  trailingValue?: boolean;
  /**
   * The frame the loaded row takes in a narrow window (under 240dp) or at a
   * large font scale: the leading cell above the text block, which gets the
   * row's full width.
   */
  stack?: boolean;
  /**
   * `row` is a grouped card's row: tile, title and optional subtitle.
   * `session` is the flat list's session row: hue strip, eyebrow, title, meta.
   */
  variant?: 'row' | 'session';
  /** The last flat-list row draws no divider under it. */
  last?: boolean;
  /**
   * The placeholder stands in for a `RowFrame` row, whose subtitle carries its
   * own `mt-0.5` (1.75 dp) instead of the one-step `gap-1` this primitive draws
   * by default. Ask for it only where that row's spacing was measured: the
   * placeholder then reserves the height the loaded `RowFrame` row takes. Every
   * other caller keeps main's geometry.
   */
  rowFrame?: boolean;
  className?: string;
};

/**
 * The loading shape of a row primitive.
 *
 * A skeleton that mirrors the row's own geometry is the only loading state that
 * can hand over to the real rows without moving them; a hand-sized box at the
 * call site drifts from the primitive the moment the primitive changes. The row
 * variant renders `ROW_FRAME_CLASS` and `ROW_TILE_CLASS` from `row-frame`, so
 * the skeleton and the row share one geometry instead of two copies.
 *
 * The bars sit on `bg-muted-soft` because the theme's `bg-muted` equals
 * `bg-secondary`, which is the grouped card's own fill.
 */
export function RowSkeleton({
  tile = false,
  subtitle = false,
  lines,
  trailingControl = false,
  trailing,
  trailingValue = false,
  stack = false,
  variant = 'row',
  last = false,
  rowFrame = false,
  className,
}: Readonly<RowSkeletonProps>) {
  const lineCount = lines ?? (subtitle ? 2 : 1);
  const lineGapClass = rowFrame ? ROW_FRAME_LINE_GAP_CLASS : LINE_STEP_GAP_CLASS;
  const titleBarClass = trailingValue ? cn(TITLE_BAR_CLASS, VALUE_BAR_TONE_CLASS) : TITLE_BAR_CLASS;

  if (variant === 'session') {
    return (
      <View
        className={cn(
          'flex-row items-center gap-3 px-4 py-3',
          !last && 'border-b-[0.5px] border-hair-soft',
          className
        )}
      >
        <View className={STRIP_CLASS} />
        <View className="min-w-0 flex-1 gap-1">
          <Skeleton className={EYEBROW_BAR_CLASS} />
          <Skeleton className={TITLE_BAR_CLASS} />
          {lineCount > 1 ? <Skeleton className={SUBTITLE_BAR_CLASS} /> : null}
        </View>
        <Skeleton className={META_BAR_CLASS} />
      </View>
    );
  }

  if (stack) {
    return (
      <View className={cn(ROW_FRAME_STACK_CLASS, className)}>
        <View className="w-full flex-row items-center justify-between gap-3">
          {tile ? (
            <Skeleton className={cn(ROW_TILE_CLASS, 'bg-muted-soft')} />
          ) : (
            <View className="flex-1" />
          )}
          {trailing === 'switch' ? <SwitchPlaceholder /> : null}
          {trailingControl ? (
            <Skeleton className={cn(COMPACT_CONTROL_BOX_CLASS, TRAILING_CONTROL_CLASS)} />
          ) : null}
        </View>
        <View className={cn('min-w-0 w-full', lineGapClass)}>
          <Skeleton className={TITLE_BAR_CLASS} />
          {lineCount > 1 ? <Skeleton className={SUBTITLE_BAR_CLASS} /> : null}
          {lineCount > 2 ? <Skeleton className={SECOND_SUBTITLE_BAR_CLASS} /> : null}
        </View>
      </View>
    );
  }

  return (
    <View className={cn(ROW_FRAME_CLASS, className)}>
      {tile ? <Skeleton className={cn(ROW_TILE_CLASS, 'bg-muted-soft')} /> : null}
      <View className={cn('min-w-0 flex-1', lineGapClass)}>
        <Skeleton className={titleBarClass} />
        {lineCount > 1 ? <Skeleton className={SUBTITLE_BAR_CLASS} /> : null}
        {lineCount > 2 ? <Skeleton className={SECOND_SUBTITLE_BAR_CLASS} /> : null}
      </View>
      {trailing === 'switch' ? <SwitchPlaceholder /> : null}
      {trailingValue ? (
        <View className="flex-row items-center gap-3">
          <Skeleton className={cn(VALUE_BAR_CLASS, VALUE_BAR_TONE_CLASS)} />
          <Skeleton className={cn(SHARE_BAR_CLASS, VALUE_BAR_TONE_CLASS)} />
        </View>
      ) : null}
      {trailingControl ? (
        <Skeleton className={cn(COMPACT_CONTROL_BOX_CLASS, TRAILING_CONTROL_CLASS)} />
      ) : null}
    </View>
  );
}
