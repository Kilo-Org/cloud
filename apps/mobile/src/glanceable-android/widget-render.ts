/**
 * The Android widget render, split out of `android-sink.ts` so the sink keeps
 * the card's lifecycle and this module keeps the widget's props and redraw.
 *
 * Android owns the widget expiry, so a delayed render must re-read the current
 * snapshot and its deadline instead of drawing cached props.
 */

import { type GlanceableAgentsSnapshot } from '@kilocode/app-shared/glanceable-agents-snapshot';
import { type TOptions } from 'i18next';
import { requestWidgetUpdate } from 'react-native-android-widget';

import { formatGlanceableCount } from '@/lib/glanceable/count-format';
import {
  getHomeWidgetDataForSnapshot,
  getLastHomeWidgetData,
} from '@/lib/glanceable/home-widget-data';
import { glanceableTranslate } from '@/lib/glanceable/translate';

import { renderActiveAgentsWidget, WIDGET_NAME } from './active-agents-widget';
import { formatGlanceableAgo, formatGlanceableClock, isWidgetRtl } from './count-format';
import { getStoredWidgetSnapshot } from './live-update';
import { type AndroidWidgetProps, buildCurrentWidgetProps } from './widget-props';

/** Translated copy for the widget and the card's terminal line. */
export function translate(key: string, options?: TOptions): string {
  return glanceableTranslate(key, options);
}

/** The authoritative widget snapshot held by native storage. */
export function lastWidgetSnapshot(): GlanceableAgentsSnapshot | null {
  return getStoredWidgetSnapshot();
}

/** The widget props for `snapshot`, with the deadline and staleness checks every redraw runs. */
export function widgetPropsFor(snapshot: GlanceableAgentsSnapshot): AndroidWidgetProps {
  return buildCurrentWidgetProps(
    snapshot,
    translate,
    formatGlanceableCount,
    formatGlanceableAgo,
    formatGlanceableClock,
    getHomeWidgetDataForSnapshot(snapshot)
  );
}

/** A delayed render must check the current snapshot and its deadline, not cached props. */
export function getCurrentWidgetProps(): AndroidWidgetProps | null {
  const snapshot = getStoredWidgetSnapshot() ?? getLastHomeWidgetData()?.snapshot ?? null;
  return snapshot === null ? null : widgetPropsFor(snapshot);
}

export function renderWidgetNow(props: AndroidWidgetProps): void {
  void requestWidgetUpdate({
    widgetName: WIDGET_NAME,
    renderWidget: info =>
      renderActiveAgentsWidget(getCurrentWidgetProps() ?? props, info, isWidgetRtl()),
  });
}
