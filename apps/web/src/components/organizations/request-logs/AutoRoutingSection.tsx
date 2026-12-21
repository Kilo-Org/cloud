import type { RequestLogRoutingCandidate } from '@/lib/request-logs/routing-details';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import type { RequestLogDetails } from './request-log-types';
import { DetailSection, ToneBadge } from './detail-primitives';
import { ABSENT, formatCandidateCostUsd, formatCount } from './format';

const accuracyFormatter = new Intl.NumberFormat('en-US', {
  style: 'percent',
  maximumFractionDigits: 1,
});

type Decision = NonNullable<RequestLogDetails['request']['auto_routing']>;

const strategies = {
  cost_per_accuracy: 'Best accuracy per dollar',
  best_accuracy: 'Best accuracy',
  cheapest: 'Cheapest',
} satisfies Record<NonNullable<Decision['fresh_pick_mode']>, string>;

const strategyDetails = {
  cost_per_accuracy: 'Balances estimated cost, benchmark accuracy and latency.',
  best_accuracy: 'Favors the highest benchmark accuracy for this task.',
  cheapest: 'Favors the lowest estimated cost among models that meet the accuracy threshold.',
};

const strategySources = { org: 'organization', user: 'personal', default: 'default' };

function modelLabel(model: string, variant: string | null) {
  return variant ? `${model} · ${variant}` : model;
}

function decisionReason(decision: Decision) {
  if (decision.model_switched === false) return 'Kept the session model.';
  if (!decision.model_switched) return null;
  switch (decision.switch_reason) {
    case 'capability':
      return 'Switched because the session model could not handle this input.';
    case 'threshold':
      return 'Switched because the session model no longer qualified for this task.';
    case 'cost':
      // The switch compares against the configured mode, even if the fresh ranking was overridden.
      if (decision.routing_mode_setting === 'best_accuracy')
        return 'Switched for higher benchmark accuracy.';
      if (decision.routing_mode_setting)
        return 'Switched based on the estimated cost of changing models.';
      return 'The new choice met the strategy’s threshold for switching.';
    default:
      return 'Switched model or variant.';
  }
}

function DecisionSummary({
  decision,
  servedModel,
}: {
  decision: Decision;
  servedModel?: string | null;
}) {
  const task = [decision.task_type, decision.subtask_type]
    .flatMap(value =>
      value ? [value.charAt(0).toUpperCase() + value.slice(1).replaceAll('_', ' ')] : []
    )
    .join(' → ');
  const selected =
    decision.picked_model && modelLabel(decision.picked_model, decision.picked_variant);
  const fresh =
    decision.fresh_pick_model && modelLabel(decision.fresh_pick_model, decision.fresh_pick_variant);
  const reason = decisionReason(decision);
  const fallback = decision.routing_outcome === 'fallback';
  const mode = decision.fresh_pick_mode;
  const configured = decision.routing_mode_setting;
  const source = decision.routing_mode_source;
  return (
    <div className="flex flex-col gap-1.5 text-sm">
      {selected && (
        <p>
          Router pick: <span className="font-mono text-xs break-all">{selected}</span>
        </p>
      )}
      {fresh && fresh !== selected && (
        <p>
          Fresh pick: <span className="font-mono text-xs break-all">{fresh}</span>{' '}
          <span className="text-muted-foreground text-xs">(before deciding whether to switch)</span>
        </p>
      )}
      {decision.routing_outcome === 'unavailable' && <p>Auto routing was unavailable.</p>}
      {decision.routing_outcome === 'auto' && !selected && !fresh && (
        <p>The gateway used the Auto route.</p>
      )}
      {fallback && (
        <p>
          The gateway used a fallback
          {servedModel && (
            <>
              : <span className="font-mono text-xs break-all">{servedModel}</span>
            </>
          )}
          .
        </p>
      )}
      {!fallback && selected && servedModel && servedModel !== decision.picked_model && (
        <p>
          Served model: <span className="font-mono text-xs break-all">{servedModel}</span>
        </p>
      )}
      {task && (
        <p>
          <span className="text-muted-foreground">Task: </span>
          {task}
        </p>
      )}
      {mode && (
        <p>
          <span className="text-muted-foreground">Strategy: </span>
          {strategies[mode]}
          {!decision.routing_mode_override && (
            <span className="text-muted-foreground block text-xs">{strategyDetails[mode]}</span>
          )}
        </p>
      )}
      {decision.routing_mode_override && configured && configured !== mode && (
        <p>
          <span className="text-muted-foreground">Configured strategy: </span>
          {strategies[configured]}
          {source && ` (${strategySources[source]})`}
        </p>
      )}
      {decision.routing_mode_override === 'low_confidence' && (
        <p>Auto prioritized accuracy because confidence in the task classification was low.</p>
      )}
      {decision.routing_mode_override === 'no_candidate_meets_threshold' && (
        <p>No candidate met the accuracy threshold, so Auto prioritized accuracy.</p>
      )}
      {reason && <p>{reason}</p>}
    </div>
  );
}

export function AutoRoutingSection({
  decision,
  servedModel,
  candidates = [],
}: {
  decision?: Decision | null;
  servedModel?: string | null;
  candidates?: RequestLogRoutingCandidate[];
}) {
  const total = decision?.routing_candidate_count;
  if (
    !candidates.length &&
    !decision?.picked_model &&
    !decision?.fresh_pick_model &&
    !decision?.routing_outcome &&
    !decision?.fresh_pick_mode &&
    decision?.model_switched == null
  )
    return null;
  return (
    <DetailSection title="Auto routing">
      {decision && <DecisionSummary decision={decision} servedModel={servedModel} />}
      {candidates.length > 0 && (
        <div className="flex min-w-0 flex-col gap-2">
          <Table aria-label="Auto routing candidates" className="table-fixed text-xs">
            <TableHeader>
              <TableRow className="h-9">
                <TableHead className="h-9 px-1">Model</TableHead>
                <TableHead className="h-9 w-[27%] px-1 text-right whitespace-normal">
                  Benchmark accuracy
                </TableHead>
                <TableHead className="h-9 w-[29%] px-1 text-right whitespace-normal">
                  Estimated cost
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {candidates.map((candidate, index) => {
                const picked =
                  candidate.model === decision?.picked_model &&
                  candidate.variant === decision.picked_variant;
                const fresh =
                  candidate.model === decision?.fresh_pick_model &&
                  candidate.variant === decision.fresh_pick_variant;
                return (
                  <TableRow
                    key={`${candidate.model}-${candidate.variant}-${index}`}
                    className="h-10"
                  >
                    <TableCell className="px-1 py-2">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-mono text-xs break-all">
                          {modelLabel(candidate.model, candidate.variant)}
                        </span>
                        {picked ? (
                          <ToneBadge tone="selected">Router pick</ToneBadge>
                        ) : (
                          fresh && <ToneBadge tone="info">Fresh pick</ToneBadge>
                        )}
                      </div>
                    </TableCell>
                    <TableCell className="px-1 py-2 text-right tabular-nums">
                      {accuracyFormatter.format(candidate.accuracy)}
                    </TableCell>
                    <TableCell className="px-1 py-2 text-right tabular-nums break-all">
                      {candidate.estimatedRequestCostUsd === null
                        ? ABSENT
                        : formatCandidateCostUsd(candidate.estimatedRequestCostUsd)}
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
          <p className="text-muted-foreground text-xs">
            {total != null &&
              total > candidates.length &&
              `Showing ${formatCount(candidates.length)} of ${formatCount(total)} candidates. `}
            Accuracy is measured on similar tasks. Cost estimates are for this request, not billed
            amounts.
          </p>
        </div>
      )}
    </DetailSection>
  );
}
