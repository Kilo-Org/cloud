declare const timestamp: string;
declare const locale: string;
declare const epochMs: number;
declare const unknownValue: unknown;

function unknownParameter(date: Date): string {
  return formatDate(date, locale);
}

function unknownProvenance(value: unknown): string {
  return formatDate(value as Date, locale);
}

export function safeConstructions() {
  formatDate(new Date(), locale);
  formatDate(new Date(0), locale);
  formatDate(new Date(2026, 0, 2), locale);
  formatDate(new Date(epochMs), locale);
  formatDate(new Date(unknownValue), locale);
  const safe = new Date(0);
  formatClockTime(safe, locale);
  formatDate(new Date(safe), locale);
  formatDate(new Date(new Date(epochMs)), locale);
  dateTimeFormat(locale, {}).format(new Date());
  new Intl.DateTimeFormat(locale, {}).format(new Date(epochMs));
  unknownParameter(new Date());
  unknownProvenance(timestamp);
}

export function invalidDateGuards() {
  const earlyReturn = parseTimestamp(timestamp);
  if (Number.isNaN(earlyReturn.getTime())) return;
  formatDate(earlyReturn, locale);

  const earlyThrow = parseTimestamp(timestamp);
  if (!Number.isFinite(earlyThrow.getTime())) throw new Error('invalid');
  formatClockTime(earlyThrow, locale);

  const validBranch = parseTimestamp(timestamp);
  if (!Number.isNaN(validBranch.getTime())) {
    formatDate(validBranch, locale);
  }

  const safeTernary = parseTimestamp(timestamp);
  const ternaryText = Number.isNaN(safeTernary.getTime())
    ? ''
    : formatDeviceClock(safeTernary, locale, {});
  void ternaryText;

  const shortCircuit = parseTimestamp(timestamp);
  const shortCircuitText = Number.isNaN(shortCircuit.getTime()) || formatDate(shortCircuit, locale);
  void shortCircuitText;

  const finiteShortCircuit = parseTimestamp(timestamp);
  const finiteText = Number.isFinite(finiteShortCircuit.getTime())
    ? dateTimeFormat(locale, {}).format(finiteShortCircuit)
    : '';
  void finiteText;

  const validAlias = parseTimestamp(timestamp);
  const valid = !Number.isNaN(validAlias.getTime());
  if (!valid) return;
  formatDate(validAlias, locale);

  const invalidAlias = parseTimestamp(timestamp);
  const invalid = Number.isNaN(invalidAlias.getTime());
  if (invalid) throw new Error('invalid');
  new Intl.DateTimeFormat(locale, {}).formatToParts(invalidAlias);

  const safeFormatter = dateTimeFormat(locale, {});
  safeFormatter.format(new Date());
  const safeTimeOnly = () => dateTimeFormat(locale, { timeStyle: 'short' });
  safeTimeOnly().format(new Date());
  function safeFormatterFactory() {
    return dateTimeFormat(locale, {});
  }
  safeFormatterFactory().formatToParts(new Date(0));

  const finiteAlias = parseTimestamp(timestamp);
  const finite = Number.isFinite(finiteAlias.getTime());
  if (!finite) return;
  formatClockTime(finiteAlias, locale);
}

export function nonDateFormatters() {
  numberFormat(locale, {}).format(epochMs);
  new Intl.NumberFormat(locale).format(epochMs);
  new Intl.ListFormat(locale).format([timestamp]);
  listFormat(locale, {}).format([timestamp]);
}
