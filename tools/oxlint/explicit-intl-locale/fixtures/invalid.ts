export const omittedDateTimeFormat = new Intl.DateTimeFormat(); // reported
export const undefinedNumberFormat = new Intl.NumberFormat(undefined); // reported
export const omittedCollator = new Intl.Collator(); // reported
export const nullListFormat = new Intl.ListFormat(null); // reported
export const voidRelativeTimeFormat = new Intl.RelativeTimeFormat(void 0); // reported
export const parenthesizedPluralRules = new Intl.PluralRules(undefined); // reported
export const voidExpressionDisplayNames = new Intl.DisplayNames(void computeLocale()); // reported
export const globalThisDateTimeFormat = new globalThis.Intl.DateTimeFormat(); // reported
export const computedNumberFormat = new Intl['NumberFormat'](); // reported
export const computedGlobalThisCollator = new globalThis['Intl'].Collator(); // reported
export const computedGlobalThisIntl = new globalThis['Intl']['DateTimeFormat'](undefined); // reported
export const parenthesizedConstructor = new Intl.DateTimeFormat(); // reported
export const castUndefined = new Intl.DateTimeFormat(undefined as string | undefined); // reported
export const emptyLocaleArray = new Intl.NumberFormat([]); // reported
export const templateKey = new Intl[`ListFormat`](null); // reported

function computeLocale(): string | undefined {
  return undefined;
}
