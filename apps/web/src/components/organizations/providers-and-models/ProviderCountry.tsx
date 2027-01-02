import { countryName, isCountryCode } from '@/lib/country-name';
import type { ProviderRow } from './providersAndModels.types';

function countryCode(value: string) {
  return isCountryCode(value) ? value.toUpperCase() : value;
}

function sortedCountries(countries: readonly string[]) {
  return [...new Set(countries.map(countryCode))].sort((a, b) =>
    countryName(a).localeCompare(countryName(b))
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
  if (!isCountryCode(country)) return <>{country}</>;
  const regionalIndicatorOffset = 0x1f1e6 - 'A'.charCodeAt(0);
  const flag = String.fromCodePoint(
    regionalIndicatorOffset + country.charCodeAt(0),
    regionalIndicatorOffset + country.charCodeAt(1)
  );
  return (
    <span className="whitespace-nowrap">
      <span aria-hidden="true">{flag}</span> {countryName(country)}
    </span>
  );
}
