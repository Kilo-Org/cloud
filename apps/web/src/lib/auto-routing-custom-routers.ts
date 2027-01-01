import 'server-only';

import { createHash, randomUUID } from 'node:crypto';

import {
  AUTO_ROUTERS,
  CUSTOM_ROUTER_ERROR_HTTP_STATUS,
  CreateCustomRouterRequestSchema,
  CustomRouterClientEntryIdSchema,
  OwnerTypeSchema,
  CustomRouterSlugSchema,
  MAX_CUSTOM_ROUTER_STATUS_BATCH_SIZE,
  MAX_CUSTOM_ROUTERS_PER_OWNER,
  MAX_CUSTOM_ROUTER_ENTRIES,
  RegisterClientEntryRequestSchema,
  UpdateCustomRouterRequestSchema,
  customRouterBenchmarkContext,
  customRouterEntryKey,
  customRouterModelId,
  isVirtualAutoModelId,
  requiresClientEval,
  type AutoRouter,
  type CreateCustomRouterRequest,
  type CustomRouterClientEntryId,
  type CustomRouterDefinition,
  type CustomRouterEntry,
  type CustomRouterErrorCode,
  type CustomRouterErrorResponse,
  type CustomRouterListEntry,
  type CustomRouterListResponse,
  type CustomRouterResponse,
  type CustomRouterBenchmarkContext,
  type CustomRouterStatusRequest,
  type CustomRouterStatusResponse,
  type OwnerType,
  type PlatformMeasurementsResponse,
  type CustomRouterSummary,
  type CustomRouterVariantStatus,
  type RegisterClientEntryRequest,
  type UpdateCustomRouterRequest,
} from '@kilocode/auto-routing-contracts';
import { ORGANIZATION_BILLING_ROLES } from '@kilocode/app-shared/organizations';
import { admitsSsoPolicy, NO_SSO_PROOF } from '@kilocode/app-shared/organizations/sso-policy';
import { ORGANIZATION_ID_HEADER } from '@kilocode/web-shared/lib/constants';
import {
  auto_routing_custom_routers,
  type AutoRoutingCustomRouter,
  type User,
} from '@kilocode/db/schema';
import type { AdminActionAuditAction } from '@kilocode/db/schema-types';
import {
  adminActionContextFromHeaders,
  runElevatedOrganizationWrite,
} from '@kilocode/web-shared/lib/admin/admin-action-audit';
import { isAppOriginRequest } from '@kilocode/web-shared/lib/admin/admin-guard';
import {
  isBrowserSessionCredential,
  type PrivilegedCredentialKind,
} from '@kilocode/web-shared/lib/admin/privileged-access';
import {
  getCustomRouterStatus,
  getCustomRouterStatusesBatch,
  getPlatformMeasurements,
  lookupCustomRouterBlockedModels,
  pausePoolBenchmark,
} from '@kilocode/web-shared/lib/ai-gateway/auto-routing-benchmark-admin-client';
import {
  customRouterOwnerCondition,
  findCustomRouter,
  listCustomRouters,
  toCustomRouterDefinition,
  type CustomRouterOwner,
} from '@kilocode/web-shared/lib/ai-gateway/custom-routers';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { resolveCachedOrganizationSsoPolicy } from '@kilocode/web-shared/lib/organizations/organization-sso-policy-cache';
import { requireActiveSubscriptionOrTrial } from '@kilocode/web-shared/lib/organizations/trial-middleware';
import { getRedisClient } from '@kilocode/web-shared/lib/redis';
import { autoRoutingCustomRouterBenchmarkLockRedisKey } from '@kilocode/web-shared/lib/redis-keys';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { warnExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import {
  KILO_API_AUTO_ROUTING_READ_SCOPE,
  KILO_API_AUTO_ROUTING_WRITE_SCOPE,
} from '@kilocode/uts-contracts';
import {
  ensureOrganizationAccess,
  organizationRestAccessContext,
  StaffRequestRefusal,
  type OrganizationAccessContext,
} from '@kilocode/web-shared/routers/organizations/utils';
import { captureException } from '@sentry/nextjs';
import { TRPCError } from '@trpc/server';
import { and, eq, sql } from 'drizzle-orm';
import { NextResponse, type NextRequest } from 'next/server';
import * as z from 'zod';
import { buildEligibleCatalog, type EligibleCatalog } from '@/lib/auto-routing-pool-validation';

// The entry bounds count UTF-16 code units while this limit counts UTF-8 bytes, so it carries
// headroom above the ASCII size of a maximal router.
export const MAX_CUSTOM_ROUTER_BODY_BYTES = 1024 * 1024;

export class CustomRouterApiError extends Error {
  readonly code: CustomRouterErrorCode;
  readonly retryAt: string | undefined;

  constructor(code: CustomRouterErrorCode, message: string, retryAt?: string) {
    super(message);
    this.code = code;
    this.retryAt = retryAt;
  }
}

const routerNotFound = () =>
  new CustomRouterApiError('router_not_found', 'Custom router not found');

/** A staff admission refusal that carries the REST response the route returns verbatim. */
export class CustomRouterStaffRefusal extends Error {
  constructor(readonly response: NextResponse) {
    super('Staff admission refused');
  }
}

export function customRouterErrorResponse(error: CustomRouterApiError): NextResponse {
  const body: CustomRouterErrorResponse = {
    error: {
      code: error.code,
      message: error.message,
      ...(error.retryAt ? { retryAt: error.retryAt } : {}),
    },
  };
  return NextResponse.json(body, { status: CUSTOM_ROUTER_ERROR_HTTP_STATUS[error.code] });
}

function isJsonContentType(headers: Headers): boolean {
  const contentType = headers.get('content-type');
  if (contentType === null) return false;
  const [mediaType] = contentType.split(';', 1);
  return mediaType.trim().toLowerCase() === 'application/json';
}

function isBrowserSessionAuth(
  auth: { credential?: PrivilegedCredentialKind },
  request: NextRequest
): boolean {
  if (isBrowserSessionCredential(auth.credential)) return true;
  return auth.credential === undefined && !request.headers.has('authorization');
}

function isWriteMethod(method: string): boolean {
  const upper = method.toUpperCase();
  return upper !== 'GET' && upper !== 'HEAD' && upper !== 'OPTIONS';
}

function invalidRequest(error: z.ZodError): CustomRouterApiError {
  const issue = error.issues[0];
  const path = issue?.path.join('.');
  const message = issue ? (path ? `${path}: ${issue.message}` : issue.message) : 'Invalid request';
  return new CustomRouterApiError('invalid_request', message);
}

export type CustomRouterRequestContext = {
  user: User;
  /**
   * `access` is this request's organization access context, so a write that
   * needs an editor role it lacks can ask the shared admission for that role.
   */
  organization: { id: string; canEdit: boolean; access: OrganizationAccessContext } | null;
  headers: Headers;
  /** `uts` when a verified UTS user bearer authenticated the request, never a browser session. */
  bearerFamily: 'legacy' | 'uts';
  /** The organization the credential itself is bound to; null for an unbound credential. */
  verifiedOrganizationId: string | null;
};

/** The shared guard's staff refusal, which the route returns verbatim. */
function staffRefusalResponse(error: unknown): NextResponse | null {
  return error instanceof TRPCError && error.cause instanceof StaffRequestRefusal
    ? error.cause.response
    : null;
}

/** The UTS policy one custom-router route accepts beside its legacy bearer path. */
export type CustomRouterUtsAuth = 'read' | 'write';

/** A staff refusal is the shared guard's response, returned verbatim. */
async function resolveRequestContext(
  request: NextRequest,
  utsAuth: CustomRouterUtsAuth | null,
  allowBenchmarkGrant = false
): Promise<CustomRouterRequestContext | NextResponse> {
  const queryOrganizationId = request.nextUrl.searchParams.get('organizationId');
  const utsOrganizationId =
    queryOrganizationId ?? request.headers.get(ORGANIZATION_ID_HEADER) ?? undefined;
  const auth = await getUserFromAuth({
    adminOnly: false,
    ...(utsAuth === 'read' && {
      uts: {
        scope: KILO_API_AUTO_ROUTING_READ_SCOPE,
        organizationId: utsOrganizationId,
        // The benchmark CLI reads the same list with its signed read grant, and only the list.
        ...(allowBenchmarkGrant ? { allowBenchmarkGrant: true } : {}),
      },
    }),
    ...(utsAuth === 'write' && {
      uts: {
        scope: KILO_API_AUTO_ROUTING_WRITE_SCOPE,
        organizationId: utsOrganizationId,
      },
    }),
  });
  if (!auth.user) {
    if (
      auth.utsRefusal ||
      auth.utsDiscoveryChallenge ||
      auth.utsBrowserRefusal ||
      auth.sessionCheckUnavailable !== undefined
    ) {
      return auth.authFailedResponse;
    }
    const status = auth.authFailedResponse.status;
    throw new CustomRouterApiError(
      status === 403 ? 'forbidden' : status === 400 ? 'invalid_request' : 'unauthorized',
      'Authentication required'
    );
  }

  if (isWriteMethod(request.method) && isBrowserSessionAuth(auth, request)) {
    if (!isAppOriginRequest(request.headers)) {
      throw new CustomRouterApiError('forbidden', 'Cross-origin request refused');
    }
    if (request.method.toUpperCase() !== 'DELETE' && !isJsonContentType(request.headers)) {
      return NextResponse.json(
        { error: { code: 'invalid_request', message: 'Content-Type must be application/json' } },
        { status: 415 }
      );
    }
  }

  const authOrganizationId = auth.organizationId ?? null;
  const bearerFamily = auth.userBearerFamily === 'uts' ? ('uts' as const) : ('legacy' as const);
  const verifiedOrganizationId =
    auth.signedOrganizationId?.toLowerCase() ??
    (auth.userBearerFamily === 'uts' ? (authOrganizationId?.toLowerCase() ?? null) : null);
  if (verifiedOrganizationId !== null && queryOrganizationId !== null) {
    if (!z.uuid().safeParse(queryOrganizationId).success) {
      throw new CustomRouterApiError('invalid_request', 'Invalid organization ID');
    }
    if (queryOrganizationId.toLowerCase() !== verifiedOrganizationId) {
      throw new CustomRouterApiError('forbidden', 'You do not have access to this organization');
    }
  }
  if (
    verifiedOrganizationId === null &&
    auth.userBearerFamily !== 'uts' &&
    queryOrganizationId &&
    authOrganizationId &&
    queryOrganizationId.toLowerCase() !== authOrganizationId.toLowerCase()
  ) {
    throw new CustomRouterApiError(
      'invalid_request',
      'The organizationId query parameter does not match the organization header'
    );
  }
  // Owner locks, the benchmark pause fence and stored rows compare this ID as a
  // string, so one canonical casing must reach all of them.
  const organizationId = (
    verifiedOrganizationId ??
    authOrganizationId ??
    queryOrganizationId
  )?.toLowerCase();
  if (!organizationId)
    return {
      user: auth.user,
      organization: null,
      headers: request.headers,
      bearerFamily,
      verifiedOrganizationId,
    };
  if (!z.uuid().safeParse(organizationId).success) {
    throw new CustomRouterApiError('invalid_request', 'Invalid organization ID');
  }

  const access = organizationRestAccessContext(auth, {
    headers: request.headers,
    method: request.method,
  });
  let role: Awaited<ReturnType<typeof ensureOrganizationAccess>>;
  try {
    // Staff without a membership pass only the shared staff guard, with this
    // request's real credential, method and headers.
    role = await ensureOrganizationAccess(access, organizationId);
  } catch (error) {
    const refusal = staffRefusalResponse(error);
    if (refusal) return refusal;
    if (error instanceof TRPCError) {
      throw new CustomRouterApiError('forbidden', 'You do not have access to this organization');
    }
    throw error;
  }

  // Legacy human Kilo API bearer tokens carry neither browser SSO provenance nor a UTS
  // interactive grant, so ensureOrganizationAccess returns before evaluating the
  // organization's live SSO policy. Enforce it here, after membership and credential-tenant
  // checks have passed.
  const isLegacyHumanBearer =
    access.browserSso === undefined &&
    auth.userBearerFamily !== 'uts' &&
    (auth.credential === undefined || auth.credential === 'human_bearer') &&
    !auth.user.is_bot &&
    auth.botId === undefined &&
    auth.cloudAgentAuthority === undefined &&
    !auth.internalApiUse;
  if (isLegacyHumanBearer) {
    let policy: Awaited<ReturnType<typeof resolveCachedOrganizationSsoPolicy>>;
    try {
      policy = await resolveCachedOrganizationSsoPolicy(organizationId);
    } catch {
      return NextResponse.json(
        {
          error: {
            code: 'internal_error',
            message: 'Organization SSO policy is unavailable',
          },
        },
        { status: 503 }
      );
    }
    if (!admitsSsoPolicy(policy, NO_SSO_PROOF)) {
      throw new CustomRouterApiError('forbidden', 'This organization requires SSO sign-in');
    }
  }

  return {
    user: auth.user,
    organization: {
      id: organizationId,
      canEdit: ORGANIZATION_BILLING_ROLES.some(editorRole => editorRole === role),
      access,
    },
    headers: request.headers,
    bearerFamily,
    verifiedOrganizationId,
  };
}

export async function handleCustomRouterRequest(
  request: NextRequest,
  handler: (context: CustomRouterRequestContext) => Promise<NextResponse>,
  utsAuth: CustomRouterUtsAuth | null = null,
  options: { allowBenchmarkGrant?: boolean } = {}
): Promise<NextResponse> {
  try {
    const context = await resolveRequestContext(
      request,
      utsAuth,
      options.allowBenchmarkGrant === true
    );
    if (context instanceof NextResponse) return context;
    return await handler(context);
  } catch (error) {
    if (error instanceof CustomRouterApiError) return customRouterErrorResponse(error);
    if (error instanceof CustomRouterStaffRefusal) return error.response;
    throw error;
  }
}

/**
 * Runs a router write for the owner `scope` names. The editor check, with any staff admission it
 * needs, answers first, so a write that never got permission is not audited. Later refusals throw
 * inside the audit, so an organization write a Kilo admin makes through the admin bypass is
 * recorded as a failure when it refuses.
 */
async function runRouterWrite<T>(
  context: CustomRouterRequestContext,
  scope: OwnerType,
  audit: { action: AdminActionAuditAction; message: string; slug: string },
  write: (owner: CustomRouterOwner) => Promise<T>
): Promise<T> {
  const { owner, canEdit } = resolveScopedOwner(context, scope);
  const editorRefusal =
    owner.type === 'org' && !canEdit ? await admitOrganizationEditor(context, owner.id) : null;
  if (editorRefusal instanceof NextResponse) throw new CustomRouterStaffRefusal(editorRefusal);
  if (editorRefusal) throw editorRefusal;
  const run = async () => {
    if (owner.type === 'org') await requireWritableOrganization(owner.id);
    return await write(owner);
  };
  if (owner.type !== 'org') return run();
  return runElevatedOrganizationWrite(
    adminActionContextFromHeaders(context.user, context.headers),
    {
      organizationId: owner.id,
      requiredRoles: ORGANIZATION_BILLING_ROLES,
      action: audit.action,
      message: audit.message,
      metadata: { slug: audit.slug },
    },
    run
  );
}

function bodyTooLarge(): CustomRouterApiError {
  return new CustomRouterApiError(
    'invalid_request',
    `Request body must be at most ${MAX_CUSTOM_ROUTER_BODY_BYTES} bytes`
  );
}

async function readBoundedBody(request: NextRequest): Promise<Uint8Array> {
  const contentLength = request.headers.get('content-length');
  if (
    contentLength &&
    (!/^\d+$/.test(contentLength) || Number(contentLength) > MAX_CUSTOM_ROUTER_BODY_BYTES)
  ) {
    throw bodyTooLarge();
  }
  if (!request.body) return new Uint8Array();

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try {
        chunk = await reader.read();
      } catch {
        throw new CustomRouterApiError('invalid_request', 'Could not read the request body');
      }
      if (chunk.done) break;
      totalBytes += chunk.value.byteLength;
      if (totalBytes > MAX_CUSTOM_ROUTER_BODY_BYTES) {
        try {
          await reader.cancel();
        } catch {
          // The request stays rejected when stream cancellation fails.
        }
        throw bodyTooLarge();
      }
      chunks.push(chunk.value);
    }
  } finally {
    reader.releaseLock();
  }

  const body = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

async function readJsonBody(request: NextRequest): Promise<unknown> {
  const body = await readBoundedBody(request);
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
  } catch {
    throw new CustomRouterApiError('invalid_request', 'Invalid JSON body');
  }
}

type ScopedOwner = { owner: CustomRouterOwner; canEdit: boolean };

function resolveScopedOwner(context: CustomRouterRequestContext, scope: OwnerType): ScopedOwner {
  // A credential bound to an organization names its tenant: it never reaches a personal router,
  // and a personal UTS token never reaches an organization router.
  if (context.verifiedOrganizationId !== null && scope === 'user') throw routerNotFound();
  if (scope === 'user') return { owner: { type: 'user', id: context.user.id }, canEdit: true };
  if (!context.organization) throw routerNotFound();
  if (
    context.verifiedOrganizationId !== null &&
    context.organization.id.toLowerCase() !== context.verifiedOrganizationId
  ) {
    throw routerNotFound();
  }
  if (context.bearerFamily === 'uts' && context.verifiedOrganizationId === null) {
    throw routerNotFound();
  }
  return {
    owner: { type: 'org', id: context.organization.id },
    canEdit: context.organization.canEdit,
  };
}

/**
 * A staff member whose real membership lacks an editor role passed the request
 * guard as that member, without a staff admission. This asks the shared
 * admission for exactly the editor roles, once: null when it admitted them, the
 * guard's refusal verbatim, or the ordinary editor refusal. A non-member was
 * already admitted as staff by the request guard and never reaches it here.
 */
async function admitOrganizationEditor(
  context: CustomRouterRequestContext,
  organizationId: string
): Promise<CustomRouterApiError | NextResponse | null> {
  const editorRequired = new CustomRouterApiError(
    'forbidden',
    'Only organization owners, admins, and billing managers can edit organization routers'
  );
  if (!context.user.is_admin || !context.organization) return editorRequired;
  try {
    await ensureOrganizationAccess(
      context.organization.access,
      organizationId,
      ORGANIZATION_BILLING_ROLES
    );
    return null;
  } catch (error) {
    const refusal = staffRefusalResponse(error);
    if (refusal) return refusal;
    if (error instanceof TRPCError) return editorRequired;
    throw error;
  }
}

async function requireWritableOrganization(organizationId: string): Promise<void> {
  try {
    await requireActiveSubscriptionOrTrial(organizationId);
  } catch (error) {
    if (error instanceof TRPCError) throw new CustomRouterApiError('forbidden', error.message);
    throw error;
  }
}

export function parseRouterParams(params: { scope: string; slug: string }): {
  scope: OwnerType;
  slug: string;
} {
  const scope = OwnerTypeSchema.safeParse(params.scope);
  const slug = CustomRouterSlugSchema.safeParse(params.slug);
  if (!scope.success || !slug.success) throw routerNotFound();
  return { scope: scope.data, slug: slug.data };
}

export function needsClientEval(
  clientEval: boolean,
  variants: readonly CustomRouterVariantStatus[]
): boolean {
  return (
    clientEval &&
    !(
      variants.length > 0 && variants.every(variant => variant.linked || variant.status === 'ready')
    )
  );
}

function customRouterStatusContext(router: CustomRouterDefinition): CustomRouterStatusRequest {
  return { ...customRouterBenchmarkContext(router), routerId: router.id };
}

type CustomRouterStatusSnapshot = {
  variants: Map<string, CustomRouterVariantStatus[]>;
  // Only keys whose status entry carried `aliasTarget` (including explicit null) are stored.
  aliasTargets: Map<string, string | null>;
  pausedBenchmark: CustomRouterStatusResponse['pausedBenchmark'];
  activeBenchmark: CustomRouterStatusResponse['activeBenchmark'];
};

function statusSnapshotFromResponse(
  response: CustomRouterStatusResponse
): CustomRouterStatusSnapshot {
  const variants = new Map<string, CustomRouterVariantStatus[]>();
  const aliasTargets = new Map<string, string | null>();
  for (const entry of response.entries) {
    variants.set(entry.key, entry.variants);
    if (entry.aliasTarget !== undefined) aliasTargets.set(entry.key, entry.aliasTarget);
  }
  return {
    variants,
    aliasTargets,
    pausedBenchmark: response.pausedBenchmark,
    activeBenchmark: response.activeBenchmark,
  };
}

async function fetchVariantStatuses(
  router: CustomRouterDefinition
): Promise<CustomRouterStatusSnapshot | null> {
  try {
    const result = await getCustomRouterStatus(customRouterStatusContext(router));
    if (result.status !== 200 || !('entries' in result.body)) {
      throw new Error(`Custom router status request failed: ${result.status}`);
    }
    return statusSnapshotFromResponse(result.body);
  } catch (error) {
    captureException(error, {
      tags: { source: 'auto_routing_custom_router_status' },
      extra: { routerId: router.id },
    });
    return null;
  }
}

/**
 * Looks up variant statuses for several routers with chunked batch requests. A worker that still
 * answers 404 (rolling deploy) falls back to the per-router endpoint; a batch transport failure
 * degrades to empty variant lists for the affected chunk.
 */
async function fetchVariantStatusesBatch(
  routers: readonly CustomRouterDefinition[]
): Promise<(CustomRouterStatusSnapshot | null)[]> {
  const results: (CustomRouterStatusSnapshot | null)[] = new Array(routers.length).fill(null);
  const entries: {
    index: number;
    router: CustomRouterDefinition;
    context: CustomRouterStatusRequest;
  }[] = [];
  routers.forEach((router, index) => {
    try {
      entries.push({ index, router, context: customRouterStatusContext(router) });
    } catch (error) {
      captureException(error, {
        tags: { source: 'auto_routing_custom_router_status' },
        extra: { routerId: router.id },
      });
    }
  });
  const chunks: (typeof entries)[] = [];
  for (let offset = 0; offset < entries.length; offset += MAX_CUSTOM_ROUTER_STATUS_BATCH_SIZE) {
    chunks.push(entries.slice(offset, offset + MAX_CUSTOM_ROUTER_STATUS_BATCH_SIZE));
  }
  await Promise.all(
    chunks.map(async chunk => {
      try {
        const result = await getCustomRouterStatusesBatch(chunk.map(item => item.context));
        if (result.status === 404) {
          await Promise.all(
            chunk.map(async item => {
              results[item.index] = await fetchVariantStatuses(item.router);
            })
          );
          return;
        }
        if (
          result.status !== 200 ||
          !('results' in result.body) ||
          result.body.results.length !== chunk.length
        ) {
          throw new Error(`Custom router status batch request failed: ${result.status}`);
        }
        result.body.results.forEach((entry, offset) => {
          const item = chunk[offset];
          if (!item) return;
          if (!entry.ok) {
            captureException(new Error(entry.error), {
              tags: { source: 'auto_routing_custom_router_status_batch_item' },
              extra: { routerId: item.router.id },
            });
            results[item.index] = null;
            return;
          }
          results[item.index] = statusSnapshotFromResponse(entry);
        });
      } catch (error) {
        captureException(error, {
          tags: { source: 'auto_routing_custom_router_status_batch' },
          extra: { routerIds: chunk.map(item => item.router.id) },
        });
        for (const item of chunk) results[item.index] = null;
      }
    })
  );
  return results;
}

function toSummaryFromStatuses(
  router: CustomRouterDefinition,
  canEdit: boolean,
  statuses: CustomRouterStatusSnapshot | null
): CustomRouterSummary {
  const clientEvalKeys = router.entries.filter(requiresClientEval).map(customRouterEntryKey);
  const clientEval = new Set(clientEvalKeys);
  const entries = router.entries.map((entry): CustomRouterListEntry => {
    const key = customRouterEntryKey(entry);
    const variants = statuses?.variants.get(key) ?? [];
    const hasAliasTarget = statuses?.aliasTargets.has(key) ?? false;
    return {
      key,
      entry,
      needsClientEval: needsClientEval(clientEval.has(key), variants),
      variants,
      ...(hasAliasTarget ? { aliasTarget: statuses?.aliasTargets.get(key) ?? null } : {}),
    };
  });
  return {
    id: router.id,
    scope: router.ownerType,
    slug: router.slug,
    name: router.name,
    modelId: customRouterModelId(router.ownerType, router.slug),
    baseRouter: router.baseRouter,
    mode: router.mode,
    defaultEntryKey: router.defaultEntryKey,
    canEdit,
    entries,
    ...(statuses?.pausedBenchmark === undefined
      ? {}
      : { pausedBenchmark: statuses.pausedBenchmark }),
    ...(statuses?.activeBenchmark === undefined
      ? {}
      : { activeBenchmark: statuses.activeBenchmark }),
  };
}

async function toSummary(
  router: CustomRouterDefinition,
  canEdit: boolean
): Promise<CustomRouterSummary> {
  const statuses = await fetchVariantStatuses(router);
  return toSummaryFromStatuses(router, canEdit, statuses);
}

function gatewayEntryRejection(model: string, catalog: EligibleCatalog): string | null {
  if (catalog.byId.has(model) || catalog.byokOnlyIds.has(model)) return null;
  if (isVirtualAutoModelId(model)) return 'Auto routers cannot be pool members';
  if (catalog.dataCollectionDeniedIds.has(model)) {
    return 'Custom routers cannot use this model while the organization denies data collection';
  }
  if (catalog.managedIds.has(model) && !catalog.ownerCatalogIds.has(model)) {
    return catalog.organizationId
      ? 'This model is not allowed for the organization'
      : 'This model requires a personal API key or billing connection that can serve it';
  }
  return 'Unknown model. Choose a model from your catalog';
}

function validateMeasuredAs(entries: readonly CustomRouterEntry[]): void {
  for (const entry of entries) {
    if (entry.kind === 'gateway' && !requiresClientEval(entry) && entry.measuredAs) {
      throw new CustomRouterApiError(
        'invalid_request',
        'measuredAs is only for entries the platform cannot serve'
      );
    }
  }
}

async function gatewayEntryRejections(params: {
  userId: string;
  owner: CustomRouterOwner;
  entries: CustomRouterEntry[];
}): Promise<ReadonlyMap<string, string>> {
  const rejections = new Map<string, string>();
  if (!params.entries.some(entry => entry.kind === 'gateway')) return rejections;
  const catalog = await buildEligibleCatalog({
    userId: params.userId,
    organizationId: params.owner.type === 'org' ? params.owner.id : null,
  });
  for (const entry of params.entries) {
    if (entry.kind !== 'gateway') continue;
    const rejection = gatewayEntryRejection(entry.model, catalog);
    if (rejection) rejections.set(customRouterEntryKey(entry), rejection);
  }
  return rejections;
}

function validateNewGatewayEntries(params: {
  entries: CustomRouterEntry[];
  existingKeys: ReadonlySet<string>;
  rejections: ReadonlyMap<string, string>;
}): void {
  params.entries.forEach((entry, index) => {
    const key = customRouterEntryKey(entry);
    const rejection = params.rejections.get(key);
    if (rejection && !params.existingKeys.has(key)) {
      throw new CustomRouterApiError('invalid_request', `entries.${index}: ${rejection}`);
    }
  });
}

/**
 * Models this write adds to the pool. A client entry and a `measuredAs` link are measured by the
 * owner's CLI or by the platform measurement they name, so the platform registry says nothing
 * about whether they can be added.
 */
function newlyAddedGatewayModels(
  entries: readonly CustomRouterEntry[],
  existingKeys: ReadonlySet<string>
): Set<string> {
  const models = new Set<string>();
  for (const entry of entries) {
    if (entry.kind !== 'gateway' || entry.measuredAs !== undefined) continue;
    if (existingKeys.has(customRouterEntryKey(entry))) continue;
    models.add(entry.model);
  }
  return models;
}

/**
 * Refuses a new gateway model when any of its supported variant pairs is permanently unavailable
 * at the target base router: this router benchmarks the whole model, so a partially blocked model
 * could never be measured. A model the pool already had keeps its row; the editor shows the
 * reason instead of deleting it.
 *
 * The check fails closed: an unavailable registry lookup refuses the add with a retryable error.
 * Saves that add no gateway model make no lookup, so they keep working through a Worker rollout.
 */
async function validateNewGatewayModels(params: {
  models: Set<string>;
  entries: readonly CustomRouterEntry[];
  baseRouter: AutoRouter;
}): Promise<void> {
  if (params.models.size === 0) return;
  const blocked = await lookupCustomRouterBlockedModels({
    router: params.baseRouter,
    models: [...params.models],
  }).catch(error => {
    captureException(error, { tags: { source: 'auto_routing_custom_router_blocked_models' } });
    throw new CustomRouterApiError(
      'internal_error',
      `Could not verify that the new ${params.baseRouter} pool models can be benchmarked. Try again.`
    );
  });
  const first = blocked.blocked.find(item => params.models.has(item.model));
  if (!first) return;
  const index = params.entries.findIndex(
    entry => entry.kind === 'gateway' && entry.model === first.model
  );
  const variant = first.pair.variant ? ` (variant ${first.pair.variant})` : '';
  const reason = first.failure.reason ?? first.failure.failureClass;
  throw new CustomRouterApiError(
    'invalid_request',
    `entries.${index}: ${first.model} cannot be benchmarked at the ${params.baseRouter} base router: ${first.pair.model}${variant} is permanently unavailable (${reason})`
  );
}

export const PLATFORM_MEASUREMENTS_CACHE_TTL_MS = 60_000;
export const PLATFORM_MEASUREMENTS_CACHE_MAX_ENTRIES = AUTO_ROUTERS.length;

type PlatformMeasurementsCacheEntry = {
  value: PlatformMeasurementsResponse;
  expiresAt: number;
};

const platformMeasurementsCache = new Map<AutoRouter, PlatformMeasurementsCacheEntry>();
type PlatformMeasurementsInFlight = {
  token: symbol;
  promise: Promise<PlatformMeasurementsResponse>;
};

const platformMeasurementsInFlight = new Map<AutoRouter, PlatformMeasurementsInFlight>();
let platformMeasurementsCacheGeneration = 0;

/**
 * Drops cached platform measurements and fences in-flight lookups started before this call so
 * they cannot publish the invalidated data back into the cache.
 */
export function invalidatePlatformMeasurementsCache(baseRouter?: AutoRouter): void {
  platformMeasurementsCacheGeneration += 1;
  if (baseRouter === undefined) {
    platformMeasurementsCache.clear();
    platformMeasurementsInFlight.clear();
    return;
  }
  platformMeasurementsCache.delete(baseRouter);
  platformMeasurementsInFlight.delete(baseRouter);
}

export async function platformMeasurements(
  baseRouter: AutoRouter
): Promise<PlatformMeasurementsResponse> {
  const cached = platformMeasurementsCache.get(baseRouter);
  if (cached !== undefined) {
    if (cached.expiresAt > Date.now()) return cached.value;
    platformMeasurementsCache.delete(baseRouter);
  }

  const existing = platformMeasurementsInFlight.get(baseRouter);
  if (existing !== undefined) return existing.promise;

  const generation = platformMeasurementsCacheGeneration;
  const token = Symbol();
  const request = (async (): Promise<PlatformMeasurementsResponse> => {
    try {
      const result = await getPlatformMeasurements(baseRouter);
      if (result.status !== 200 || !('models' in result.body)) {
        throw new Error(`Platform measurements request failed: ${result.status}`);
      }
      if (generation === platformMeasurementsCacheGeneration) {
        if (
          !platformMeasurementsCache.has(baseRouter) &&
          platformMeasurementsCache.size >= PLATFORM_MEASUREMENTS_CACHE_MAX_ENTRIES
        ) {
          const oldest = platformMeasurementsCache.keys().next().value;
          if (oldest !== undefined) platformMeasurementsCache.delete(oldest);
        }
        platformMeasurementsCache.set(baseRouter, {
          value: result.body,
          expiresAt: Date.now() + PLATFORM_MEASUREMENTS_CACHE_TTL_MS,
        });
      }
      return result.body;
    } catch (error) {
      captureException(error, { tags: { source: 'auto_routing_platform_measurements' } });
      throw new CustomRouterApiError(
        'internal_error',
        'Could not load platform measurements. Try again.'
      );
    } finally {
      if (platformMeasurementsInFlight.get(baseRouter)?.token === token) {
        platformMeasurementsInFlight.delete(baseRouter);
      }
    }
  })();
  platformMeasurementsInFlight.set(baseRouter, { token, promise: request });
  return request;
}

async function validateLinkedEntries(
  entries: CustomRouterEntry[],
  baseRouter: AutoRouter,
  existingEntries: readonly CustomRouterEntry[] = []
): Promise<void> {
  const existingLinks = new Map(
    existingEntries.map(entry => [customRouterEntryKey(entry), entry.measuredAs])
  );
  const needsValidation = (entry: CustomRouterEntry) =>
    entry.measuredAs !== undefined &&
    entry.measuredAs !== existingLinks.get(customRouterEntryKey(entry));
  if (!entries.some(needsValidation)) return;
  const measurements = await platformMeasurements(baseRouter);
  const models = new Set(measurements.models.map(model => model.model));
  entries.forEach((entry, index) => {
    if (needsValidation(entry) && entry.measuredAs && !models.has(entry.measuredAs)) {
      throw new CustomRouterApiError(
        'invalid_request',
        `entries.${index}.measuredAs: ${entry.measuredAs} has no ready platform measurement for the ${baseRouter} base router`
      );
    }
  });
}

export async function lockOwner(tx: DrizzleTransaction, owner: CustomRouterOwner): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${ownerLockKey(owner)}, 0))`);
}

function ownerLockKey(owner: CustomRouterOwner): string {
  return `auto-routing-custom-routers:${owner.type}:${owner.id}`;
}

/**
 * Serializes an alias promotion against every pool entry writer. A promotion takes this key
 * exclusively while it snapshots the affected pools and commits their observed pins; create,
 * update, delete and pin publication take it shared first, so their committed rows either precede
 * the snapshot or land after the alias config already moved. Always before `lockOwner`.
 */
const ALIAS_PROMOTION_LOCK_KEY = 'auto-routing-custom-routers:alias-promotion';

export async function lockAliasPromotionWrite(tx: DrizzleTransaction): Promise<void> {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock_shared(hashtextextended(${ALIAS_PROMOTION_LOCK_KEY}, 0))`
  );
}

export async function lockAliasPromotionExclusive(tx: DrizzleTransaction): Promise<void> {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${ALIAS_PROMOTION_LOCK_KEY}, 0))`
  );
}

/**
 * Takes every pool owner's lock, in the order every writer takes them, so an ordinary pool save
 * cannot interleave a read of the row with the promotion's rewrite of it.
 *
 * A deployed instance of the previous release takes only `lockOwner`, then re-reads the pool inside
 * its transaction and saves that read. If a promotion rewrote `entries` between that read and the
 * save, the save would erase the new pin. Taking the same keys keeps the promotion ordered against
 * it in both directions without any new protocol on the writer's side, and a writer that lands
 * first still gets pinned, because the promotion re-reads the row under the lock it just took.
 */
export async function lockPoolOwners(
  tx: DrizzleTransaction,
  owners: readonly CustomRouterOwner[]
): Promise<void> {
  if (owners.length === 0) return;
  const keys = [...new Set(owners.map(ownerLockKey))].sort();
  await tx.execute(sql`
    WITH ordered_keys AS MATERIALIZED (
      SELECT lock_key
      FROM unnest(${sql.param(keys)}::text[]) WITH ORDINALITY AS u(lock_key, ord)
      ORDER BY ord
    )
    SELECT pg_advisory_xact_lock(hashtextextended(lock_key, 0))
    FROM ordered_keys
  `);
}

// `customRouterBenchmarkContext` is re-exported from `@kilocode/auto-routing-contracts` to keep
// the web app and the auto-routing Worker on one validated context builder.
export { customRouterBenchmarkContext };

/**
 * The measurement identity of a saved pool: which cases run, never how they are served. A
 * `servingPin` is routing state, so publishing one must neither invalidate a valid quote nor reset
 * a settlement's version, while a concrete model, link, default, or base-router change must.
 * Entry keys are sorted, so entry order is not identity.
 *
 * This is the only value a paid quote needs: the Worker compares `pool_version`, never the context
 * text, because a context has no default entry key and would gain/lose a pin over time.
 */
function customRouterPoolIdentity(router: CustomRouterDefinition): string {
  const entries = router.entries
    .map(entry => ({
      key: customRouterEntryKey(entry),
      entry:
        entry.kind === 'gateway'
          ? { kind: 'gateway' as const, model: entry.model, measuredAs: entry.measuredAs ?? null }
          : {
              kind: 'client' as const,
              provider: entry.provider,
              model: entry.model,
              variants: entry.variants,
              // A client link changes which measurement serves the entry, so it is identity too.
              measuredAs: entry.measuredAs ?? null,
            },
    }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return JSON.stringify({
    baseRouter: router.baseRouter,
    defaultEntryKey: router.defaultEntryKey,
    entries,
  });
}

/**
 * Names one saved pool state. A quote is bound to it, and a start carries the version of the
 * authorized row it read, so a quote issued for an older pool can never be spent after the pool
 * changes in a way that decides which cases run.
 *
 * The version is the measurement identity only — base router, default entry, and each entry's
 * model/`measuredAs` (client entries also keep their variant list). It deliberately excludes
 * `updated_at`, serving pins, pricing, and capabilities: a no-op client re-registration or a pin
 * publication must not invalidate an outstanding quote, nor reset a settlement's version.
 *
 * A genuine link change is identity in both directions: gaining, moving, or dropping `measuredAs`
 * on a saved entry changes which measurement serves it, so it must invalidate the quote.
 */
export function customRouterPoolVersion(router: CustomRouterDefinition): string {
  return createHash('sha256').update(customRouterPoolIdentity(router)).digest('hex');
}

export type CustomRouterBenchmarkSubject = {
  router: CustomRouterDefinition;
  context: CustomRouterBenchmarkContext;
  poolVersion: string;
};

async function maybeFindRouterRow(
  executor: DrizzleTransaction | typeof db,
  owner: CustomRouterOwner,
  slug: string
): Promise<AutoRoutingCustomRouter | undefined> {
  const [row] = await executor
    .select()
    .from(auto_routing_custom_routers)
    .where(and(customRouterOwnerCondition(owner), eq(auto_routing_custom_routers.slug, slug)))
    .limit(1);
  return row;
}

async function findRouterRow(
  executor: DrizzleTransaction | typeof db,
  owner: CustomRouterOwner,
  slug: string
): Promise<AutoRoutingCustomRouter> {
  const row = await maybeFindRouterRow(executor, owner, slug);
  if (!row) throw routerNotFound();
  return row;
}

const ROUTER_BENCHMARK_FENCE_TTL_MS = 120_000;
const ROUTER_BENCHMARK_FENCE_RENEW_MS = 20_000;
const ROUTER_BENCHMARK_FENCE_WAIT_MS = 70_000;
const ROUTER_BENCHMARK_FENCE_RETRY_MS = 25;
const ROUTER_BENCHMARK_FENCE_RETRY_MAX_MS = 1_000;
const ROUTER_BENCHMARK_FENCE_READ_ATTEMPTS = 3;
const ROUTER_BENCHMARK_FENCE_UNAVAILABLE_ATTEMPTS = 3;

function routerFenceBusyError(): CustomRouterApiError {
  return new CustomRouterApiError(
    'internal_error',
    'This pool is busy with a running benchmark. Try again.'
  );
}

function routerFenceRetryDelayMs(baseMs: number): number {
  // Jitter keeps contended operations from polling Redis in lockstep.
  return Math.max(1, Math.round(baseMs * (0.5 + Math.random())));
}

// Deletes the lease only while this operation still owns it, so a lease that expired cannot
// release the lock a later operation holds.
const FENCE_RELEASE_SCRIPT = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0
`;

// Re-acquiring with the same token succeeds after a lost reply, as in the cron run lock.
const FENCE_ACQUIRE_SCRIPT = `
if redis.call('SET', KEYS[1], ARGV[1], 'NX', 'PX', ARGV[2]) then
  return 1
end
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return 1
end
return 0
`;

// Renews the lease only while this operation still owns it, so a holder that outlives the
// initial TTL keeps the fence past the Worker call and its recovery pause.
const FENCE_RENEW_SCRIPT = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('PEXPIRE', KEYS[1], ARGV[2])
end
return 0
`;

const routerBenchmarkFenceTails = new Map<string, Promise<void>>();

async function acquireLocalRouterFence(routerId: string, deadline: number): Promise<() => void> {
  const previous = routerBenchmarkFenceTails.get(routerId) ?? Promise.resolve();
  const gate = Promise.withResolvers<void>();
  const tail = previous.then(() => gate.promise);
  routerBenchmarkFenceTails.set(routerId, tail);
  void tail.then(() => {
    if (routerBenchmarkFenceTails.get(routerId) === tail) {
      routerBenchmarkFenceTails.delete(routerId);
    }
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const remaining = deadline - performance.now();
    if (remaining <= 0) throw routerFenceBusyError();
    const acquired = await Promise.race([
      previous.then(() => true),
      new Promise<false>(resolve => {
        timer = setTimeout(() => resolve(false), remaining);
      }),
    ]);
    if (!acquired) throw routerFenceBusyError();
    return () => gate.resolve();
  } catch (error) {
    gate.resolve();
    throw error;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function acquireRedisRouterFence(
  routerId: string,
  token: string
): Promise<'acquired' | 'locked' | 'unavailable'> {
  try {
    const redis = await getRedisClient();
    const result = await redis.eval(
      FENCE_ACQUIRE_SCRIPT,
      [autoRoutingCustomRouterBenchmarkLockRedisKey(routerId)],
      [token, ROUTER_BENCHMARK_FENCE_TTL_MS]
    );
    return Number(result) === 1 ? 'acquired' : 'locked';
  } catch {
    warnExceptInTest(
      JSON.stringify({ type: 'custom_router_benchmark_fence_unavailable', routerId })
    );
    return 'unavailable';
  }
}

async function renewRedisRouterFence(routerId: string, token: string): Promise<boolean> {
  const redis = await getRedisClient();
  const result = await redis.eval(
    FENCE_RENEW_SCRIPT,
    [autoRoutingCustomRouterBenchmarkLockRedisKey(routerId)],
    [token, ROUTER_BENCHMARK_FENCE_TTL_MS]
  );
  return Number(result) === 1;
}

async function releaseRedisRouterFence(routerId: string, token: string): Promise<void> {
  try {
    const redis = await getRedisClient();
    await redis.eval(
      FENCE_RELEASE_SCRIPT,
      [autoRoutingCustomRouterBenchmarkLockRedisKey(routerId)],
      [token]
    );
  } catch {
    // The lease TTL releases it.
  }
}

/**
 * Serializes a paid benchmark start against risky pool edits and deletes on one router without
 * holding a PostgreSQL transaction, connection, or advisory lock. An in-process FIFO queue orders
 * same-instance operations and a bounded Redis lease orders instances; when Redis is unavailable,
 * the queue still orders this instance and a start verifies the primary row after admission.
 */
export async function withRouterBenchmarkFence<T>(
  routerId: string,
  run: () => Promise<T>
): Promise<T> {
  const deadline = performance.now() + ROUTER_BENCHMARK_FENCE_WAIT_MS;
  const releaseLocal = await acquireLocalRouterFence(routerId, deadline);
  const token = randomUUID();
  let leaseHeld = false;
  let stopped = false;
  let renewTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    let contended = false;
    let unavailableAttempts = 0;
    let retryMs = ROUTER_BENCHMARK_FENCE_RETRY_MS;
    for (;;) {
      const acquisition = await acquireRedisRouterFence(routerId, token);
      if (acquisition === 'acquired') {
        leaseHeld = true;
        break;
      }
      if (acquisition === 'locked') {
        contended = true;
        unavailableAttempts = 0;
      } else {
        unavailableAttempts++;
        // A transient failure before any contention is retried before falling back: a timed-out
        // acquire may hide another instance's live lease. Only a persistent outage from the
        // start permits the local queue fallback; once contention was observed, fail closed.
        if (!contended && unavailableAttempts >= ROUTER_BENCHMARK_FENCE_UNAVAILABLE_ATTEMPTS) {
          break;
        }
      }
      const remaining = deadline - performance.now();
      if (remaining <= 0) throw routerFenceBusyError();
      const delay = Math.min(remaining, routerFenceRetryDelayMs(retryMs));
      await new Promise(resolve => setTimeout(resolve, delay));
      retryMs = Math.min(ROUTER_BENCHMARK_FENCE_RETRY_MAX_MS, retryMs * 2);
    }
    if (leaseHeld) {
      const scheduleRenew = () => {
        renewTimer = setTimeout(() => {
          void (async () => {
            if (stopped) return;
            try {
              if (!(await renewRedisRouterFence(routerId, token))) {
                warnExceptInTest(
                  JSON.stringify({ type: 'custom_router_benchmark_fence_lost', routerId })
                );
                return;
              }
            } catch {
              warnExceptInTest(
                JSON.stringify({ type: 'custom_router_benchmark_fence_renew_failed', routerId })
              );
            }
            if (!stopped) scheduleRenew();
          })();
        }, ROUTER_BENCHMARK_FENCE_RENEW_MS);
        renewTimer.unref?.();
      };
      scheduleRenew();
    }
    return await run();
  } finally {
    stopped = true;
    if (renewTimer !== undefined) clearTimeout(renewTimer);
    // An unavailable acquire may still have set the key before its reply was lost; releasing by
    // token is a no-op when another operation holds it.
    await releaseRedisRouterFence(routerId, token);
    releaseLocal();
  }
}

type RouterFenceOutcome<T> = { retry: true } | { retry: false; value: T };

async function withRouterBenchmarkFenceForSlug<T>(
  owner: CustomRouterOwner,
  slug: string,
  run: (row: AutoRoutingCustomRouter) => Promise<T>
): Promise<T> {
  for (let attempt = 0; attempt < ROUTER_BENCHMARK_FENCE_READ_ATTEMPTS; attempt++) {
    const snapshot = await findRouterRow(db, owner, slug);
    const outcome = await withRouterBenchmarkFence<RouterFenceOutcome<T>>(snapshot.id, async () => {
      const row = await findRouterRow(db, owner, slug);
      if (row.id !== snapshot.id) return { retry: true as const };
      return { retry: false as const, value: await run(row) };
    });
    if (!outcome.retry) return outcome.value;
  }
  throw new CustomRouterApiError(
    'internal_error',
    'The pool changed while this request was in flight. Try again.'
  );
}

function benchmarkSubjectFromRow(row: AutoRoutingCustomRouter): CustomRouterBenchmarkSubject {
  const router = toCustomRouterDefinition(row);
  let context: CustomRouterBenchmarkContext;
  try {
    context = customRouterBenchmarkContext(router);
  } catch (error) {
    if (error instanceof z.ZodError) {
      captureException(error, {
        tags: { source: 'auto_routing_custom_router_benchmark_context' },
        extra: { routerId: router.id },
      });
      throw invalidRequest(error);
    }
    throw error;
  }
  return {
    router,
    context,
    poolVersion: customRouterPoolVersion(router),
  };
}

/**
 * Resolves the owner and router from the caller's authorized scope and reads the current saved
 * row from the primary, never a replica: a benchmark quote or start must fence on the pool an
 * editor just wrote.
 */
export async function loadCustomRouterBenchmarkSubject(params: {
  owner: CustomRouterOwner;
  slug: string;
}): Promise<CustomRouterBenchmarkSubject> {
  return benchmarkSubjectFromRow(await findRouterRow(db, params.owner, params.slug));
}

export type CustomRouterBenchmarkWorkerRef = {
  routerId: string;
  ownerType: OwnerType;
  ownerId: string;
};

/**
 * Resolves only the saved router's identity for operations that address the worker without
 * needing the pool's context or version. Projecting just the id avoids detoasting the wide
 * `entries` column and hashing the pool on every poll.
 */
export async function loadCustomRouterBenchmarkWorkerRef(params: {
  owner: CustomRouterOwner;
  slug: string;
}): Promise<CustomRouterBenchmarkWorkerRef> {
  const [row] = await db
    .select({ id: auto_routing_custom_routers.id })
    .from(auto_routing_custom_routers)
    .where(
      and(
        customRouterOwnerCondition(params.owner),
        eq(auto_routing_custom_routers.slug, params.slug)
      )
    )
    .limit(1);
  if (!row) throw routerNotFound();
  return {
    routerId: row.id,
    ownerType: params.owner.type,
    ownerId: params.owner.id,
  };
}

/**
 * Checks whether the pool changed while a paid start was in flight and, if it did, pauses any
 * admitted request before refusing the start. Recovery runs after `startPaidBenchmark` succeeded
 * or failed because a timeout or lost reply may already have admitted a chargeable request; a 404
 * from the pause is not proof that nothing is running during a mixed-version rollout, so only a
 * confirmed pause is accepted here.
 */
async function pauseChangedPoolAfterStart(
  owner: CustomRouterOwner,
  row: AutoRoutingCustomRouter,
  subject: CustomRouterBenchmarkSubject
): Promise<'unchanged' | 'changed' | 'deleted'> {
  const after = await maybeFindRouterRow(db, owner, subject.router.slug);
  const changed =
    after === undefined ||
    after.id !== row.id ||
    customRouterPoolVersion(toCustomRouterDefinition(after)) !== subject.poolVersion;
  if (!changed) return 'unchanged';
  let paused: Awaited<ReturnType<typeof pausePoolBenchmark>> | null = null;
  try {
    paused = await pausePoolBenchmark({
      ownerType: owner.type,
      ownerId: owner.id,
      routerId: row.id,
    });
  } catch (error) {
    captureException(error, { tags: { source: 'auto_routing_start_pool_changed_pause' } });
  }
  if (!paused || !paused.ok) {
    if (paused && !paused.ok) {
      captureException(new Error(paused.error.message), {
        tags: { source: 'auto_routing_start_pool_changed_pause' },
        extra: { status: paused.status, code: paused.error.code },
      });
    }
    throw new TRPCError({
      code: 'BAD_GATEWAY',
      message:
        'The pool changed while the benchmark was starting, and the running request could not be stopped. Check this pool’s benchmark progress before trying again.',
    });
  }
  return after === undefined ? 'deleted' : 'changed';
}

/**
 * Serializes a paid start against risky pool edits and deletes on the same router through the
 * non-DB per-router benchmark fence. No transaction, connection, or advisory lock is held across
 * the Worker call. The row `run` acts on is read from the primary after admission to the fence,
 * and if the pool changed or was deleted while the call was in flight, any admitted request is
 * paused and refused — including when the call itself failed after the Worker may have admitted
 * it (a timeout or lost reply).
 */
export async function withLockedCustomRouterBenchmarkSubject<T>(
  params: { owner: CustomRouterOwner; slug: string },
  run: (subject: CustomRouterBenchmarkSubject) => Promise<T>
): Promise<T> {
  return withRouterBenchmarkFenceForSlug(params.owner, params.slug, async row => {
    const subject = benchmarkSubjectFromRow(row);
    let outcome: { ok: true; value: T } | { ok: false; error: unknown };
    try {
      outcome = { ok: true, value: await run(subject) };
    } catch (error) {
      outcome = { ok: false, error };
    }
    const recovery = await pauseChangedPoolAfterStart(params.owner, row, subject);
    if (recovery === 'deleted') throw routerNotFound();
    if (recovery === 'changed') {
      throw new TRPCError({
        code: 'CONFLICT',
        message:
          'The pool changed while the benchmark was starting. Check this pool’s benchmark progress before trying again.',
      });
    }
    if (!outcome.ok) throw outcome.error;
    return outcome.value;
  });
}

async function findRouter(
  tx: DrizzleTransaction | typeof db,
  owner: CustomRouterOwner,
  slug: string
): Promise<CustomRouterDefinition> {
  const router = await findCustomRouter(owner, slug, tx);
  if (!router) throw routerNotFound();
  return router;
}

async function saveRouter(
  tx: DrizzleTransaction,
  router: CustomRouterDefinition
): Promise<CustomRouterDefinition> {
  const [row] = await tx
    .update(auto_routing_custom_routers)
    .set({
      name: router.name,
      base_router: router.baseRouter,
      mode: router.mode,
      entries: router.entries,
      default_entry_key: router.defaultEntryKey,
    })
    .where(eq(auto_routing_custom_routers.id, router.id))
    .returning();
  if (!row) throw routerNotFound();
  return toCustomRouterDefinition(row);
}

export async function listCustomRoutersCore(
  context: CustomRouterRequestContext
): Promise<CustomRouterListResponse> {
  const utsTenant = context.bearerFamily === 'uts';
  const organizationBound = context.verifiedOrganizationId !== null;
  const personalVisible = !organizationBound;
  const organizationVisible =
    context.organization !== null &&
    (organizationBound
      ? context.organization.id.toLowerCase() === context.verifiedOrganizationId
      : !utsTenant);
  const owners: CustomRouterOwner[] = [];
  if (personalVisible) owners.push({ type: 'user', id: context.user.id });
  if (organizationVisible && context.organization)
    owners.push({ type: 'org', id: context.organization.id });
  const routers = await listCustomRouters(owners, db);
  const orgCanEdit = organizationVisible ? (context.organization?.canEdit ?? false) : false;
  const canEditFor = (router: CustomRouterDefinition) =>
    (router.ownerType === 'user' && personalVisible) || (router.ownerType === 'org' && orgCanEdit);
  const summaries =
    routers.length > 1
      ? await fetchVariantStatusesBatch(routers).then(statuses =>
          routers.map((router, index) =>
            toSummaryFromStatuses(router, canEditFor(router), statuses[index] ?? null)
          )
        )
      : await Promise.all(routers.map(router => toSummary(router, canEditFor(router))));
  return {
    routers: summaries,
    canCreate: organizationBound
      ? orgCanEdit
      : utsTenant
        ? personalVisible || orgCanEdit
        : !context.organization || orgCanEdit,
  };
}

export async function listCustomRoutersResponse(
  context: CustomRouterRequestContext
): Promise<NextResponse> {
  return NextResponse.json(await listCustomRoutersCore(context));
}

export async function getCustomRouterCore(
  context: CustomRouterRequestContext,
  params: { scope: string; slug: string }
): Promise<CustomRouterResponse> {
  const { scope, slug } = parseRouterParams(params);
  const { owner, canEdit } = resolveScopedOwner(context, scope);
  const router = await findRouter(db, owner, slug);
  return { router: await toSummary(router, canEdit) };
}

export async function getCustomRouterResponse(
  context: CustomRouterRequestContext,
  params: { scope: string; slug: string }
): Promise<NextResponse> {
  return NextResponse.json(await getCustomRouterCore(context, params));
}

function assertCanCreate(existing: { slug: string }[], slug: string): void {
  if (existing.some(row => row.slug === slug)) {
    throw new CustomRouterApiError(
      'invalid_request',
      `A custom router with slug ${slug} already exists`
    );
  }
  if (existing.length >= MAX_CUSTOM_ROUTERS_PER_OWNER) {
    throw new CustomRouterApiError(
      'invalid_request',
      `An owner can have at most ${MAX_CUSTOM_ROUTERS_PER_OWNER} custom routers`
    );
  }
}

async function ownerRouterSlugs(
  executor: DrizzleTransaction | typeof db,
  owner: CustomRouterOwner
): Promise<{ slug: string }[]> {
  return executor
    .select({ slug: auto_routing_custom_routers.slug })
    .from(auto_routing_custom_routers)
    .where(customRouterOwnerCondition(owner));
}

/**
 * Catalog I/O stays outside the owner lock. The transaction serializes the final validation and
 * the write only, so queued saves never hold a pooled connection across an outbound catalog or
 * measurement request. `registerClientEntryResponse` looks a client entry's link up before the
 * lock for the same reason, and refuses when the base router changed meanwhile, because a link
 * for the new difficulty cannot be checked without that request.
 */
export async function createCustomRouterCore(
  context: CustomRouterRequestContext,
  input: CreateCustomRouterRequest
): Promise<CustomRouterResponse> {
  return runRouterWrite(
    context,
    input.scope,
    {
      action: 'organization.custom_router.create',
      message: 'Created a custom router',
      slug: input.slug,
    },
    async owner => {
      assertCanCreate(await ownerRouterSlugs(db, owner), input.slug);
      validateMeasuredAs(input.entries);
      const rejections = await gatewayEntryRejections({
        userId: context.user.id,
        owner,
        entries: input.entries,
      });
      validateNewGatewayEntries({ entries: input.entries, existingKeys: new Set(), rejections });
      await Promise.all([
        validateNewGatewayModels({
          models: newlyAddedGatewayModels(input.entries, new Set()),
          entries: input.entries,
          baseRouter: input.baseRouter,
        }),
        validateLinkedEntries(input.entries, input.baseRouter),
      ]);

      const router = await db.transaction(async tx => {
        await lockAliasPromotionWrite(tx);
        await lockOwner(tx, owner);
        assertCanCreate(await ownerRouterSlugs(tx, owner), input.slug);
        validateNewGatewayEntries({ entries: input.entries, existingKeys: new Set(), rejections });
        const [row] = await tx
          .insert(auto_routing_custom_routers)
          .values({
            owned_by_user_id: owner.type === 'user' ? owner.id : null,
            owned_by_organization_id: owner.type === 'org' ? owner.id : null,
            created_by_user_id: context.user.id,
            slug: input.slug,
            name: input.name,
            base_router: input.baseRouter,
            mode: input.mode,
            entries: input.entries,
            default_entry_key: input.defaultEntryKey,
          })
          .returning();
        if (!row) throw new Error('Custom router insert returned no row');
        return toCustomRouterDefinition(row);
      });

      return { router: await toSummary(router, true) };
    }
  );
}

export async function createCustomRouterResponse(
  context: CustomRouterRequestContext,
  request: NextRequest
): Promise<NextResponse> {
  const parsed = CreateCustomRouterRequestSchema.safeParse(await readJsonBody(request));
  if (!parsed.success) throw invalidRequest(parsed.error);
  return NextResponse.json(await createCustomRouterCore(context, parsed.data), { status: 201 });
}

function applyUpdate(
  current: CustomRouterDefinition,
  input: z.infer<typeof UpdateCustomRouterRequestSchema>
): CustomRouterDefinition {
  // The write schema strips a client-sent serving pin, and only the benchmark settlement writes
  // one. An edit must keep the stored pin, or a moved alias would stop ranking the target the
  // owner already paid to measure.
  const entries = (input.entries ?? current.entries).map(entry => {
    const stored = current.entries.find(
      candidate => customRouterEntryKey(candidate) === customRouterEntryKey(entry)
    );
    return stored?.kind === 'gateway' &&
      entry.kind === 'gateway' &&
      stored.model === entry.model &&
      stored.servingPin
      ? { ...entry, servingPin: stored.servingPin }
      : entry;
  });
  const next: CustomRouterDefinition = {
    ...current,
    name: input.name ?? current.name,
    baseRouter: input.baseRouter ?? current.baseRouter,
    mode: input.mode ?? current.mode,
    entries,
    defaultEntryKey: input.defaultEntryKey ?? current.defaultEntryKey,
  };
  if (!next.entries.some(entry => customRouterEntryKey(entry) === next.defaultEntryKey)) {
    throw new CustomRouterApiError(
      'invalid_request',
      'defaultEntryKey: defaultEntryKey must name a pool entry'
    );
  }
  return next;
}

const MAX_UPDATE_DRIFT_ATTEMPTS = 5;

class CustomRouterPoolDriftError extends Error {
  constructor() {
    super('Custom router changed concurrently');
  }
}

/**
 * Validates an edit against one observed row without holding a database lock. Calls that reach
 * the catalog, the blocked-model registry, or platform measurements happen here, outside every
 * transaction and advisory lock.
 */
async function validateUpdatePlan(params: {
  context: CustomRouterRequestContext;
  owner: CustomRouterOwner;
  current: CustomRouterDefinition;
  input: UpdateCustomRouterRequest;
}): Promise<ReadonlyMap<string, string>> {
  const { context, owner, current, input } = params;
  const planned = applyUpdate(current, input);
  validateMeasuredAs(planned.entries);
  const existingKeys = new Set(current.entries.map(customRouterEntryKey));
  const plannedNewGatewayEntries = planned.entries.filter(
    entry => entry.kind === 'gateway' && !existingKeys.has(customRouterEntryKey(entry))
  );
  const rejections = await gatewayEntryRejections({
    userId: context.user.id,
    owner,
    entries: plannedNewGatewayEntries,
  });
  validateNewGatewayEntries({
    entries: planned.entries,
    existingKeys,
    rejections,
  });
  const plannedAdditions = newlyAddedGatewayModels(planned.entries, existingKeys);
  const changesPoolOrBase = input.entries !== undefined || input.baseRouter !== undefined;
  await Promise.all([
    validateNewGatewayModels({
      models: plannedAdditions,
      entries: planned.entries,
      baseRouter: planned.baseRouter,
    }),
    ...(changesPoolOrBase
      ? [
          validateLinkedEntries(
            planned.entries,
            planned.baseRouter,
            planned.baseRouter === current.baseRouter ? current.entries : []
          ),
        ]
      : []),
  ]);
  return rejections;
}

const poolChangedWhileSaving = () =>
  new CustomRouterApiError('internal_error', 'The pool changed while saving. Try again.');

/**
 * Admits one validated edit to the per-router benchmark fence, pauses before a risky mutation
 * while holding only that non-DB fence, then commits in a short SQL-only transaction. A pool
 * change observed before or under the writer locks returns `null` so the caller revalidates
 * outside every lock.
 */
async function commitValidatedUpdate(params: {
  owner: CustomRouterOwner;
  slug: string;
  input: UpdateCustomRouterRequest;
  current: CustomRouterDefinition;
  rejections: ReadonlyMap<string, string>;
}): Promise<CustomRouterDefinition | null> {
  const { owner, slug, input, current, rejections } = params;
  const currentVersion = customRouterPoolVersion(current);
  return withRouterBenchmarkFence(current.id, async () => {
    const latest = toCustomRouterDefinition(await findRouterRow(db, owner, slug));
    if (latest.id !== current.id || customRouterPoolVersion(latest) !== currentVersion) {
      return null;
    }
    // A risky edit (removal, relink, or base move) stops the live request before the write
    // commits, so no confirmed request keeps measuring a pool that lost a model. Additions
    // change nothing in flight and start no work.
    if (requiresPauseBeforeEdit(latest, applyUpdate(latest, input))) {
      // Confirm under the writer locks that the fence still matches the validated row before
      // stopping live work, so drift that raced the pre-fence validation returns to revalidate
      // without pausing the owner's benchmark.
      const stillCurrent = await db.transaction(async tx => {
        await lockAliasPromotionWrite(tx);
        await lockOwner(tx, owner);
        const locked = await findRouterRow(tx, owner, slug);
        return (
          locked.id === current.id &&
          customRouterPoolVersion(toCustomRouterDefinition(locked)) === currentVersion
        );
      });
      if (!stillCurrent) return null;
      await pausePoolBeforeMutation(owner, latest.id);
    }
    try {
      return await db.transaction(async tx => {
        await lockAliasPromotionWrite(tx);
        await lockOwner(tx, owner);
        const locked = await findRouter(tx, owner, slug);
        if (locked.id !== current.id || customRouterPoolVersion(locked) !== currentVersion) {
          throw new CustomRouterPoolDriftError();
        }
        const next = applyUpdate(locked, input);
        validateNewGatewayEntries({
          entries: next.entries,
          existingKeys: new Set(locked.entries.map(customRouterEntryKey)),
          rejections,
        });
        return saveRouter(tx, next);
      });
    } catch (error) {
      if (error instanceof CustomRouterPoolDriftError) return null;
      throw error;
    }
  });
}

export async function updateCustomRouterCore(
  context: CustomRouterRequestContext,
  params: { scope: string; slug: string },
  input: UpdateCustomRouterRequest
): Promise<CustomRouterResponse> {
  const { scope, slug } = parseRouterParams(params);
  return runRouterWrite(
    context,
    scope,
    { action: 'organization.custom_router.update', message: 'Updated a custom router', slug },
    async owner => {
      for (let attempt = 0; attempt < MAX_UPDATE_DRIFT_ATTEMPTS; attempt++) {
        const current = toCustomRouterDefinition(await findRouterRow(db, owner, slug));
        const rejections = await validateUpdatePlan({
          context,
          owner,
          current,
          input,
        });
        const router = await commitValidatedUpdate({
          owner,
          slug,
          input,
          current,
          rejections,
        });
        if (router) return { router: await toSummary(router, true) };
      }
      throw poolChangedWhileSaving();
    }
  );
}

export async function updateCustomRouterResponse(
  context: CustomRouterRequestContext,
  params: { scope: string; slug: string },
  request: NextRequest
): Promise<NextResponse> {
  const parsed = UpdateCustomRouterRequestSchema.safeParse(await readJsonBody(request));
  if (!parsed.success) throw invalidRequest(parsed.error);
  return NextResponse.json(await updateCustomRouterCore(context, params, parsed.data));
}

/**
 * An edit keeps or drops money already in flight: removing or relinking a gateway model the pool
 * already had, or moving the base router, would leave a confirmed request measuring a pool that no
 * longer exists. Additions are not risky — they start no work.
 */
function requiresPauseBeforeEdit(
  current: CustomRouterDefinition,
  next: CustomRouterDefinition
): boolean {
  if (next.baseRouter !== current.baseRouter) return true;
  const nextLinks = new Map(
    next.entries.flatMap(entry =>
      entry.kind === 'gateway' ? [[customRouterEntryKey(entry), entry.measuredAs] as const] : []
    )
  );
  return current.entries.some(entry => {
    if (entry.kind !== 'gateway') return false;
    const key = customRouterEntryKey(entry);
    return !nextLinks.has(key) || nextLinks.get(key) !== entry.measuredAs;
  });
}

/**
 * Stops the pool's live request before the caller commits a risky edit or a delete. It runs under
 * the non-DB per-router benchmark fence that `start` also takes, so a start cannot be admitted
 * against the pool between the pause and the commit. The Worker resolves and pauses the latest
 * request itself: a progress read could stage the next plan, and this fence may only stop work.
 *
 * Anything but a confirmed pause refuses the mutation. The one exception is a Worker that predates
 * the paid path (404): it holds no request state, which is only reachable during the controlled
 * deploy overlap.
 */
async function pausePoolBeforeMutation(owner: CustomRouterOwner, routerId: string): Promise<void> {
  const paused = await pausePoolBenchmark({
    ownerType: owner.type,
    ownerId: owner.id,
    routerId,
  });
  if (paused.ok || paused.status === 404) return;
  throw new CustomRouterApiError(
    'internal_error',
    'Could not stop the running benchmark before changing this pool. Nothing was changed; try again.'
  );
}

export async function deleteCustomRouterCore(
  context: CustomRouterRequestContext,
  params: { scope: string; slug: string }
): Promise<void> {
  const { scope, slug } = parseRouterParams(params);
  await runRouterWrite(
    context,
    scope,
    { action: 'organization.custom_router.delete', message: 'Deleted a custom router', slug },
    async owner => {
      await withRouterBenchmarkFenceForSlug(owner, slug, async row => {
        await pausePoolBeforeMutation(owner, row.id);
        await db.transaction(async tx => {
          await lockAliasPromotionWrite(tx);
          await lockOwner(tx, owner);
          const current = await findRouterRow(tx, owner, slug);
          // A delete that paused the old row must never remove a router recreated under the
          // same slug while the Worker pause was in flight.
          if (current.id !== row.id) throw routerNotFound();
          await tx
            .delete(auto_routing_custom_routers)
            .where(eq(auto_routing_custom_routers.id, row.id));
        });
      });
    }
  );
}

export async function deleteCustomRouterResponse(
  context: CustomRouterRequestContext,
  params: { scope: string; slug: string }
): Promise<NextResponse> {
  await deleteCustomRouterCore(context, params);
  return new NextResponse(null, { status: 204 });
}

export async function registerClientEntryCore(
  context: CustomRouterRequestContext,
  params: { scope: string; slug: string },
  input: RegisterClientEntryRequest
): Promise<CustomRouterResponse> {
  const { scope, slug } = parseRouterParams(params);
  const incoming = input.entry;
  const key = customRouterEntryKey(incoming);
  return runRouterWrite(
    context,
    scope,
    {
      action: 'organization.custom_router.client_entry.register',
      message: 'Registered a custom router client entry',
      slug,
    },
    async owner => {
      const planned = await findRouter(db, owner, slug);
      // The link lookup runs before the owner lock, as in create and update, so a queued
      // registration never holds a pooled connection across the outbound request. A registration
      // that carries no new link validates nothing.
      await validateLinkedEntries([incoming], planned.baseRouter, planned.entries);

      const router = await withRouterBenchmarkFenceForSlug(owner, slug, () =>
        db.transaction(async tx => {
          await lockAliasPromotionWrite(tx);
          await lockOwner(tx, owner);
          const current = await findRouter(tx, owner, slug);
          if (incoming.measuredAs !== undefined && current.baseRouter !== planned.baseRouter) {
            // The link was checked against the base router read before the lock, and a concurrent
            // save changed it. No locked state proves the link for the new difficulty, and the
            // lookup that would is the one that must stay outside this transaction, so the caller
            // registers again.
            throw new CustomRouterApiError(
              'invalid_request',
              'baseRouter: The benchmark difficulty changed while this request was in flight. Try again.'
            );
          }
          const index = current.entries.findIndex(
            existing => customRouterEntryKey(existing) === key
          );
          if (index === -1 && current.entries.length >= MAX_CUSTOM_ROUTER_ENTRIES) {
            throw new CustomRouterApiError(
              'invalid_request',
              `A custom router can include at most ${MAX_CUSTOM_ROUTER_ENTRIES} models`
            );
          }
          // Re-registering refreshes capabilities and pricing; a stored link stays unless the CLI
          // sends a new one. The web editor clears links.
          const storedLink = index === -1 ? undefined : current.entries[index]?.measuredAs;
          const entry =
            incoming.measuredAs === undefined && storedLink !== undefined
              ? { ...incoming, measuredAs: storedLink }
              : incoming;
          const entries =
            index === -1
              ? [...current.entries, entry]
              : current.entries.map((existing, i) => (i === index ? entry : existing));
          return saveRouter(tx, { ...current, entries });
        })
      );

      return { router: await toSummary(router, true) };
    }
  );
}

export async function registerClientEntryResponse(
  context: CustomRouterRequestContext,
  params: { scope: string; slug: string },
  request: NextRequest
): Promise<NextResponse> {
  const parsed = RegisterClientEntryRequestSchema.safeParse(await readJsonBody(request));
  if (!parsed.success) throw invalidRequest(parsed.error);
  return NextResponse.json(await registerClientEntryCore(context, params, parsed.data));
}

export async function removeClientEntryCore(
  context: CustomRouterRequestContext,
  params: { scope: string; slug: string },
  clientEntry: CustomRouterClientEntryId
): Promise<CustomRouterResponse> {
  const { scope, slug } = parseRouterParams(params);
  const key = customRouterEntryKey({ kind: 'client', ...clientEntry });
  return runRouterWrite(
    context,
    scope,
    {
      action: 'organization.custom_router.client_entry.remove',
      message: 'Removed a custom router client entry',
      slug,
    },
    async owner => {
      const router = await withRouterBenchmarkFenceForSlug(owner, slug, () =>
        db.transaction(async tx => {
          await lockAliasPromotionWrite(tx);
          await lockOwner(tx, owner);
          const current = await findRouter(tx, owner, slug);
          if (!current.entries.some(entry => customRouterEntryKey(entry) === key)) return current;
          if (current.defaultEntryKey === key) {
            throw new CustomRouterApiError(
              'invalid_request',
              'Choose another default member before removing this entry'
            );
          }
          return saveRouter(tx, {
            ...current,
            entries: current.entries.filter(entry => customRouterEntryKey(entry) !== key),
          });
        })
      );

      return { router: await toSummary(router, true) };
    }
  );
}

export async function removeClientEntryResponse(
  context: CustomRouterRequestContext,
  params: { scope: string; slug: string },
  request: NextRequest
): Promise<NextResponse> {
  const parsed = CustomRouterClientEntryIdSchema.safeParse({
    provider: request.nextUrl.searchParams.get('provider') ?? undefined,
    model: request.nextUrl.searchParams.get('model') ?? undefined,
  });
  if (!parsed.success) throw invalidRequest(parsed.error);
  return NextResponse.json(await removeClientEntryCore(context, params, parsed.data));
}
