import {
  GLANCEABLE_STALE_MS,
  type GlanceableAgentsSnapshot,
} from '@kilocode/app-shared/glanceable-agents-snapshot';
import {
  buildHomeWidgetPresentationTimeline,
  type HomeWidgetData,
} from '@kilocode/app-shared/home-widget';
import { parseTimestamp } from '@kilocode/app-shared/utils';

function nextLocalMidnight(at: number): number {
  const date = new Date(at);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1).getTime();
}

/**
 * The instants a placed widget's rendered copy or state can change without new
 * data. The props cache and Android's local redraw alarm read this one list, so
 * offline aging cannot disagree with what a later render would draw.
 */
export function widgetRedrawBoundaries(
  snapshot: GlanceableAgentsSnapshot,
  homeData: HomeWidgetData,
  builtAt: number
): number[] {
  const boundaries: number[] = [];
  const add = (boundary: number): void => {
    if (Number.isFinite(boundary) && boundary > builtAt && !boundaries.includes(boundary)) {
      boundaries.push(boundary);
    }
  };
  if (snapshot.status === 'happy' || snapshot.status === 'stale') {
    add(parseTimestamp(snapshot.expiresAt).getTime());
    if (snapshot.status === 'happy') {
      const updatedAt = parseTimestamp(snapshot.updatedAt).getTime();
      if (Number.isFinite(updatedAt)) {
        add(updatedAt + GLANCEABLE_STALE_MS);
      }
    }
  }
  for (const entry of buildHomeWidgetPresentationTimeline(homeData, builtAt)) {
    add(entry.at);
  }
  for (const agent of homeData.details.scheduledAgents) {
    if (agent.scheduledAt !== null) {
      add(parseTimestamp(agent.scheduledAt).getTime());
    }
  }
  add(nextLocalMidnight(builtAt));
  return boundaries.sort((a, b) => a - b);
}
