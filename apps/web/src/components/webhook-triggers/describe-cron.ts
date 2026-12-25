export type Frequency = 'every-n-minutes' | 'hourly' | 'daily' | 'weekdays' | 'weekly' | 'monthly';

export type SimpleSchedule = {
  frequency: Frequency;
  minute: number; // 0-59
  hour: number; // 0-23
  intervalMinutes: number; // for every-n-minutes
  days: boolean[]; // [Sun, Mon, Tue, Wed, Thu, Fri, Sat]
  monthDay: number; // 1-31
};

export const DEFAULT_SCHEDULE: SimpleSchedule = {
  frequency: 'daily',
  minute: 0,
  hour: 9,
  intervalMinutes: 10,
  days: [false, true, true, true, true, true, false], // weekdays
  monthDay: 1,
};

export const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

export function scheduleToCron(s: SimpleSchedule): string {
  switch (s.frequency) {
    case 'every-n-minutes':
      return `*/${s.intervalMinutes} * * * *`;
    case 'hourly':
      return `${s.minute} * * * *`;
    case 'daily':
      return `${s.minute} ${s.hour} * * *`;
    case 'weekdays':
      return `${s.minute} ${s.hour} * * 1-5`;
    case 'weekly': {
      const dayNums = s.days.map((on, i) => (on ? i : -1)).filter(i => i >= 0);
      if (dayNums.length === 0) return `${s.minute} ${s.hour} * * *`; // fallback to daily
      return `${s.minute} ${s.hour} * * ${dayNums.join(',')}`;
    }
    case 'monthly':
      return `${s.minute} ${s.hour} ${s.monthDay} * *`;
  }
}

/**
 * Try to parse a cron expression into a simple schedule.
 * Returns null if the expression can't be represented in simple mode.
 */
export function cronToSchedule(cron: string): SimpleSchedule | null {
  if (!cron.trim()) return null;
  const parts = cron.trim().split(/\s+/);
  if (parts.length !== 5) return null;

  const [minPart, hourPart, dayPart, monthPart, dowPart] = parts;

  // every N minutes: */N * * * *
  if (
    /^\*\/\d+$/.test(minPart) &&
    hourPart === '*' &&
    dayPart === '*' &&
    monthPart === '*' &&
    dowPart === '*'
  ) {
    const n = Number(minPart.slice(2));
    if (n >= 1 && n <= 59) {
      return { ...DEFAULT_SCHEDULE, frequency: 'every-n-minutes', intervalMinutes: n };
    }
  }

  // hourly: N * * * *
  if (
    /^\d+$/.test(minPart) &&
    hourPart === '*' &&
    dayPart === '*' &&
    monthPart === '*' &&
    dowPart === '*'
  ) {
    const min = Number(minPart);
    if (min >= 0 && min <= 59) {
      return { ...DEFAULT_SCHEDULE, frequency: 'hourly', minute: min };
    }
  }

  // Need a fixed minute and hour for the remaining patterns
  if (!/^\d+$/.test(minPart) || !/^\d+$/.test(hourPart)) return null;
  const minute = Number(minPart);
  const hour = Number(hourPart);
  if (minute < 0 || minute > 59 || hour < 0 || hour > 23) return null;

  // monthly: M H D * *
  if (/^\d+$/.test(dayPart) && monthPart === '*' && dowPart === '*') {
    const day = Number(dayPart);
    if (day >= 1 && day <= 31) {
      return { ...DEFAULT_SCHEDULE, frequency: 'monthly', minute, hour, monthDay: day };
    }
  }

  if (dayPart !== '*' || monthPart !== '*') return null;

  // daily: M H * * *
  if (dowPart === '*') {
    return { ...DEFAULT_SCHEDULE, frequency: 'daily', minute, hour };
  }

  // weekdays: M H * * 1-5
  if (dowPart === '1-5') {
    return { ...DEFAULT_SCHEDULE, frequency: 'weekdays', minute, hour };
  }

  // weekly: M H * * 0,1,3 etc
  if (/^[0-6](,[0-6])*$/.test(dowPart)) {
    const dayNums = dowPart.split(',').map(Number);
    const days = [false, false, false, false, false, false, false];
    for (const d of dayNums) days[d] = true;
    return { ...DEFAULT_SCHEDULE, frequency: 'weekly', minute, hour, days };
  }

  return null;
}

export function formatTime12h(hour: number, minute: number): string {
  const period = hour >= 12 ? 'PM' : 'AM';
  const h = hour % 12 || 12;
  const m = minute.toString().padStart(2, '0');
  return `${h}:${m} ${period}`;
}

/**
 * Convert a 5-field cron expression into a human-readable description.
 * Best-effort — returns the raw cron for expressions it can't describe.
 */
export function describeCron(cron: string): string {
  if (!cron.trim()) return '';
  const schedule = cronToSchedule(cron);
  if (!schedule) return cron;

  switch (schedule.frequency) {
    case 'every-n-minutes':
      if (schedule.intervalMinutes === 1) return 'Every minute';
      return `Every ${schedule.intervalMinutes} minutes`;
    case 'hourly':
      if (schedule.minute === 0) return 'Every hour';
      return `Every hour at :${String(schedule.minute).padStart(2, '0')}`;
    case 'daily':
      return `Daily at ${formatTime12h(schedule.hour, schedule.minute)}`;
    case 'weekdays':
      return `Weekdays at ${formatTime12h(schedule.hour, schedule.minute)}`;
    case 'weekly': {
      const days = schedule.days
        .map((on, i) => (on ? DAY_NAMES[i] : null))
        .filter((day): day is string => day !== null);
      if (days.length === 1) {
        return `Weekly on ${days[0]} at ${formatTime12h(schedule.hour, schedule.minute)}`;
      }
      return `${days.join(', ')} at ${formatTime12h(schedule.hour, schedule.minute)}`;
    }
    case 'monthly':
      return `Monthly on the ${ordinal(schedule.monthDay)} at ${formatTime12h(
        schedule.hour,
        schedule.minute
      )}`;
  }
}

function ordinal(n: number): string {
  const s = ['th', 'st', 'nd', 'rd'];
  const v = n % 100;
  return n + (s[(v - 20) % 10] || s[v] || s[0]);
}
