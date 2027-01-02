import { Cron } from 'croner';
import { briefingTimesRefusal, isBriefingTimezoneValid } from '@kilocode/app-shared/agent-briefing';
import {
  offsetTransitionsBetween,
  timezoneOffsetMs,
  wallTimeAsUtcMs,
  zonedWallTime,
} from '../timezone-wall-time';

export type BriefingSchedule = {
  timezone: string;
  night_start: string;
  morning_start: string;
  morning_end: string;
};
export type BriefingWindow = {
  nightStartAt: string;
  cutoffAt: string;
  morningEndAt: string;
  localDate: string;
};
export function validateBriefingSchedule(schedule: BriefingSchedule): void {
  if (!isBriefingTimezoneValid(schedule.timezone)) throw new Error('Invalid timezone');
  const refusal = briefingTimesRefusal({
    nightStart: schedule.night_start,
    morningStart: schedule.morning_start,
    morningEnd: schedule.morning_end,
  });
  if (refusal === 'format') throw new Error('Invalid schedule time');
  if (refusal !== null)
    throw new Error('Night and morning windows must be nonempty and not overlap');
}
function gapShiftedOccurrence(
  hour: number,
  minute: number,
  gapStartWall: number,
  gapEndWall: number,
  transitionMs: number
): number | null {
  // Derive the requested date from the gap start so gaps crossing midnight
  // keep the pre-gap calendar date.
  const gapStart = new Date(gapStartWall);
  const requestedWall = Date.UTC(
    gapStart.getUTCFullYear(),
    gapStart.getUTCMonth(),
    gapStart.getUTCDate(),
    hour,
    minute,
    0
  );
  if (requestedWall < gapStartWall || requestedWall >= gapEndWall) return null;
  return transitionMs + (requestedWall - gapStartWall);
}

export function nextBriefingTime(time: string, timezone: string, after: Date): Date {
  const [hour, minute] = time.split(':').map(Number);
  const next = new Cron(`${minute} ${hour} * * *`, { timezone, paused: true }).nextRun(after);
  if (!next) throw new Error('No next briefing time');
  const local = zonedWallTime(next, timezone);
  if (local.hour !== hour || local.minute !== minute) {
    // Croner 11 resolves fixed times in a DST gap to the gap end. Keep the previous
    // behavior of shifting the requested local time forward by the gap duration.
    const gapMs =
      timezoneOffsetMs(next, timezone) - timezoneOffsetMs(new Date(next.getTime() - 1), timezone);
    if (gapMs > 0) {
      const gapEndWall = wallTimeAsUtcMs(local);
      const shiftedMs = gapShiftedOccurrence(
        hour,
        minute,
        gapEndWall - gapMs,
        gapEndWall,
        next.getTime()
      );
      if (shiftedMs !== null) return new Date(shiftedMs);
    }
    return next;
  }
  // When the cursor is after the gap end but before the shifted time, croner
  // advances to the next day and skips the occurrence for the gap day.
  const afterMs = after.getTime();
  const transitions = offsetTransitionsBetween(afterMs - 48 * 60 * 60 * 1000, afterMs, timezone);
  let shiftedMs: number | null = null;
  for (const transition of transitions) {
    if (transition.after <= transition.before) continue;
    const gapStartWall = transition.at + transition.before;
    const gapEndWall = transition.at + transition.after;
    const candidateMs = gapShiftedOccurrence(hour, minute, gapStartWall, gapEndWall, transition.at);
    if (candidateMs === null) continue;
    if (candidateMs <= afterMs || candidateMs >= next.getTime()) continue;
    if (shiftedMs === null || candidateMs < shiftedMs) shiftedMs = candidateMs;
  }
  return shiftedMs === null ? next : new Date(shiftedMs);
}
export function briefingWindow(schedule: BriefingSchedule, nightStart: Date): BriefingWindow {
  validateBriefingSchedule(schedule);
  const cutoff = nextBriefingTime(schedule.morning_start, schedule.timezone, nightStart);
  const end = nextBriefingTime(schedule.morning_end, schedule.timezone, cutoff);
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: schedule.timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(cutoff);
  const part = (type: string) => parts.find(value => value.type === type)?.value ?? '';
  return {
    nightStartAt: nightStart.toISOString(),
    cutoffAt: cutoff.toISOString(),
    morningEndAt: end.toISOString(),
    localDate: `${part('year')}-${part('month')}-${part('day')}`,
  };
}

export function scheduledBriefingWindow(schedule: BriefingSchedule, morning: Date): BriefingWindow {
  let night = nextBriefingTime(
    schedule.night_start,
    schedule.timezone,
    new Date(morning.getTime() - 36 * 3600_000)
  );
  let next = nextBriefingTime(schedule.night_start, schedule.timezone, night);
  while (next < morning) {
    night = next;
    next = nextBriefingTime(schedule.night_start, schedule.timezone, night);
  }
  return briefingWindow(schedule, night);
}

export function latestScheduledBriefingWindow(
  schedule: BriefingSchedule,
  now: Date
): BriefingWindow {
  let morning = nextBriefingTime(
    schedule.morning_start,
    schedule.timezone,
    new Date(now.getTime() - 36 * 3600_000)
  );
  let next = nextBriefingTime(schedule.morning_start, schedule.timezone, morning);
  while (next <= now) {
    morning = next;
    next = nextBriefingTime(schedule.morning_start, schedule.timezone, morning);
  }
  return scheduledBriefingWindow(schedule, morning);
}
