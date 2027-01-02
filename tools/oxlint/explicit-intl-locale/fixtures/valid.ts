declare const dynamicLocale: string;
declare const customFormatter: { DateTimeFormat: new () => object };

export const explicitDateTimeFormat = new Intl.DateTimeFormat('en-US', { dateStyle: 'medium' });
export const explicitNumberFormat = new Intl.NumberFormat('en-US');
export const explicitCollator = new Intl.Collator('en');
export const explicitListFormat = new Intl.ListFormat(['en-US']);
export const explicitRelativeTimeFormat = new Intl.RelativeTimeFormat(dynamicLocale);
export const explicitPluralRules = new Intl.PluralRules(['en', 'en-GB']);
export const explicitDisplayNames = new Intl.DisplayNames(dynamicLocale, { type: 'language' });
export const explicitGlobalThis = new globalThis.Intl.DateTimeFormat('en-US');
export const explicitComputedKey = new Intl['NumberFormat']('en-US');
export const timezoneProbe = new Intl.DateTimeFormat().resolvedOptions().timeZone;
export const callTimezoneProbe = Intl.DateTimeFormat().resolvedOptions().timeZone;

export const supportedValues = Intl.supportedValuesOf('timeZone');
export const canonicalLocales = Intl.getCanonicalLocales('en-US');
export const segmenter = new Intl.Segmenter();

export function shadowedIntl(shadowed: typeof customFormatter) {
  return new shadowed.DateTimeFormat();
}

function shadowedIntlBinding() {
  const Intl = { DateTimeFormat: customFormatter.DateTimeFormat };
  return new Intl.DateTimeFormat();
}

function shadowedUndefined(undefined: string | undefined) {
  return new Intl.DateTimeFormat(undefined);
}

function dynamicSpread(...args: [string?]) {
  return new Intl.DateTimeFormat(...args);
}

const alias = Intl;
export const aliasedDateTimeFormat = new alias.DateTimeFormat();
