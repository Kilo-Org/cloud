import type { OrganizationDataRegion } from '@kilocode/db/schema-types';
import { ORGANIZATION_DATA_REGION_NAMES } from '@kilocode/web-shared/lib/ai-gateway/gateway-config';
import { cn } from '@/lib/utils';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import type { OfferingRegionalPrices } from './providersAndModels.types';

const REGION_FLAGS = {
  us: '🇺🇸',
  eu: '🇪🇺',
  au: '🇦🇺',
  jp: '🇯🇵',
} as const satisfies Record<OrganizationDataRegion, string>;

function RegionFlag({ region }: { region: OrganizationDataRegion }) {
  return (
    <>
      <span aria-hidden="true" className="text-base">
        {REGION_FLAGS[region]}
      </span>
      <span className="sr-only">{ORGANIZATION_DATA_REGION_NAMES[region]}</span>
    </>
  );
}

export function InferenceRegionFlags({
  regions,
  prices,
}: {
  regions: ReadonlyArray<OrganizationDataRegion>;
  /** Adds the surcharge to the regions that cost more than global inference. */
  prices?: OfferingRegionalPrices;
}) {
  if (regions.length === 0) {
    return <span className="text-muted-foreground">—</span>;
  }
  const hasSurcharges = regions.some(region => (prices?.[region]?.surchargePercent ?? 0) > 0);
  return (
    <ul
      // Table columns shrink to one flag per line, so reserve room for two with their surcharges.
      className={cn(
        'flex flex-wrap items-center justify-center gap-x-1.5',
        hasSurcharges && regions.length > 1 && 'md:min-w-30'
      )}
      aria-label="Inference regions"
    >
      {regions.map(region => {
        const price = prices?.[region];
        if (!price || price.surchargePercent <= 0) {
          return (
            <li key={region} title={ORGANIZATION_DATA_REGION_NAMES[region]}>
              <RegionFlag region={region} />
            </li>
          );
        }
        return (
          <li key={region}>
            <Tooltip>
              <TooltipTrigger asChild>
                <span
                  tabIndex={0}
                  className="focus-visible:ring-ring inline-flex cursor-help items-center gap-0.5 rounded-xs whitespace-nowrap focus-visible:ring-2"
                >
                  <RegionFlag region={region} />
                  <span className="text-muted-foreground text-xs tabular-nums">
                    +{price.surchargePercent}%
                  </span>
                </span>
              </TooltipTrigger>
              {/* Above the group policy drawer. */}
              <TooltipContent className="z-[90] max-w-xs">
                {ORGANIZATION_DATA_REGION_NAMES[region]}: in {price.promptPrice}, out{' '}
                {price.completionPrice}
              </TooltipContent>
            </Tooltip>
          </li>
        );
      })}
    </ul>
  );
}
