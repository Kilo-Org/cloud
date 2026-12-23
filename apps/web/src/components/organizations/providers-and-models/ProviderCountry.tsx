import { COUNTRY_NAMES, getCountryDisplayName } from '@/components/models/util';
import type { ProviderRow } from './providersAndModels.types';

function countryCode(value: string) {
  const code = value.toUpperCase();
  return Object.hasOwn(COUNTRY_NAMES, code) ? code : value;
}

function sortedCountries(countries: readonly string[]) {
  return [...new Set(countries.map(countryCode))].sort((a, b) =>
    getCountryDisplayName(a).localeCompare(getCountryDisplayName(b))
  );
}

export function headquartersOptions(rows: ReadonlyArray<Pick<ProviderRow, 'headquarters'>>) {
  return sortedCountries(rows.flatMap(row => row.headquarters || []));
}

export function matchesHeadquarters(
  { headquarters }: Pick<ProviderRow, 'headquarters'>,
  selected: readonly string[]
) {
  return selected.length === 0 || (!!headquarters && selected.includes(countryCode(headquarters)));
}

export function ProviderCountry({ code }: { code: string }) {
  const country = countryCode(code);
  if (!Object.hasOwn(COUNTRY_NAMES, country)) return <>{country}</>;
  const regionalIndicatorOffset = 0x1f1e6 - 'A'.charCodeAt(0);
  const flag = String.fromCodePoint(
    regionalIndicatorOffset + country.charCodeAt(0),
    regionalIndicatorOffset + country.charCodeAt(1)
  );
  return (
    <span className="whitespace-nowrap">
      <span aria-hidden="true">{flag}</span> {getCountryDisplayName(country)}
    </span>
  );
}
