import type { Metadata } from 'next';
import * as z from 'zod';
import { TRPCError } from '@trpc/server';
import { canManageOrganizationBilling } from '@kilocode/app-shared/organizations';
import { assertOrganizationSso } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { apiKindLabel } from '@/lib/api-kind-labels';
import { loadAppShellOrganization } from '@/lib/app-shell/guards';
import { readActiveAppShellSession } from '@/lib/app-shell/session';
import { getRequestLogDetails } from '@/lib/request-logs/request-log-queries';
import { ShellOutcome } from '../../../../components/shell-outcome';
import {
  DetailGrid,
  DetailSection,
  yesNo,
  type DetailItem,
} from '@/components/organizations/request-logs/detail-primitives';
import {
  EnkryptOutputReportSection,
  EnkryptReportSection,
} from '@/components/organizations/request-logs/EnkryptReportSection';
import { ABSENT, formatCount } from '@/components/organizations/request-logs/format';
import { RouteFailoverSection } from '@/components/organizations/request-logs/RouteFailoverSection';
import { RoutingDecisionFlow } from '@/components/organizations/request-logs/RoutingDecisionFlow';
import {
  gatewayName,
  partnerInferenceProviderOf,
} from '@/components/organizations/request-logs/routing-labels';

export const metadata: Metadata = {
  title: 'Request details',
  robots: { index: false, follow: false },
};

type RequestLogDetails = NonNullable<Awaited<ReturnType<typeof getRequestLogDetails>>>;

const METADATA_MESSAGES = {
  'not-found': 'No routing details were recorded for this request.',
  'not-configured': 'Routing details are not available in this environment.',
  unreadable: 'Routing details for this request could not be read.',
} as const;

function copyableItem(label: string, value: string | null | undefined): DetailItem {
  return value ? { label, value, mono: true, copyValue: value } : { label, value: ABSENT };
}

function RequestSummarySection({
  details,
  usageId,
}: {
  details: RequestLogDetails;
  usageId: string;
}) {
  const { request, gateway_region, upstream_id } = details;
  const requestedModel = request.requested_model ?? request.model;
  return (
    <DetailSection title="Request">
      <DetailGrid
        items={[
          copyableItem('Requested model', requestedModel),
          copyableItem('Auto model', request.auto_model),
          copyableItem('Served model', request.model),
          { label: 'Provider', value: request.inference_provider ?? ABSENT },
          {
            label: 'Gateway',
            value: (request.provider ? gatewayName(request.provider) : null) ?? ABSENT,
          },
          { label: 'Inference region', value: request.inference_region ?? 'Global' },
          { label: 'Gateway region', value: gateway_region ?? ABSENT },
          { label: 'Status code', value: request.status_code ?? ABSENT },
          { label: 'Finish reason', value: request.finish_reason ?? ABSENT },
          { label: 'API', value: request.api_kind ? apiKindLabel(request.api_kind) : ABSENT },
          { label: 'Streamed', value: yesNo(request.streamed ?? null) },
          { label: 'Cache write tokens', value: formatCount(request.cache_write_tokens) },
          { label: 'Editor', value: request.editor_name ?? ABSENT },
          { label: 'Mode', value: request.mode ?? ABSENT },
          { label: 'Reasoning', value: request.reasoning_setting ?? ABSENT },
          copyableItem('Parent session', request.parent_session_id),
          copyableItem('Session', request.session_id),
          copyableItem('Request ID', usageId),
          ...(upstream_id ? [copyableItem('Upstream ID', upstream_id)] : []),
        ]}
      />
    </DetailSection>
  );
}

function RoutingSections({ metadata }: { metadata: RequestLogDetails['metadata'] }) {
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

function renderFailure(title: string, description: string) {
  return <ShellOutcome kind="failure" title={title} description={description} />;
}

/**
 * The organization's request details on the app-shell surface. The shell
 * session is the only identity, and the page applies the same billing-role and
 * organization SSO gates as `organizations.requestLogs.getDetails` before
 * loading the archived routing and failover records.
 */
export default async function AppShellOrganizationRequestLogDetailsPage({
  params,
}: {
  params: Promise<{ id: string; usageId: string }>;
}) {
  const { id, usageId } = await params;
  const active = await readActiveAppShellSession();
  if (!active) {
    return renderFailure(
      'Start again from the Kilo App',
      "This page's session has ended. Close this window and start again from the Kilo App."
    );
  }

  const uuid = z.uuid();
  if (!uuid.safeParse(id).success) {
    return renderFailure(
      'No access to this organization',
      'You are not a member of this organization. Close this window and start again from the Kilo App.'
    );
  }
  if (!uuid.safeParse(usageId).success) {
    return renderFailure(
      'Request not found',
      'This request could not be found. Close this window and start again from the Kilo App.'
    );
  }

  const access = await loadAppShellOrganization(active.user, id);
  if (!access) {
    return renderFailure(
      'No access to this organization',
      'You are not a member of this organization. Close this window and start again from the Kilo App.'
    );
  }

  if (!canManageOrganizationBilling(access.role)) {
    return renderFailure(
      'Billing access required',
      'Only an organization owner, admin or billing manager can view its request logs. Close this window and start again from the Kilo App.'
    );
  }

  try {
    await assertOrganizationSso(
      { browserSso: active.browserSso ?? {} },
      access.organization.id.toLowerCase()
    );
  } catch (error) {
    const requiresSso = error instanceof TRPCError && error.code === 'FORBIDDEN';
    return renderFailure(
      requiresSso ? 'SSO sign-in required' : 'Could not verify organization access',
      requiresSso
        ? 'This organization requires SSO sign-in. Close this window and start again from the Kilo App.'
        : 'The organization sign-in requirement could not be verified. Close this window and try again from the Kilo App.'
    );
  }

  const details = await getRequestLogDetails(
    { kind: 'organization', organizationId: access.organization.id },
    usageId
  );
  if (!details) {
    return renderFailure(
      'Request not found',
      'This request could not be found. Close this window and start again from the Kilo App.'
    );
  }

  return (
    <>
      <header className="space-y-1">
        <p className="text-muted-foreground text-sm">{access.organization.name}</p>
        <h1 className="text-2xl font-semibold tracking-tight">Request details</h1>
        <p className="text-muted-foreground font-mono text-xs break-all">{usageId}</p>
      </header>
      <RequestSummarySection details={details} usageId={usageId} />
      <RoutingSections metadata={details.metadata} />
    </>
  );
}
