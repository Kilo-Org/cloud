import 'server-only';
import {
  INTERNAL_READ_PROXY_PATHS,
  INTERNAL_READ_PROXY_STAFF_MANAGE_SCOPE,
  InternalReadProxyManageResultSchema,
  STS_INTERNAL_READ_PROXY_SUBJECTS_REVOKE,
  STS_INTERNAL_READ_PROXY_TOKENS_MANAGE,
  UTS_STAFF_AUTHORIZATION_HEADER,
  internalReadProxyMintBindingTarget,
  type InternalReadProxyListRequest,
  type InternalReadProxyManageResult,
  type InternalReadProxyMintBindingTarget,
  type InternalReadProxyMintRequest,
  type InternalReadProxyRevokeRequest,
  type InternalReadProxyRevokeSubjectRequest,
} from '@kilocode/sts-contracts';
import { isLoopbackHostname } from '@kilocode/web-shared/lib/loopback-host';
import {
  StsTokenTimeoutError,
  localStsIssuer,
  stsServiceToken,
  stsServiceTokenFrom,
  stsServiceTokenWithin,
} from '@kilocode/web-shared/lib/sts-service-tokens';
import { mintStaffCredentials, type StaffBrowserContext } from '@/lib/admin/staff-credentials';
import { STEP_UP_REQUIRED_ERROR } from '@/lib/admin/admin-error-codes';

const DEFAULT_PRODUCTION_ORIGIN = 'https://internal-read-proxy.kiloapps.io';
const DEFAULT_LOCAL_ORIGIN = 'http://localhost:8828';
const REQUEST_TIMEOUT_MS = 10_000;
// Decoded-byte cap enforced BEFORE JSON parsing: management results (a bounded token-history
// page plus summaries) fit far below this, and an oversized upstream body must fail as
// `unexpected_response` without ever materializing.
const MAX_RESPONSE_BYTES = 1_048_576;
const responseDecoder = new TextDecoder();

async function readBoundedJson(response: Response): Promise<unknown> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) {
    void response.body?.cancel().catch(() => undefined);
    return null;
  }
  if (response.body === null) return response.json().catch(() => null);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_RESPONSE_BYTES) {
        void reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
  } catch {
    return null;
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return JSON.parse(responseDecoder.decode(bytes)) as unknown;
  } catch {
    return null;
  }
}

export class InternalReadProxyStepUpRequiredError extends Error {
  constructor() {
    super(STEP_UP_REQUIRED_ERROR);
  }
}

export class InternalReadProxyClientError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(
    status: number,
    code: string,
    readonly reason: 'not_configured' | 'preflight' | 'upstream',
    message?: string,
    options?: ErrorOptions
  ) {
    super(message ?? `internal-read-proxy answered ${code} (${status})`, options);
    this.status = status;
    this.code = code;
  }
}

function proxyOrigin(): string {
  const configured = process.env.INTERNAL_READ_PROXY_URL?.trim();
  if (!configured) {
    return localStsIssuer() === null ? DEFAULT_PRODUCTION_ORIGIN : DEFAULT_LOCAL_ORIGIN;
  }
  const url = URL.parse(configured);
  if (
    url === null ||
    (url.protocol !== 'https:' &&
      !(url.protocol === 'http:' && isLoopbackHostname(url.hostname))) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new InternalReadProxyClientError(503, 'not_configured', 'not_configured');
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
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

function preflightUnavailable(): InternalReadProxyClientError {
  return new InternalReadProxyClientError(503, 'unavailable', 'preflight');
}

async function postProxy(args: {
  origin: string;
  path: string;
  body: unknown;
  headers: Record<string, string>;
  timeoutMs: number;
  deadlineMs?: number;
}): Promise<InternalReadProxyManageResult> {
  // A native timeout signal cannot be cancelled and would pin its timer for the full bound
  // after a fast answer; a controller cleared in `finally` (after the fetch AND the body
  // read below) releases it as soon as the response settles.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), args.timeoutMs);
  try {
    let response: Response;
    try {
      response = await fetch(`${args.origin}${args.path}`, {
        method: 'POST',
        headers: { ...args.headers, 'content-type': 'application/json' },
        body: JSON.stringify(args.body),
        redirect: 'manual',
        signal: controller.signal,
      });
    } catch {
      if (args.deadlineMs !== undefined && Date.now() >= args.deadlineMs) {
        throw new InternalReadProxyDeadlineExceededError();
      }
      throw new InternalReadProxyClientError(
        503,
        'unavailable',
        'upstream',
        'Failed to reach internal-read-proxy'
      );
    }
    if (response.status >= 300 && response.status < 400) {
      void response.body?.cancel().catch(() => undefined);
      throw new InternalReadProxyClientError(502, 'unexpected_redirect', 'upstream');
    }
    const json: unknown = await readBoundedJson(response);
    const parsed = InternalReadProxyManageResultSchema.safeParse(json);
    if (
      !parsed.success ||
      (response.status >= 500 &&
        parsed.data.status !== 'unavailable' &&
        parsed.data.status !== 'not_configured')
    ) {
      throw new InternalReadProxyClientError(
        response.status < 400 ? 502 : response.status,
        response.status === 503 ? 'unavailable' : 'unexpected_response',
        'upstream'
      );
    }
    return parsed.data;
  } finally {
    clearTimeout(timer);
  }
}

async function postManage(
  ctx: StaffBrowserContext,
  path: string,
  body: Record<string, unknown>,
  readProxyMint?: InternalReadProxyMintBindingTarget
): Promise<InternalReadProxyManageResult> {
  const origin = proxyOrigin();
  const { workloadToken, staffToken } = await mintStaffCredentials(
    ctx,
    {
      scope: INTERNAL_READ_PROXY_STAFF_MANAGE_SCOPE,
      ...(readProxyMint === undefined ? {} : { readProxyMint }),
    },
    {
      mintWorkload: () => mintStsToken(STS_INTERNAL_READ_PROXY_TOKENS_MANAGE),
      notConfigured: () =>
        new InternalReadProxyClientError(
          503,
          'not_configured',
          'not_configured',
          'UTS browser session not configured'
        ),
      unavailable: preflightUnavailable,
      mapFailure: failure => {
        if (
          failure.kind === 'invalid_session' ||
          (failure.kind === 'refused' && failure.error === 'insufficient_user_authentication')
        ) {
          return new InternalReadProxyStepUpRequiredError();
        }
        return failure.kind === 'retryable' || failure.reason === 'unavailable'
          ? preflightUnavailable()
          : new InternalReadProxyClientError(403, 'identity_rejected', 'preflight');
      },
    }
  ).catch((error: unknown) => {
    if (
      error instanceof InternalReadProxyClientError ||
      error instanceof InternalReadProxyStepUpRequiredError
    ) {
      throw error;
    }
    throw new InternalReadProxyClientError(
      503,
      'unavailable',
      'preflight',
      'Failed to prepare proxy credentials',
      { cause: error }
    );
  });
  const parsed = await postProxy({
    origin,
    path,
    body,
    headers: {
      authorization: `Bearer ${workloadToken}`,
      [UTS_STAFF_AUTHORIZATION_HEADER]: `Bearer ${staffToken}`,
    },
    timeoutMs: REQUEST_TIMEOUT_MS,
  });
  if (parsed.status === 'step_up_required') throw new InternalReadProxyStepUpRequiredError();
  if (parsed.status === 'not_configured') {
    throw new InternalReadProxyClientError(503, parsed.status, 'not_configured');
  }
  if (parsed.status === 'unavailable') {
    throw new InternalReadProxyClientError(503, parsed.status, 'upstream');
  }
  return parsed;
}

export function listInternalReadProxyTokens(
  ctx: StaffBrowserContext,
  input: InternalReadProxyListRequest
): Promise<InternalReadProxyManageResult> {
  return postManage(ctx, INTERNAL_READ_PROXY_PATHS.tokensList, input);
}

export async function mintInternalReadProxyToken(
  ctx: StaffBrowserContext,
  input: InternalReadProxyMintRequest
): Promise<InternalReadProxyManageResult> {
  const readProxyMint = await internalReadProxyMintBindingTarget(input);
  return postManage(ctx, INTERNAL_READ_PROXY_PATHS.tokensMint, input, readProxyMint);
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
    origin: proxyOrigin(),
    path: INTERNAL_READ_PROXY_PATHS.subjectsRevoke,
    body: input,
    headers: { authorization: `Bearer ${workloadToken}` },
    timeoutMs: remainingMs,
    deadlineMs: options.deadlineMs,
  });
}
