/* eslint-disable max-lines -- the 'widget' layout function is stringified whole, so its helpers cannot be extracted to module scope; the surface stays in one function */
import { Button, Circle, HStack, Image, Spacer, Text, VStack, ZStack } from '@expo/ui/swift-ui';
import {
  accessibilityElement,
  accessibilityLabel,
  activityBackgroundTint,
  background,
  buttonStyle,
  cornerRadius,
  dynamicTypeSize,
  environment,
  fixedSize,
  font,
  foregroundStyle,
  frame,
  layoutPriority,
  lineLimit,
  monospacedDigit,
  padding,
  resizable,
  shapes,
} from '@expo/ui/swift-ui/modifiers';
import {
  createLiveActivity,
  type LiveActivityComponent,
  type LiveActivityFactory,
} from 'expo-widgets';

import { ACTIVE_AGENTS_LIVE_ACTIVITY_NAME } from '@kilocode/app-shared/glanceable-agents-snapshot';

import { LAUNCHER_SESSION_URL_PREFIX } from '@/lib/launcher-surfaces';

import { type WidgetButtonProps } from './active-agents-widget';
import { withGlanceableCopy } from './layout-copy';
import { type GlanceableLiveActivityProps } from './view-props';
import { withWidgetLogo } from './widget-logo';

// The layout function below is marked with the `'widget'` directive, so Babel
// stringifies it and the widget extension re-evaluates the source. Everything
// it references must be a widget global (`Text`, `VStack`, `Button`, the
// modifiers) or a built-in. Do not call `@/` helpers or i18n from here.
//
// `withGlanceableCopy` swaps `__KILO_GLANCEABLE_COPY__` for the translated copy
// after stringification, and `withWidgetLogo` swaps `__KILO_WIDGET_LOGO_URI__`
// for the app-group path of the Kilo mark. The copy is baked in rather than
// passed through the content state because the notifications Worker pushes the
// same raw shape and knows no locale (nor any device path).

// The pushed content state plus the facts only the app can add: whether the
// recorded ask is one Approve can answer, the failure line a retryable Approve
// left on the card, and whether an Approve press is in flight. The props type is
// imported type-only so Babel erases it before stringifying this function's
// source; no imported binding enters the widget process. `updatedAt` is
// optional: a card started by an older server build carries no checked time and
// draws none.
type ContentState = Partial<GlanceableLiveActivityProps>;

/**
 * The approved Live Activity design (round 7). The Lock Screen card is 364pt
 * wide: the header at 16pt (the mark, and the checked time trailing), the
 * status row centred at 74pt (count 36, dot, label 16, Approve pill 96x32), and
 * an optional muted line at 118pt — the card is 140pt tall with it and 108pt
 * without. The expanded Dynamic Island repeats it on black at count 32 and
 * label 15; the compact and minimal presentations carry the dot and the count.
 */
// Babel replaces the annotated arrow with its source string, so `layout` is a
// string at runtime while TypeScript still checks it as a component — the same
// shape `expo-widgets` casts internally.
const layout: LiveActivityComponent<ContentState> = (props, activityEnvironment) => {
  'widget';

  // The literal, not an imported constant: the widget transform stringifies
  // this function's source, so an imported binding would be an undefined
  // global in the widget process. `withGlanceableCopy` replaces the token,
  // quotes included, with the translated copy as a JSON source literal.
  // eslint-disable-next-line typescript-eslint/no-inferrable-types -- see above
  const copySource: string = '__KILO_GLANCEABLE_COPY__';
  const COPY = JSON.parse(copySource.startsWith('{') ? copySource : '{}') as Record<string, string>;
  const locale = COPY.locale ?? 'en';
  const approveTarget = COPY.approveTarget ?? 'approve';
  // The aggregate Approve must name the exact request this card displays.
  // Server-pushed content states carry no binding, so their Approve stays
  // hidden; the ids are encoded so a colon in either value cannot shift the
  // segments apart on the press side.
  const hasApproveBinding =
    // eslint-disable-next-line anti-slop/no-runtime-typeof -- the live activity reads raw pushed content-state JSON, not the typed props vitest renders
    typeof props.approveSessionId === 'string' &&
    props.approveSessionId.length > 0 &&
    // eslint-disable-next-line anti-slop/no-runtime-typeof -- the live activity reads raw pushed content-state JSON, not the typed props vitest renders
    typeof props.approvePermissionId === 'string' &&
    props.approvePermissionId.length > 0;
  const approveRequestTarget = hasApproveBinding
    ? `${approveTarget}:${encodeURIComponent(props.approveSessionId as string)}:${encodeURIComponent(props.approvePermissionId as string)}`
    : null;
  const WidgetButton = Button as (props: WidgetButtonProps) => React.JSX.Element;
  // Mirrors @kilocode/app-shared parseTimestamp: the stringified 'widget'
  // layout cannot call imported helpers, so Hermes parsing semantics stay
  // local. Backend timestamps may be PostgreSQL or date-only values.
  // eslint-disable-next-line unicorn/consistent-function-scoping -- the stringified 'widget' layout cannot hoist helpers to module scope
  const parseTimestamp = (value: unknown): Date => {
    // eslint-disable-next-line anti-slop/no-runtime-typeof -- the live activity reads raw pushed content-state JSON, not the typed props vitest renders
    if (typeof value !== 'string' || value.length === 0) {
      return new Date(Number.NaN);
    }
    if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
      const year = Number(value.slice(0, 4));
      const month = Number(value.slice(5, 7));
      const day = Number(value.slice(8, 10));
      const date = new Date(0);
      date.setFullYear(year, month - 1, day);
      date.setHours(0, 0, 0, 0);
      if (date.getMonth() !== month - 1 || date.getDate() !== day) {
        return new Date(Number.NaN);
      }
      return date;
    }
    const iso = value.replace(' ', 'T').replace(/([+-]\d{2})$/, '$1:00');
    return new Date(iso);
  };

  // The counts are stringified here, not formatted: a pushed content state
  // carries raw numbers and this process has no formatter. `COPY.digits` is the
  // language's own ten (empty when `String` already writes them) and
  // `COPY.group` its thousands separator.
  const digits = COPY.digits ?? '';
  const groupSeparator = COPY.group ?? ',';
  const count = (value: number) => {
    const plain = String(value);
    let grouped = '';
    for (let index = 0; index < plain.length; index += 1) {
      if (index > 0 && (plain.length - index) % 3 === 0) {
        grouped += groupSeparator;
      }
      grouped += plain[index] ?? '';
    }
    return digits.length === 10
      ? // eslint-disable-next-line unicorn/prefer-spread -- `replaceAll` and a spread both failed in the widget process; this form is the one verified on device
        grouped
          .split('')
          .map(character => (/[0-9]/.test(character) ? digits[Number(character)] : character))
          .join('')
      : grouped;
  };

  const status = props.status ?? 'empty';
  const statusLine = status === 'happy' ? null : (COPY[status] ?? null);
  const dark = activityEnvironment.colorScheme === 'dark';
  // The idle dot is the only mark a connected but quiet agent draws, so it
  // takes the palette's muted ink: that ink clears 3:1 on the card and the page.
  const palette = dark
    ? {
        bg: '#17171A',
        fg: '#F2F0EB',
        muted: '#8A8680',
        warn: '#F2B05F',
        good: '#5FCB8E',
        info: '#60A5FA',
        idle: '#8A8680',
        primary: '#FFDD00',
        primaryFg: '#1A1A10',
        secondary: '#26262B',
      }
    : {
        bg: '#FBFAF5',
        fg: '#14130F',
        muted: '#6F6A61',
        warn: '#956011',
        good: '#24784A',
        info: '#2260EB',
        idle: '#6F6A61',
        primary: '#4F5A10',
        primaryFg: '#FFFFFF',
        secondary: '#F0EEE6',
      };

  // Rank order: what the user must act on, then what is making progress, then
  // what will wake, then what is only connected. One number leads every
  // presentation, so this ranking decides what a glance says. The canonical
  // order arrives in `COPY.statusRank`; the fallback keeps an untransformed
  // layout's labels and order unchanged.
  type StatusKind = 'needsInput' | 'running' | 'scheduled' | 'idle';
  const defaultRank: StatusKind[] = ['needsInput', 'running', 'scheduled', 'idle'];
  const labels = {
    needsInput: COPY.needsInput ?? 'Needs input',
    running: COPY.running ?? 'Working',
    scheduled: COPY.scheduled ?? 'Scheduled',
    idle: COPY.idle ?? 'Idle',
  } satisfies Record<StatusKind, string>;
  const bakedRank = (COPY.statusRank ?? '')
    .split(',')
    .filter((kind): kind is StatusKind => defaultRank.some(rankKind => rankKind === kind));
  const rank: StatusKind[] = [];
  for (const kind of [...bakedRank, ...defaultRank]) {
    if (!rank.includes(kind)) {
      rank.push(kind);
    }
  }
  const countLines: { kind: StatusKind; label: string; count: number }[] = rank.map(kind => ({
    kind,
    label: labels[kind],
    count: props[kind] ?? 0,
  }));
  const primary = countLines.find(line => line.count > 0) ?? null;
  const others = countLines
    .filter(line => line.count > 0 && line !== primary)
    .map(line => `${count(line.count)} ${line.label}`)
    .join(' · ');
  // The card's text runs take the Dynamic Type text style whose default size
  // is the design size, so they draw the design at the default text size and
  // grow with the user's setting. The counts keep their fixed size. The Lock
  // Screen card caps the growth at `xLarge`, where the status row still fits
  // beside Approve; the island and the small banner keep the default size,
  // because their system frames have no room to grow.
  const TEXT_STYLES = {
    11: 'caption2',
    13: 'footnote',
    15: 'subheadline',
    16: 'callout',
  } as const;
  type TextSize = keyof typeof TEXT_STYLES;
  const scaledFont = (size: TextSize, weight?: 'regular' | 'semibold') =>
    font({ textStyle: TEXT_STYLES[size], weight });
  const defaultTextSize = dynamicTypeSize('large');
  type Scheme = {
    fg: string;
    muted: string;
    warn: string;
    primary: string;
    primaryFg: string;
    secondary: string;
    dots: Record<(typeof countLines)[number]['kind'], string>;
    countSize: number;
    labelSize: TextSize;
  };
  const card: Scheme = {
    ...palette,
    dots: {
      needsInput: palette.warn,
      running: palette.good,
      scheduled: palette.info,
      idle: palette.idle,
    },
    countSize: 36,
    labelSize: 16,
  };
  // The Dynamic Island is always black: the dark palette with white text.
  const island: Scheme = {
    fg: '#FFFFFF',
    muted: '#8A8680',
    warn: '#F2B05F',
    primary: '#FFDD00',
    primaryFg: '#1A1A10',
    secondary: '#26262B',
    dots: {
      needsInput: '#F2B05F',
      running: '#5FCB8E',
      scheduled: '#60A5FA',
      idle: '#8A8680',
    },
    countSize: 32,
    labelSize: 15,
  };
  // Approval is offered only while an ask actually waits, the app recorded one
  // Approve can answer, and the card carries the exact request binding it
  // displays. `needsInput` counts questions and retried asks too, so the wait
  // count alone must not offer a control that cannot act; the pushed
  // `needsApproval` — the `permission` rows — narrows it. Server-pushed APNs
  // states carry no session or permission ids, so they render no unbound
  // Approve control at all. A lapsed frame blanks both counts in the same
  // transition, so an expired card offers nothing either way.
  const canApprove =
    (props.needsInput ?? 0) > 0 &&
    (props.needsApproval ?? 0) > 0 &&
    props.canApprove !== false &&
    approveRequestTarget !== null;
  // The press in flight replaces Approve with a muted Approving… pill; a
  // failure brings Approve back with its line under the counts.
  const approving = props.approving === true && (props.needsInput ?? 0) > 0;
  // A retry in flight hides the failure line it answers.
  const notice = approving ? null : (props.notice ?? null);
  const scheduledAt =
    primary?.kind === 'scheduled' && others.length === 0 && props.scheduledAt != null
      ? parseTimestamp(props.scheduledAt)
      : null;
  const updatedAt = props.updatedAt == null ? null : parseTimestamp(props.updatedAt);
  const checkedAt = updatedAt !== null && Number.isFinite(updatedAt.getTime()) ? updatedAt : null;
  const lastKnown =
    status === 'stale' || status === 'expired' || activityEnvironment.isStale === true;

  // Spoken label: status word, numeric counts, then Open agents. The whole
  // surface deep-links to the agents list, so "Open agents" stays in the
  // spoken label even though no line draws it.
  const accessibility = [
    ...(statusLine === null ? [] : [statusLine]),
    ...countLines.map(line => `${line.count} ${line.label}`),
    COPY.openAgents ?? 'Open agents',
  ].join(', ');

  // eslint-disable-next-line max-params -- a text run is its copy, size, colour and weight, named as the design names them
  const text = (
    value: string,
    size: TextSize,
    color: string,
    weight: 'regular' | 'semibold' = 'regular'
  ) => (
    <Text modifiers={[scaledFont(size, weight), lineLimit(1), foregroundStyle(color)]}>
      {value}
    </Text>
  );
  const dot = (diameter: number, color: string) => (
    <Circle modifiers={[frame({ width: diameter, height: diameter }), foregroundStyle(color)]} />
  );
  // The literal is replaced with the app-group path of the Kilo mark after
  // Babel stringifies this function (`withWidgetLogo`).
  // eslint-disable-next-line typescript-eslint/no-inferrable-types -- replaced source literal
  const markUri: string = '__KILO_WIDGET_LOGO_URI__';
  // The real mark on every presentation. The slot keeps its size while the
  // image is missing (the copy has not landed yet), so nothing beside it moves.
  const mark = (size: number) => (
    <ZStack modifiers={[frame({ width: size, height: size })]}>
      <Image
        uiImage={markUri}
        modifiers={[resizable(), frame({ width: size, height: size }), cornerRadius(size * 0.22)]}
      />
    </ZStack>
  );
  // The clock time alone today; another day adds its weekday.
  const clock = (date: Date, color: string) => {
    if (date.toDateString() === new Date().toDateString()) {
      return (
        <Text
          date={date}
          dateStyle="time"
          modifiers={[scaledFont(11), lineLimit(1), monospacedDigit(), foregroundStyle(color)]}
        />
      );
    }
    try {
      // eslint-disable-next-line no-restricted-globals -- the widget process cannot import @/lib/intl-cache; failure falls back to SwiftUI's date text
      const formatted = new Intl.DateTimeFormat(locale.split('_').join('-'), {
        weekday: 'short',
        hour: 'numeric',
        minute: '2-digit',
      }).format(date);
      return text(formatted, 11, color);
    } catch {
      return (
        <Text
          date={date}
          dateStyle="time"
          modifiers={[scaledFont(11), lineLimit(1), monospacedDigit(), foregroundStyle(color)]}
        />
      );
    }
  };

  // Header: the mark and the checked time at the trailing edge.
  const header = (scheme: Scheme) => (
    <HStack alignment="center" spacing={6} modifiers={[frame({ height: 18 })]}>
      {mark(18)}
      <Spacer minLength={8} />
      {checkedAt === null ? null : (
        <HStack spacing={3}>
          {text(
            lastKnown ? `${COPY.lastKnown ?? 'Last known'} ·` : (COPY.checked ?? 'Checked'),
            11,
            scheme.muted
          )}
          {clock(checkedAt, scheme.muted)}
        </HStack>
      )}
    </HStack>
  );

  // The Approve pill, or the muted Approving… pill while the press is in
  // flight. The target starts from the baked `approveTarget` copy, which
  // `layout-copy.ts` sources from `GLANCEABLE_APPROVE_TARGET` in
  // `approve-target.ts`, and appends the encoded request binding above.
  const pill = (label: string, width: number, tone: { fill: string; color: string }) => (
    <Text
      modifiers={[
        scaledFont(13, 'semibold'),
        lineLimit(1),
        foregroundStyle(tone.color),
        fixedSize({ horizontal: true, vertical: false }),
        padding({ horizontal: 14 }),
        frame({ minWidth: width }),
        frame({ height: 32 }),
        background(tone.fill, shapes.capsule()),
      ]}
    >
      {label}
    </Text>
  );
  const approveControl = (scheme: Scheme) => {
    if (approving) {
      return pill(COPY.approving ?? 'Approving…', 104, {
        fill: scheme.secondary,
        color: scheme.muted,
      });
    }
    if (!canApprove) {
      return null;
    }
    return (
      <WidgetButton
        openAppWhenRun
        target={approveRequestTarget}
        modifiers={[buttonStyle('plain'), accessibilityLabel(COPY.approve ?? 'Approve')]}
      >
        {pill(COPY.approve ?? 'Approve', 96, {
          fill: scheme.primary,
          color: scheme.primaryFg,
        })}
      </WidgetButton>
    );
  };

  // The status row: count, dot, label; or the status line when nothing counts.
  // The spoken label sits on this block alone, so the Approve control after it
  // stays its own focusable element.
  const statusBlock = (scheme: Scheme) => (
    <HStack
      alignment="center"
      spacing={6}
      modifiers={[accessibilityElement('combine'), accessibilityLabel(accessibility)]}
    >
      {primary === null ? (
        text(
          statusLine ?? COPY.openAgents ?? 'Open agents',
          scheme.labelSize,
          scheme.fg,
          'semibold'
        )
      ) : (
        <Text
          modifiers={[
            font({ size: scheme.countSize, weight: 'bold' }),
            monospacedDigit(),
            lineLimit(1),
            fixedSize({ horizontal: true, vertical: false }),
            foregroundStyle(scheme.fg),
          ]}
        >
          {count(primary.count)}
        </Text>
      )}
      {primary === null ? null : dot(scheme.countSize > 32 ? 9 : 8, scheme.dots[primary.kind])}
      {primary === null ? null : text(primary.label, scheme.labelSize, scheme.fg, 'semibold')}
    </HStack>
  );

  // The line under the counts: a failed Approve's retry line, else the other
  // counts, else the next run of a scheduled-only card. Nothing shortens the card.
  const bottomLine = (scheme: Scheme) => {
    if (notice !== null) {
      return text(notice, 13, scheme.warn, 'semibold');
    }
    if (others.length > 0) {
      return text(others, 13, scheme.muted);
    }
    if (scheduledAt !== null && Number.isFinite(scheduledAt.getTime())) {
      return (
        <HStack spacing={3}>
          {text(COPY.nextRun ?? 'Next run', 13, scheme.muted)}
          <Text
            date={scheduledAt}
            dateStyle="time"
            modifiers={[
              scaledFont(13),
              lineLimit(1),
              monospacedDigit(),
              foregroundStyle(scheme.muted),
            ]}
          />
        </HStack>
      );
    }
    return null;
  };
  const cardLine = bottomLine(card);
  const islandLine = bottomLine(island);

  return {
    // Lock Screen: header @16, status row centred @74, line @118 (13pt).
    banner: (
      <VStack
        alignment="leading"
        spacing={0}
        modifiers={[
          padding({
            top: 16,
            leading: 16,
            trailing: 16,
            bottom: cardLine === null ? 12.4 : 18.9,
          }),
          activityBackgroundTint(palette.bg),
          // The widget process takes its locale from the device language, so
          // without this the times would be formatted in a different language
          // than the baked labels.
          environment({ key: 'locale', value: locale }),
          dynamicTypeSize({ max: 'xLarge' }),
        ]}
      >
        {header(card)}
        <HStack alignment="center" spacing={0} modifiers={[padding({ top: 18.7 })]}>
          {statusBlock(card)}
          <Spacer minLength={10} />
          {approveControl(card)}
        </HStack>
        {cardLine === null ? null : (
          <VStack alignment="leading" spacing={0} modifiers={[padding({ top: 9.9 })]}>
            {cardLine}
          </VStack>
        )}
      </VStack>
    ),
    // The Apple Watch and CarPlay small family draws this section, not the
    // phone `banner`. The CarPlay Dashboard slot is narrow and short and adds
    // no margins, so the card is two compact rows: the mark and the status
    // label, then the count (with a failed press's line) and a compact Approve.
    // The other counts do not fit beside Approve, so they stay on the Lock
    // Screen. The label keeps layout priority, so it never truncates. CarPlay
    // shows Approve but disables it; Apple Watch lets it act.
    bannerSmall: (
      <VStack
        alignment="leading"
        spacing={4}
        modifiers={[
          padding({ horizontal: 12, vertical: 10 }),
          frame({ maxWidth: 10_000, maxHeight: 10_000, alignment: 'leading' }),
          environment({ key: 'locale', value: locale }),
          defaultTextSize,
        ]}
      >
        <HStack
          alignment="center"
          spacing={6}
          modifiers={[accessibilityElement('combine'), accessibilityLabel(accessibility)]}
        >
          {mark(16)}
          <Text
            modifiers={[
              font({ size: 13, weight: 'semibold' }),
              lineLimit(1),
              layoutPriority(1),
              foregroundStyle(island.fg),
            ]}
          >
            {primary === null ? (statusLine ?? COPY.openAgents ?? 'Open agents') : primary.label}
          </Text>
          <Spacer minLength={4} />
        </HStack>
        {primary === null ? null : (
          <HStack alignment="center" spacing={8}>
            <Text
              modifiers={[
                font({ size: 26, weight: 'bold' }),
                monospacedDigit(),
                lineLimit(1),
                fixedSize({ horizontal: true, vertical: false }),
                foregroundStyle(island.fg),
              ]}
            >
              {count(primary.count)}
            </Text>
            {dot(8, island.dots[primary.kind])}
            {notice === null ? null : text(notice, 11, island.warn, 'semibold')}
            <Spacer minLength={6} />
            {approving ? (
              <Text
                modifiers={[
                  font({ size: 12, weight: 'semibold' }),
                  lineLimit(1),
                  fixedSize({ horizontal: true, vertical: false }),
                  foregroundStyle(island.muted),
                  padding({ horizontal: 10 }),
                  frame({ height: 26 }),
                  background(island.secondary, shapes.capsule()),
                ]}
              >
                {COPY.approving ?? 'Approving…'}
              </Text>
            ) : null}
            {!approving && canApprove ? (
              <WidgetButton
                openAppWhenRun
                target={approveRequestTarget}
                modifiers={[buttonStyle('plain'), accessibilityLabel(COPY.approve ?? 'Approve')]}
              >
                <Text
                  modifiers={[
                    font({ size: 12, weight: 'semibold' }),
                    lineLimit(1),
                    fixedSize({ horizontal: true, vertical: false }),
                    foregroundStyle(island.primaryFg),
                    padding({ horizontal: 12 }),
                    frame({ height: 26 }),
                    background(island.primary, shapes.capsule()),
                  ]}
                >
                  {COPY.approve ?? 'Approve'}
                </Text>
              </WidgetButton>
            ) : null}
          </HStack>
        )}
      </VStack>
    ),
    // Compact: the mark leading, the dot and count trailing.
    compactLeading: mark(18),
    compactTrailing:
      primary === null ? null : (
        <HStack
          alignment="center"
          spacing={6}
          modifiers={[accessibilityElement('combine'), accessibilityLabel(accessibility)]}
        >
          {dot(8, island.dots[primary.kind])}
          <Text
            modifiers={[
              font({ size: 15, weight: 'bold' }),
              monospacedDigit(),
              lineLimit(1),
              foregroundStyle(island.fg),
            ]}
          >
            {count(primary.count)}
          </Text>
        </HStack>
      ),
    // Minimal: the dot and the count, capped at 99+.
    minimal:
      primary === null ? null : (
        <HStack
          alignment="center"
          spacing={7}
          modifiers={[accessibilityElement('combine'), accessibilityLabel(accessibility)]}
        >
          {dot(7, island.dots[primary.kind])}
          <Text
            modifiers={[
              font({ size: 14, weight: 'bold' }),
              monospacedDigit(),
              lineLimit(1),
              foregroundStyle(island.fg),
            ]}
          >
            {primary.count > 99 ? `${count(99)}+` : count(primary.count)}
          </Text>
        </HStack>
      ),
    // Expanded: the Lock Screen card on black at count 32 and label 15. The
    // island's rounded corner cuts into the leading edge, so the content keeps
    // an inset on both sides.
    expandedBottom: (
      <VStack
        alignment="leading"
        spacing={0}
        modifiers={[
          padding({
            leading: 14,
            trailing: 14,
            bottom: islandLine === null ? 4 : 10,
          }),
          environment({ key: 'locale', value: locale }),
          defaultTextSize,
        ]}
      >
        {header(island)}
        <HStack alignment="center" spacing={0} modifiers={[padding({ top: 15.5 })]}>
          {statusBlock(island)}
          <Spacer minLength={10} />
          {approveControl(island)}
        </HStack>
        {islandLine === null ? null : (
          <VStack alignment="leading" spacing={0} modifiers={[padding({ top: 13.9 })]}>
            {islandLine}
          </VStack>
        )}
      </VStack>
    ),
  };
};

/**
 * The Live Activity's registered name: the native activity type, the key the
 * layout is stored under, and the name a widget-style press reports as its
 * source. Exported so the interaction listener recognises this surface.
 */
export const LIVE_ACTIVITY_NAME = ACTIVE_AGENTS_LIVE_ACTIVITY_NAME;

/**
 * The whole surface deep-links here, and registration persists it. A
 * push-to-start creates the activity with no JavaScript running, so a URL
 * supplied only at `start` would leave a remotely started card untappable.
 */
export const OPEN_AGENTS_URL = LAUNCHER_SESSION_URL_PREFIX;

export const activeAgentsLiveActivityLayout = layout;
const registerLayout = () =>
  createLiveActivity<ContentState>(
    LIVE_ACTIVITY_NAME,
    withGlanceableCopy(withWidgetLogo(layout)),
    OPEN_AGENTS_URL
  );

let activityFactory: LiveActivityFactory<ContentState> | null = null;

export function getActiveAgentsLiveActivity(): LiveActivityFactory<ContentState> {
  activityFactory ??= registerLayout();
  return activityFactory;
}

/** Re-bake the stored layout in the active language. */
export function refreshActiveAgentsLiveActivityCopy(): void {
  activityFactory = registerLayout();
}
