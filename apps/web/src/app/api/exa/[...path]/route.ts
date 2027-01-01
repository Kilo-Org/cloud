import { NextResponse } from 'next/server';
import { type NextRequest } from 'next/server';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { KILO_API_UTS_SCOPES } from '@kilocode/web-shared/lib/user/kilo-api-bearer';
import { kiloApiBearerFamily } from '@kilocode/web-shared/lib/user/kilo-api-bearer-family';
import { utsScopeEntry } from '@kilocode/uts-contracts';
import { ORGANIZATION_ID_HEADER } from '@kilocode/web-shared/lib/constants';
import { failureResult } from '@kilocode/web-shared/lib/maybe-result';
import { KILO_GATEWAY_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
import { extractBearerToken } from '@kilocode/worker-utils/extract-bearer-token';
import { hasEffectiveOrganizationAccess } from '@kilocode/worker-utils/organization-membership';
import { createUsageId } from '@kilocode/worker-utils/usage-id';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { providerApiKeyHeaderValue } from '@kilocode/web-shared/lib/ai-gateway/providers/provider-api-key-header';
import { after } from 'next/server';
import { wrapInSafeNextResponse } from '@kilocode/web-shared/lib/ai-gateway/upstream-response-headers';
import {
  getExaMonthlyUsage,
  getExaFreeAllowanceMicrodollars,
  recordExaUsage,
} from '@/lib/exa-usage';
import { getBalanceAndOrgSettings } from '@kilocode/web-shared/lib/organizations/organization-usage';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import { captureException } from '@sentry/nextjs';
import { describeDatabaseError } from '@kilocode/web-shared/lib/ai-gateway/usage-record-diagnostics';
import { validateFeatureHeader, FEATURE_HEADER } from '@kilocode/web-shared/lib/feature-detection';
import { buildExaUsageRecord, ExaCostAbovePerCallMaximumError } from '@/lib/exa-usage-record';
import {
  isExaUsageQueueFallbackAvailable,
  queueExaUsageAfterFailedWrite,
} from '@/lib/exa-usage-fallback';
import {
  EXA_ALLOWED_PATHS,
  isExaAllowedPath,
  type ExaAllowedPath,
  type ExaUsageRecord,
} from '@kilocode/usage-contracts';
import { z } from 'zod';

const EXA_BASE_URL = 'https://api.exa.ai';
const MICRODOLLARS_PER_DOLLAR = 1_000_000;
const EXA_PUBLICATION_RESERVE_MS = 45_000;
const WRITE_DEADLINE_MESSAGE = 'Exa usage write exceeded the invocation deadline.';

/** The write was never attempted because the remaining invocation budget was already spent. */
class ExaUsageWriteSkippedError extends Error {
  constructor() {
    super(WRITE_DEADLINE_MESSAGE);
    this.name = 'ExaUsageWriteSkippedError';
  }
}

/**
 * The function limit covers the whole invocation, including the upstream Exa request and the
 * `after()` work. That work can wait out the writer's 120-second statement timeout and then
 * spend up to 40 seconds publishing the same record, so this leaves about 140 seconds for the
 * request itself. It is a bound, not an end-to-end guarantee.
 */
export const maxDuration = 300;

const ExaCostResponseSchema = z.object({
  costDollars: z
    .object({
      total: z.number().finite().optional(),
    })
    .optional(),
});

function extractExaPath(url: URL): ExaAllowedPath | null {
  const prefix = '/api/exa';
  if (!url.pathname.startsWith(prefix)) return null;
  const path = url.pathname.slice(prefix.length);
  return isExaAllowedPath(path) ? path : null;
}

/** The billed cost, 0 for a free call, or undefined when Exa reported no cost at all. */
function extractCostMicrodollars(responseBody: unknown): number | undefined {
  const costDollars = ExaCostResponseSchema.parse(responseBody).costDollars?.total;
  if (costDollars === undefined || costDollars === 0) return costDollars;
  if (costDollars < 0) {
    throw new Error('Exa response costDollars.total must be positive.');
  }

  const costMicrodollars = Math.round(costDollars * MICRODOLLARS_PER_DOLLAR);
  if (!Number.isSafeInteger(costMicrodollars) || costMicrodollars <= 0) {
    throw new Error('Exa response cost must convert to a positive safe integer.');
  }
  return costMicrodollars;
}

/**
 * Bounds the direct write so the publication budget survives. The writer receives the remaining
 * budget as a transaction-local idle timeout, so a write abandoned at the deadline cannot stay
 * idle holding its connection and locks. A write that commits anyway is deduplicated by `id` and
 * `occurredAt` on the queued replay, so publishing the same record cannot charge twice.
 */
async function recordExaUsageWithinDeadline(record: ExaUsageRecord, remainingMs: number) {
  if (remainingMs <= 0) throw new ExaUsageWriteSkippedError();

  let timer: ReturnType<typeof setTimeout> | undefined;
  const write = recordExaUsage(record, { deadlineMs: remainingMs });
  write.catch(() => {});
  try {
    return await Promise.race([
      write,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(WRITE_DEADLINE_MESSAGE)), remainingMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** The one Exa path whose receiver opts in to UTS; every other path stays legacy-only. */
const UTS_ADMITTED_PATH: ExaAllowedPath = '/search';

/** This receiver admits only the clients the registry names for the Exa scope. */
const EXA_UTS_ALLOWED_CLIENTS = utsScopeEntry(KILO_API_UTS_SCOPES.exaSearch)?.allowedClients;

type UtsAdmission = { requestHeaders: Headers; organizationId: string | undefined };

/**
 * The UTS admission of this request, or null when it keeps the legacy path. The legacy path keeps
 * `KILO_GATEWAY_AUDIENCE`; the UTS admission refuses that audience on an opted-in route. The
 * bearer family is decided first, so a UTS bearer, even one this server cannot verify, never
 * reaches the legacy verifier under its gateway audience. A UTS bearer's own organization header
 * is removed here: the shared gate refuses it on a personal route, and this route applies the
 * legacy membership check to the verified subject instead.
 */
function utsAdmissionFor(
  request: NextRequest,
  exaPath: ExaAllowedPath | null
): UtsAdmission | null {
  if (exaPath !== UTS_ADMITTED_PATH) return null;
  const token = extractBearerToken(request.headers.get('authorization'));
  if (token === null || kiloApiBearerFamily(token) !== 'uts') return null;
  const requestHeaders = new Headers(request.headers);
  const organizationId = requestHeaders.get(ORGANIZATION_ID_HEADER) ?? undefined;
  requestHeaders.delete(ORGANIZATION_ID_HEADER);
  return { requestHeaders, organizationId };
}

export async function POST(request: NextRequest) {
  const invocationStartedAt = performance.now();
  const exaPath = extractExaPath(new URL(request.url));
  const utsAdmission = utsAdmissionFor(request, exaPath);
  const {
    user,
    authFailedResponse,
    organizationId: authOrganizationId,
  } = await getUserFromAuth(
    utsAdmission === null
      ? { adminOnly: false, expectedAudience: KILO_GATEWAY_AUDIENCE }
      : {
          adminOnly: false,
          uts: {
            scope: KILO_API_UTS_SCOPES.exaSearch,
            // A PAT carrying kilo-api:exa.search may call the billed proxy from scripts; the
            // verifier's registry check keeps that to PAT-eligible scopes only.
            allowPat: true,
            ...(EXA_UTS_ALLOWED_CLIENTS !== undefined && {
              allowedClients: EXA_UTS_ALLOWED_CLIENTS,
            }),
          },
          requestHeaders: utsAdmission.requestHeaders,
        }
  );
  if (authFailedResponse) return authFailedResponse;

  if (!exaPath) {
    return NextResponse.json(
      { error: `Invalid path. Allowed: ${EXA_ALLOWED_PATHS.join(', ')}` },
      { status: 400 }
    );
  }

  // A personal UTS token selects an organization through the same header and membership rule as
  // the legacy path; billing then names that organization.
  let organizationId = authOrganizationId;
  if (utsAdmission?.organizationId !== undefined) {
    const selectedOrganizationId = utsAdmission.organizationId;
    if (!z.uuid().safeParse(selectedOrganizationId).success) {
      return NextResponse.json(failureResult('Invalid organization ID format'), { status: 400 });
    }
    if (
      !(await hasEffectiveOrganizationAccess(readDb, {
        kiloUserId: user.id,
        organizationId: selectedOrganizationId,
      }))
    ) {
      return NextResponse.json(failureResult('Access denied (not a member of the organization)'), {
        status: 403,
      });
    }
    organizationId = selectedOrganizationId;
  }

  let exaApiKey: string;
  try {
    exaApiKey = await readServerSecret('EXA_API_KEY');
  } catch {
    captureException(new Error('Exa API key read failed'));
    return NextResponse.json({ error: 'Internal Server Error' }, { status: 500 });
  }
  if (!exaApiKey) {
    captureException(new Error('EXA_API_KEY is not configured'));

    return NextResponse.json({ error: 'Internal Server Error' }, { status: 500 });
  }

  // Check monthly allowance and balance.
  // freeAllowance is the stored value from the first request of the month;
  // null means no row yet, so we compute from the helper.
  // Use read replica for monthly usage check - this is a read-only operation that can tolerate
  // slight replication lag, and provides lower latency for US users
  const { usage: monthlyUsage, freeAllowance: storedAllowance } = await getExaMonthlyUsage(
    user.id,
    readDb
  );
  const allowance = storedAllowance ?? getExaFreeAllowanceMicrodollars(new Date(), user);
  const isPaidRequest = monthlyUsage >= allowance;

  if (isPaidRequest) {
    const { balance } = await getBalanceAndOrgSettings(organizationId, user, readDb, 'usage');
    if (balance <= 0) {
      return NextResponse.json(
        {
          error: 'Exa free allowance exhausted and no credit balance available',
          monthlyAllowance: `$${(allowance / 1_000_000).toFixed(2)}`,
          used: `$${(monthlyUsage / 1_000_000).toFixed(2)}`,
        },
        { status: 402 }
      );
    }
  }

  // Strip `stream` to guarantee JSON responses with costDollars for billing
  const rawBody = await request.text();
  let parsedBody: unknown;
  try {
    parsedBody = JSON.parse(rawBody);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }
  if (typeof parsedBody !== 'object' || parsedBody === null || Array.isArray(parsedBody)) {
    return NextResponse.json({ error: 'Invalid request body' }, { status: 400 });
  }
  const requestBody = parsedBody as Record<string, unknown>;
  delete requestBody.stream;

  const featureId = validateFeatureHeader(request.headers.get(FEATURE_HEADER)) ?? undefined;
  const type = typeof requestBody.type === 'string' ? requestBody.type : undefined;

  let headers: Headers;
  try {
    headers = new Headers({
      'Content-Type': 'application/json',
      'x-api-key': providerApiKeyHeaderValue(exaApiKey, 'raw'),
    });
  } catch {
    captureException(new Error('Exa authorization header is invalid'));
    return NextResponse.json({ error: 'Internal Server Error' }, { status: 500 });
  }

  let response: Response;
  try {
    response = await fetch(`${EXA_BASE_URL}${exaPath}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(requestBody),
      signal: request.signal,
    });
  } catch {
    captureException(new Error('Exa upstream request could not be completed'));
    return NextResponse.json({ error: 'Exa upstream unavailable' }, { status: 502 });
  }

  if (response.status >= 400) {
    console.error(
      `[exa] upstream error: status=${response.status} user=${user.id} path=${exaPath}`
    );
    void response.body?.cancel().catch(() => {});
    return wrapInSafeNextResponse(
      Response.json({ error: 'Exa upstream request failed' }, { status: response.status })
    );
  }

  // Record cost asynchronously after sending the response
  const cloned = response.clone();
  const usageId = createUsageId();
  const occurredAt = new Date().toISOString();
  after(async () => {
    let record: ExaUsageRecord | undefined;
    try {
      const body: unknown = await cloned.json();
      const costMicrodollars = extractCostMicrodollars(body);
      if (costMicrodollars === undefined) {
        // Exa may still bill this call. No price is known to charge, so it is reported for
        // reconciliation instead of being dropped silently.
        captureException(new Error('Exa response omitted costDollars.total'), {
          tags: {
            route: '/api/exa/[...path]',
            exaPath,
            usage_failure_stage: 'cost_missing',
          },
          extra: { userId: user.id, usageId, responseStatus: response.status },
        });
        return;
      }
      if (costMicrodollars === 0) return;

      record = buildExaUsageRecord({
        id: usageId,
        occurredAt,
        userId: user.id,
        organizationId,
        path: exaPath,
        costMicrodollars,
        chargedToBalance: isPaidRequest,
        freeAllowanceMicrodollars: allowance,
        featureId,
        type,
      });
      const publicationReserveMs = (await isExaUsageQueueFallbackAvailable())
        ? EXA_PUBLICATION_RESERVE_MS
        : 0;
      const writeBudgetMs =
        maxDuration * 1_000 - publicationReserveMs - (performance.now() - invocationStartedAt);
      await recordExaUsageWithinDeadline(record, writeBudgetMs);
    } catch (error) {
      const stage =
        error instanceof ExaCostAbovePerCallMaximumError
          ? 'cost_above_max'
          : record === undefined
            ? 'cost_parse'
            : error instanceof ExaUsageWriteSkippedError
              ? 'write_skipped'
              : 'record_write';
      // The stage is a tag, so alerting keys on `cost_above_max` directly.
      captureException(stage === 'cost_parse' ? new Error('Exa usage cost parse failed') : error, {
        tags: {
          route: '/api/exa/[...path]',
          exaPath,
          usage_failure_stage: stage,
        },
        extra: {
          userId: user.id,
          responseStatus: response.status,
        },
      });
      const fallback =
        record === undefined ? undefined : await queueExaUsageAfterFailedWrite(record);
      const describedCode = stage === 'cost_parse' ? null : describeDatabaseError(error).code;
      const code =
        describedCode !== null && /^[0-9A-Z]{5}$/.test(describedCode) ? describedCode : null;
      console.error('[exa] usage record failed; charge may be unrecorded', {
        exa_path: exaPath,
        payer_kind: organizationId ? 'organization' : 'personal',
        charged_to_balance: isPaidRequest,
        ...(record === undefined ? {} : { cost_microdollars: record.costMicrodollars }),
        stage,
        error:
          code === null
            ? {
                type:
                  error instanceof z.ZodError
                    ? 'validation'
                    : error instanceof SyntaxError
                      ? 'syntax'
                      : 'unknown',
              }
            : { type: 'database', code },
        ...fallback,
      });
    }
  });

  return wrapInSafeNextResponse(response);
}
