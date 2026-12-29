import { Cron } from 'croner';
import { briefingTimesRefusal, isBriefingTimezoneValid } from '@kilocode/app-shared/agent-briefing';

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
function localParts(date: Date, timezone: string) {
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
    Number(parts.find(part => part.type === type)?.value);
  return {
    year: value('year'),
    month: value('month'),
    day: value('day'),
    hour: value('hour'),
    minute: value('minute'),
    second: value('second'),
  };
}

function timezoneOffsetMs(date: Date, timezone: string): number {
  const parts = localParts(date, timezone);
  const localAsUtc = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second
  );
  return localAsUtc - Math.floor(date.getTime() / 1000) * 1000;
}

function adjustedGapTime(
  run: Date,
  timezone: string,
  hour: number,
  minute: number,
  gapEndLocal: ReturnType<typeof localParts>
): Date {
  // The requested local time falls in a DST gap. Interpret it with the offset in
  // effect before the gap, keeping the pre-gap calendar date when the gap crosses
  // midnight (e.g. 23:00 -> 00:00).
  const offsetBeforeGap = timezoneOffsetMs(new Date(run.getTime() - 1), timezone);
  const dayShift =
    hour * 60 + minute > gapEndLocal.hour * 60 + gapEndLocal.minute ? -86_400_000 : 0;
  return new Date(
    Date.UTC(gapEndLocal.year, gapEndLocal.month - 1, gapEndLocal.day, hour, minute) +
      dayShift -
      offsetBeforeGap
  );
}

export function nextBriefingTime(time: string, timezone: string, after: Date): Date {
  const [hour, minute] = time.split(':').map(Number);
  const job = new Cron(`${minute} ${hour} * * *`, { timezone, paused: true });
  // Look back far enough to see a DST-gap occurrence whose adjusted run may still
  // be ahead of `after`, even though croner resolved it to the transition instant.
  let cursor = new Date(after.getTime() - 48 * 3600_000);
  for (let attempts = 0; attempts < 10; attempts++) {
    const run = job.nextRun(cursor);
    if (!run) break;
    const runLocal = localParts(run, timezone);
    if (runLocal.hour !== hour || runLocal.minute !== minute) {
      const adjusted = adjustedGapTime(run, timezone, hour, minute, runLocal);
      if (adjusted > after) return adjusted;
    }
    if (run > after) return run;
    cursor = run;
  }
  throw new Error('No next briefing time');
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
