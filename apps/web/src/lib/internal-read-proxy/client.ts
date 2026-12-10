import 'server-only';
import {
  INTERNAL_READ_PROXY_PATHS,
  INTERNAL_READ_PROXY_STAFF_MANAGE_SCOPE,
  InternalReadProxyListResponseSchema,
  InternalReadProxyMintResponseSchema,
  InternalReadProxyRevokeResponseSchema,
  InternalReadProxyRevokeSubjectResponseSchema,
  STS_INTERNAL_READ_PROXY_SUBJECTS_REVOKE,
  STS_INTERNAL_READ_PROXY_TOKENS_MANAGE,
  UTS_STAFF_AUTHORIZATION_HEADER,
  type InternalReadProxyListRequest,
  type InternalReadProxyListResponse,
  type InternalReadProxyMintRequest,
  type InternalReadProxyMintResponse,
  type InternalReadProxyRevokeRequest,
  type InternalReadProxyRevokeResponse,
  type InternalReadProxyRevokeSubjectRequest,
  type InternalReadProxyRevokeSubjectResponse,
} from '@kilocode/sts-contracts';
import {
  localStsIssuer,
  stsServiceToken,
  stsServiceTokenFrom,
} from '@kilocode/web-shared/lib/sts-service-tokens';
import { browserSessionSetup } from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import type { z } from 'zod';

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
  grant: typeof STS_INTERNAL_READ_PROXY_TOKENS_MANAGE | typeof STS_INTERNAL_READ_PROXY_SUBJECTS_REVOKE
): Promise<string> {
  const localIssuer = localStsIssuer();
  return localIssuer === null
    ? stsServiceToken('production', grant)
    : stsServiceTokenFrom(localIssuer, grant);
}

async function mintUtsStaffToken(): Promise<string> {
  const auth = await getUserFromAuth({ adminOnly: true });
  const handle = auth.utsBrowserSession?.handle;
  if (handle === undefined) throw new InternalReadProxyStepUpRequiredError();
  const setup = browserSessionSetup(undefined, undefined, 'existing');
  if (setup === null) {
    throw new InternalReadProxyClientError(503, 'not_configured', 'UTS browser session not configured');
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

async function postManage<TResponse>(
  path: string,
  body: Record<string, unknown>,
  schema: z.ZodType<TResponse>
): Promise<TResponse> {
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
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
    throw new InternalReadProxyClientError(503, 'unavailable', 'Failed to reach internal-read-proxy');
  }
  const json: unknown = await response.json().catch(() => null);
  if (
    response.status === 403 &&
    typeof json === 'object' &&
    json !== null &&
    'status' in json &&
    json.status === 'step_up_required'
  ) {
    throw new InternalReadProxyStepUpRequiredError();
  }
  const parsed = schema.safeParse(json);
  if (!parsed.success) {
    throw new InternalReadProxyClientError(
      response.status || 502,
      response.status === 503 ? 'unavailable' : 'unexpected_response'
    );
  }
  return parsed.data;
}

export function listInternalReadProxyTokens(
  input: InternalReadProxyListRequest
): Promise<InternalReadProxyListResponse> {
  return postManage(
    INTERNAL_READ_PROXY_PATHS.tokensList,
    input,
    InternalReadProxyListResponseSchema
  );
}

export function mintInternalReadProxyToken(
  input: InternalReadProxyMintRequest
): Promise<InternalReadProxyMintResponse> {
  return postManage(
    INTERNAL_READ_PROXY_PATHS.tokensMint,
    input,
    InternalReadProxyMintResponseSchema
  );
}

export function revokeInternalReadProxyToken(
  input: InternalReadProxyRevokeRequest
): Promise<InternalReadProxyRevokeResponse> {
  return postManage(
    INTERNAL_READ_PROXY_PATHS.tokensRevoke,
    input,
    InternalReadProxyRevokeResponseSchema
  );
}

export async function revokeInternalReadProxySubject(
  input: InternalReadProxyRevokeSubjectRequest
): Promise<InternalReadProxyRevokeSubjectResponse> {
  const workloadToken = await mintStsToken(STS_INTERNAL_READ_PROXY_SUBJECTS_REVOKE);
  let response: Response;
  try {
    response = await fetch(`${proxyOrigin()}${INTERNAL_READ_PROXY_PATHS.internalSubjectsRevoke}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${workloadToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(input),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
    throw new InternalReadProxyClientError(503, 'unavailable', 'Failed to reach internal-read-proxy');
  }
  const json: unknown = await response.json().catch(() => null);
  const parsed = InternalReadProxyRevokeSubjectResponseSchema.safeParse(json);
  if (!parsed.success) {
    throw new InternalReadProxyClientError(response.status || 502, 'unexpected_response');
  }
  return parsed.data;
}
