import type { NormalizedProvider } from '@kilocode/db/schema-types';
import { getCountryDisplayName } from '@/components/models/util';
import { sortUniqueStrings } from './allowLists.domain';

export type ProviderLocations = {
  headquarters?: string[];
  datacenters?: string[];
};

export function providerLocations(
  provider: Pick<NormalizedProvider, 'headquarters' | 'headquartersCountries' | 'datacenters'>
) {
  // Older snapshots have only the single headquarters field.
  const headquarters =
    provider.headquartersCountries ?? (provider.headquarters ? [provider.headquarters] : []);
  return {
    headquarters: headquarters.map(getCountryDisplayName),
    datacenters: provider.datacenters?.map(getCountryDisplayName),
  };
}

export function locationNames(provider: ProviderLocations) {
  return [...(provider.headquarters ?? []), ...(provider.datacenters ?? [])];
}

export function locationOptions(providers: readonly ProviderLocations[]) {
  return sortUniqueStrings(providers.flatMap(locationNames));
}
