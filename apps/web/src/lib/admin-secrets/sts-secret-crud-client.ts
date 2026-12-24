import 'server-only';
import {
  STS_ISSUERS,
  STS_SECRET_CRUD,
  STS_SECRET_CRUD_APPROVE,
  STS_SECRET_CRUD_INCLUDE_REJECTED_BY_HEADER,
  SecretCrudResultSchema,
  UTS_STAFF_AUTHORIZATION_HEADER,
  type SecretCrudPath,
  type SecretCrudResult,
} from '@kilocode/sts-contracts';
import {
  UTS_ENDPOINTS,
  UTS_SECRET_CRUD_CONFIRM_PATH,
  type BrowserSecretCrudWriteTarget,
} from '@kilocode/uts-contracts';
import {
  localStsIssuer,
  stsServiceToken,
  stsServiceTokenFrom,
} from '@kilocode/web-shared/lib/sts-service-tokens';
import {
  mintStaffCredentials,
  type StaffBrowserContext,
  type StaffCredentials,
} from '@/lib/admin/staff-credentials';
import {
  APPROVAL_CONFIRMATION_EXPIRED_ERROR,
  STEP_UP_REQUIRED_ERROR,
} from '@/lib/admin/admin-error-codes';

/**
 * The UTS-origin confirmation URL for one approval decision: the operator's browser
 * leaves the web origin, confirms with a passkey on the UTS origin, and returns to
 * `/admin/secrets` with the single-use confirmation code.
 */
export function utsConfirmUrl(binding: { requestId: string; nonce: string }): string {
  const issuer =
    localStsIssuer() === null ? UTS_ENDPOINTS.production.issuer : UTS_ENDPOINTS.development.issuer;
  // Only the challenge reference crosses: UTS reads the canonical change (decision,
  // operation, folder, key) back from STS itself, so nothing here can alter it.
  const query = new URLSearchParams({
    request_id: binding.requestId,
    nonce: binding.nonce,
  });
  return `${issuer}${UTS_SECRET_CRUD_CONFIRM_PATH}?${query.toString()}`;
}

/**
 * The BFF half of secret CRUD (Step 14): a thin proxy to STS's internal routes. It holds no
 * approval state and no Infisical access. Each call carries two credentials STS verifies
 * itself: this deployment's scoped STS service token (workload `web`) and a UTS access token
 * minted here from the staff member's live browser session, so STS — not this process —
 * decides who the staff member is and whether they may approve. A blind-write value transits
 * this process in memory only: never stored, logged or echoed.
 */

export class StsSecretCrudError extends Error {
  readonly result: SecretCrudResult;
  constructor(result: SecretCrudResult) {
    super(`STS secret CRUD answered ${result.status}`);
    this.result = result;
  }
}

/**
 * The staff browser session cannot currently mint a UTS token (no handle, an ended
 * session, or a session UTS refuses). The router maps this to the step-up wire code so
 * the admin UI sends the staff member through UTS re-authentication (the admin layout's
 * step-up interstitial / a fresh sign-in) instead of surfacing an unrecoverable conflict;
 * retrying after re-auth mints a fresh token and the flow continues.
 */
export class StsStaffStepUpRequiredError extends Error {
  constructor() {
    super(STEP_UP_REQUIRED_ERROR);
  }
}

/**
 * The approve-scope mint refused a live session: UTS answers `step_up_required` when the
 * single-use confirmation code is expired or already redeemed. Re-authenticating the
 * browser session cannot fix that; the operator restarts the approval ceremony instead.
 */
export class StsConfirmationExpiredError extends Error {
  constructor() {
    super(APPROVAL_CONFIRMATION_EXPIRED_ERROR);
  }
}

function unavailable(retryAfterSeconds = 30): StsSecretCrudError {
  return new StsSecretCrudError({ status: 'unavailable', retryAfterSeconds });
}

/** The only result a successful STS call returns; every refusal throws `StsSecretCrudError`. */
export type SecretCrudOkResult = Extract<SecretCrudResult, { status: 'ok' }>;

export function resolveSecretCrudCredentials(
  ctx: StaffBrowserContext | undefined,
  options: {
    approval?: boolean;
    confirmationCode?: string;
    secretCrudWrite?: BrowserSecretCrudWriteTarget;
  } = {}
): Promise<StaffCredentials> {
  return mintStaffCredentials(
    ctx,
    {
      scope: options.approval ? STS_SECRET_CRUD_APPROVE.scope : STS_SECRET_CRUD.scope,
      confirmationCode: options.confirmationCode,
      ...(options.secretCrudWrite === undefined
        ? {}
        : { secretCrudWrite: options.secretCrudWrite }),
    },
    {
      mintWorkload: async () => {
        const issuer = localStsIssuer();
        return issuer === null
          ? stsServiceToken('production', STS_SECRET_CRUD)
          : stsServiceTokenFrom(issuer, STS_SECRET_CRUD);
      },
      notConfigured: () => new StsSecretCrudError({ status: 'not_configured' }),
      unavailable,
      mapFailure: failure => {
        if (failure.kind === 'invalid_session') return new StsStaffStepUpRequiredError();
        if (failure.kind === 'retryable') return unavailable(failure.retryAfterSeconds ?? 30);
        if (failure.error === 'insufficient_user_authentication') {
          return options.approval
            ? new StsConfirmationExpiredError()
            : new StsStaffStepUpRequiredError();
        }
        return failure.reason === 'unavailable'
          ? unavailable()
          : new StsSecretCrudError({ status: 'identity_rejected' });
      },
    }
  );
}

/** A secret-CRUD answer is small JSON; past this bound the peer is broken, never buffered whole. */
const SECRET_CRUD_MAX_RESPONSE_BYTES = 256 * 1024;

async function readBoundedCrudJson(response: Response): Promise<unknown> {
  if (response.body === null) throw new SyntaxError('empty body');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.byteLength === 0) continue;
      size += value.byteLength;
      if (size > SECRET_CRUD_MAX_RESPONSE_BYTES) {
        throw new Error('secret-CRUD response over bound');
      }
      chunks.push(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
}

export async function callStsSecretCrud(
  path: SecretCrudPath,
  body: Record<string, unknown>,
  options: {
    /** The request's scoped UTS browser session, already resolved at the auth boundary. */
    ctx?: StaffBrowserContext;
    /** Pre-resolved credentials, so a multi-folder export mints one pair, not one per folder. */
    credentials?: StaffCredentials;
    approval?: boolean;
    confirmationCode?: string;
    /** Binds the minted staff token to one blind write: its request and value digest. */
    secretCrudWrite?: BrowserSecretCrudWriteTarget;
    timeoutMs?: number;
  } = {}
): Promise<SecretCrudOkResult> {
  const credentials =
    options.credentials ??
    (await resolveSecretCrudCredentials(options.ctx, {
      approval: options.approval,
      confirmationCode: options.confirmationCode,
      ...(options.secretCrudWrite === undefined
        ? {}
        : { secretCrudWrite: options.secretCrudWrite }),
    }));
  const issuer = localStsIssuer() ?? STS_ISSUERS.production;

  let response: Response;
  try {
    response = await fetch(`${issuer}${path}`, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        authorization: `Bearer ${credentials.workloadToken}`,
        [STS_SECRET_CRUD_INCLUDE_REJECTED_BY_HEADER]: '1',
        [UTS_STAFF_AUTHORIZATION_HEADER]: `Bearer ${credentials.staffToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(options.timeoutMs ?? 20_000),
    });
  } catch {
    throw unavailable();
  }
  if (response.status >= 300 && response.status < 400) {
    void response.body?.cancel().catch(() => undefined);
    throw unavailable();
  }
  const parsed = SecretCrudResultSchema.safeParse(
    await readBoundedCrudJson(response).catch(() => null)
  );
  if (!parsed.success) throw unavailable();
  if (parsed.data.status !== 'ok') throw new StsSecretCrudError(parsed.data);
  return parsed.data;
}
