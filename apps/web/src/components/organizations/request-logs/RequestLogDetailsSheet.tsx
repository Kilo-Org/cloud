'use client';

import { useQuery } from '@tanstack/react-query';
import type { inferRouterOutputs } from '@trpc/server';
import { AlertTriangle } from 'lucide-react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Skeleton } from '@/components/ui/skeleton';
import { useTRPC } from '@/lib/trpc/utils';
import type { RootRouter } from '@/routers/root-router';
import { apiKindLabel } from '@/lib/api-kind-labels';
import { RouteFailoverSection } from './RouteFailoverSection';
import { DetailGrid, DetailSection, yesNo, type DetailItem } from './detail-primitives';
import { EnkryptOutputReportSection, EnkryptReportSection } from './EnkryptReportSection';
import {
  ABSENT,
  formatCount,
  formatDurationMs,
  formatMicrodollarsAsUsd,
  formatRequestTime,
} from './format';
import { RequestSheetFrame } from './RequestSheetFrame';
import { RoutingDecisionFlow } from './RoutingDecisionFlow';
import { gatewayName, partnerInferenceProviderOf } from './routing-labels';

type RequestLogsOutputs = inferRouterOutputs<RootRouter>['organizations']['requestLogs'];
export type RequestLogRow = RequestLogsOutputs['list'][number];
export type RequestLogDetails = RequestLogsOutputs['getDetails'];

const METADATA_MESSAGES = {
  'not-found': 'No routing details were recorded for this request.',
  'not-configured': 'Routing details are not available in this environment.',
  unreadable: 'Routing details for this request could not be read.',
} as const;

export function userLabel(user: RequestLogRow['user']): string {
  return user.name || user.email || user.id;
}

export function RequestSummary({
  row,
  details,
}: {
  row: RequestLogRow;
  details?: RequestLogDetails;
}) {
  const request = details?.request;
  const requestedModel = request?.requested_model ?? row.model;
  return (
    <DetailSection title="Request">
      <DetailGrid
        items={[
          copyableItem('Requested model', requestedModel),
          copyableItem('Auto model', request?.auto_model),
          copyableItem('Served model', request?.model),
          { label: 'Provider', value: row.provider ?? ABSENT },
          {
            label: 'Gateway',
            value: (request?.provider ? gatewayName(request.provider) : null) ?? ABSENT,
          },
          { label: 'Cost', value: formatMicrodollarsAsUsd(row.cost_microdollars) },
          { label: 'BYOK', value: yesNo(row.is_user_byok) },
          { label: 'Input tokens', value: formatCount(row.input_tokens) },
          { label: 'Output tokens', value: formatCount(row.output_tokens) },
          { label: 'Cache read tokens', value: formatCount(row.cache_hit_tokens) },
          {
            label: 'Cache write tokens',
            value: request ? formatCount(request.cache_write_tokens) : ABSENT,
          },
          { label: 'Latency', value: formatDurationMs(row.latency_ms) },
          { label: 'Generation time', value: formatDurationMs(row.generation_time_ms) },
          { label: 'Status code', value: request?.status_code ?? ABSENT },
          { label: 'Finish reason', value: request?.finish_reason ?? ABSENT },
          { label: 'Error', value: row.has_error ? 'Yes' : 'No' },
          { label: 'API', value: request?.api_kind ? apiKindLabel(request.api_kind) : ABSENT },
          { label: 'Streamed', value: yesNo(request?.streamed ?? null) },
          { label: 'Inference region', value: request?.inference_region ?? 'Global' },
          { label: 'Gateway region', value: details?.gateway_region ?? ABSENT },
          { label: 'Feature', value: row.feature ?? ABSENT },
          { label: 'Project', value: row.project_id ?? ABSENT },
          { label: 'Editor', value: request?.editor_name ?? ABSENT },
          { label: 'User Agent', value: row.user_agent_name },
          { label: 'Mode', value: request?.mode ?? ABSENT },
          copyableItem('Session', request?.session_id),
          copyableItem('Request ID', row.id),
          // The id the upstream gave the response, shown only for requests the user paid for with
          // their own key or subscription.
          ...(details?.upstream_id ? [copyableItem('Upstream ID', details.upstream_id)] : []),
        ]}
      />
    </DetailSection>
  );
}

export function AutoRoutingSection({
  autoRouting,
}: {
  autoRouting: NonNullable<RequestLogDetails['request']['auto_routing']>;
}) {
  const humanizeCode = (value: string | null | undefined) =>
    value ? value.replace(/_/g, ' ').replace(/^\w/, ch => ch.toUpperCase()) : ABSENT;

  return (
    <DetailSection title="Auto routing">
      <DetailGrid
        items={[
          { label: 'Task', value: humanizeCode(autoRouting.task_type) },
          { label: 'Subtask', value: humanizeCode(autoRouting.subtask_type) },
          copyableItem('Picked model', autoRouting.picked_model),
          { label: 'Picked variant', value: autoRouting.picked_variant ?? ABSENT },
          { label: 'Routing outcome', value: humanizeCode(autoRouting.routing_outcome) },
          { label: 'Model switched', value: yesNo(autoRouting.model_switched) },
          ...(autoRouting.switch_reason
            ? [{ label: 'Switch reason', value: humanizeCode(autoRouting.switch_reason) }]
            : []),
          ...(autoRouting.fresh_pick_model
            ? [copyableItem('Fresh pick', autoRouting.fresh_pick_model)]
            : []),
          { label: 'Context complexity', value: humanizeCode(autoRouting.context_complexity) },
          { label: 'Reasoning complexity', value: humanizeCode(autoRouting.reasoning_complexity) },
          { label: 'Risk', value: humanizeCode(autoRouting.risk_level) },
          { label: 'Execution mode', value: humanizeCode(autoRouting.execution_mode) },
          { label: 'Tools required', value: yesNo(autoRouting.requires_tools) },
          copyableItem('Routing table', autoRouting.routing_table_version),
        ]}
      />
    </DetailSection>
  );
}

export function copyableItem(label: string, value: string | null | undefined): DetailItem {
  return value ? { label, value, mono: true, copyValue: value } : { label, value: ABSENT };
}

export function RoutingSections({ metadata }: { metadata: RequestLogDetails['metadata'] }) {
  if (metadata.status !== 'available') {
    return (
      <DetailSection title="Provider selection">
        <p className="text-muted-foreground text-sm">{METADATA_MESSAGES[metadata.status]}</p>
      </DetailSection>
    );
  }
  const { routing } = metadata;
  return (
    <>
      <DetailSection
        title="Provider selection"
        description={
          <>
            The steps Kilo took to choose a provider for{' '}
            <span className="font-mono">{routing.requested_model ?? 'this request'}</span>, in
            order.
          </>
        }
      >
        <RoutingDecisionFlow routing={routing} />
      </DetailSection>
      {routing.byok_failover_attempts.length > 0 && (
        <RouteFailoverSection
          attempts={routing.byok_failover_attempts}
          partnerInferenceProvider={partnerInferenceProviderOf(routing.steps)}
          kiloCreditsFallback={routing.byok_kilo_credits_fallback}
          kiloCreditsFallbackSource={routing.byok_kilo_credits_fallback_source}
          ownerType={routing.owner_type}
        />
      )}
      {routing.enkrypt && <EnkryptReportSection report={routing.enkrypt} />}
      {routing.enkrypt_output && <EnkryptOutputReportSection report={routing.enkrypt_output} />}
    </>
  );
}

function DetailsSkeleton() {
  return (
    <div className="flex flex-col gap-3" aria-label="Loading routing details">
      <Skeleton className="h-4 w-40" />
      <Skeleton className="h-16 w-full" />
      <Skeleton className="h-16 w-full" />
      <Skeleton className="h-16 w-full" />
    </div>
  );
}

/** `organizationId` is null for the signed-in user's personal request logs. */
export function RequestLogDetailsSheet({
  organizationId,
  row,
  onOpenChange,
}: {
  organizationId: string | null;
  row: RequestLogRow | null;
  onOpenChange: (open: boolean) => void;
}) {
  const trpc = useTRPC();
  const usageId = row?.id ?? '';
  const organizationDetailsQuery = useQuery({
    ...trpc.organizations.requestLogs.getDetails.queryOptions({
      organizationId: organizationId ?? '',
      usageId,
    }),
    enabled: row !== null && organizationId !== null,
    staleTime: Infinity,
  });
  const personalDetailsQuery = useQuery({
    ...trpc.requestLogs.getDetails.queryOptions({ usageId }),
    enabled: row !== null && organizationId === null,
    staleTime: Infinity,
  });
  const detailsQuery = organizationId === null ? personalDetailsQuery : organizationDetailsQuery;

  return (
    <RequestSheetFrame
      onOpenChange={onOpenChange}
      content={
        row && {
          title: row.model ?? 'Request',
          description: (
            <>
              {formatRequestTime(row.created_at)}
              {organizationId !== null && <> · {userLabel(row.user)}</>}
            </>
          ),
          body: (
            <>
              <RequestSummary row={row} details={detailsQuery.data} />
              {detailsQuery.data?.request.auto_routing && (
                <AutoRoutingSection autoRouting={detailsQuery.data.request.auto_routing} />
              )}
              {detailsQuery.isPending && <DetailsSkeleton />}
              {detailsQuery.error && (
                <Alert variant="destructive">
                  <AlertTriangle className="size-4" />
                  <AlertDescription>
                    Could not load request details: {detailsQuery.error.message}
                  </AlertDescription>
                </Alert>
              )}
              {detailsQuery.data && <RoutingSections metadata={detailsQuery.data.metadata} />}
            </>
          ),
        }
      }
    />
  );
}
