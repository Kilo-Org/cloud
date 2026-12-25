import { parseTimestamp, timestampMs } from '@kilocode/app-shared/utils';

export const parsed = parseTimestamp('2026-03-16 15:21:40.957+00');
export const ms = timestampMs('2026-09-26');
export const now = Date.now();
export const utc = Date.UTC(2026, 5, 1, 12, 0, 0);

declare const record: { parse(value: string): number };
export const recordParsed = record.parse('2026-03-16T15:21:40.957Z');

export function localDate(Date: { parse(value: string): number }): number {
  return Date.parse('2026-03-16T15:21:40.957Z');
}

export function localGlobalThis(globalThis: { Date: { parse(value: string): number } }): number {
  return globalThis.Date.parse('2026-03-16T15:21:40.957Z');
}

export const localConst = (() => {
  const Date = { parse: (value: string) => value.length };
  return Date.parse('2026-03-16T15:21:40.957Z');
})();

export const other = globalThis.Number.parseInt('42', 10);
