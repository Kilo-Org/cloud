/* eslint-disable max-lines -- static country lookup, policy aggregation and filter helpers share one provider-filters contract */
import { normalizeModelId } from '@kilocode/app-shared/organizations/model-access';
import { normalizeInferenceProviderId } from '@kilocode/app-shared/organizations/model-access-providers';
import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';

import { regionDisplayName } from '@/lib/intl-cache';

type RouterOutputs = inferRouterOutputs<MobileRouter>;

/** One provider as the gateway's `models.byProvider` procedure answers it. */
export type ProviderDetail = RouterOutputs['models']['byProvider']['providers'][number];

/** The raw provider-details query state the screen hands the form. */
export type ProviderDetailsState =
  | Readonly<{ status: 'loading' }>
  | Readonly<{ status: 'error' }>
  | Readonly<{ status: 'ready'; providers: readonly ProviderDetail[] }>;

export type ProviderPolicyFilter = 'all' | 'yes' | 'no';

export type ProviderFilters = Readonly<{
  noTraining: ProviderPolicyFilter;
  zdr: ProviderPolicyFilter;
}>;

export const NO_PROVIDER_FILTERS: ProviderFilters = {
  noTraining: 'all',
  zdr: 'all',
};

export const PROVIDER_POLICY_FILTER_LABEL_KEYS = {
  all: 'common.all',
  yes: 'organizationModelAccess.providerFilterReported',
  no: 'organizationModelAccess.providerFilterNotGuaranteed',
} as const satisfies Record<ProviderPolicyFilter, string>;

/**
 * The policy summary for one provider after narrowing its offerings to the
 * organization's enabled model ids. Missing offerings report no protection,
 * matching web `buildProviderRows`: `noTraining`/`zdr` require every covered
 * offering, and `safetyRetention` holds when any covered offering sets it.
 */
export type ProviderPolicySummary = Readonly<{
  noTraining: boolean;
  zdr: boolean;
  safetyRetention: boolean;
  headquarters?: string;
  byokOnly: boolean;
}>;

/** The provider policy metadata the rows and filter sheet can render. */
export type ProviderMetadataState =
  | Readonly<{ status: 'loading' }>
  | Readonly<{ status: 'error' }>
  | Readonly<{
      status: 'ready';
      bySlug: ReadonlyMap<string, ProviderPolicySummary>;
    }>;

export type ProviderPolicyBadge = 'noTraining' | 'zdr' | 'safetyOnly' | 'byokRequired';

const PROVIDER_POLICY_BADGE_LABEL_KEYS = {
  noTraining: 'organizationModelAccess.providerFilterNoTraining',
  zdr: 'organizationModelAccess.providerFilterZdr',
  safetyOnly: 'organizationModelAccess.providerBadgeSafetyOnly',
  byokRequired: 'organizationModelAccess.providerBadgeByokRequired',
} as const satisfies Record<ProviderPolicyBadge, string>;

export function providerPolicyBadgeLabelKey(badge: ProviderPolicyBadge): string {
  return PROVIDER_POLICY_BADGE_LABEL_KEYS[badge];
}

/** Static English ISO 3166-1 alpha-2 country names for runtimes without `Intl.DisplayNames`. */
const COUNTRY_NAMES = {
  AD: 'Andorra',
  AE: 'United Arab Emirates',
  AF: 'Afghanistan',
  AG: 'Antigua and Barbuda',
  AI: 'Anguilla',
  AL: 'Albania',
  AM: 'Armenia',
  AO: 'Angola',
  AQ: 'Antarctica',
  AR: 'Argentina',
  AS: 'American Samoa',
  AT: 'Austria',
  AU: 'Australia',
  AW: 'Aruba',
  AX: 'Aland Islands',
  AZ: 'Azerbaijan',
  BA: 'Bosnia and Herzegovina',
  BB: 'Barbados',
  BD: 'Bangladesh',
  BE: 'Belgium',
  BF: 'Burkina Faso',
  BG: 'Bulgaria',
  BH: 'Bahrain',
  BI: 'Burundi',
  BJ: 'Benin',
  BL: 'Saint Barthelemy',
  BM: 'Bermuda',
  BN: 'Brunei',
  BO: 'Bolivia',
  BQ: 'Caribbean Netherlands',
  BR: 'Brazil',
  BS: 'Bahamas',
  BT: 'Bhutan',
  BV: 'Bouvet Island',
  BW: 'Botswana',
  BY: 'Belarus',
  BZ: 'Belize',
  CA: 'Canada',
  CC: 'Cocos Islands',
  CD: 'Democratic Republic of the Congo',
  CF: 'Central African Republic',
  CG: 'Republic of the Congo',
  CH: 'Switzerland',
  CI: 'Ivory Coast',
  CK: 'Cook Islands',
  CL: 'Chile',
  CM: 'Cameroon',
  CN: 'China',
  CO: 'Colombia',
  CR: 'Costa Rica',
  CU: 'Cuba',
  CV: 'Cape Verde',
  CW: 'Curacao',
  CX: 'Christmas Island',
  CY: 'Cyprus',
  CZ: 'Czech Republic',
  DE: 'Germany',
  DJ: 'Djibouti',
  DK: 'Denmark',
  DM: 'Dominica',
  DO: 'Dominican Republic',
  DZ: 'Algeria',
  EC: 'Ecuador',
  EE: 'Estonia',
  EG: 'Egypt',
  EH: 'Western Sahara',
  ER: 'Eritrea',
  ES: 'Spain',
  ET: 'Ethiopia',
  FI: 'Finland',
  FJ: 'Fiji',
  FK: 'Falkland Islands',
  FM: 'Micronesia',
  FO: 'Faroe Islands',
  FR: 'France',
  GA: 'Gabon',
  GB: 'United Kingdom',
  GD: 'Grenada',
  GE: 'Georgia',
  GF: 'French Guiana',
  GG: 'Guernsey',
  GH: 'Ghana',
  GI: 'Gibraltar',
  GL: 'Greenland',
  GM: 'Gambia',
  GN: 'Guinea',
  GP: 'Guadeloupe',
  GQ: 'Equatorial Guinea',
  GR: 'Greece',
  GS: 'South Georgia and the South Sandwich Islands',
  GT: 'Guatemala',
  GU: 'Guam',
  GW: 'Guinea-Bissau',
  GY: 'Guyana',
  HK: 'Hong Kong',
  HM: 'Heard Island and McDonald Islands',
  HN: 'Honduras',
  HR: 'Croatia',
  HT: 'Haiti',
  HU: 'Hungary',
  ID: 'Indonesia',
  IE: 'Ireland',
  IL: 'Israel',
  IM: 'Isle of Man',
  IN: 'India',
  IO: 'British Indian Ocean Territory',
  IQ: 'Iraq',
  IR: 'Iran',
  IS: 'Iceland',
  IT: 'Italy',
  JE: 'Jersey',
  JM: 'Jamaica',
  JO: 'Jordan',
  JP: 'Japan',
  KE: 'Kenya',
  KG: 'Kyrgyzstan',
  KH: 'Cambodia',
  KI: 'Kiribati',
  KM: 'Comoros',
  KN: 'Saint Kitts and Nevis',
  KP: 'North Korea',
  KR: 'South Korea',
  KW: 'Kuwait',
  KY: 'Cayman Islands',
  KZ: 'Kazakhstan',
  LA: 'Laos',
  LB: 'Lebanon',
  LC: 'Saint Lucia',
  LI: 'Liechtenstein',
  LK: 'Sri Lanka',
  LR: 'Liberia',
  LS: 'Lesotho',
  LT: 'Lithuania',
  LU: 'Luxembourg',
  LV: 'Latvia',
  LY: 'Libya',
  MA: 'Morocco',
  MC: 'Monaco',
  MD: 'Moldova',
  ME: 'Montenegro',
  MF: 'Saint Martin',
  MG: 'Madagascar',
  MH: 'Marshall Islands',
  MK: 'North Macedonia',
  ML: 'Mali',
  MM: 'Myanmar',
  MN: 'Mongolia',
  MO: 'Macao',
  MP: 'Northern Mariana Islands',
  MQ: 'Martinique',
  MR: 'Mauritania',
  MS: 'Montserrat',
  MT: 'Malta',
  MU: 'Mauritius',
  MV: 'Maldives',
  MW: 'Malawi',
  MX: 'Mexico',
  MY: 'Malaysia',
  MZ: 'Mozambique',
  NA: 'Namibia',
  NC: 'New Caledonia',
  NE: 'Niger',
  NF: 'Norfolk Island',
  NG: 'Nigeria',
  NI: 'Nicaragua',
  NL: 'Netherlands',
  NO: 'Norway',
  NP: 'Nepal',
  NR: 'Nauru',
  NU: 'Niue',
  NZ: 'New Zealand',
  OM: 'Oman',
  PA: 'Panama',
  PE: 'Peru',
  PF: 'French Polynesia',
  PG: 'Papua New Guinea',
  PH: 'Philippines',
  PK: 'Pakistan',
  PL: 'Poland',
  PM: 'Saint Pierre and Miquelon',
  PN: 'Pitcairn',
  PR: 'Puerto Rico',
  PS: 'Palestine',
  PT: 'Portugal',
  PW: 'Palau',
  PY: 'Paraguay',
  QA: 'Qatar',
  RE: 'Reunion',
  RO: 'Romania',
  RS: 'Serbia',
  RU: 'Russia',
  RW: 'Rwanda',
  SA: 'Saudi Arabia',
  SB: 'Solomon Islands',
  SC: 'Seychelles',
  SD: 'Sudan',
  SE: 'Sweden',
  SG: 'Singapore',
  SH: 'Saint Helena',
  SI: 'Slovenia',
  SJ: 'Svalbard and Jan Mayen',
  SK: 'Slovakia',
  SL: 'Sierra Leone',
  SM: 'San Marino',
  SN: 'Senegal',
  SO: 'Somalia',
  SR: 'Suriname',
  SS: 'South Sudan',
  ST: 'Sao Tome and Principe',
  SV: 'El Salvador',
  SX: 'Sint Maarten',
  SY: 'Syria',
  SZ: 'Eswatini',
  TC: 'Turks and Caicos Islands',
  TD: 'Chad',
  TF: 'French Southern Territories',
  TG: 'Togo',
  TH: 'Thailand',
  TJ: 'Tajikistan',
  TK: 'Tokelau',
  TL: 'Timor-Leste',
  TM: 'Turkmenistan',
  TN: 'Tunisia',
  TO: 'Tonga',
  TR: 'Turkey',
  TT: 'Trinidad and Tobago',
  TV: 'Tuvalu',
  TW: 'Taiwan',
  TZ: 'Tanzania',
  UA: 'Ukraine',
  UG: 'Uganda',
  UM: 'United States Minor Outlying Islands',
  US: 'United States',
  UY: 'Uruguay',
  UZ: 'Uzbekistan',
  VA: 'Vatican City',
  VC: 'Saint Vincent and the Grenadines',
  VE: 'Venezuela',
  VG: 'British Virgin Islands',
  VI: 'U.S. Virgin Islands',
  VN: 'Vietnam',
  VU: 'Vanuatu',
  WF: 'Wallis and Futuna',
  WS: 'Samoa',
  XK: 'Kosovo',
  YE: 'Yemen',
  YT: 'Mayotte',
  ZA: 'South Africa',
  ZM: 'Zambia',
  ZW: 'Zimbabwe',
} satisfies Record<string, string>;

export function normalizeCountryCode(value: string): string {
  const trimmed = value.trim();
  const upper = trimmed.toLocaleUpperCase('en-US');
  return Object.hasOwn(COUNTRY_NAMES, upper) ? upper : trimmed;
}

/** A country code's display name in the app language, falling back to English then the code. */
export function countryDisplayName(code: string, locale = 'en'): string {
  const normalized = code.trim().toLocaleUpperCase('en-US');
  if (!Object.hasOwn(COUNTRY_NAMES, normalized)) {
    return code;
  }
  const localized = regionDisplayName(locale, normalized);
  if (localized !== undefined && localized !== normalized) {
    return localized;
  }
  return COUNTRY_NAMES[normalized as keyof typeof COUNTRY_NAMES];
}

function normalizeHeadquarters(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length === 0 ? undefined : normalizeCountryCode(trimmed);
}

function summarizeProvider(
  provider: ProviderDetail,
  enabledModelIds: ReadonlySet<string> | undefined
): ProviderPolicySummary {
  const offerings =
    enabledModelIds === undefined
      ? provider.models
      : provider.models.filter(model => enabledModelIds.has(normalizeModelId(model.modelId)));
  const headquarters = normalizeHeadquarters(provider.headquarters);
  return {
    noTraining: offerings.length > 0 && offerings.every(offering => offering.noTraining),
    zdr: offerings.length > 0 && offerings.every(offering => offering.zdr),
    safetyRetention: offerings.some(offering => offering.safetyRetention),
    ...(headquarters === undefined ? {} : { headquarters }),
    byokOnly: provider.byokOnly,
  };
}

/**
 * Aggregates every provider's policy summary by its normalized slug. With
 * `enabledModelIds`, only offerings whose base model id is enabled count, as
 * web `buildProviderRows` narrows by the organization's enabled models.
 */
export function buildProviderMetadata(
  providers: readonly ProviderDetail[],
  enabledModelIds?: ReadonlySet<string>
): ReadonlyMap<string, ProviderPolicySummary> {
  const normalizedEnabled =
    enabledModelIds === undefined
      ? undefined
      : new Set([...enabledModelIds].map(modelId => normalizeModelId(modelId)));
  const bySlug = new Map<string, ProviderPolicySummary>();
  for (const provider of providers) {
    const slug = normalizeInferenceProviderId(provider.slug);
    if (slug.length > 0) {
      bySlug.set(slug, summarizeProvider(provider, normalizedEnabled));
    }
  }
  return bySlug;
}

/** Narrows a raw provider-details state into the row and filter metadata. */
export function narrowProviderMetadata(
  state: ProviderDetailsState,
  enabledModelIds?: ReadonlySet<string>
): ProviderMetadataState {
  if (state.status !== 'ready') {
    return state;
  }
  return {
    status: 'ready',
    bySlug: buildProviderMetadata(state.providers, enabledModelIds),
  };
}

function matchesPolicyFilter(value: boolean | undefined, filter: ProviderPolicyFilter): boolean {
  return filter === 'all' || value === (filter === 'yes');
}

function matchesHeadquarters(
  headquarters: string | undefined,
  selected: readonly string[]
): boolean {
  if (selected.length === 0) {
    return true;
  }
  if (headquarters === undefined) {
    return false;
  }
  const code = normalizeCountryCode(headquarters);
  return selected.some(item => normalizeCountryCode(item) === code);
}

/**
 * Whether a provider row matches the active policy and location filters.
 * Unknown or missing metadata matches only the unfiltered state, so bulk
 * actions never act on rows whose policy is not known.
 */
export function matchesProviderFilters(
  metadata: Pick<ProviderPolicySummary, 'noTraining' | 'zdr' | 'headquarters'> | undefined,
  filters: ProviderFilters,
  headquarters: readonly string[]
): boolean {
  if (metadata === undefined) {
    return filters.noTraining === 'all' && filters.zdr === 'all' && headquarters.length === 0;
  }
  return (
    matchesPolicyFilter(metadata.noTraining, filters.noTraining) &&
    matchesPolicyFilter(metadata.zdr, filters.zdr) &&
    matchesHeadquarters(metadata.headquarters, headquarters)
  );
}

/** The distinct provider headquarters options, sorted by display name. */
export function availableHeadquartersOptions(
  rows: Iterable<Pick<ProviderPolicySummary, 'headquarters'> | undefined>,
  locale = 'en'
): string[] {
  const codes = new Set<string>();
  for (const row of rows) {
    const code = row?.headquarters;
    if (code !== undefined) {
      const normalized = normalizeCountryCode(code);
      if (normalized.length > 0) {
        codes.add(normalized);
      }
    }
  }
  return [...codes].sort((a, b) =>
    countryDisplayName(a, locale).localeCompare(countryDisplayName(b, locale), locale)
  );
}

export function hasActiveProviderFilters(
  filters: ProviderFilters,
  headquarters: readonly string[]
): boolean {
  return activeProviderFilterCount(filters, headquarters) > 0;
}

/** The number of active policy dimensions and selected locations. */
export function activeProviderFilterCount(
  filters: ProviderFilters,
  headquarters: readonly string[]
): number {
  return (
    (filters.noTraining === 'all' ? 0 : 1) + (filters.zdr === 'all' ? 0 : 1) + headquarters.length
  );
}

export function toggleHeadquartersFilter(
  selected: readonly string[],
  code: string
): readonly string[] {
  const normalized = normalizeCountryCode(code);
  const existing = selected.find(item => normalizeCountryCode(item) === normalized);
  return existing === undefined
    ? [...selected, normalized]
    : selected.filter(item => normalizeCountryCode(item) !== normalized);
}

type ProviderFilterSelection = Readonly<{
  filters: ProviderFilters;
  headquarters: readonly string[];
}>;

export function clearProviderFilters(): ProviderFilterSelection {
  return { filters: NO_PROVIDER_FILTERS, headquarters: [] };
}

/**
 * The row badges for a provider. `No training` is omitted when `ZDR` or
 * `Safety only` is shown, matching web `ProviderPolicyTags`, since both imply
 * it. BYOK-required providers always carry their own badge.
 */
export function providerPolicyBadges(
  summary:
    | Pick<ProviderPolicySummary, 'noTraining' | 'zdr' | 'safetyRetention' | 'byokOnly'>
    | undefined
): readonly ProviderPolicyBadge[] {
  if (summary === undefined) {
    return [];
  }
  const badges: ProviderPolicyBadge[] = [];
  if (summary.noTraining && !summary.zdr) {
    badges.push('noTraining');
  }
  if (summary.zdr) {
    badges.push(summary.safetyRetention ? 'safetyOnly' : 'zdr');
  }
  if (summary.byokOnly) {
    badges.push('byokRequired');
  }
  return badges;
}
