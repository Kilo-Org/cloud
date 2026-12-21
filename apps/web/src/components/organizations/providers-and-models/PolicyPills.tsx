import { Check } from 'lucide-react';
import { TableCell } from '@/components/ui/table';
import type { ProviderOffering, ProviderRow } from './providersAndModels.types';

const PILL_BASE =
  'inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-medium leading-none';

export const BYOK_ONLY_DESCRIPTION =
  'Only serves requests through your organization’s own API key for this provider, when the key uses Kilo catalog model IDs. Its training and prompt retention badges are a best-effort summary of the provider’s published policies. Your organization’s own terms with the provider govern these requests.';

export const RETAINS_PROMPTS_DESCRIPTION =
  'Routinely stores prompts or responses after processing. “No” means zero data retention, which may still allow keeping them to prevent abuse or meet legal obligations.';

export const ZDR_DESCRIPTION =
  'Zero data retention: no routine storage of prompts or responses. Abuse prevention and legal exceptions may apply.';

export function DataPrivacyLegend() {
  return (
    <p className="text-muted-foreground text-xs">
      <strong>Data privacy:</strong> ✓ = no training or zero data retention (ZDR) reported across
      all routes. — = unknown or not guaranteed. “Safety only” allows retention for abuse
      monitoring. Legal exceptions may apply. Based on public sources. Not verified by Anaconda.
    </p>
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

export function DataPrivacyCells({
  policy,
}: {
  policy: Pick<ProviderOffering, 'trains' | 'retainsPrompts' | 'safetyRetention'>;
}) {
  return (
    <>
      <TableCell className="text-center">
        <PolicyStatus reported={!policy.trains} />
      </TableCell>
      <TableCell className="text-center">
        {!policy.retainsPrompts && policy.safetyRetention ? (
          <span
            className={`${PILL_BASE} border-status-warning-border bg-status-warning-surface text-status-warning whitespace-nowrap`}
          >
            Safety only
          </span>
        ) : (
          <PolicyStatus reported={!policy.retainsPrompts} />
        )}
      </TableCell>
    </>
  );
}

export function ProviderPolicyTags({
  provider,
  showDefaultLabel = false,
}: {
  provider: ProviderRow;
  showDefaultLabel?: boolean;
}) {
  if (provider.trains && provider.retainsPrompts) return null;
  const tag = `${PILL_BASE} border-status-success-border bg-status-success-surface text-status-success`;
  return (
    <>
      {showDefaultLabel && <span className="text-muted-foreground text-xs">Provider default:</span>}
      {!provider.trains && <span className={tag}>No training</span>}
      {!provider.retainsPrompts && (
        <span className={tag} title={ZDR_DESCRIPTION}>
          ZDR
        </span>
      )}
    </>
  );
}

export function OpenRouterRequiredTag() {
  return (
    <span
      className={`${PILL_BASE} border-border bg-muted text-muted-foreground gap-1 whitespace-nowrap`}
      title="OpenRouter required"
    >
      <img src="/logos/openrouter.svg" alt="" width={14} height={10} />
      <span className="sr-only">OpenRouter </span>required
    </span>
  );
}

/** Marks a provider that Kilo never routes to: it only serves the organization's own keys. */
export function ByokOnlyTag({
  value,
  description = BYOK_ONLY_DESCRIPTION,
}: {
  value: boolean | undefined;
  description?: string;
}) {
  if (!value) return null;
  return (
    <span
      className={`${PILL_BASE} border-border bg-muted text-muted-foreground shrink-0 whitespace-nowrap`}
      title={description}
    >
      BYOK only
    </span>
  );
}

/** Replaces both price cells of a BYOK-only offering: the provider bills the organization. */
export function ByokOnlyPriceCell() {
  return <span className="text-muted-foreground text-xs">Billed by provider</span>;
}
