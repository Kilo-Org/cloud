const regionNames = new Intl.DisplayNames(['en'], { type: 'region', fallback: 'code' });
const validRegionNames = new Intl.DisplayNames(['en'], { type: 'region', fallback: 'none' });
const ALPHA2_CODE = /^[A-Za-z]{2}$/;

/** The common English name of an ISO 3166-1 alpha-2 code, or the code when it has none. */
export function countryName(code: string): string {
  try {
    return regionNames.of(code) ?? code;
  } catch {
    return code;
  }
}

/** Whether the value is a recognized ISO 3166-1 alpha-2 code. */
export function isCountryCode(value: string): boolean {
  if (!ALPHA2_CODE.test(value)) return false;
  try {
    return validRegionNames.of(value.toUpperCase()) !== undefined;
  } catch {
    return false;
  }
}
