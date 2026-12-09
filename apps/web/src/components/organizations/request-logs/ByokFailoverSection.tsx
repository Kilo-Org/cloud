import { getByokProviderDisplayName } from '@/lib/byok/provider-names';
import type { RequestLogByokFailoverAttempt } from '@/lib/request-logs/routing-details';
import { DetailSection, ToneBadge } from './detail-primitives';
import { formatDurationMs } from './format';
import {
  capitalize,
  gatewayName,
  isKiloCreditsFallbackAttempt,
  isPartnerFailover,
  kiloCreditsFallbackBecause,
  partnerName,
  type StepTone,
} from './routing-labels';

const OUTCOMES: Record<string, { label: string; tone: StepTone }> = {
  'failed-over': { label: 'Failed, tried next key', tone: 'rejected' },
  served: { label: 'Served', tone: 'selected' },
  failed: { label: 'Failed', tone: 'rejected' },
};

function outcomeOf(outcome: string) {
  return Object.hasOwn(OUTCOMES, outcome)
    ? OUTCOMES[outcome]
    : { label: outcome, tone: 'info' as const };
}

const PARTNER_OUTCOMES: Record<string, { label: string; tone: StepTone }> = {
  ...OUTCOMES,
  'failed-over': { label: 'Failed, fell back', tone: 'rejected' },
};

function partnerOutcomeOf(outcome: string) {
  return Object.hasOwn(PARTNER_OUTCOMES, outcome)
    ? PARTNER_OUTCOMES[outcome]
    : { label: outcome, tone: 'info' as const };
}

function partnerAttemptName(
  attempt: RequestLogByokFailoverAttempt,
  partnerInferenceProvider: string | undefined
): string {
  if (attempt.provider_type === 'partner') {
    return capitalize(partnerName(partnerInferenceProvider));
  }
  return (attempt.provider_type && gatewayName(attempt.provider_type)) ?? 'Kilo gateway';
}

function keyName(attempt: RequestLogByokFailoverAttempt): string {
  if (isKiloCreditsFallbackAttempt(attempt)) return 'Kilo credits fallback';
  return attempt.byok_provider_ids.length > 0
    ? attempt.byok_provider_ids.map(getByokProviderDisplayName).join(', ')
    : 'BYOK key';
}

/** A provider key sent through Kilo's Vercel AI Gateway route; the user's own gateway key is the gateway. */
function isThroughVercel(attempt: RequestLogByokFailoverAttempt): boolean {
  if (isKiloCreditsFallbackAttempt(attempt)) return false;
  return (
    attempt.provider_type === 'vercel' && !attempt.byok_provider_ids.includes('vercel-ai-gateway')
  );
}

const BYOK_DESCRIPTION =
  'The upstream provider returned an error, so Kilo retried with the next BYOK key in route order.';

function byokFailoverDescription(
  attempts: RequestLogByokFailoverAttempt[],
  kiloCreditsFallback: boolean | undefined,
  fallbackSource: string | undefined
): string {
  if (attempts.some(isKiloCreditsFallbackAttempt)) {
    return `${BYOK_DESCRIPTION} Every BYOK route failed, so Kilo then fell back to Kilo credits because ${kiloCreditsFallbackBecause(fallbackSource)}. Only the attempt that served is charged.`;
  }
  if (kiloCreditsFallback === false) {
    return `${BYOK_DESCRIPTION} Failover never uses Kilo credits, because falling back to Kilo credits is off for this organization.`;
  }
  if (kiloCreditsFallback === true) {
    if (fallbackSource === 'auto-model') {
      return `${BYOK_DESCRIPTION} Auto models always fall back to Kilo credits, but this request did not use it.`;
    }
    return `${BYOK_DESCRIPTION} Falling back to Kilo credits is on for this organization, but this request did not use it.`;
  }
  return `${BYOK_DESCRIPTION} Failover never uses Kilo credits.`;
}

export function ByokFailoverSection({
  attempts,
  partnerInferenceProvider,
  kiloCreditsFallback,
  kiloCreditsFallbackSource,
}: {
  attempts: RequestLogByokFailoverAttempt[];
  /** The partner a partner-first Kilo route tried first, when the routing record names it. */
  partnerInferenceProvider?: string;
  /** The organization's fall-back-to-Kilo-credits setting as the request applied it. */
  kiloCreditsFallback?: boolean;
  /** Why falling back was allowed: the organization's setting, or an auto model request. */
  kiloCreditsFallbackSource?: string;
}) {
  const partner = isPartnerFailover(attempts);
  return (
    <DetailSection
      title={partner ? 'Provider fallback' : 'BYOK failover'}
      description={
        partner
          ? `${capitalize(partnerName(partnerInferenceProvider))} returned an error, so Kilo sent the request through its own gateway instead. Both are paid with Kilo credits; only the attempt that served is charged.`
          : byokFailoverDescription(attempts, kiloCreditsFallback, kiloCreditsFallbackSource)
      }
    >
      <ol
        className="flex flex-col gap-1 rounded-md border p-2"
        aria-label={partner ? 'Provider fallback attempts' : 'BYOK failover attempts'}
      >
        {attempts.map((attempt, index) => {
          const outcome = partner ? partnerOutcomeOf(attempt.outcome) : outcomeOf(attempt.outcome);
          const fellBackToKilo =
            !partner &&
            attempt.outcome === 'failed-over' &&
            isKiloCreditsFallbackAttempt(attempts[index + 1]);
          return (
            <li
              key={`${attempt.byok_provider_ids.join('-')}-${index}`}
              className="flex items-start gap-2 text-xs"
            >
              <span className="text-muted-foreground w-5 shrink-0 pt-0.5 text-right tabular-nums">
                {index + 1}.
              </span>
              <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1">
                <span className="font-medium">
                  {partner
                    ? partnerAttemptName(attempt, partnerInferenceProvider)
                    : keyName(attempt)}
                </span>
                {!partner && isThroughVercel(attempt) && (
                  <span className="text-muted-foreground">via Vercel AI Gateway</span>
                )}
                {!partner && isKiloCreditsFallbackAttempt(attempt) && attempt.provider_type && (
                  <span className="text-muted-foreground">
                    via {gatewayName(attempt.provider_type) ?? 'Kilo gateway'}
                  </span>
                )}
                <ToneBadge tone={outcome.tone}>
                  {fellBackToKilo ? 'Failed, fell back to Kilo credits' : outcome.label}
                </ToneBadge>
                {attempt.status !== undefined && (
                  <span className="font-mono tabular-nums">HTTP {attempt.status}</span>
                )}
                {attempt.error_code && (
                  <span className="text-muted-foreground font-mono break-all">
                    {attempt.error_code}
                  </span>
                )}
              </div>
              <span className="text-muted-foreground shrink-0 pt-0.5 tabular-nums">
                {formatDurationMs(attempt.duration_ms ?? null)}
              </span>
            </li>
          );
        })}
      </ol>
    </DetailSection>
  );
}
