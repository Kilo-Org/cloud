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

function wallTimeToUtcMs(wall: ZonedWallTime, timezone: string): number {
  const wallMs = wallTimeAsUtcMs(wall);
  const observed = zonedWallTime(new Date(wallMs), timezone);
  const candidate = wallMs + (wallMs - wallTimeAsUtcMs(observed));
  const candidateWall = zonedWallTime(new Date(candidate), timezone);
  if (sameWallTime(candidateWall, wall)) {
    const before = candidate - 60 * 60 * 1000;
    return sameWallTime(zonedWallTime(new Date(before), timezone), wall) ? before : candidate;
  }
  const adjusted = candidate + (wallMs - wallTimeAsUtcMs(candidateWall));
  if (sameWallTime(zonedWallTime(new Date(adjusted), timezone), wall)) return adjusted;
  return Math.max(candidate, adjusted);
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

  const localAfter = zonedWallTime(after, timezone);
  let cursorMs = wallTimeAsUtcMs(localAfter);
  for (let i = 0; i < MAX_CANDIDATES; i++) {
    const match = wallMatcher.nextRun(new Date(cursorMs));
    if (!match) return null;
    const wall: ZonedWallTime = {
      year: match.getUTCFullYear(),
      month: match.getUTCMonth() + 1,
      day: match.getUTCDate(),
      hour: match.getUTCHours(),
      minute: match.getUTCMinutes(),
      second: match.getUTCSeconds(),
    };
    const occurrenceMs = wallTimeToUtcMs(wall, timezone);
    if (occurrenceMs > afterMs) return new Date(occurrenceMs);
    cursorMs = match.getTime();
  }
  return null;
}
