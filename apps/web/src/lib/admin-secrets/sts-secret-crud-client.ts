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
  existingBrowserSessionSetup,
  type BrowserSessionSetup,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { UTS_ENDPOINTS, UTS_SECRET_CRUD_CONFIRM_PATH } from '@kilocode/uts-contracts';
import {
  localStsIssuer,
  stsServiceToken,
  stsServiceTokenFrom,
} from '@kilocode/web-shared/lib/sts-service-tokens';
import type { RequestSessionMintSession } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';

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
 * session, or a session UTS refuses). The router maps this to `uts_step_up_required` so
 * the admin UI sends the staff member through UTS re-authentication (the admin layout's
 * step-up interstitial / a fresh sign-in) instead of surfacing an unrecoverable conflict;
 * retrying after re-auth mints a fresh token and the flow continues.
 */
export class StsStaffStepUpRequiredError extends Error {
  constructor() {
    super('uts_step_up_required');
  }
}

/**
 * The approve-scope mint refused a live session: UTS answers `step_up_required` when the
 * single-use confirmation code is expired or already redeemed. Re-authenticating the
 * browser session cannot fix that; the operator restarts the approval ceremony instead.
 */
export class StsConfirmationExpiredError extends Error {
  constructor() {
    super('approval_confirmation_expired');
  }
}

function isStaffTokenFailure(
  error: unknown
): error is StsSecretCrudError | StsStaffStepUpRequiredError | StsConfirmationExpiredError {
  return (
    error instanceof StsSecretCrudError ||
    error instanceof StsStaffStepUpRequiredError ||
    error instanceof StsConfirmationExpiredError
  );
}

async function utsStaffToken(
  session: RequestSessionMintSession,
  setup: BrowserSessionSetup,
  approval: boolean,
  confirmationCode?: string
): Promise<string> {
  // Approval decisions mint the step-up-gated scope: UTS itself refuses it without a
  // fresh passkey ceremony on the session, so the token STS receives is issuer-gated.
  const minted = await setup.client.mintAccountToken(session.handle, {
    scope: approval ? STS_SECRET_CRUD_APPROVE.scope : STS_SECRET_CRUD.scope,
    ...(confirmationCode === undefined ? {} : { confirmationCode }),
  });
  if (minted.kind === 'invalid_session') throw new StsStaffStepUpRequiredError();
  if (minted.kind === 'failed' && minted.error === 'insufficient_user_authentication') {
    if (approval) throw new StsConfirmationExpiredError();
    throw new StsStaffStepUpRequiredError();
  }
  if (minted.kind !== 'ok') {
    throw new StsSecretCrudError(
      minted.kind === 'retryable'
        ? { status: 'unavailable', retryAfterSeconds: minted.retryAfterSeconds ?? 30 }
        : { status: 'identity_rejected' }
    );
  }
  return minted.value;
}

/** One resolved credential pair: mint once, reuse across every folder of a dev export. */
export type SecretCrudCredentials = {
  readonly workloadToken: string;
  readonly staffToken: string;
};

/** The only result a successful STS call returns; every refusal throws `StsSecretCrudError`. */
export type SecretCrudOkResult = Extract<SecretCrudResult, { status: 'ok' }>;

export async function resolveSecretCrudCredentials(
  session: RequestSessionMintSession | undefined,
  options: { approval?: boolean; confirmationCode?: string } = {}
): Promise<SecretCrudCredentials> {
  // Validate the staff session and resolve the UTS setup before any mint starts, so a
  // missing or unstepped-up session, or an unconfigured setup, never spends a cold STS mint.
  if (session === undefined || session.generation === null || session.reservationLive) {
    throw new StsStaffStepUpRequiredError();
  }
  const setup = existingBrowserSessionSetup();
  if (setup === null) throw new StsSecretCrudError({ status: 'not_configured' });
  const localIssuer = localStsIssuer();
  const workload =
    localIssuer === null
      ? stsServiceToken('production', STS_SECRET_CRUD)
      : stsServiceTokenFrom(localIssuer, STS_SECRET_CRUD);
  if (options.confirmationCode !== undefined) {
    // A confirmation code is single-use: redeem it only after the STS workload mint
    // succeeds, so a workload-mint failure never spends the code in UTS.
    let workloadToken: string;
    try {
      workloadToken = await workload;
    } catch {
      throw new StsSecretCrudError({ status: 'unavailable', retryAfterSeconds: 30 });
    }
    const staffToken = await utsStaffToken(
      session,
      setup,
      options.approval === true,
      options.confirmationCode
    );
    return { workloadToken, staffToken };
  }
  const staff = utsStaffToken(session, setup, options.approval === true);
  // Both credentials are independent reads; one round-trip each, started together. A credential
  // failure is reported by its own class so the page can tell a stale session from an outage.
  const [workloadMinted, staffMinted] = await Promise.allSettled([workload, staff]);
  const domainFailure =
    staffMinted.status === 'rejected' && isStaffTokenFailure(staffMinted.reason)
      ? staffMinted.reason
      : null;
  if (domainFailure !== null) throw domainFailure;
  if (workloadMinted.status === 'rejected' || staffMinted.status === 'rejected') {
    throw new StsSecretCrudError({ status: 'unavailable', retryAfterSeconds: 30 });
  }
  return { workloadToken: workloadMinted.value, staffToken: staffMinted.value };
}

export async function callStsSecretCrud(
  path: SecretCrudPath,
  body: Record<string, unknown>,
  options: {
    /** The request's scoped UTS browser session, already resolved at the auth boundary. */
    session?: RequestSessionMintSession;
    /** Pre-resolved credentials, so a multi-folder export mints one pair, not one per folder. */
    credentials?: SecretCrudCredentials;
    approval?: boolean;
    confirmationCode?: string;
    timeoutMs?: number;
  } = {}
): Promise<SecretCrudOkResult> {
  const credentials =
    options.credentials ??
    (await resolveSecretCrudCredentials(options.session, {
      approval: options.approval,
      confirmationCode: options.confirmationCode,
    }));
  const issuer = localStsIssuer() ?? STS_ISSUERS.production;

  let response: Response;
  try {
    response = await fetch(`${issuer}${path}`, {
      method: 'POST',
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
    throw new StsSecretCrudError({ status: 'unavailable', retryAfterSeconds: 30 });
  }
  const parsed = SecretCrudResultSchema.safeParse(await response.json().catch(() => null));
  if (!parsed.success) {
    throw new StsSecretCrudError({ status: 'unavailable', retryAfterSeconds: 30 });
  }
  if (parsed.data.status !== 'ok') throw new StsSecretCrudError(parsed.data);
  return parsed.data;
}
