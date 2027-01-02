import { Check, ChevronDown, KeyRound } from 'lucide-react';
import { useId, useState, type ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { TableCell } from '@/components/ui/table';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import { InferenceRegionFlags } from './InferenceRegionFlags';
import type { OrganizationDataRegion } from '@kilocode/db/schema-types';
import { ORGANIZATION_DATA_REGION_NAMES } from '@kilocode/web-shared/lib/ai-gateway/gateway-config';
import type { OfferingPricing, ProviderOffering, ProviderRow } from './providersAndModels.types';

const PILL_BASE =
  'inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-medium leading-none';

export const BYOK_ONLY_DESCRIPTION =
  'Needs your organization’s own API key for the provider. Your agreement with the provider decides how it handles your data.';

export const RETAINS_PROMPTS_DESCRIPTION =
  'Routinely stores prompts or responses after processing. “No” means zero data retention, which may still allow keeping them to prevent abuse or meet legal obligations.';

export const ZDR_DESCRIPTION =
  'Zero data retention: the provider does not routinely store prompts or responses. Exceptions may apply for abuse prevention or legal reasons.';

export function DataPrivacyLegend() {
  return (
    <p className="text-muted-foreground text-xs">
      <strong>Data privacy:</strong> <span className="max-md:hidden">✓</span>
      <span className="md:hidden">A badge</span> means the provider reports this protection.{' '}
      <span className="max-md:hidden">A dash</span>
      <span className="md:hidden">No badge</span> means unknown or not guaranteed. ZDR means zero
      data retention. “Safety only” means data may be kept to monitor abuse.{' '}
      <span className="md:hidden">Both include no training. </span>Legal exceptions may apply. Based
      on public sources. Not verified by Anaconda.
    </p>
  );
}

/** Says which prices a details dialog shows, for organizations that can set an inference region. */
export function RegionalPricingLegend({ region }: { region: OrganizationDataRegion | null }) {
  return (
    <p className="text-muted-foreground text-xs">
      <strong>Prices:</strong>{' '}
      {region
        ? `for your organization’s inference region, ${ORGANIZATION_DATA_REGION_NAMES[region]}.`
        : 'for global inference. A percentage next to a region is how much more it costs if you select it as the inference region in Advanced policies.'}
    </p>
  );
}

const LIST_PRIVACY_SCOPE = {
  models:
    '✓ or a badge means every enabled provider that serves the model with Kilo credits reports the protection. A dash or no badge means it is not guaranteed. This does not cover providers allowed only by a group policy, or requests with your own API key, where your agreement with the provider applies.',
  providers:
    '✓ or a badge means the protection is reported for every model of the provider that is enabled or will be enabled automatically. A dash or no badge means it is not guaranteed. This can change when more models are enabled.',
  'group-providers':
    '✓ or a badge means the protection is reported for every model the provider offers. A dash or no badge means it is not guaranteed.',
};

/** Explains the privacy columns of the Models and Providers lists. */
export function ListPrivacyDescription({
  list,
}: {
  list: 'models' | 'providers' | 'group-providers';
}) {
  return (
    <>
      <p>
        <strong className="text-foreground font-medium">No training:</strong> the provider does not
        use prompts or responses to train models.{' '}
        <strong className="text-foreground font-medium">ZDR (zero data retention):</strong> the
        provider does not routinely store them or use them for training. “Safety only” means they
        may be kept to monitor abuse, but not for training. Legal exceptions may apply.
      </p>
      <p>{LIST_PRIVACY_SCOPE[list]} Based on public sources. Not verified by Anaconda.</p>
    </>
  );
}

/** Collapses the policy help behind a button, so it does not push the list away. */
export function PolicyExplanation({ children }: { children: ReactNode }) {
  const id = useId();
  const [expanded, setExpanded] = useState(false);
  return (
    <>
      <Button
        type="button"
        variant="link"
        // The default size's custom height utility would override `h-11`.
        size={null}
        className="h-11 md:h-8"
        aria-expanded={expanded}
        aria-controls={id}
        onClick={() => setExpanded(current => !current)}
      >
        About these policies
        <ChevronDown
          aria-hidden="true"
          className={cn(
            'transition-transform motion-reduce:transition-none',
            expanded && 'rotate-180'
          )}
        />
      </Button>
      <div id={id} hidden={!expanded} className="max-w-prose space-y-2">
        {children}
      </div>
    </>
  );
}

function PolicyStatus({ reported }: { reported: boolean }) {
  return (
    <>
      <span className="sr-only">{reported ? 'Reported' : 'Not guaranteed'}</span>
      {reported ? (
        <Check aria-hidden="true" className="text-status-success-icon mx-auto size-4" />
      ) : (
        <span aria-hidden="true" className="text-muted-foreground">
          —
        </span>
      )}
    </>
  );
}

function SafetyOnlyPill() {
  return (
    <span
      className={`${PILL_BASE} border-status-warning-border bg-status-warning-surface text-status-warning whitespace-nowrap`}
    >
      Safety only
    </span>
  );
}

export function DataPrivacyCells({
  policy,
  className,
}: {
  policy: Pick<ProviderOffering, 'noTraining' | 'zdr'> &
    Partial<Pick<ProviderOffering, 'safetyRetention'>>;
  className?: string;
}) {
  return (
    <>
      <TableCell className={cn('text-center', className)}>
        <PolicyStatus reported={policy.noTraining} />
      </TableCell>
      <TableCell className={cn('text-center', className)}>
        {policy.zdr && policy.safetyRetention ? (
          <SafetyOnlyPill />
        ) : (
          <PolicyStatus reported={policy.zdr} />
        )}
      </TableCell>
    </>
  );
}

export function ProviderPolicyTags({
  provider,
  showScope = false,
}: {
  provider: Pick<ProviderRow, 'noTraining' | 'zdr' | 'safetyRetention'>;
  showScope?: boolean;
}) {
  if (!provider.noTraining && !provider.zdr) return null;
  const tag = `${PILL_BASE} border-status-success-border bg-status-success-surface text-status-success`;
  return (
    <>
      {showScope && <span className="text-muted-foreground text-xs">Enabled models:</span>}
      {provider.noTraining && (!provider.zdr || showScope) && (
        // ZDR and "Safety only" both imply no training.
        <span className={cn(tag, provider.zdr && 'max-md:hidden')}>No training</span>
      )}
      {provider.zdr &&
        (provider.safetyRetention ? (
          <SafetyOnlyPill />
        ) : (
          <span className={tag} title={ZDR_DESCRIPTION}>
            ZDR
          </span>
        ))}
    </>
  );
}

function RequirementIcon({
  label,
  description,
  children,
}: {
  label: string;
  description?: string;
  children: ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span
          tabIndex={0}
          role="img"
          aria-label={label}
          className="text-muted-foreground focus-visible:ring-ring inline-flex size-5 cursor-help items-center justify-center rounded-xs focus-visible:ring-2"
          onClick={event => event.preventDefault()}
        >
          {children}
        </span>
      </TooltipTrigger>
      {/* Above the group policy drawer. */}
      <TooltipContent className="z-[90] max-w-xs">
        {label}
        {description && `. ${description}`}
      </TooltipContent>
    </Tooltip>
  );
}

export function RouteRequirements({
  openRouter,
  byok,
  byokDescription = BYOK_ONLY_DESCRIPTION,
}: {
  openRouter?: boolean;
  byok?: boolean;
  byokDescription?: string;
}) {
  if (!openRouter && !byok) return null;
  return (
    <span className="inline-flex shrink-0 items-center gap-1">
      {openRouter && (
        <RequirementIcon label="OpenRouter required">
          <img src="/logos/openrouter.svg" alt="" width={16} height={12} />
        </RequirementIcon>
      )}
      {byok && (
        <RequirementIcon label="BYOK required" description={byokDescription}>
          <KeyRound aria-hidden="true" className="size-4" />
        </RequirementIcon>
      )}
    </span>
  );
}

// Lets a long price such as "$0.000075/second" wrap before its unit instead of widening the column.
function OfferingPrice({ price }: { price: string }) {
  const unitIndex = price.indexOf('/');
  if (unitIndex === -1 || price.endsWith('/1M')) return price;
  return (
    <>
      {price.slice(0, unitIndex)}
      <wbr />
      {price.slice(unitIndex)}
    </>
  );
}

type PricedOffering = OfferingPricing &
  Pick<ProviderOffering, 'inferenceRegions' | 'regionalPrices'>;

/** The prices to show, or the text that replaces them. */
function getShownPrices(
  offering: PricedOffering,
  byok: boolean | undefined,
  region: OrganizationDataRegion | null
): OfferingPricing | string {
  // The inference region does not apply to the organization's own keys.
  if (byok) return 'Billed by provider';
  if (!region) return offering;
  if (!offering.inferenceRegions.includes(region)) {
    return `Not available in ${ORGANIZATION_DATA_REGION_NAMES[region]}`;
  }
  return offering.regionalPrices?.[region] ?? offering;
}

export function OfferingPriceCells({
  offering,
  byok,
  region,
  className,
}: {
  offering: PricedOffering;
  byok?: boolean;
  /** The organization's inference region. */
  region: OrganizationDataRegion | null;
  className?: string;
}) {
  const pricing = getShownPrices(offering, byok, region);
  if (typeof pricing === 'string')
    return (
      <TableCell
        colSpan={2}
        className={cn('text-muted-foreground min-w-28 text-right text-xs', className)}
      >
        {pricing}
      </TableCell>
    );
  return (
    <>
      <TableCell className={cn('text-right tabular-nums', className)}>
        <OfferingPrice price={pricing.promptPrice} />
      </TableCell>
      <TableCell className={cn('text-right tabular-nums', className)}>
        <OfferingPrice price={pricing.completionPrice} />
      </TableCell>
    </>
  );
}

/** The price, privacy and region cells of a details dialog, stacked for small screens. */
export function OfferingSummary({
  offering,
  byok,
  region,
  showRegions,
}: {
  offering: PricedOffering & Pick<ProviderOffering, 'noTraining' | 'zdr' | 'safetyRetention'>;
  byok?: boolean;
  region: OrganizationDataRegion | null;
  showRegions: boolean;
}) {
  const pricing = getShownPrices(offering, byok, region);
  return (
    <div className="mt-1 space-y-1.5 md:hidden">
      <div className="text-muted-foreground text-xs font-normal whitespace-normal tabular-nums">
        {typeof pricing === 'string' ? (
          pricing
        ) : (
          <>
            In <OfferingPrice price={pricing.promptPrice} /> • Out{' '}
            <OfferingPrice price={pricing.completionPrice} />
          </>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-1.5 empty:hidden">
        <ProviderPolicyTags provider={offering} />
        {showRegions && offering.inferenceRegions.length > 0 && (
          <InferenceRegionFlags
            regions={offering.inferenceRegions}
            prices={byok ? undefined : offering.regionalPrices}
          />
        )}
      </div>
    </div>
  );
}
