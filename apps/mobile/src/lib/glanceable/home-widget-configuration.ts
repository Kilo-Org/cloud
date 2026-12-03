import { buildGlanceableSnapshot } from '@kilocode/app-shared/glanceable-agents-snapshot';
import {
  buildHomeWidgetPresentation,
  buildHomeWidgetPresentationTimeline,
  emptyHomeWidgetDetails,
  type HomeWidgetData,
  homeWidgetDataSchema,
  homeWidgetRefreshAt,
} from '@kilocode/app-shared/home-widget';

import { type MobileWidgetGrant } from '@/lib/auth/uts-protocol';
import { WEB_BASE_URL } from '@/lib/config';
import { getHomeWidgetCopy } from './home-widget-copy';

export type WidgetScope = { userId: string; organizationId: string | null };

function canPresentWidgetData(
  data: HomeWidgetData | null,
  scopeKey: string
): data is HomeWidgetData {
  return (
    data?.snapshot.scopeKey === scopeKey &&
    data.snapshot.status !== 'signed_out' &&
    data.snapshot.status !== 'privacy'
  );
}

export function buildHomeWidgetConfiguration(input: {
  scope: WidgetScope;
  scopeKey: string;
  accountEpoch: number;
  operationEpoch: number;
  key: string;
  child: MobileWidgetGrant | undefined;
  foregroundData: HomeWidgetData | null;
  nativeData: unknown;
}): string {
  const { scope, scopeKey, accountEpoch, operationEpoch, key, child, foregroundData, nativeData } =
    input;
  const stored = homeWidgetDataSchema.safeParse(nativeData);
  const latest = canPresentWidgetData(foregroundData, scopeKey) ? foregroundData : null;
  const existing =
    stored.success &&
    canPresentWidgetData(stored.data, scopeKey) &&
    (latest === null || stored.data.snapshot.updatedAt > latest.snapshot.updatedAt)
      ? stored.data
      : latest;
  const now = Date.now();
  // A fresh install has no tray cache. The scoped native fetch supplies the first real frame.
  const data = existing ?? {
    snapshot: buildGlanceableSnapshot({
      ...scope,
      sessions: [],
      now,
      accountEpoch,
      status: 'waiting',
    }),
    details: emptyHomeWidgetDetails(),
  };
  const copy = getHomeWidgetCopy();
  // JSON text preserves null fields across the Expo bridge.
  return JSON.stringify({
    endpoint: `${WEB_BASE_URL}/api/mobile/widgets`,
    uts: { key, ...child },
    organizationId: scope.organizationId,
    scopeKey,
    accountEpoch,
    operationEpoch,
    copy,
    locale: copy.locale,
    data,
    home: buildHomeWidgetPresentation(data, now),
    refreshAt: existing === null ? now : homeWidgetRefreshAt(data, now),
    presentationTimeline: buildHomeWidgetPresentationTimeline(data, now),
  });
}
