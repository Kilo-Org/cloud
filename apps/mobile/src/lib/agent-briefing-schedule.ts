import {
  type BriefingTimeRefusal,
  briefingTimesRefusal,
  isBriefingTimezoneValid,
} from '@kilocode/app-shared/agent-briefing';

/** A schedule the briefing settings screen can save. */
export type BriefingScheduleDraft = {
  timezone: string;
  nightStart: string;
  morningStart: string;
  morningEnd: string;
};

/** Which parts of a draft the server would refuse. */
export type BriefingScheduleProblems = { timezone: boolean; times: BriefingTimeRefusal | null };

export function briefingScheduleProblems(draft: BriefingScheduleDraft): BriefingScheduleProblems {
  return {
    timezone: !isBriefingTimezoneValid(draft.timezone),
    times: briefingTimesRefusal(draft),
  };
}

/**
 * The value the time picker opens on for a stored `HH:mm`.
 *
 * The picker reports and reads the wall clock of the device's own time zone, so
 * the date is built from local components and read back with the local getters.
 * Encoding either side in UTC would shift every hour by the device's offset.
 */
export function briefingPickerDate(time: string): Date {
  return new Date(2000, 0, 1, Number(time.slice(0, 2)), Number(time.slice(3)));
}

/** The `HH:mm` the picker chose, read in the same local frame as `briefingPickerDate`. */
export function briefingPickerTime(date: Date): string {
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}
