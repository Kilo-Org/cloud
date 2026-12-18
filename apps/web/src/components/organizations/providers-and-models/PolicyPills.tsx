import type { PolicyPillVariant } from '@/components/organizations/providers-and-models/providersAndModels.types';

const PILL_BASE =
  'inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-medium leading-none';

export const BYOK_ONLY_DESCRIPTION =
  'Only serves requests through your organization’s own API key for this provider, when the key uses Kilo catalog model IDs. Its training and prompt retention badges are a best-effort summary of the provider’s published policies. Your organization’s own terms with the provider govern these requests.';

export const RETAINS_PROMPTS_DESCRIPTION =
  'Routinely stores prompts or responses after processing. “No” means zero data retention, which may still allow keeping them to prevent abuse or meet legal obligations.';

export function PromptRetentionLegend() {
  return (
    <p className="text-muted-foreground text-xs">
      <strong>Prompt retention:</strong> “Yes”: routine storage of prompts or responses. “Safety
      only”: abuse monitoring. “No”: reported zero retention, with legal exceptions. Based on public
      sources. Not verified by Anaconda.
    </p>
  );
}

type PolicyPillProps =
  | { value: boolean; variant: 'trains' }
  | { value: boolean; variant: 'retainsPrompts'; safetyRetention: boolean };

export function PolicyPill(props: PolicyPillProps) {
  const { value, variant } = props;
  if (!value) {
    if (props.variant === 'retainsPrompts' && props.safetyRetention) {
      return (
        <span
          className={`${PILL_BASE} border-yellow-500/30 bg-yellow-500/15 whitespace-nowrap text-yellow-300`}
        >
          Safety only
        </span>
      );
    }
    return <span className={`${PILL_BASE} border-border bg-muted text-muted-foreground`}>No</span>;
  }

  if (variant === 'trains') {
    return <span className={`${PILL_BASE} border-red-500/30 bg-red-500/15 text-red-300`}>Yes</span>;
  }

  return (
    <span className={`${PILL_BASE} border-orange-500/30 bg-orange-500/15 text-orange-300`}>
      Yes
    </span>
  );
}

export function ProviderPolicyTag({
  value,
  variant,
}: {
  value: boolean;
  variant: PolicyPillVariant;
}) {
  if (!value) return null;

  if (variant === 'trains') {
    return (
      <span className={`${PILL_BASE} border-red-500/30 bg-red-500/15 text-red-300`}>Trains</span>
    );
  }

  return (
    <span
      className={`${PILL_BASE} border-orange-500/30 bg-orange-500/15 text-orange-300`}
      title={RETAINS_PROMPTS_DESCRIPTION}
    >
      Retains
    </span>
  );
}

export function OpenRouterRequiredTag() {
  return (
    <span
      className={`${PILL_BASE} border-border bg-muted text-muted-foreground gap-1 whitespace-nowrap`}
      title="OpenRouter required"
    >
      <span
        aria-hidden="true"
        className="size-3 bg-current mask-[url(/logos/openrouter.svg)] mask-contain mask-no-repeat"
      />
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
