import { Cron } from 'croner';

type ZonedWallTime = {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
};

const MAX_CANDIDATES = 10_000;

function zonedWallTime(date: Date, timezone: string): ZonedWallTime {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  const value = (type: Intl.DateTimeFormatPartTypes) =>
    Number(parts.find(part => part.type === type)?.value ?? 0);
  return {
    year: value('year'),
    month: value('month'),
    day: value('day'),
    hour: value('hour'),
    minute: value('minute'),
    second: value('second'),
  };
}

function wallTimeAsUtcMs(wall: ZonedWallTime): number {
  return Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second);
}

function sameWallTime(a: ZonedWallTime, b: ZonedWallTime): boolean {
  return (
    a.year === b.year &&
    a.month === b.month &&
    a.day === b.day &&
    a.hour === b.hour &&
    a.minute === b.minute &&
    a.second === b.second
  );
}

function timezoneOffsetMs(date: Date, timezone: string): number {
  const wall = zonedWallTime(date, timezone);
  return wallTimeAsUtcMs(wall) - Math.floor(date.getTime() / 1000) * 1000;
}

type OffsetTransition = {
  at: number;
  before: number;
  after: number;
};

function offsetTransitionsBetween(
  startMs: number,
  endMs: number,
  timezone: string
): OffsetTransition[] {
  const transitions: OffsetTransition[] = [];
  if (endMs <= startMs) return transitions;
  const startOffset = timezoneOffsetMs(new Date(startMs), timezone);
  const endOffset = timezoneOffsetMs(new Date(endMs), timezone);
  if (startOffset === endOffset) return transitions;
  const stepMs = 6 * 60 * 60 * 1000;
  let previousMs = startMs;
  let previousOffset = startOffset;
  for (;;) {
    const cursorMs = Math.min(previousMs + stepMs, endMs);
    const cursorOffset = timezoneOffsetMs(new Date(cursorMs), timezone);
    if (cursorOffset !== previousOffset) {
      let low = previousMs;
      let high = cursorMs;
      while (high - low > 1) {
        const middle = Math.floor((low + high) / 2);
        const middleOffset = timezoneOffsetMs(new Date(middle), timezone);
        if (middleOffset === previousOffset) low = middle;
        else high = middle;
      }
      transitions.push({ at: high, before: previousOffset, after: cursorOffset });
      previousOffset = cursorOffset;
    }
    if (cursorMs === endMs) break;
    previousMs = cursorMs;
  }
  return transitions;
}

function wallTimeToUtcMs(wall: ZonedWallTime, timezone: string): number {
  const wallMs = wallTimeAsUtcMs(wall);
  const transitions = offsetTransitionsBetween(
    wallMs - 48 * 60 * 60 * 1000,
    wallMs + 48 * 60 * 60 * 1000,
    timezone
  );
  for (const transition of transitions) {
    if (transition.after <= transition.before) continue;
    const gapStartWall = transition.at + transition.before;
    const gapEndWall = transition.at + transition.after;
    if (wallMs >= gapStartWall && wallMs < gapEndWall) {
      return transition.at + (wallMs - gapStartWall);
    }
  }
  const offsets = new Set<number>([timezoneOffsetMs(new Date(wallMs), timezone)]);
  for (const transition of transitions) {
    offsets.add(transition.before);
    offsets.add(transition.after);
  }
  let earliest: number | null = null;
  for (const offset of offsets) {
    const candidate = wallMs - offset;
    if (sameWallTime(zonedWallTime(new Date(candidate), timezone), wall)) {
      if (earliest === null || candidate < earliest) earliest = candidate;
    }
  }
  if (earliest !== null) return earliest;
  return wallMs - timezoneOffsetMs(new Date(wallMs), timezone);
}

/**
 * Computes the next cron occurrence in `timezone`.
 *
 * `CronPreview` mirrors the webhook worker's schedule computation, which uses
 * croner 10. Croner 11 resolves a fixed local time inside a spring-forward gap
 * to the gap end instead of shifting it by the gap duration, so this matches
 * wall times against a UTC pattern and resolves them with the croner 10 rules.
 */
export function nextCronOccurrence(
  expression: string,
  timezone: string,
  after: Date = new Date()
): Date | null {
  // Validate the timezone along with the expression before matching wall times.
  new Cron(expression, { timezone, paused: true });
  const wallMatcher = new Cron(expression, { timezone: 'UTC', paused: true });
  const afterMs = after.getTime();
  if (Number.isNaN(afterMs)) return null;

  let bestMs: number | null = null;
  const recentTransitions = offsetTransitionsBetween(
    afterMs - 48 * 60 * 60 * 1000,
    afterMs,
    timezone
  );
  for (const transition of recentTransitions) {
    if (transition.after <= transition.before) continue;
    const gapStartWall = transition.at + transition.before;
    const gapEndWall = transition.at + transition.after;
    let gapCursor = gapStartWall - 1;
    for (let i = 0; i < MAX_CANDIDATES; i++) {
      const match = wallMatcher.nextRun(new Date(gapCursor));
      if (!match) break;
      const matchMs = match.getTime();
      if (matchMs >= gapEndWall) break;
      const shiftedMs = transition.at + (matchMs - gapStartWall);
      if (shiftedMs > afterMs && (bestMs === null || shiftedMs < bestMs)) {
        bestMs = shiftedMs;
      }
      gapCursor = matchMs;
    }
  }

  const localAfter = zonedWallTime(after, timezone);
  let cursorMs = wallTimeAsUtcMs(localAfter);
  for (let i = 0; i < MAX_CANDIDATES; i++) {
    const match = wallMatcher.nextRun(new Date(cursorMs));
    if (!match) break;
    const wall: ZonedWallTime = {
      year: match.getUTCFullYear(),
      month: match.getUTCMonth() + 1,
      day: match.getUTCDate(),
      hour: match.getUTCHours(),
      minute: match.getUTCMinutes(),
      second: match.getUTCSeconds(),
    };
    const occurrenceMs = wallTimeToUtcMs(wall, timezone);
    if (occurrenceMs > afterMs) {
      if (bestMs === null || occurrenceMs < bestMs) bestMs = occurrenceMs;
      break;
    }
    cursorMs = match.getTime();
  }
  return bestMs === null ? null : new Date(bestMs);
}
