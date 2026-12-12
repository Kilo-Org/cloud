const regionNames = new Intl.DisplayNames(['en'], { type: 'region', fallback: 'code' });

/** The common English name of an ISO 3166-1 alpha-2 code, or the code when it has none. */
export function countryName(code: string): string {
  try {
    return regionNames.of(code) ?? code;
  } catch {
    return code;
  }
}
