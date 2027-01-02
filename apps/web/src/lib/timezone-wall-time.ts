export type ZonedWallTime = {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
};

export function zonedWallTime(date: Date, timezone: string): ZonedWallTime {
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

export function wallTimeAsUtcMs(wall: ZonedWallTime): number {
  return Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second);
}

export function timezoneOffsetMs(date: Date, timezone: string): number {
  const wall = zonedWallTime(date, timezone);
  return wallTimeAsUtcMs(wall) - Math.floor(date.getTime() / 1000) * 1000;
}

export type OffsetTransition = {
  at: number;
  before: number;
  after: number;
};

export function offsetTransitionsBetween(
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
