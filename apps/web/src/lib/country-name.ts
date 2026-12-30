const regionNames = new Intl.DisplayNames(['en'], { type: 'region', fallback: 'code' });
const ALPHA2_CODE = /^[A-Za-z]{2}$/;

// The 249 officially assigned ISO 3166-1 alpha-2 codes as of the 2024-02-29
// ISO/TC 46 update (mirrored by the IANA tzdb iso3166.tab). Intl.DisplayNames
// also resolves CLDR-only codes such as EU, UN, XK, QO, EZ, and exceptionally
// reserved codes, so it cannot be used as the validator. When ISO assigns a new
// code, add it here; callers fall back to the raw value until then.
const ISO_ALPHA2_CODES = new Set(
  'AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW'.split(
    ' '
  )
);

/** The common English name of an ISO 3166-1 alpha-2 code, or the code when it has none. */
export function countryName(code: string): string {
  try {
    return regionNames.of(code) ?? code;
  } catch {
    return code;
  }
}

/** Whether the value is an assigned ISO 3166-1 alpha-2 code. */
export function isCountryCode(value: string): boolean {
  return ALPHA2_CODE.test(value) && ISO_ALPHA2_CODES.has(value.toUpperCase());
}
