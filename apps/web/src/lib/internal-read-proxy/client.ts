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
import { existingBrowserSessionSetup } from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';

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

async function mintUtsStaffToken(): Promise<string> {
  const auth = await getUserFromAuth({ adminOnly: true });
  const session = auth.utsBrowserSession;
  if (!session || session.generation === null || session.reservationLive) {
    throw new InternalReadProxyStepUpRequiredError();
  }
  const { handle } = session;
  const setup = existingBrowserSessionSetup();
  if (setup === null) {
    throw new InternalReadProxyClientError(
      503,
      'not_configured',
      'UTS browser session not configured'
    );
  }
  const minted = await setup.client.mintAccountToken(handle, {
    scope: INTERNAL_READ_PROXY_STAFF_MANAGE_SCOPE,
  });
  if (minted.kind === 'invalid_session') throw new InternalReadProxyStepUpRequiredError();
  if (minted.kind === 'failed' && minted.error === 'insufficient_user_authentication') {
    throw new InternalReadProxyStepUpRequiredError();
  }
  if (minted.kind !== 'ok') {
    throw new InternalReadProxyClientError(
      minted.kind === 'retryable' ? 503 : 403,
      minted.kind === 'retryable' ? 'unavailable' : 'identity_rejected'
    );
  }
  return minted.value;
}

async function postManage(
  path: string,
  body: Record<string, unknown>
): Promise<InternalReadProxyManageResult> {
  const [workloadToken, staffToken] = await Promise.all([
    mintStsToken(STS_INTERNAL_READ_PROXY_TOKENS_MANAGE),
    mintUtsStaffToken(),
  ]);
  let response: Response;
  try {
    response = await fetch(`${proxyOrigin()}${path}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${workloadToken}`,
        [UTS_STAFF_AUTHORIZATION_HEADER]: `Bearer ${staffToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
      redirect: 'manual',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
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
      response.status || 502,
      response.status === 503 ? 'unavailable' : 'unexpected_response'
    );
  }
  if (parsed.data.status === 'step_up_required') {
    throw new InternalReadProxyStepUpRequiredError();
  }
  return parsed.data;
}

export function listInternalReadProxyTokens(
  input: InternalReadProxyListRequest
): Promise<InternalReadProxyManageResult> {
  return postManage(INTERNAL_READ_PROXY_PATHS.tokensList, input);
}

export function mintInternalReadProxyToken(
  input: InternalReadProxyMintRequest
): Promise<InternalReadProxyManageResult> {
  return postManage(INTERNAL_READ_PROXY_PATHS.tokensMint, input);
}

export function revokeInternalReadProxyToken(
  input: InternalReadProxyRevokeRequest
): Promise<InternalReadProxyManageResult> {
  return postManage(INTERNAL_READ_PROXY_PATHS.tokensRevoke, input);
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
  let response: Response;
  try {
    response = await fetch(`${proxyOrigin()}${INTERNAL_READ_PROXY_PATHS.subjectsRevoke}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${workloadToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(input),
      redirect: 'manual',
      signal: AbortSignal.timeout(remainingMs),
    });
  } catch {
    if (options.deadlineMs !== undefined && Date.now() >= options.deadlineMs) {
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
    throw new InternalReadProxyClientError(response.status || 502, 'unexpected_response');
  }
  return parsed.data;
}
