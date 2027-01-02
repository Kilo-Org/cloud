/**
 * The Android widget render, split out of `android-sink.ts` so the sink keeps
 * the card's lifecycle and this module keeps the widget's props and redraw.
 *
 * Android owns the widget expiry, so a delayed render must re-read the current
 * snapshot and its deadline instead of drawing cached props.
 */

import { type GlanceableAgentsSnapshot } from '@kilocode/app-shared/glanceable-agents-snapshot';
import { type HomeWidgetData } from '@kilocode/app-shared/home-widget';
import { type TOptions } from 'i18next';
import { requestWidgetUpdate, type WidgetInfo } from 'react-native-android-widget';

import { i18n } from '@/i18n';
import { formatGlanceableCount } from '@/lib/glanceable/count-format';
import {
  getHomeWidgetDataForSnapshot,
  getHomeWidgetDataVersion,
  getLastHomeWidgetData,
} from '@/lib/glanceable/home-widget-data';
import { getSurfaceExtras, type GlanceableActionFeedback } from '@/lib/glanceable/surface-extras';
import { glanceableTranslate } from '@/lib/glanceable/translate';

import { renderActiveAgentsWidget, WIDGET_NAME } from './active-agents-widget';
import { formatGlanceableClock, isWidgetRtl } from './count-format';
import {
  getLastWrittenWidgetSnapshot,
  getStoredWidgetSnapshot,
  getWidgetSnapshotWriteEpoch,
  isKeyguardWidget,
} from './live-update';
import { widgetRedrawBoundaries } from './widget-boundaries';
import {
  type AndroidWidgetProps,
  buildCurrentWidgetProps,
  redactWidgetPropsForKeyguard,
} from './widget-props';

/** Translated copy for the widget and the card's terminal line. */
export function translate(key: string, options?: TOptions): string {
  return glanceableTranslate(key, options);
}

/** The authoritative widget snapshot held by native storage. */
export function lastWidgetSnapshot(): GlanceableAgentsSnapshot | null {
  return getStoredWidgetSnapshot();
}

/** Upper bound on reusing freshly built widget props, even with no earlier boundary. */
const WIDGET_PROPS_CACHE_TTL_MS = 60_000;

type CachedWidgetProps = {
  props: AndroidWidgetProps;
  rtl: boolean;
  builtAt: number;
  validUntil: number;
  writeEpoch: number;
  homeDataVersion: number;
  language: string;
  actionFeedback: GlanceableActionFeedback;
};

// Max size one: only the latest just-written snapshot's presentation is reusable.
let widgetPropsCache: CachedWidgetProps | null = null;

/** Drop cached props, for example when tests reset the sink without touching native storage. */
export function invalidateWidgetPropsCache(): void {
  widgetPropsCache = null;
}

function validUntilFor(
  snapshot: GlanceableAgentsSnapshot,
  homeData: HomeWidgetData,
  builtAt: number
): number {
  let validUntil = builtAt + WIDGET_PROPS_CACHE_TTL_MS;
  for (const boundary of widgetRedrawBoundaries(snapshot, homeData, builtAt)) {
    if (boundary < validUntil) {
      validUntil = boundary;
    }
  }
  return validUntil;
}

function buildPropsForSnapshot(snapshot: GlanceableAgentsSnapshot) {
  const homeData = getHomeWidgetDataForSnapshot(snapshot);
  return {
    homeData,
    props: buildCurrentWidgetProps(
      snapshot,
      translate,
      formatGlanceableCount,
      formatGlanceableClock,
      homeData
    ),
  };
}

function buildCachedWidgetProps(
  snapshot: GlanceableAgentsSnapshot,
  now: number
): CachedWidgetProps {
  const language = i18n.language;
  const actionFeedback = getSurfaceExtras().actionFeedback;
  const writeEpoch = getWidgetSnapshotWriteEpoch();
  const homeDataVersion = getHomeWidgetDataVersion();
  const { homeData, props } = buildPropsForSnapshot(snapshot);
  return {
    props,
    rtl: isWidgetRtl(),
    builtAt: now,
    validUntil: validUntilFor(snapshot, homeData, now),
    writeEpoch,
    homeDataVersion,
    language,
    actionFeedback,
  };
}

function freshCachedWidgetProps(now: number): CachedWidgetProps | null {
  const cached = widgetPropsCache;
  if (cached === null) {
    return null;
  }
  if (
    now < cached.builtAt ||
    now >= cached.validUntil ||
    cached.writeEpoch !== getWidgetSnapshotWriteEpoch() ||
    cached.homeDataVersion !== getHomeWidgetDataVersion() ||
    cached.language !== i18n.language ||
    cached.actionFeedback !== getSurfaceExtras().actionFeedback
  ) {
    widgetPropsCache = null;
    return null;
  }
  return cached;
}

/** The widget props for `snapshot`, with the deadline and staleness checks every redraw runs. */
export function widgetPropsFor(snapshot: GlanceableAgentsSnapshot): AndroidWidgetProps {
  if (snapshot !== getLastWrittenWidgetSnapshot()) {
    return buildPropsForSnapshot(snapshot).props;
  }
  const cached = buildCachedWidgetProps(snapshot, Date.now());
  widgetPropsCache = cached;
  return cached.props;
}

/** A delayed render must check the current snapshot and its deadline, not cached props. */
export function getCurrentWidgetProps(): AndroidWidgetProps | null {
  const snapshot = getStoredWidgetSnapshot() ?? getLastHomeWidgetData()?.snapshot ?? null;
  return snapshot === null ? null : widgetPropsFor(snapshot);
}

function renderForHost(props: AndroidWidgetProps, info: WidgetInfo, rtl: boolean) {
  const renderedProps = isKeyguardWidget(info.widgetId)
    ? redactWidgetPropsForKeyguard(props)
    : props;
  return renderActiveAgentsWidget(renderedProps, info, rtl);
}

export function renderWidgetNow(props: AndroidWidgetProps): void {
  let fallback: { props: AndroidWidgetProps; rtl: boolean; language: string } | null = null;
  void requestWidgetUpdate({
    widgetName: WIDGET_NAME,
    renderWidget: info => {
      const now = Date.now();
      const cached = freshCachedWidgetProps(now);
      if (cached !== null) {
        return renderForHost(cached.props, info, cached.rtl);
      }
      const snapshot = getStoredWidgetSnapshot() ?? getLastHomeWidgetData()?.snapshot ?? null;
      if (snapshot !== null) {
        const built = buildCachedWidgetProps(snapshot, now);
        widgetPropsCache = built;
        return renderForHost(built.props, info, built.rtl);
      }
      let resolved = fallback;
      if (resolved === null || resolved.language !== i18n.language) {
        resolved = { props, rtl: isWidgetRtl(), language: i18n.language };
        fallback = resolved;
      }
      return renderForHost(resolved.props, info, resolved.rtl);
    },
  });
}
