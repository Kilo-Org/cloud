import jwt from 'jsonwebtoken';
import { fetchWithTimeout, readBoundedBody, redactErrorForLog } from '@kilocode/worker-utils';
import { CLOUD_AGENT_NEXT_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
import { DEFAULT_BACKEND_URL, TRPC_MAX_BODY_BYTES } from './constants.js';
import { readBoundedRequestBodyBytes } from './bounded-request-body.js';
import { logger } from './logger.js';
import type { Env } from './types.js';
import {
  isKiloResourceAudienceAllowed,
  verifyKiloTokenForPolicy,
} from '@kilocode/worker-utils/kilo-token-policy';
import {
  issueRuntimeProxyAttestation,
  RUNTIME_PROXY_ATTESTATION_HEADER,
} from '@kilocode/worker-utils/runtime-proxy-attestation';
import { readCloudAgentNextSecret, secretReadFailure } from './secrets.js';
import { hasRuntimeAuthorizationClaim } from './session/runtime-authorization-persistence.js';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import {
  CLOUD_AGENT_INSUFFICIENT_CREDITS_MESSAGE,
  meetsCloudAgentMinimumBalance,
} from '@kilocode/app-shared/cloud-agent';

/**
 * Result of balance validation - either success or failure with HTTP status.
 * Used when auth has already been validated by middleware.
 *
 * Failure statuses:
 * - 402: the payer has insufficient credits.
 * - 404: the resolved payer scope is not accessible to the caller.
 * - 500: the balance read failed.
 * - 503: the payer scope could not be read, and the caller can retry.
 */
export type BalanceOnlyResult =
  | { success: true }
  | { success: false; status: 402 | 404 | 500 | 503; message: string };

export const BALANCE_VALIDATION_TIMEOUT_MS = 5_000;
const BALANCE_RESPONSE_MAX_BYTES = 64 * 1024;

const RUNTIME_BALANCE_AUTHORIZATION_LOG_TAG = 'runtime_balance_authorization_failed';

function scrubCredentialValues(text: string, credentials: readonly (string | undefined)[]): string {
  let scrubbed = text;
  for (const credential of credentials) {
    if (credential) scrubbed = scrubbed.split(credential).join('[redacted]');
  }
  return scrubbed;
}

function errorClass(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

function cancelUnreadResponseBody(response: Response): void {
  try {
    // Best-effort teardown that must not change the balance result or outlive the
    // bounded call: start the cancel but never await a source whose cancel() never settles.
    void response.body?.cancel().catch(() => undefined);
  } catch {
    // Body cancellation is best-effort teardown and must not change the balance result.
  }
}

/**
 * Validates balance only, skipping JWT validation.
 * Use this when auth has already been validated by middleware.
 *
 * This function returns 402, 500, or success. Its callers can also return 404
 * or 503 when they cannot resolve the payer scope.
 *
 * @param token - The already-validated JWT token
 * @param orgId - Optional organization ID for org-specific balance check
 * @param env - Worker environment with secrets and bindings
 * @param ctx - The invocation's context, for a secret read's bundle revalidation
 * @param timeoutMs - Maximum duration of the outbound balance request and body read
 */
export async function validateBalanceOnly(
  token: string,
  orgId: string | undefined,
  env: Env,
  ctx?: SecretsExecutionContext,
  timeoutMs: number = BALANCE_VALIDATION_TIMEOUT_MS
): Promise<BalanceOnlyResult> {
  const backendUrl = env.KILOCODE_BACKEND_BASE_URL || DEFAULT_BACKEND_URL;

  const headers = new Headers({
    Authorization: `Bearer ${token}`,
  });
  if (orgId) {
    headers.set('X-KiloCode-OrganizationId', orgId);
  }

  // Decode only to select the endpoint; the backend verifies the bearer and
  // current user/organization authorization for its exact expected audience.
  let claims: ReturnType<typeof jwt.decode>;
  try {
    claims = jwt.decode(token);
  } catch {
    return { success: false, status: 500, message: 'Failed to verify balance' };
  }
  const isControlToken =
    claims !== null &&
    typeof claims === 'object' &&
    isKiloResourceAudienceAllowed(claims.aud, {
      audience: CLOUD_AGENT_NEXT_AUDIENCE,
      mode: 'required',
    });
  const balancePath = isControlToken ? '/api/cloud-agent-next/balance' : '/api/profile/balance';
  let runtimeSecret: string | undefined;
  if (hasRuntimeAuthorizationClaim(claims)) {
    const runtimeBalanceFailure = {
      success: false,
      status: 500,
      message: 'Failed to verify runtime balance authorization',
    } as const;

    try {
      runtimeSecret = await readCloudAgentNextSecret(env, 'NEXTAUTH_SECRET', ctx);
    } catch (error) {
      const failure = secretReadFailure(error);
      logger
        .withFields({
          logTag: RUNTIME_BALANCE_AUTHORIZATION_LOG_TAG,
          stage: 'secret_read',
          secretReason: failure?.reason ?? 'unclassified',
          retryable: failure?.retryable ?? false,
          errorClass: errorClass(error),
          error: scrubCredentialValues(redactErrorForLog(error).error, [token]),
        })
        .error('Runtime balance authorization failed');
      return runtimeBalanceFailure;
    }
    if (!runtimeSecret) {
      logger
        .withFields({
          logTag: RUNTIME_BALANCE_AUTHORIZATION_LOG_TAG,
          stage: 'secret_read',
          secretReason: 'empty',
          retryable: false,
          errorClass: 'EmptySecret',
          error: 'NEXTAUTH_SECRET is empty',
        })
        .error('Runtime balance authorization failed');
      return runtimeBalanceFailure;
    }

    let verified: Awaited<ReturnType<typeof verifyKiloTokenForPolicy>>;
    try {
      verified = await verifyKiloTokenForPolicy(token, runtimeSecret, {
        audience: 'kilo-api',
        mode: 'required',
      });
    } catch (error) {
      logger
        .withFields({
          logTag: RUNTIME_BALANCE_AUTHORIZATION_LOG_TAG,
          stage: 'token_verification',
          errorClass: errorClass(error),
          error: scrubCredentialValues(redactErrorForLog(error).error, [token, runtimeSecret]),
        })
        .error('Runtime balance authorization failed');
      return runtimeBalanceFailure;
    }

    const authorization = verified.claims.runtimeAuthorization;
    if (
      !authorization ||
      authorization.resourceKind !== 'cloud-agent-next' ||
      verified.claims.organizationId !== orgId
    ) {
      const reason = !authorization
        ? 'missing_runtime_authorization'
        : authorization.resourceKind !== 'cloud-agent-next'
          ? 'invalid_resource_kind'
          : 'organization_mismatch';
      logger
        .withFields({
          logTag: RUNTIME_BALANCE_AUTHORIZATION_LOG_TAG,
          stage: 'authorization_scope',
          reason,
        })
        .error('Runtime balance authorization failed');
      return runtimeBalanceFailure;
    }

    try {
      headers.set(
        RUNTIME_PROXY_ATTESTATION_HEADER,
        await issueRuntimeProxyAttestation({
          secret: runtimeSecret,
          audience: 'kilo-api',
          userId: verified.userId,
          authorizationId: authorization.id,
          resourceId: authorization.resourceId,
          bearer: token,
        })
      );
    } catch (error) {
      logger
        .withFields({
          logTag: RUNTIME_BALANCE_AUTHORIZATION_LOG_TAG,
          stage: 'attestation_issuance',
          errorClass: errorClass(error),
          error: scrubCredentialValues(redactErrorForLog(error).error, [token, runtimeSecret]),
        })
        .error('Runtime balance authorization failed');
      return runtimeBalanceFailure;
    }
  }

  let response: Response;
  try {
    response = await fetchWithTimeout(
      fetch,
      `${backendUrl}${balancePath}`,
      {
        method: 'GET',
        // Workerd rejects `redirect: 'error'`, so request manual handling and fail
        // closed below instead of following redirects with billable credentials.
        redirect: 'manual',
        headers,
      },
      timeoutMs
    );
  } catch (error) {
    const rawError = error instanceof Error ? error.message : String(error);
    const scrubbedError = scrubCredentialValues(rawError, [
      token,
      runtimeSecret,
      headers.get(RUNTIME_PROXY_ATTESTATION_HEADER) ?? undefined,
    ]);
    logger
      .withFields({
        errorClass: errorClass(error),
        error: redactErrorForLog(scrubbedError).error,
      })
      .error('Failed to fetch balance');
    return { success: false, status: 500, message: 'Failed to verify balance' };
  }

  try {
    if (response.status >= 300 && response.status < 400) {
      logger
        .withFields({ status: response.status, statusText: response.statusText })
        .error('Balance API returned a redirect');
      return { success: false, status: 500, message: 'Failed to verify balance' };
    }

    if (!response.ok) {
      logger
        .withFields({ status: response.status, statusText: response.statusText })
        .error('Balance API returned error');
      return { success: false, status: 500, message: 'Failed to verify balance' };
    }

    let data: unknown;
    try {
      const read = response.body
        ? await readBoundedBody(response.body, BALANCE_RESPONSE_MAX_BYTES, {
            deadlineMs: timeoutMs,
          })
        : null;
      if (read === null || !read.ok) {
        return { success: false, status: 500, message: 'Invalid balance response' };
      }
      data = JSON.parse(
        new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(read.bytes)
      );
    } catch {
      return { success: false, status: 500, message: 'Invalid balance response' };
    }
    if (!isRecord(data)) {
      return { success: false, status: 500, message: 'Invalid balance response' };
    }

    if (
      data.isDepleted ||
      typeof data.balance !== 'number' ||
      !meetsCloudAgentMinimumBalance(data.balance)
    ) {
      return { success: false, status: 402, message: CLOUD_AGENT_INSUFFICIENT_CREDITS_MESSAGE };
    }

    return { success: true };
  } finally {
    cancelUnreadResponseBody(response);
  }
}

/**
 * Extracts the tRPC procedure name from a URL pathname.
 * @example "/trpc/initiateSessionStream" -> "initiateSessionStream"
 */
export function extractProcedureName(pathname: string): string | null {
  const match = pathname.match(/^\/trpc\/([^?/]+)/);
  return match ? match[1] : null;
}

const TRPC_ENDPOINT = 'trpc';

function trimSlashes(path: string): string {
  const withoutLeading = path.startsWith('/') ? path.slice(1) : path;
  return withoutLeading.endsWith('/') ? withoutLeading.slice(0, -1) : withoutLeading;
}

/**
 * Extracts every procedure name from a tRPC request path.
 *
 * tRPC identifies a batch with `?batch=1`, percent-decodes the path, then
 * splits it on commas. Empty segments stay in place because tRPC pairs each
 * segment with the input at the same index.
 *
 * Returns `null` when the path cannot be decoded, or decodes to something no
 * procedure name contains (`/`, or a second layer of `%` encoding), so an
 * ambiguous path is rejected rather than silently treated as unbillable.
 */
export function extractProcedureNames(pathname: string, isBatch: boolean): string[] | null {
  const trimmed = trimSlashes(pathname);
  if (trimmed !== TRPC_ENDPOINT && !trimmed.startsWith(`${TRPC_ENDPOINT}/`)) return [];

  const remainder = trimmed.slice(TRPC_ENDPOINT.length);
  const encodedPath = trimSlashes(remainder);
  if (encodedPath === '') return [];

  let path: string;
  try {
    path = decodeURIComponent(encodedPath);
  } catch {
    return null;
  }
  if (/[/%]/.test(path)) return null;

  return isBatch ? path.split(',') : [path];
}

export type TrpcCallInput = {
  procedure: string;
  input: unknown;
};

export type TrpcCallsReadResult =
  | { success: true; isBatch: boolean; calls: TrpcCallInput[] }
  | { success: false; message: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function readRawInputs(
  request: Request,
  url: URL
): Promise<{ success: true; value: unknown } | { success: false }> {
  if (request.method === 'GET') {
    const inputParam = url.searchParams.get('input');
    if (!inputParam) return { success: true, value: undefined };
    try {
      return { success: true, value: JSON.parse(inputParam) };
    } catch {
      return { success: false };
    }
  }

  if (request.body === null) return { success: true, value: undefined };
  try {
    const bytes = await readBoundedRequestBodyBytes(request, TRPC_MAX_BODY_BYTES);
    if (bytes === undefined) return { success: false };
    if (bytes.byteLength === 0) return { success: true, value: undefined };
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes);
    return { success: true, value: JSON.parse(text) };
  } catch {
    return { success: false };
  }
}

/**
 * Reads the procedure names and the raw input for each call in a tRPC request.
 *
 * Batch inputs are keyed by call index (`{"0": ..., "1": ...}`). Non-batch
 * requests use the body (or the `input` query parameter for GET) directly.
 * The middleware must inspect the same raw inputs tRPC will hand to each
 * procedure so it can enforce balance per scope instead of once per request.
 */
export async function readTrpcCalls(request: Request, url: URL): Promise<TrpcCallsReadResult> {
  const isBatch = url.searchParams.get('batch') === '1';
  const procedures = extractProcedureNames(url.pathname, isBatch);
  if (procedures === null) {
    return { success: false, message: 'Invalid request path' };
  }

  const rawInputs = await readRawInputs(request, url);
  if (!rawInputs.success) {
    return {
      success: false,
      message: request.method === 'GET' ? 'Invalid request input' : 'Invalid request body',
    };
  }

  if (isBatch && rawInputs.value !== undefined && !isRecord(rawInputs.value)) {
    return { success: false, message: 'Invalid request body' };
  }

  const inputs = isBatch ? (rawInputs.value as Record<string, unknown> | undefined) : undefined;
  return {
    success: true,
    isBatch,
    calls: procedures.map((procedure, index) => ({
      procedure,
      input: isBatch ? inputs?.[String(index)] : rawInputs.value,
    })),
  };
}

export type BalanceRequestScope = {
  orgId?: string;
  sessionId?: string;
};

/**
 * Reads the organization and session identifiers a balance-required procedure
 * will actually use.
 *
 * `start` creates a new scope from `options.kilocodeOrganizationId`; a
 * top-level field is not part of that schema and must not select a different
 * payer. Session procedures take the authorized scope from the session itself
 * after access validation; a caller-supplied organization can only narrow that
 * check.
 */
export function extractBalanceRequestScope(procedure: string, input: unknown): BalanceRequestScope {
  if (!isRecord(input)) return {};

  let orgId: string | undefined;
  if (procedure === 'start') {
    const options = input.options;
    if (isRecord(options) && typeof options.kilocodeOrganizationId === 'string') {
      orgId = options.kilocodeOrganizationId;
    }
  } else if (typeof input.kilocodeOrganizationId === 'string') {
    orgId = input.kilocodeOrganizationId;
  } else {
    const options = input.options;
    if (isRecord(options) && typeof options.kilocodeOrganizationId === 'string') {
      orgId = options.kilocodeOrganizationId;
    }
  }

  const sessionId =
    typeof input.cloudAgentSessionId === 'string' ? input.cloudAgentSessionId : undefined;

  return { orgId, sessionId };
}

/**
 * Extracts organization ID from tRPC input in URL query params.
 * For GET requests (subscriptions), input is JSON-encoded in the 'input' query param.
 */
export function extractOrgIdFromUrl(url: URL): string | undefined {
  const inputParam = url.searchParams.get('input');
  if (!inputParam) return undefined;

  try {
    const input: unknown = JSON.parse(inputParam);
    if (input && typeof input === 'object' && 'kilocodeOrganizationId' in input) {
      const value = (input as Record<string, unknown>).kilocodeOrganizationId;
      if (typeof value === 'string') {
        return value;
      }
    }
  } catch (error) {
    throw new Error(
      `Failed to parse tRPC input: ${error instanceof Error ? error.message : String(error)}`
    );
  }

  return undefined;
}

/**
 * Set of V2 mutation procedure names that require balance validation.
 *
 * Includes both the legacy (`initiateFromKilocodeSessionV2`, `sendMessageV2`)
 * and unified (`start`, `send`) surfaces — all of them result in model usage
 * once the queued message is flushed to the wrapper.
 */
export const BALANCE_REQUIRED_MUTATIONS = new Set([
  'initiateFromKilocodeSessionV2',
  'sendMessageV2',
  'start',
  'send',
  'createHostedWorkspace',
  'createHostedWorkspaceSession',
  'continueHostedWorkspace',
]);
