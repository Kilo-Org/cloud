import { sortUniqueStrings } from './allowLists.domain';
import type { ProviderLocations } from './providerLocations';

export function ProviderLocationDetails({
  providers,
  forModel = false,
}: {
  providers: readonly ProviderLocations[];
  forModel?: boolean;
}) {
  const headquarters = sortUniqueStrings(
    providers.flatMap(provider => provider.headquarters ?? [])
  );
  const datacenters = sortUniqueStrings(providers.flatMap(provider => provider.datacenters ?? []));
  return (
    <>
      {headquarters.length > 0 && (
        <div className="text-muted-foreground text-xs">
          {forModel ? 'Provider headquarters' : 'Headquarters'}:{' '}
          <span className="text-foreground">{headquarters.join(', ')}</span>
        </div>
      )}
      {datacenters.length > 0 && (
        <div className="text-muted-foreground text-xs">
          {forModel ? 'Provider datacenters' : 'Datacenters'}:{' '}
          <span className="text-foreground">{datacenters.join(', ')}</span>
        </div>
      )}
    </>
  );
}
