import 'server-only';
import {
  INTERNAL_READ_PROXY_PATHS,
  INTERNAL_READ_PROXY_STAFF_MANAGE_SCOPE,
  InternalReadProxyManageResultSchema,
  STS_INTERNAL_READ_PROXY_SUBJECTS_REVOKE,
  STS_INTERNAL_READ_PROXY_TOKENS_MANAGE,
  UTS_STAFF_AUTHORIZATION_HEADER,
  type InternalReadProxyListRequest,
  type InternalReadProxyManageResult,
  type InternalReadProxyMintRequest,
  type InternalReadProxyRevokeRequest,
  type InternalReadProxyRevokeSubjectRequest,
} from '@kilocode/sts-contracts';
import {
  StsTokenTimeoutError,
  localStsIssuer,
  stsServiceToken,
  stsServiceTokenFrom,
  stsServiceTokenWithin,
} from '@kilocode/web-shared/lib/sts-service-tokens';
import { mintStaffCredentials, type StaffBrowserContext } from '@/lib/admin/staff-credentials';

const DEFAULT_PRODUCTION_ORIGIN = 'https://internal-read-proxy.kiloapps.io';
const DEFAULT_LOCAL_ORIGIN = 'http://localhost:8828';
const REQUEST_TIMEOUT_MS = 10_000;

export class InternalReadProxyStepUpRequiredError extends Error {
  constructor() {
    super('uts_step_up_required');
  }
}

export class InternalReadProxyClientError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message?: string) {
    super(message ?? `internal-read-proxy answered ${code} (${status})`);
    this.status = status;
    this.code = code;
  }
}

function proxyOrigin(): string {
  const configured = process.env.INTERNAL_READ_PROXY_URL?.trim();
  if (configured) return configured.replace(/\/+$/, '');
  return localStsIssuer() === null ? DEFAULT_PRODUCTION_ORIGIN : DEFAULT_LOCAL_ORIGIN;
}

async function mintStsToken(
  grant:
    | typeof STS_INTERNAL_READ_PROXY_TOKENS_MANAGE
    | typeof STS_INTERNAL_READ_PROXY_SUBJECTS_REVOKE
): Promise<string> {
  const localIssuer = localStsIssuer();
  return localIssuer === null
    ? stsServiceToken('production', grant)
    : stsServiceTokenFrom(localIssuer, grant);
}

function unavailable(): InternalReadProxyClientError {
  return new InternalReadProxyClientError(503, 'unavailable');
}

async function postProxy(args: {
  path: string;
  body: unknown;
  headers: Record<string, string>;
  timeoutMs: number;
  deadlineMs?: number;
}): Promise<InternalReadProxyManageResult> {
  let response: Response;
  try {
    response = await fetch(`${proxyOrigin()}${args.path}`, {
      method: 'POST',
      headers: { ...args.headers, 'content-type': 'application/json' },
      body: JSON.stringify(args.body),
      redirect: 'manual',
      signal: AbortSignal.timeout(args.timeoutMs),
    });
  } catch {
    if (args.deadlineMs !== undefined && Date.now() >= args.deadlineMs) {
      throw new InternalReadProxyDeadlineExceededError();
    }
    throw new InternalReadProxyClientError(
      503,
      'unavailable',
      'Failed to reach internal-read-proxy'
    );
  }
  if (response.status >= 300 && response.status < 400) {
    throw new InternalReadProxyClientError(502, 'unexpected_redirect');
  }
  const json: unknown = await response.json().catch(() => null);
  const parsed = InternalReadProxyManageResultSchema.safeParse(json);
  if (!parsed.success) {
    throw new InternalReadProxyClientError(
      response.ok ? 502 : response.status,
      response.status === 503 ? 'unavailable' : 'unexpected_response'
    );
  }
  return parsed.data;
}

async function postManage(
  ctx: StaffBrowserContext,
  path: string,
  body: Record<string, unknown>
): Promise<InternalReadProxyManageResult> {
  const { workloadToken, staffToken } = await mintStaffCredentials(
    ctx,
    { scope: INTERNAL_READ_PROXY_STAFF_MANAGE_SCOPE },
    {
      mintWorkload: () => mintStsToken(STS_INTERNAL_READ_PROXY_TOKENS_MANAGE),
      notConfigured: () =>
        new InternalReadProxyClientError(
          503,
          'not_configured',
          'UTS browser session not configured'
        ),
      unavailable,
      mapFailure: failure => {
        if (
          failure.kind === 'invalid_session' ||
          (failure.kind === 'refused' && failure.error === 'insufficient_user_authentication')
        ) {
          return new InternalReadProxyStepUpRequiredError();
        }
        return failure.kind === 'retryable' || failure.reason === 'unavailable'
          ? unavailable()
          : new InternalReadProxyClientError(403, 'identity_rejected');
      },
    }
  );
  const parsed = await postProxy({
    path,
    body,
    headers: {
      authorization: `Bearer ${workloadToken}`,
      [UTS_STAFF_AUTHORIZATION_HEADER]: `Bearer ${staffToken}`,
    },
    timeoutMs: REQUEST_TIMEOUT_MS,
  });
  if (parsed.status === 'step_up_required') throw new InternalReadProxyStepUpRequiredError();
  if (parsed.status === 'unavailable' || parsed.status === 'not_configured') {
    throw new InternalReadProxyClientError(503, parsed.status);
  }
  return parsed;
}

export function listInternalReadProxyTokens(
  ctx: StaffBrowserContext,
  input: InternalReadProxyListRequest
): Promise<InternalReadProxyManageResult> {
  return postManage(ctx, INTERNAL_READ_PROXY_PATHS.tokensList, input);
}

export function mintInternalReadProxyToken(
  ctx: StaffBrowserContext,
  input: InternalReadProxyMintRequest
): Promise<InternalReadProxyManageResult> {
  return postManage(ctx, INTERNAL_READ_PROXY_PATHS.tokensMint, input);
}

export function revokeInternalReadProxyToken(
  ctx: StaffBrowserContext,
  input: InternalReadProxyRevokeRequest
): Promise<InternalReadProxyManageResult> {
  return postManage(ctx, INTERNAL_READ_PROXY_PATHS.tokensRevoke, input);
}

export class InternalReadProxyDeadlineExceededError extends Error {
  constructor() {
    super('Deadline exceeded before completing internal-read-proxy request');
    this.name = 'InternalReadProxyDeadlineExceededError';
  }
}

export async function revokeInternalReadProxySubject(
  input: InternalReadProxyRevokeSubjectRequest,
  options: { deadlineMs?: number } = {}
): Promise<InternalReadProxyManageResult> {
  const mintTimeoutMs =
    options.deadlineMs !== undefined ? options.deadlineMs - Date.now() : undefined;
  if (mintTimeoutMs !== undefined && mintTimeoutMs <= 0) {
    throw new InternalReadProxyDeadlineExceededError();
  }
  let workloadToken: string;
  try {
    const localIssuer = localStsIssuer();
    workloadToken =
      mintTimeoutMs !== undefined
        ? await stsServiceTokenWithin(
            localIssuer ?? 'production',
            STS_INTERNAL_READ_PROXY_SUBJECTS_REVOKE,
            { timeoutMs: mintTimeoutMs }
          )
        : await mintStsToken(STS_INTERNAL_READ_PROXY_SUBJECTS_REVOKE);
  } catch (error) {
    if (error instanceof StsTokenTimeoutError) {
      throw new InternalReadProxyDeadlineExceededError();
    }
    throw error;
  }
  const remainingMs =
    options.deadlineMs !== undefined
      ? Math.min(REQUEST_TIMEOUT_MS, options.deadlineMs - Date.now())
      : REQUEST_TIMEOUT_MS;
  if (remainingMs <= 0) throw new InternalReadProxyDeadlineExceededError();
  return postProxy({
    path: INTERNAL_READ_PROXY_PATHS.subjectsRevoke,
    body: input,
    headers: { authorization: `Bearer ${workloadToken}` },
    timeoutMs: remainingMs,
    deadlineMs: options.deadlineMs,
  });
}
