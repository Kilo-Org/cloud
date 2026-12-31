import { normalizeModelId } from '@kilocode/app-shared/organizations/model-access';
import { normalizeInferenceProviderId } from '@kilocode/app-shared/organizations/model-access-providers';
import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';

type RouterOutputs = inferRouterOutputs<MobileRouter>;

/** The catalog snapshot the models.byProvider procedure returns. */
export type ModelProviderDetails = RouterOutputs['models']['byProvider'];

export type ProviderPolicyFilter = 'all' | 'yes' | 'no';

export type ProviderFiltersState = Readonly<{
  enabledOnly: boolean;
  noTraining: ProviderPolicyFilter;
  zdr: ProviderPolicyFilter;
  headquarters: readonly string[];
}>;

export const NO_PROVIDER_FILTERS: ProviderFiltersState = {
  enabledOnly: false,
  noTraining: 'all',
  zdr: 'all',
  headquarters: [],
};

/**
 * The policy and location facts the list filters read for one provider. The
 * fields stay optional because a provider the snapshot does not name has
 * unknown facts, which match only the `all` filters.
 */
type ProviderPolicySummary = Readonly<{
  noTraining: boolean;
  zdr: boolean;
  headquarters?: string;
}>;

type ProviderFilterRow = Readonly<{
  enabled: boolean;
  noTraining?: boolean;
  zdr?: boolean;
  headquarters?: string;
}>;

// The provider snapshot stores headquarters as ISO country codes. The labels
// mirror the web provider country map so both clients name a location the same
// way, without relying on Intl.DisplayNames data Hermes does not ship.
const COUNTRY_NAMES = {
  US: 'United States',
  CA: 'Canada',
  GB: 'United Kingdom',
  FR: 'France',
  DE: 'Germany',
  JP: 'Japan',
  CN: 'China',
  KR: 'South Korea',
  IN: 'India',
  AU: 'Australia',
  NL: 'Netherlands',
  SE: 'Sweden',
  NO: 'Norway',
  DK: 'Denmark',
  FI: 'Finland',
  CH: 'Switzerland',
  AT: 'Austria',
  BE: 'Belgium',
  IT: 'Italy',
  ES: 'Spain',
  PT: 'Portugal',
  IE: 'Ireland',
  IL: 'Israel',
  SG: 'Singapore',
  ID: 'Indonesia',
  MY: 'Malaysia',
  TH: 'Thailand',
  SV: 'El Salvador',
  HK: 'Hong Kong',
  TW: 'Taiwan',
  BR: 'Brazil',
  MX: 'Mexico',
  AR: 'Argentina',
  CL: 'Chile',
  CO: 'Colombia',
  PE: 'Peru',
  RU: 'Russia',
  UA: 'Ukraine',
  PL: 'Poland',
  CZ: 'Czech Republic',
  HU: 'Hungary',
  RO: 'Romania',
  BG: 'Bulgaria',
  HR: 'Croatia',
  SI: 'Slovenia',
  SK: 'Slovakia',
  LT: 'Lithuania',
  LV: 'Latvia',
  EE: 'Estonia',
  TR: 'Turkey',
  GR: 'Greece',
  CY: 'Cyprus',
  MT: 'Malta',
  LU: 'Luxembourg',
  IS: 'Iceland',
  LI: 'Liechtenstein',
  MC: 'Monaco',
  SM: 'San Marino',
  VA: 'Vatican City',
  AD: 'Andorra',
  ZA: 'South Africa',
  EG: 'Egypt',
  MA: 'Morocco',
  TN: 'Tunisia',
  DZ: 'Algeria',
  LY: 'Libya',
  SD: 'Sudan',
  ET: 'Ethiopia',
  KE: 'Kenya',
  UG: 'Uganda',
  TZ: 'Tanzania',
  RW: 'Rwanda',
  GH: 'Ghana',
  NG: 'Nigeria',
  SN: 'Senegal',
  CI: 'Ivory Coast',
  ML: 'Mali',
  BF: 'Burkina Faso',
  NE: 'Niger',
  TD: 'Chad',
  CM: 'Cameroon',
  CF: 'Central African Republic',
  GA: 'Gabon',
  CG: 'Republic of the Congo',
  CD: 'Democratic Republic of the Congo',
  AO: 'Angola',
  ZM: 'Zambia',
  ZW: 'Zimbabwe',
  BW: 'Botswana',
  NA: 'Namibia',
  SZ: 'Eswatini',
  LS: 'Lesotho',
  MG: 'Madagascar',
  MU: 'Mauritius',
  SC: 'Seychelles',
  KM: 'Comoros',
  DJ: 'Djibouti',
  SO: 'Somalia',
  ER: 'Eritrea',
} as const;

function normalizeProviderCountry(code: string): string {
  const trimmed = code.trim();
  if (trimmed.length === 0) {
    return '';
  }
  const uppercase = trimmed.toLocaleUpperCase('en-US');
  return Object.hasOwn(COUNTRY_NAMES, uppercase) ? uppercase : code;
}

function countryDisplayName(code: string): string {
  const normalized = normalizeProviderCountry(code);
  if (Object.hasOwn(COUNTRY_NAMES, normalized)) {
    return COUNTRY_NAMES[normalized as keyof typeof COUNTRY_NAMES];
  }
  return normalized;
}

function countryFlag(code: string): string {
  const normalized = normalizeProviderCountry(code);
  if (!Object.hasOwn(COUNTRY_NAMES, normalized)) {
    return '';
  }
  // U+1F1E6 REGIONAL INDICATOR SYMBOL LETTER A.
  const offset = 127462 - ('A'.codePointAt(0) ?? 0);
  return String.fromCodePoint(
    offset + (normalized.codePointAt(0) ?? 0),
    offset + (normalized.codePointAt(1) ?? 0)
  );
}

export function countryLabel(code: string): string {
  const flag = countryFlag(code);
  const name = countryDisplayName(code);
  return flag.length > 0 ? `${flag} ${name}` : name;
}

/**
 * Derives the provider policy summaries exactly as web `buildProviderRows` does:
 * the policy covers only the organization's enabled model ids, and reports a
 * protection only when every covered offering has it. A snapshot provider with
 * no covered offering reports both protections as false; a provider the snapshot
 * omits has no summary and therefore matches only `all`.
 */
export function providerPolicySummaries(
  details: ModelProviderDetails | undefined,
  enabledModelIds: readonly string[]
): ReadonlyMap<string, ProviderPolicySummary> {
  const summaries = new Map<string, ProviderPolicySummary>();
  if (details === undefined) {
    return summaries;
  }
  const enabledIds = new Set(enabledModelIds.map(id => normalizeModelId(id)));
  for (const provider of details.providers) {
    const slug = normalizeInferenceProviderId(provider.slug);
    if (slug.length > 0) {
      const covered = provider.models.filter(model =>
        enabledIds.has(normalizeModelId(model.modelId))
      );
      const headquarters =
        provider.headquarters === undefined ? '' : normalizeProviderCountry(provider.headquarters);
      summaries.set(slug, {
        noTraining: covered.length > 0 && covered.every(model => model.noTraining),
        zdr: covered.length > 0 && covered.every(model => model.zdr),
        ...(headquarters.length > 0 ? { headquarters } : {}),
      });
    }
  }
  return summaries;
}

export function providerFilterRow(params: {
  enabled: boolean;
  summary?: ProviderPolicySummary;
}): ProviderFilterRow {
  const summary = params.summary;
  return {
    enabled: params.enabled,
    ...(summary?.noTraining !== undefined ? { noTraining: summary.noTraining } : {}),
    ...(summary?.zdr !== undefined ? { zdr: summary.zdr } : {}),
    ...(summary?.headquarters !== undefined ? { headquarters: summary.headquarters } : {}),
  };
}

function matchesPolicy(value: boolean | undefined, filter: ProviderPolicyFilter): boolean {
  return filter === 'all' || value === (filter === 'yes');
}

/**
 * Unknown policy and location values match only `all`, never `yes`, `no`, or a
 * non-empty headquarters selection, so bulk actions never toggle rows on missing
 * metadata.
 */
export function matchesProviderFilters(
  row: ProviderFilterRow,
  filters: ProviderFiltersState
): boolean {
  if (filters.enabledOnly && !row.enabled) {
    return false;
  }
  if (!matchesPolicy(row.noTraining, filters.noTraining)) {
    return false;
  }
  if (!matchesPolicy(row.zdr, filters.zdr)) {
    return false;
  }
  if (filters.headquarters.length > 0) {
    if (row.headquarters === undefined) {
      return false;
    }
    const headquarters = normalizeProviderCountry(row.headquarters);
    if (!filters.headquarters.some(code => normalizeProviderCountry(code) === headquarters)) {
      return false;
    }
  }
  return true;
}

export function headquartersOptions(details: ModelProviderDetails | undefined): string[] {
  if (details === undefined) {
    return [];
  }
  const codes = new Set<string>();
  for (const provider of details.providers) {
    if (provider.headquarters !== undefined) {
      const code = normalizeProviderCountry(provider.headquarters);
      if (code.length > 0) {
        codes.add(code);
      }
    }
  }
  return [...codes].sort(
    (a, b) => countryDisplayName(a).localeCompare(countryDisplayName(b)) || a.localeCompare(b)
  );
}

export function activeProviderFilterCount(filters: ProviderFiltersState): number {
  return (
    (filters.enabledOnly ? 1 : 0) +
    (filters.noTraining === 'all' ? 0 : 1) +
    (filters.zdr === 'all' ? 0 : 1) +
    filters.headquarters.length
  );
}

export function hasActiveProviderFilters(filters: ProviderFiltersState): boolean {
  return activeProviderFilterCount(filters) > 0;
}
