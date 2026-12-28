import { OPENAI_CHATGPT_PROVIDER_ID } from '@kilocode/app-shared/byok-credentials';
import { getByokProviderDisplayName } from '@/lib/byok/provider-names';
import type { RouteFailoverAttempt } from '@kilocode/web-shared/lib/ai-gateway/providers/routing-decision';
import type { RequestLogRouteFailoverAttempt } from '@/lib/request-logs/routing-details';
import { capitalize } from '@/lib/utils';
import { DetailSection, ToneBadge } from './detail-primitives';
import { formatDurationMs } from './format';
import {
  gatewayName,
  isKiloCreditsFallbackAttempt,
  isPartnerFailover,
  kiloCreditsFallbackBecause,
  kiloCreditsFallbackScope,
  partnerName,
  type StepTone,
} from './routing-labels';

type FailoverOutcome = RouteFailoverAttempt['outcome'];

const OUTCOMES: Record<FailoverOutcome, { label: string; tone: StepTone }> = {
  'failed-over': { label: 'Failed, tried next key', tone: 'rejected' },
  served: { label: 'Served', tone: 'selected' },
  failed: { label: 'Failed', tone: 'rejected' },
};

function outcomeOf(outcome: string) {
  return Object.hasOwn(OUTCOMES, outcome)
    ? OUTCOMES[outcome as FailoverOutcome]
    : { label: outcome, tone: 'info' as const };
}

const PARTNER_OUTCOMES: Record<FailoverOutcome, { label: string; tone: StepTone }> = {
  ...OUTCOMES,
  'failed-over': { label: 'Failed, fell back', tone: 'rejected' },
};

function partnerOutcomeOf(outcome: string) {
  return Object.hasOwn(PARTNER_OUTCOMES, outcome)
    ? PARTNER_OUTCOMES[outcome as FailoverOutcome]
    : { label: outcome, tone: 'info' as const };
}

function partnerAttemptName(
  attempt: RequestLogRouteFailoverAttempt,
  partnerInferenceProvider: string | undefined
): string {
  if (attempt.provider_type === 'partner') {
    return capitalize(partnerName(partnerInferenceProvider));
  }
  return (attempt.provider_type && gatewayName(attempt.provider_type)) ?? 'Kilo gateway';
}

function keyName(attempt: RequestLogRouteFailoverAttempt): string {
  if (isKiloCreditsFallbackAttempt(attempt)) return 'Kilo credits fallback';
  if (attempt.provider_type === OPENAI_CHATGPT_PROVIDER_ID) return 'ChatGPT connection';
  if (attempt.provider_type === 'claude-billing') return 'Claude organization';
  return attempt.byok_provider_ids.length > 0
    ? attempt.byok_provider_ids.map(getByokProviderDisplayName).join(', ')
    : 'BYOK key';
}

/** A provider key sent through Kilo's Vercel AI Gateway route; the user's own gateway key is the gateway. */
function isThroughVercel(attempt: RequestLogRouteFailoverAttempt): boolean {
  if (isKiloCreditsFallbackAttempt(attempt)) return false;
  return (
    attempt.provider_type === 'vercel' && !attempt.byok_provider_ids.includes('vercel-ai-gateway')
  );
}

const BYOK_DESCRIPTION =
  'The upstream provider returned an error, so Kilo retried with the next BYOK key in route order.';

const ROUTE_DESCRIPTION =
  'The upstream provider returned an error, so Kilo retried with the next route in order.';

function byokFailoverDescription(
  attempts: RequestLogRouteFailoverAttempt[],
  kiloCreditsFallback: boolean | undefined,
  fallbackSource: string | undefined,
  ownerType: string | null | undefined
): string {
  const scope = kiloCreditsFallbackScope(ownerType);
  if (attempts.some(isKiloCreditsFallbackAttempt)) {
    const outcome =
      attempts.at(-1)?.outcome === 'served'
        ? 'Only the attempt that served is charged.'
        : 'The Kilo credits fallback failed too, so nothing was served.';
    return `${ROUTE_DESCRIPTION} Every configured route failed, so Kilo then fell back to Kilo credits because ${kiloCreditsFallbackBecause(fallbackSource, ownerType)}. ${outcome}`;
  }
  if (kiloCreditsFallback === false) {
    return `${BYOK_DESCRIPTION} Failover never uses Kilo credits, because falling back to Kilo credits is off ${scope}.`;
  }
  if (kiloCreditsFallback === true) {
    if (fallbackSource === 'auto-model') {
      return `${BYOK_DESCRIPTION} Auto models always fall back to Kilo credits, but this request did not use it.`;
    }
    return `${BYOK_DESCRIPTION} Falling back to Kilo credits is on ${scope}, but this request did not use it.`;
  }
  return `${BYOK_DESCRIPTION} Failover never uses Kilo credits.`;
}

function partnerFallbackDescription(
  attempts: RequestLogRouteFailoverAttempt[],
  partnerInferenceProvider: string | undefined
): string {
  const intro = `${capitalize(partnerName(partnerInferenceProvider))} returned an error, so Kilo sent the request through its own gateway instead. Both are paid with Kilo credits;`;
  return attempts.at(-1)?.outcome === 'served'
    ? `${intro} only the attempt that served is charged.`
    : `${intro} the gateway failed too, so nothing was served.`;
}

export function RouteFailoverSection({
  attempts,
  partnerInferenceProvider,
  kiloCreditsFallback,
  kiloCreditsFallbackSource,
  ownerType,
}: {
  attempts: RequestLogRouteFailoverAttempt[];
  /** The partner a partner-first Kilo route tried first, when the routing record names it. */
  partnerInferenceProvider?: string;
  /** The owner's fall-back-to-Kilo-credits setting as the request applied it. */
  kiloCreditsFallback?: boolean;
  /** Why falling back was allowed: the owner's setting, or an auto model request. */
  kiloCreditsFallbackSource?: string;
  /** The record's `owner_type`, which decides whose setting the descriptions name. */
  ownerType?: string | null;
}) {
  const partner = isPartnerFailover(attempts);
  return (
    <DetailSection
      title={partner ? 'Provider fallback' : 'BYOK failover'}
      description={
        partner
          ? partnerFallbackDescription(attempts, partnerInferenceProvider)
          : byokFailoverDescription(
              attempts,
              kiloCreditsFallback,
              kiloCreditsFallbackSource,
              ownerType
            )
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
