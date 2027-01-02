declare const timestamp: string;
declare const otherDate: Date;
declare const locale: string;

export function unflaggedSources() {
  formatDate(parseTimestamp(timestamp), locale); // reported
  formatClockTime(new Date(`${timestamp}T00:00:00Z`), locale); // reported
  formatDeviceClock(new Date('2026-01-02T00:00:00Z'), locale, {}); // reported
  dateTimeFormat(locale, {}).format(parseTimestamp(timestamp)); // reported
  dateTimeFormat(locale, {}).formatToParts('2026-01-02'); // reported
  new Intl.DateTimeFormat(locale, {}).format(parseTimestamp(timestamp)); // reported
  new Intl.DateTimeFormat(locale, {}).formatToParts('2026-01-02'); // reported

  const fromParse = parseTimestamp(timestamp);
  formatDate(fromParse, locale); // reported
  const fromStringDate = new Date(timestamp);
  formatClockTime(fromStringDate, locale); // reported
  const rawString = '2026-01-02T00:00:00Z';
  formatDate(rawString, locale); // reported
  const alias = fromParse;
  formatDate(alias, locale); // reported

  const wrapped = parseTimestamp(timestamp);
  formatDate(new Date(wrapped), locale); // reported
  formatDate(new Date(parseTimestamp(timestamp)), locale); // reported

  const typedIso: string = otherDate.toISOString();
  formatDate(typedIso, locale); // reported

  const formatter = dateTimeFormat(locale, {});
  formatter.format(parseTimestamp(timestamp)); // reported

  const timeOnly = () => dateTimeFormat(locale, { timeStyle: 'short' });
  timeOnly().format(parseTimestamp(timestamp)); // reported

  function formatterFactory() {
    return dateTimeFormat(locale, {});
  }
  formatterFactory().formatToParts(timestamp); // reported

  formatDate(new Date(otherDate.toLocaleString()), locale); // reported
}

export function guardsThatDoNotApply() {
  const guardedOther = parseTimestamp(timestamp);
  if (Number.isNaN(otherDate.getTime())) return;
  formatDate(guardedOther, locale); // reported

  const lateGuard = parseTimestamp(timestamp);
  formatDate(lateGuard, locale); // reported
  if (Number.isNaN(lateGuard.getTime())) return;

  const emptyGuard = parseTimestamp(timestamp);
  if (Number.isNaN(emptyGuard.getTime())) {
    void emptyGuard;
  }
  formatDate(emptyGuard, locale); // reported

  const secondCall = parseTimestamp(timestamp);
  if (Number.isNaN(secondCall.getTime())) return;
  if (Number.isNaN(otherDate.getTime())) throw new Error('other');
  formatDate(secondCall, locale);
  const afterSecond = parseTimestamp(timestamp);
  formatClockTime(afterSecond, locale); // reported
}
