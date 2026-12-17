'use client';

import { useState } from 'react';
import { ChevronDown, LoaderCircle, Sparkle, X } from 'lucide-react';
import type {
  AutoModelPreviewAttributes,
  AutoModelPreviewCandidate,
  AutoModelPreviewComparisonsMeta,
  AutoModelPreviewProfile,
  AutoModelPreviewResult,
  AutoModelPreviewRisk,
  AutoModelPreviewTaskFit,
} from '@kilocode/auto-routing-contracts';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { formatEstimatedCost } from '@/lib/auto-model-preview/model-utils';
import { thinkingEffortLabel } from '@/lib/code-reviews/core/model-variants';
import { cn } from '@/lib/utils';
import type { AutoModelPreviewController } from './useAutoModelPreview';

const NOT_AVAILABLE = 'Not available.';

function profileLabel(profile: AutoModelPreviewProfile): string {
  return profile === 'frontier' ? 'Auto Frontier' : 'Auto Efficient';
}

function fitLabel(fit: AutoModelPreviewTaskFit | null): string {
  if (fit === null) return NOT_AVAILABLE;
  if (fit === 'meets_threshold') return 'Meets threshold';
  if (fit === 'below_threshold') return 'Below threshold';
  if (fit === 'very_high') return 'Very high';
  if (fit === 'high') return 'High';
  if (fit === 'medium') return 'Medium';
  return 'Low';
}

function formatTableBuildTime(isoString: string | null | undefined): string | null {
  if (!isoString) return null;
  const parsed = new Date(isoString);
  if (Number.isNaN(parsed.getTime())) return isoString;
  return new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(parsed);
}

function formatBenchmarkRuns(runs: number | null | undefined): string | null {
  if (runs === null || runs === undefined) return null;
  return runs === 1 ? '1 run' : `${runs} runs`;
}

function riskText(risk: AutoModelPreviewRisk | null): string {
  if (!risk) return NOT_AVAILABLE;
  const level = risk.level === 'high' ? 'High' : risk.level === 'medium' ? 'Medium' : 'Low';
  return risk.detail ? `${level} · ${risk.detail}` : level;
}

function toolsText(value: boolean | null): string {
  if (value === null) return NOT_AVAILABLE;
  return value ? 'Yes' : 'No';
}

function textOrUnavailable(value: string | null): string {
  return value && value.trim() ? value : NOT_AVAILABLE;
}

export function AutoModelPreviewButton({
  controller,
  className,
}: {
  readonly controller: AutoModelPreviewController;
  readonly className?: string;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        {/* Disabled buttons do not receive pointer hover events, so the wrapper carries the tooltip. */}
        <span className="inline-flex">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={!controller.enabled}
            aria-expanded={controller.open}
            aria-controls={controller.panelId}
            data-action="auto-model-preview"
            onClick={controller.toggle}
            className={cn(
              'relative h-8 gap-1.5 rounded-lg border-border bg-secondary/40 px-2.5 text-xs font-medium text-foreground before:absolute before:-inset-1.5 hover:bg-accent hover:text-accent-foreground',
              controller.open && 'border-border-strong bg-surface-selected text-foreground',
              className
            )}
          >
            <Sparkle className="size-3.5 shrink-0 text-link" aria-hidden="true" />
            <span>Preview model</span>
          </Button>
        </span>
      </TooltipTrigger>
      <TooltipContent side="top" className="text-xs">
        Preview which model Auto Model would choose for this prompt
      </TooltipContent>
    </Tooltip>
  );
}

function AttributesSection({
  attributes,
  defaultOpen = true,
}: {
  readonly attributes: AutoModelPreviewAttributes;
  readonly defaultOpen?: boolean;
}) {
  const [expanded, setExpanded] = useState(defaultOpen);
  const risk = attributes.risk;

  return (
    <Collapsible
      open={expanded}
      onOpenChange={setExpanded}
      className="border-border bg-surface-inset/70 rounded-lg border"
    >
      <CollapsibleTrigger asChild>
        <button
          type="button"
          data-action="auto-model-preview-attributes"
          className="text-foreground focus-visible:ring-ring flex w-full cursor-pointer items-center gap-1.5 rounded-lg px-3 py-2 text-left text-xs font-medium transition-colors hover:bg-surface-hover/40 focus-visible:ring-2 focus-visible:outline-none"
        >
          <ChevronDown
            className={cn(
              'text-muted-foreground size-3.5 shrink-0 transition-transform duration-150 motion-reduce:transition-none',
              !expanded && '-rotate-90'
            )}
            aria-hidden="true"
          />
          <span>Additional attributes</span>
        </button>
      </CollapsibleTrigger>
      <CollapsibleContent>
        <dl className="flex flex-col gap-1.5 px-3 pb-2.5 text-xs">
          <div className="flex items-baseline justify-between gap-3">
            <dt className="text-muted-foreground">Context complexity</dt>
            <dd
              data-missing={attributes.contextComplexity === null ? 'true' : undefined}
              className={cn(
                'text-right',
                attributes.contextComplexity === null
                  ? 'text-muted-foreground italic'
                  : 'text-foreground'
              )}
            >
              {textOrUnavailable(attributes.contextComplexity)}
            </dd>
          </div>
          <div className="flex items-baseline justify-between gap-3">
            <dt className="text-muted-foreground">Reasoning complexity</dt>
            <dd
              data-missing={attributes.reasoningComplexity === null ? 'true' : undefined}
              className={cn(
                'text-right',
                attributes.reasoningComplexity === null
                  ? 'text-muted-foreground italic'
                  : 'text-foreground'
              )}
            >
              {textOrUnavailable(attributes.reasoningComplexity)}
            </dd>
          </div>
          <div className="flex items-baseline justify-between gap-3">
            <dt className="text-muted-foreground">Risk</dt>
            <dd
              data-risk={risk?.level}
              data-missing={risk === null ? 'true' : undefined}
              className={cn(
                'text-right',
                risk === null
                  ? 'text-muted-foreground italic'
                  : risk.level === 'high'
                    ? 'text-status-warning font-medium'
                    : 'text-foreground'
              )}
            >
              {riskText(risk)}
            </dd>
          </div>
          <div className="flex items-baseline justify-between gap-3">
            <dt className="text-muted-foreground">Execution mode</dt>
            <dd
              data-missing={attributes.executionMode === null ? 'true' : undefined}
              className={cn(
                'text-right',
                attributes.executionMode === null
                  ? 'text-muted-foreground italic'
                  : 'text-foreground'
              )}
            >
              {textOrUnavailable(attributes.executionMode)}
            </dd>
          </div>
          <div className="flex items-baseline justify-between gap-3">
            <dt className="text-muted-foreground">Tools required</dt>
            <dd
              data-missing={attributes.toolsRequired === null ? 'true' : undefined}
              className={cn(
                'text-right',
                attributes.toolsRequired === null
                  ? 'text-muted-foreground italic'
                  : 'text-foreground'
              )}
            >
              {toolsText(attributes.toolsRequired)}
            </dd>
          </div>
        </dl>
      </CollapsibleContent>
    </Collapsible>
  );
}

function CandidatesTable({
  candidates,
  comparisons,
}: {
  readonly candidates: readonly AutoModelPreviewCandidate[];
  readonly comparisons?: AutoModelPreviewComparisonsMeta | null;
}) {
  const tableBuilt =
    comparisons?.status === 'available' ? formatTableBuildTime(comparisons.tableGeneratedAt) : null;

  return (
    <div className="flex flex-col gap-1.5" data-testid="auto-model-preview-candidates">
      <Table className="w-full text-xs">
        <TableHeader>
          <TableRow className="border-border h-auto hover:bg-transparent">
            <TableHead className="text-muted-foreground h-auto px-0 pb-1.5 text-[11px] font-medium">
              Candidate
            </TableHead>
            <TableHead className="text-muted-foreground h-auto px-0 pb-1.5 pl-3 text-right text-[11px] font-medium whitespace-nowrap">
              <Tooltip>
                <TooltipTrigger asChild>
                  <span className="cursor-help underline decoration-dotted underline-offset-2">
                    Avg. cost
                  </span>
                </TooltipTrigger>
                <TooltipContent side="top" className="max-w-60 text-xs">
                  Mean measured USD per benchmark case on this task route, not a prompt or task cost
                  estimate.
                </TooltipContent>
              </Tooltip>
            </TableHead>
            <TableHead className="text-muted-foreground h-auto px-0 pb-1.5 pl-3 text-right text-[11px] font-medium whitespace-nowrap">
              <Tooltip>
                <TooltipTrigger asChild>
                  <span className="cursor-help underline decoration-dotted underline-offset-2">
                    Task fit
                  </span>
                </TooltipTrigger>
                <TooltipContent side="top" className="max-w-60 text-xs">
                  Whether published benchmark accuracy meets this route&apos;s quality threshold.
                </TooltipContent>
              </Tooltip>
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {candidates.map(candidate => {
            const variantText = candidate.variant ? thinkingEffortLabel(candidate.variant) : null;
            const runsText = formatBenchmarkRuns(candidate.benchmarkRuns);

            return (
              <TableRow
                key={`${candidate.modelID}:${candidate.variant ?? ''}`}
                data-predicted={candidate.predicted ? 'true' : undefined}
                data-current={candidate.current ? 'true' : undefined}
                className={cn(
                  'border-border/60 h-auto last:border-b-0 hover:bg-transparent',
                  candidate.predicted ? 'text-foreground font-medium' : 'text-muted-foreground'
                )}
              >
                <TableCell className="px-0 py-1.5 align-top">
                  <div className="flex flex-col gap-0.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span>{candidate.modelName}</span>
                      {candidate.current && (
                        <Badge variant="secondary" className="px-1.5 py-0 text-[10px]">
                          Current
                        </Badge>
                      )}
                    </div>
                    {(variantText || runsText) && (
                      <div className="text-muted-foreground flex flex-wrap items-center gap-1 text-[11px] font-normal">
                        {variantText && <span>{variantText}</span>}
                        {variantText && runsText && <span aria-hidden="true">·</span>}
                        {runsText && (
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <span className="cursor-help font-mono tabular-nums">{runsText}</span>
                            </TooltipTrigger>
                            <TooltipContent side="top" className="max-w-64 text-xs">
                              Graded benchmark runs on this draft route (including repetitions and
                              errored runs). Efficient and Frontier task fit uses a pooled estimate.
                            </TooltipContent>
                          </Tooltip>
                        )}
                      </div>
                    )}
                  </div>
                </TableCell>
                <TableCell
                  data-missing={candidate.estimatedCostUsd === null ? 'true' : undefined}
                  className={cn(
                    'px-0 py-1.5 pl-3 text-right align-top whitespace-nowrap',
                    candidate.estimatedCostUsd === null
                      ? 'text-muted-foreground font-normal italic'
                      : 'font-mono tabular-nums'
                  )}
                >
                  {formatEstimatedCost(candidate.estimatedCostUsd, NOT_AVAILABLE)}
                </TableCell>
                <TableCell
                  data-missing={candidate.taskFit === null ? 'true' : undefined}
                  data-task-fit={candidate.taskFit ?? undefined}
                  className={cn(
                    'px-0 py-1.5 pl-3 text-right align-top whitespace-nowrap',
                    candidate.taskFit === null
                      ? 'text-muted-foreground font-normal italic'
                      : candidate.taskFit === 'meets_threshold'
                        ? 'text-status-success'
                        : candidate.taskFit === 'below_threshold'
                          ? 'text-status-warning'
                          : undefined
                  )}
                >
                  {fitLabel(candidate.taskFit)}
                </TableCell>
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
      {tableBuilt && (
        <p
          className="text-muted-foreground text-[11px]"
          data-testid="auto-model-preview-table-built"
        >
          Routing table built {tableBuilt} (UTC)
        </p>
      )}
    </div>
  );
}

export function AutoModelPreviewCard({
  id,
  result,
  loading = false,
  error,
  stale = false,
  defaultAttributesOpen = true,
  onClose,
  onRetry,
  className,
}: {
  readonly id?: string;
  readonly result?: AutoModelPreviewResult;
  readonly loading?: boolean;
  readonly error?: string;
  readonly stale?: boolean;
  readonly defaultAttributesOpen?: boolean;
  readonly onClose: () => void;
  readonly onRetry?: () => void;
  readonly className?: string;
}) {
  return (
    <section
      id={id}
      data-component="auto-model-preview"
      role="region"
      aria-label="Auto Model preview"
      onKeyDown={event => {
        if (event.key !== 'Escape') return;
        event.stopPropagation();
        onClose();
      }}
      className={cn(
        'bg-card text-card-foreground border-border flex max-h-[min(74dvh,42rem)] flex-col overflow-hidden rounded-xl border shadow-lg',
        className
      )}
    >
      <div className="border-border flex shrink-0 items-center justify-between gap-2 border-b px-3.5 py-2">
        <span className="text-foreground text-[13px] font-semibold">Auto Model preview</span>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label="Close Auto Model preview"
          data-action="auto-model-preview-close"
          onClick={onClose}
          className="text-muted-foreground hover:text-foreground h-7 w-7"
        >
          <X className="size-3.5" aria-hidden="true" />
        </Button>
      </div>

      <div className="flex min-h-0 flex-col gap-2 overflow-y-auto px-3.5 py-2.5">
        {loading && (
          <div
            className="text-muted-foreground flex items-center gap-2.5 py-2 text-xs"
            role="status"
          >
            <LoaderCircle
              className="size-3.5 shrink-0 animate-spin motion-reduce:animate-none"
              aria-hidden="true"
            />
            <span>Analyzing prompt…</span>
          </div>
        )}

        {!loading && error && (
          <div
            className="text-muted-foreground flex items-center justify-between gap-3 py-2 text-xs"
            role="alert"
          >
            <span>{error || 'Could not preview Auto Model selection.'}</span>
            {onRetry && (
              <Button type="button" size="sm" variant="secondary" onClick={onRetry}>
                Try again
              </Button>
            )}
          </div>
        )}

        {!loading && !error && result && (
          <>
            {stale && (
              <div
                className="border-status-warning-border bg-status-warning-surface text-foreground rounded-md border px-2.5 py-1.5 text-xs"
                role="status"
                data-state="stale"
              >
                Prompt changed — click Preview model to refresh.
              </div>
            )}

            <div className="border-border bg-surface-inset/70 flex flex-col gap-0.5 rounded-lg border px-3 py-2.5">
              <div className="text-muted-foreground text-[11px] font-medium">
                Classified task category
              </div>
              <div
                className="text-foreground text-sm font-semibold"
                data-testid="auto-model-preview-task-title"
              >
                {result.task.category}
              </div>
              {result.task.summary && (
                <div className="text-muted-foreground text-xs">{result.task.summary}</div>
              )}
            </div>

            <AttributesSection attributes={result.attributes} defaultOpen={defaultAttributesOpen} />

            <div className="flex flex-col gap-1.5 pt-0.5">
              <div className="text-muted-foreground text-[11px] font-medium">
                Predicted selection · {profileLabel(result.profile)}
              </div>
              {result.selection ? (
                <>
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-foreground text-[15px] leading-tight font-semibold">
                        {result.selection.modelName}
                      </span>
                      {result.selection.variant && (
                        <Badge
                          variant="outline"
                          className="font-mono text-[10px]"
                          data-testid="auto-model-preview-selection-variant"
                        >
                          {thinkingEffortLabel(result.selection.variant)}
                        </Badge>
                      )}
                    </div>
                    <Badge variant="new">Predicted</Badge>
                  </div>
                  {result.selection.rationale && (
                    <p className="text-muted-foreground text-xs leading-relaxed">
                      {result.selection.rationale}
                    </p>
                  )}
                </>
              ) : (
                <>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-muted-foreground text-[15px] leading-tight font-semibold">
                      Unavailable
                    </span>
                    <Badge variant="secondary">Unavailable</Badge>
                  </div>
                  <p className="text-muted-foreground text-xs leading-relaxed">
                    No eligible model is available for your current account or organization routing
                    policy.
                  </p>
                </>
              )}
            </div>

            {result.candidates.length > 0 ? (
              <CandidatesTable candidates={result.candidates} comparisons={result.comparisons} />
            ) : result.comparisons?.status === 'unavailable' ? (
              <p
                className="border-border bg-surface-inset/50 text-muted-foreground rounded-md border px-2.5 py-2 text-xs"
                data-testid="auto-model-preview-comparisons-unavailable"
              >
                Candidate comparisons are unavailable for this preview.
              </p>
            ) : result.comparisons?.status === 'available' ? (
              <p
                className="text-muted-foreground text-xs"
                data-testid="auto-model-preview-comparisons-empty"
              >
                No benchmark candidate comparisons are available for this route.
              </p>
            ) : null}

            {result.recommendation && (
              <div className="border-border border-l-link bg-surface-inset/70 text-muted-foreground rounded-md border border-l-[3px] px-3 py-2 text-xs leading-relaxed">
                <strong className="text-foreground font-semibold">
                  Consider {profileLabel(result.recommendation.suggestedProfile)}
                </strong>{' '}
                <span>{result.recommendation.reason}</span>
              </div>
            )}

            <p className="text-muted-foreground text-[11px] leading-relaxed">
              {result.illustrative
                ? 'Illustrative classification, attributes, estimates and model names—not actual routing or pricing. Missing attributes would display as "Not available." Final selection and cost may vary.'
                : result.candidates.length > 0
                  ? 'Avg. cost reflects mean measured USD per benchmark case on this route, not a prompt or task cost estimate. Missing values display as "Not available." Final selection and cost may vary.'
                  : 'Missing attributes display as "Not available." Final selection and cost may vary.'}
            </p>
          </>
        )}
      </div>
    </section>
  );
}

export function AutoModelPreviewDock({
  controller,
  className,
}: {
  readonly controller: AutoModelPreviewController;
  readonly className?: string;
}) {
  if (!controller.open) return null;

  return (
    <AutoModelPreviewCard
      id={controller.panelId}
      result={controller.result}
      loading={controller.loading}
      error={controller.error}
      stale={controller.stale}
      onClose={controller.close}
      onRetry={controller.refresh}
      className={className}
    />
  );
}
