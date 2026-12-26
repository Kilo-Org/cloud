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
export function nextBriefingTime(time: string, timezone: string, after: Date): Date {
  const [hour, minute] = time.split(':').map(Number);
  const next = new Cron(`${minute} ${hour} * * *`, { timezone, paused: true }).nextRun(after);
  if (!next) throw new Error('No next briefing time');
  return next;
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
