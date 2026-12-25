import { Check, ChevronDown, KeyRound } from 'lucide-react';
import { useId, useState, type ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { TableCell } from '@/components/ui/table';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import { InferenceRegionFlags } from './InferenceRegionFlags';
import type { OfferingPricing, ProviderOffering, ProviderRow } from './providersAndModels.types';

const PILL_BASE =
  'inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-medium leading-none';

export const BYOK_ONLY_DESCRIPTION =
  'Use your organization’s own API key with Kilo catalog model IDs. Privacy badges summarize published policies. Your agreement with the provider governs these requests.';

export const RETAINS_PROMPTS_DESCRIPTION =
  'Routinely stores prompts or responses after processing. “No” means zero data retention, which may still allow keeping them to prevent abuse or meet legal obligations.';

export const ZDR_DESCRIPTION =
  'Zero data retention: no routine storage of prompts or responses. Abuse prevention and legal exceptions may apply.';

export function DataPrivacyLegend() {
  return (
    <p className="text-muted-foreground text-xs">
      <strong>Data privacy:</strong> <span className="max-md:hidden">✓</span>
      <span className="md:hidden">A badge</span> means the protection applies on every route.{' '}
      <span className="max-md:hidden">A dash</span>
      <span className="md:hidden">No badge</span> means unknown or not guaranteed. ZDR means zero
      data retention<span className="md:hidden"> and includes no training</span>. “Safety only”
      allows retention for abuse monitoring. Legal exceptions may apply. Based on public sources.
      Not verified by Anaconda.
    </p>
  );
}

const LIST_PRIVACY_SCOPE = {
  models:
    '✓ or a badge means every enabled provider of the model reports the protection, so it applies whichever one serves a request with Kilo credits. Group policies can grant access to other providers. BYOK-only providers do not count: your agreement with the provider governs requests with your own key. A dash or no badge means at least one counted provider does not report it, there is none to count, or the model is a router that picks a provider per request.',
  providers:
    '✓ or a badge means the protection is reported for every enabled model of the provider, including models that enable on the next sync. A dash or no badge means it is not reported for at least one, or no model is enabled. Enabling a model, or a new model that is enabled by default, can change this.',
  'group-providers':
    '✓ or a badge means the protection is reported for every model the provider offers, because granting a provider grants them all. A dash or no badge means it is not reported for at least one.',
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
        provider does not routinely store them, so it does not train on them either. “Safety only”
        means they may be kept for abuse monitoring. Legal exceptions may apply.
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
  // ZDR implies no training. "Safety only" does not mention ZDR, so it keeps the tag.
  const impliedByZdr = provider.zdr && !provider.safetyRetention;
  const tag = `${PILL_BASE} border-status-success-border bg-status-success-surface text-status-success`;
  return (
    <>
      {showScope && <span className="text-muted-foreground text-xs">Enabled models:</span>}
      {provider.noTraining && (!impliedByZdr || showScope) && (
        <span className={cn(tag, impliedByZdr && 'max-md:hidden')}>No training</span>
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

export function OfferingPriceCells({
  pricing,
  byok,
  className,
}: {
  pricing: OfferingPricing;
  byok?: boolean;
  className?: string;
}) {
  if (byok)
    return (
      <TableCell
        colSpan={2}
        className={cn('text-muted-foreground text-right text-xs whitespace-nowrap', className)}
      >
        Billed by provider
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
  showRegions,
}: {
  offering: OfferingPricing &
    Pick<ProviderOffering, 'noTraining' | 'zdr' | 'safetyRetention' | 'inferenceRegions'>;
  byok?: boolean;
  showRegions: boolean;
}) {
  return (
    <div className="mt-1 space-y-1.5 md:hidden">
      <div className="text-muted-foreground text-xs font-normal whitespace-normal tabular-nums">
        {byok ? (
          'Billed by provider'
        ) : (
          <>
            In <OfferingPrice price={offering.promptPrice} /> • Out{' '}
            <OfferingPrice price={offering.completionPrice} />
          </>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-1.5 empty:hidden">
        <ProviderPolicyTags provider={offering} />
        {showRegions && offering.inferenceRegions.length > 0 && (
          <InferenceRegionFlags regions={offering.inferenceRegions} />
        )}
      </div>
    </div>
  );
}
