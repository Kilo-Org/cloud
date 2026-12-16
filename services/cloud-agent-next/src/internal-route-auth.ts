import {
  STS_CLOUD_AGENT_NEXT_BYOC_AWS_SETUP,
  STS_CLOUD_AGENT_NEXT_BYOC_ENROLLMENT_READ,
  STS_CLOUD_AGENT_NEXT_BYOC_RUNTIME_IDENTITY_READ,
  STS_CLOUD_AGENT_NEXT_BYOC_SNAPSHOT_BUILD_CLEANUP,
  STS_CLOUD_AGENT_NEXT_BYOC_SNAPSHOT_BUILD_START,
  STS_CLOUD_AGENT_NEXT_CODE_REVIEW_BILLING_READ,
  STS_CLOUD_AGENT_NEXT_CONTAINER_BILLING_READ,
  STS_CLOUD_AGENT_NEXT_RETAINED_DISK_BACKFILL_APPLY,
  STS_CLOUD_AGENT_NEXT_RETAINED_DISK_BACKFILL_DRY_RUN,
  STS_CLOUD_AGENT_NEXT_STREAMS_CLOSE,
  STS_CLOUD_AGENT_NEXT_WIDGET_APPROVAL_KEY_READ,
} from '@kilocode/sts-contracts';
import {
  INTERNAL_CALLER_HEADER,
  INTERNAL_SERVICE_AUTHORIZATION_HEADER,
  callerLabel,
  observeInternalAuth,
} from '@kilocode/worker-utils/internal-auth-observation';
import type { Context } from 'hono';
import type { HonoContext } from './hono-context.js';
import {
  BALANCE_BYPASS,
  INTERNAL_API_KEY_HEADER,
  INTERNAL_PROCEDURES,
  ORG_PENDING_INTERACTIONS_FORWARD,
  checkInternalApiKey,
  internalServiceReceiver,
  logStsRefusal,
  requiresInternalSts,
  type ServiceContract,
} from './internal-service-auth.js';
import { requestContext } from './request-context.js';
import type { Env } from './types.js';

/**
 * One Hono `/internal/*` HTTP route's contract: its STS scope and workloads, its legacy
 * observation family (the pre-phase-4 counter label, unchanged) and its own fixed label, used for
 * every verified STS acceptance and every STS refusal. Every value is fixed in code, never
 * derived from the request.
 */
type InternalRouteContract = ServiceContract & {
  family: 'byoc' | 'code-review' | 'containers' | 'operator' | 'streams' | 'widgets';
  label: string;
  /** The header the legacy check reads, so the receiver refuses a request carrying both. */
  legacyHeader: string;
  /** An operator mutation or preview never admits the legacy shared key, in any environment. */
  stsOnly?: true;
};

/**
 * One entry per guarded HTTP route, each on its registered `STS_CLOUD_AGENT_NEXT_*` scope. Only
 * `web` calls these routes today, so only `web` is admitted.
 */
export const INTERNAL_ROUTES = {
  /** `GET /internal/code-review/billing/:type/:id` */
  codeReviewBillingRead: {
    scope: STS_CLOUD_AGENT_NEXT_CODE_REVIEW_BILLING_READ.scope,
    workloads: ['web'],
    legacyHeader: 'x-internal-api-key',
    family: 'code-review',
    label: 'code_review_billing_read',
  },
  /** `GET /internal/containers/billing/:type/:id/:instance` */
  containerBillingRead: {
    scope: STS_CLOUD_AGENT_NEXT_CONTAINER_BILLING_READ.scope,
    workloads: ['web'],
    legacyHeader: 'x-internal-api-key',
    family: 'containers',
    label: 'container_billing_read',
  },
  /** `GET /internal/byoc/vercel-enrollment/:organizationId` */
  byocEnrollmentOrganizationRead: {
    scope: STS_CLOUD_AGENT_NEXT_BYOC_ENROLLMENT_READ.scope,
    workloads: ['web'],
    legacyHeader: 'x-internal-api-key',
    family: 'byoc',
    label: 'byoc_enrollment_organization_read',
  },
  /** `GET /internal/byoc/vercel-enrollment/user/:userId` */
  byocEnrollmentUserRead: {
    scope: STS_CLOUD_AGENT_NEXT_BYOC_ENROLLMENT_READ.scope,
    workloads: ['web'],
    legacyHeader: 'x-internal-api-key',
    family: 'byoc',
    label: 'byoc_enrollment_user_read',
  },
  /** `GET /internal/byoc/vercel-runtime-identity` */
  byocRuntimeIdentityRead: {
    scope: STS_CLOUD_AGENT_NEXT_BYOC_RUNTIME_IDENTITY_READ.scope,
    workloads: ['web'],
    legacyHeader: 'x-internal-api-key',
    family: 'byoc',
    label: 'byoc_runtime_identity_read',
  },
  /** `POST /internal/byoc/vercel-snapshot-build/start` */
  byocSnapshotBuildStart: {
    scope: STS_CLOUD_AGENT_NEXT_BYOC_SNAPSHOT_BUILD_START.scope,
    workloads: ['web'],
    legacyHeader: 'x-internal-api-key',
    family: 'byoc',
    label: 'byoc_snapshot_build_start',
  },
  /** `POST /internal/byoc/vercel-snapshot-build/cleanup` */
  byocSnapshotBuildCleanup: {
    scope: STS_CLOUD_AGENT_NEXT_BYOC_SNAPSHOT_BUILD_CLEANUP.scope,
    workloads: ['web'],
    legacyHeader: 'x-internal-api-key',
    family: 'byoc',
    label: 'byoc_snapshot_build_cleanup',
  },
  /** `POST /internal/byoc/aws/setup` */
  byocAwsSetup: {
    scope: STS_CLOUD_AGENT_NEXT_BYOC_AWS_SETUP.scope,
    workloads: ['web'],
    legacyHeader: 'x-internal-api-key',
    family: 'byoc',
    label: 'byoc_aws_setup',
  },
  /** `POST /internal/operator/retained-disk-backfill/dry-run` */
  retainedDiskBackfillDryRun: {
    scope: STS_CLOUD_AGENT_NEXT_RETAINED_DISK_BACKFILL_DRY_RUN.scope,
    workloads: ['ci-prod-operator-backfill-dry-run'],
    legacyHeader: 'x-internal-api-key',
    stsOnly: true,
    family: 'operator',
    label: 'retained_disk_backfill_dry_run',
  },
  /** `POST /internal/operator/retained-disk-backfill/apply` */
  retainedDiskBackfillApply: {
    scope: STS_CLOUD_AGENT_NEXT_RETAINED_DISK_BACKFILL_APPLY.scope,
    workloads: ['ci-prod-operator-backfill-apply'],
    legacyHeader: 'x-internal-api-key',
    stsOnly: true,
    family: 'operator',
    label: 'retained_disk_backfill_apply',
  },
  /** `POST /internal/streams/close` */
  streamsClose: {
    scope: STS_CLOUD_AGENT_NEXT_STREAMS_CLOSE.scope,
    workloads: ['web'],
    legacyHeader: 'x-internal-api-key',
    family: 'streams',
    label: 'streams_close',
  },
  /** `POST /internal/widgets/approval-key` */
  widgetApprovalKeyRead: {
    scope: STS_CLOUD_AGENT_NEXT_WIDGET_APPROVAL_KEY_READ.scope,
    workloads: ['web'],
    legacyHeader: 'x-internal-api-key',
    family: 'widgets',
    label: 'widget_approval_key_read',
  },
} as const satisfies Record<string, InternalRouteContract>;
export type InternalRoute = keyof typeof INTERNAL_ROUTES;

/** The pre-phase-4 check, unchanged: `INTERNAL_API_SECRET` in `x-internal-api-key`. */
async function legacyCheck(
  c: Context<HonoContext>,
  route: InternalRoute
): Promise<Response | null> {
  const key = await checkInternalApiKey(
    c.req.header(INTERNAL_API_KEY_HEADER),
    c.env,
    requestContext(c)
  );
  if (key === 'unconfigured') return c.text('Internal API secret not configured', 500);
  if (key === 'mismatch') return c.text('Invalid or missing internal API key', 401);
  observeInternalAuth(
    'cloud-agent-next',
    INTERNAL_ROUTES[route].family,
    'legacy_shared_secret',
    callerLabel(c.req.header(INTERNAL_CALLER_HEADER) ?? null)
  );
  return null;
}

/**
 * The STS check alone; a refusal here is final and never reaches the shared secret. The shared
 * receiver reads the service header, refuses both credentials together and names its own RFC 9728
 * challenge; the refusal is logged under this route's fixed label.
 */
async function stsCheck(c: Context<HonoContext>, route: InternalRoute): Promise<Response | null> {
  const { label } = INTERNAL_ROUTES[route];
  const ctx = requestContext(c);
  return internalServiceReceiver.admitSts(c.req.raw, c.env, INTERNAL_ROUTES[route], {
    waitUntil: promise => ctx?.waitUntil(promise),
    onStsVerified: workload =>
      observeInternalAuth('cloud-agent-next', label, 'sts', callerLabel(workload)),
    onRefusal: (response, reason) => {
      logStsRefusal(label, response.status, reason);
      return response;
    },
  });
}

/** Only local profiles that use the legacy secret source can admit the shared key. */
export async function requireInternalApi(
  c: Context<HonoContext>,
  route: InternalRoute
): Promise<Response | null> {
  const contract: InternalRouteContract = INTERNAL_ROUTES[route];
  if (
    !contract.stsOnly &&
    !requiresInternalSts(c.env) &&
    !c.req.raw.headers.has(INTERNAL_SERVICE_AUTHORIZATION_HEADER)
  ) {
    return legacyCheck(c, route);
  }
  return stsCheck(c, route);
}

/**
 * `GET /.well-known/oauth-protected-resource/internal` (RFC 9728): the metadata every STS challenge
 * names. It answers when the STS issuer and resource origin are configured. Service
 * tokens ride in `x-kilo-service-authorization` and `x-kilo-balance-bypass-authorization`, not
 * `Authorization`, so no `bearer_methods_supported` is claimed.
 */
export function internalResourceMetadata(env: Env): Response | null {
  const scopes = new Set<string>([
    ...Object.values(INTERNAL_ROUTES).map(route => route.scope),
    ...Object.values(INTERNAL_PROCEDURES).map(procedure => procedure.scope),
    BALANCE_BYPASS.scope,
  ]);
  if (env.UTS_FEED !== undefined) {
    scopes.add(ORG_PENDING_INTERACTIONS_FORWARD.scope);
  }
  return internalServiceReceiver.stsProtectedResourceMetadata(env, { scopes: [...scopes] });
}
