import {
  SecretCrudChallengeLookupResultSchema,
  mintBrokerProof,
  validateBrokerProofOptions,
  type SecretCrudChallengeLookupRequest,
  type SecretCrudChallengeLookupResult,
} from '@kilocode/sts-contracts';
import {
  SECRET_CRUD_APPROVAL_ACTIONS,
  SECRET_CRUD_APPROVAL_NONCE_MIN_LENGTH,
  SECRET_CRUD_APPROVAL_NONCE_MAX_LENGTH,
  SECRET_CRUD_DECISIONS,
} from '@kilocode/sts-contracts/service-names';
import {
  ADMIN_SECRETS_PATH,
  ADMIN_SECRETS_PRODUCTION_PATH,
  PRODUCTION_SECRETS_REAUTH_PATH,
  UTS_SECRET_CRUD_CONFIRM_PATH,
  raceRpcCall,
  resourceOriginOf,
} from '@kilocode/uts-contracts';
import { z } from 'zod';
import { RETRY_AFTER_SECONDS, classifyFailure, failureResponse } from '../oauth/errors';
import { jsonResponse } from '../responses';
import type { WebBrokerProof } from '../web-internal';
import type { SignInDeps } from './deps';
import { requestSession } from './handoff';
import { PASSKEY_MARK } from './icons';
import { appProfileHref, escapeHtml, page, secretCrudConfirmPage, unavailablePage } from './pages';
import {
  AuthenticationResponseSchema,
  PASSKEY_CEREMONY_TIMEOUT_MS,
  challengeHashOf,
  newChallenge,
  sessionHashOf,
  verifyStepUpAssertion,
} from './passkey/assertion';
import { readSameOriginJson } from './requests';
import { base64url, randomCredential, sha256 } from '../token/credentials';
import { rateLimitedPage } from './flows';
import { anonymousWriteRefusal, anonymousWriteRetryAfter } from './limits';
import { requestNetwork } from './network';
import type { BrowserSession } from './store';

/**
 * The UTS-origin secret-CRUD approval confirmation (STS Step 14). The operator arrives
 * from `/admin/secrets` with only the STS-issued challenge nonce (and request id) in the
 * query; everything the page displays — decision, operation, environment, folder, key —
 * is then read back from STS's approval ledger over the `STS` broker binding, straight
 * from `SecretCrudDO`. No field the web BFF supplies can alter what is confirmed. This
 * page — on the UTS origin, under the operator's `__Host-` UTS browser session, outside
 * `apps/web` entirely — runs a live WebAuthn passkey ceremony bound to a stored
 * single-use confirmation record (bound to those same canonical fields), and returns a
 * single-use confirmation code in the redirect URL's fragment, which browsers never
 * send to any server. Only redeeming that code at the browser-session mint can produce
 * the `sts:secret-crud.approve` token, and its `decision_binding` claim is taken from
 * the consumed record, never from caller-supplied fields.
 */

/**
 * How long a secret-challenge lookup waits for the `STS` broker binding before the caller
 * treats it as unavailable. A hung binding must not hold the confirmation page or start open.
 */
export const SECRET_CRUD_CHALLENGE_LOOKUP_TIMEOUT_MS = 5_000;

/** The broker surface this page needs from the `STS` binding (caller `uts`). */
export type SecretCrudChallengeBinding = {
  secretCrudChallenge(
    request: SecretCrudChallengeLookupRequest,
    options: { includeContext?: boolean },
    proof: string
  ): Promise<SecretCrudChallengeLookupResult>;
};

/** Adapts the optional broker binding to the sign-in deps lookup; absent binding = no answer. */
export function secretCrudChallengeLookup(
  binding: Partial<SecretCrudChallengeBinding> | undefined,
  brokerProof: WebBrokerProof
): SignInDeps['secretCrudChallenge'] {
  return async request => {
    if (binding === undefined) return null;
    const lookup = binding.secretCrudChallenge;
    if (typeof lookup !== 'function') return null;
    const proofOptions = validateBrokerProofOptions(
      typeof brokerProof === 'function' ? brokerProof() : brokerProof
    );
    // Opt in to the requester/reason/ticket context (`x-sts-challenge-context: 1` on the
    // HTTP form of this pattern): this consumer's schema accepts the extra fields, and an
    // older STS simply ignores the option and answers the legacy six-field view. The caller
    // proof is a fresh trailing argument, minted per call. The deadline bounds a stalled
    // service-binding call; a late answer is disposed by raceRpcCall without use.
    const raced = await raceRpcCall(
      async () =>
        lookup.call(
          binding,
          request,
          { includeContext: true },
          await mintBrokerProof(proofOptions, 'secretCrudChallenge')
        ),
      SecretCrudChallengeLookupResultSchema,
      SECRET_CRUD_CHALLENGE_LOOKUP_TIMEOUT_MS
    );
    if (raced.status === 'ok') return raced.data;
    if (raced.status === 'invalid') throw new Error('Invalid secret challenge broker response');
    if (raced.status === 'failed') throw raced.error;
    throw new Error('Secret challenge broker lookup timed out');
  };
}

/** Maps a canonical STS decision to the canonical confirmation action stored by UTS. */
export function secretCrudApprovalActionFor(
  decision: (typeof SECRET_CRUD_DECISIONS)[number]
): (typeof SECRET_CRUD_APPROVAL_ACTIONS)[number] {
  return decision === SECRET_CRUD_DECISIONS[0]
    ? SECRET_CRUD_APPROVAL_ACTIONS[0]
    : SECRET_CRUD_APPROVAL_ACTIONS[1];
}

const MAX_BODY_BYTES = 16 * 1024;
const WEB_SIGN_IN_PATH = `/users/sign_in?callbackPath=${encodeURIComponent(ADMIN_SECRETS_PRODUCTION_PATH)}`;

const ChallengeRefSchema = z.strictObject({
  requestId: z.uuid(),
  nonce: z
    .string()
    .min(SECRET_CRUD_APPROVAL_NONCE_MIN_LENGTH)
    .max(SECRET_CRUD_APPROVAL_NONCE_MAX_LENGTH),
});
type ChallengeRef = z.output<typeof ChallengeRefSchema>;

const StartSchema = ChallengeRefSchema;
const FinishSchema = ChallengeRefSchema.extend({ response: AuthenticationResponseSchema });

function challengeRefOf(url: URL): ChallengeRef | null {
  const parsed = ChallengeRefSchema.safeParse({
    requestId: url.searchParams.get('request_id'),
    nonce: url.searchParams.get('nonce'),
  });
  return parsed.success ? parsed.data : null;
}

function hexOf(bytes: Uint8Array): string {
  return [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

async function canonicalOf(
  deps: SignInDeps,
  ref: ChallengeRef
): Promise<
  { status: 'answered'; change: SecretCrudChallengeLookupResult } | { status: 'unavailable' }
> {
  try {
    const change = await deps.secretCrudChallenge?.(
      {
        requestId: ref.requestId,
        nonceHash: hexOf(await sha256(ref.nonce)),
      },
      { includeContext: true }
    );
    return { status: 'answered', change: change ?? null };
  } catch {
    return { status: 'unavailable' };
  }
}

/** The Web (`kilo-api`) origin plus `path`, or the bare `path` when the environment names no origin. */
function kiloApiHref(deps: SignInDeps, path: string): string {
  const origin = resourceOriginOf(deps.config.environment, 'kilo-api');
  return origin === null ? path : `${origin}${path}`;
}

function webReturnUrl(
  deps: SignInDeps,
  code: string,
  confirmed: { requestId: string; action: string }
): string {
  // A null origin keeps the fragment-only return (no `/admin/secrets` path): the code
  // reached only the fragment there before this helper existed, and no origin names a
  // Web page to carry it.
  const base =
    resourceOriginOf(deps.config.environment, 'kilo-api') === null
      ? ''
      : kiloApiHref(deps, ADMIN_SECRETS_PATH);
  // Fragment, never query: the browser strips it from every request, so the single-use
  // code reaches no server, proxy or platform log on the way back.
  const fragment = new URLSearchParams({
    confirm_code: code,
    request_id: confirmed.requestId,
    decision:
      confirmed.action === SECRET_CRUD_APPROVAL_ACTIONS[0]
        ? SECRET_CRUD_DECISIONS[0]
        : SECRET_CRUD_DECISIONS[1],
  });
  return `${base}#${fragment.toString()}`;
}

function invalidLinkPage(deps: SignInDeps): Response {
  const href = kiloApiHref(deps, ADMIN_SECRETS_PRODUCTION_PATH);
  const signInHref = kiloApiHref(deps, WEB_SIGN_IN_PATH);
  return page(
    'Confirm secret change',
    'message',
    `<p>This confirmation link is invalid or has expired. Start the approval again from the admin page.</p><p><a class="button" href="${escapeHtml(href)}">Return to the admin secrets page</a></p><p><a href="${escapeHtml(signInHref)}">If you are signed out of Kilo, sign in here first</a></p>`,
    400
  );
}

/**
 * Recovery goes back to the Web admin page with its re-auth flag, never to a UTS-only
 * sign-in: only Web's auth flow mints the BFF session handle a confirmation code can
 * be redeemed against, so signing in here would produce a handle-less session the
 * ceremony's start rejects at once. A direct Web sign-in URL would not work either —
 * with a live Web session the UTS start route shortcuts back without contacting UTS,
 * because a fresh exchange needs the session-bound reauth the Web origin mints when
 * it signs the operator out. The admin page owns that flow: `reauth_required=1` makes
 * it surface its sign-out-and-sign-in-again control on arrival. A fully signed-out
 * operator would only meet the admin layout's access-denied page there, so the
 * second link goes straight to Web sign-in with the same return path.
 */
function webRecoveryPage(deps: SignInDeps): Response {
  const href = kiloApiHref(deps, PRODUCTION_SECRETS_REAUTH_PATH);
  const signInHref = kiloApiHref(deps, WEB_SIGN_IN_PATH);
  return page(
    'Confirm secret change',
    'message',
    `<p>Return to the admin secrets page and sign in again through Kilo, then start this approval again.</p>
<p><a class="button" href="${escapeHtml(href)}">Return to the admin secrets page</a></p>
<p><a href="${escapeHtml(signInHref)}">If you are signed out of Kilo, sign in here first</a></p>`,
    200
  );
}

export async function handleSecretCrudConfirmPage(
  request: Request,
  deps: SignInDeps
): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    const response = page('Confirm secret change', 'message', '<p>This page takes GET.</p>', 405);
    response.headers.set('Allow', 'GET, HEAD');
    return response;
  }
  const url = new URL(request.url);
  const ref = challengeRefOf(url);
  if (ref === null) {
    return invalidLinkPage(deps);
  }
  // One network window bounds these page reads before any session read reaches the store.
  const networkRetryAfter = anonymousWriteRetryAfter(
    requestNetwork(request).clientIp,
    'secret_crud_confirm'
  );
  if (networkRetryAfter !== null) return rateLimitedPage(networkRetryAfter, null);
  let session: BrowserSession | null;
  try {
    session = await requestSession(request, deps);
  } catch (error) {
    const retry = new URLSearchParams({ request_id: ref.requestId, nonce: ref.nonce });
    return unavailablePage(
      classifyFailure(error, 'secret_crud_confirm_page') === 'retryable',
      `${UTS_SECRET_CRUD_CONFIRM_PATH}?${retry.toString()}`,
      null,
      kiloApiHref(deps, ADMIN_SECRETS_PRODUCTION_PATH),
      'Return to the admin secrets page'
    );
  }
  if (session === null || session.hasHandle !== true) {
    return webRecoveryPage(deps);
  }
  // Every lookup reaches STS's ledger before the approver check: one signed-in account gets 10 a
  // minute, whatever it names.
  const retryAfter = anonymousWriteRetryAfter(session.accountId, 'secret_crud_lookup');
  if (retryAfter !== null) return rateLimitedPage(retryAfter, null);
  const lookup = await canonicalOf(deps, ref);
  if (lookup.status === 'unavailable') {
    const retry = new URLSearchParams({ request_id: ref.requestId, nonce: ref.nonce });
    return unavailablePage(true, `${UTS_SECRET_CRUD_CONFIRM_PATH}?${retry.toString()}`);
  }
  const canonical = lookup.change;
  if (canonical === null || canonical.approverSub !== session.accountId) {
    return invalidLinkPage(deps);
  }
  // Expand-only detail rows: present only when STS supplied them, so an absent field
  // renders byte-identical markup. Every value is escaped like the canonical fields.
  const detailRows = [
    canonical.requesterSub === undefined
      ? null
      : `<dt>Requester</dt><dd><code>${escapeHtml(canonical.requesterSub)}</code></dd>`,
    canonical.reasonCode === undefined
      ? null
      : `<dt>Reason</dt><dd><code>${escapeHtml(canonical.reasonCode)}</code></dd>`,
    canonical.ticketRef === undefined
      ? null
      : `<dt>Ticket</dt><dd><code>${escapeHtml(canonical.ticketRef)}</code></dd>`,
  ].filter(row => row !== null);
  const decisionTone =
    canonical.decision === SECRET_CRUD_DECISIONS[0] ? 'pill-success' : 'pill-error';
  const operationTone = canonical.operation === 'delete' ? 'pill-error' : 'pill-info';
  const buttonClass = canonical.operation === 'delete' ? ' class="button-destructive"' : '';
  const body = `<p>You are confirming a production secret change decision.</p>
<div class="details-panel">
<div class="secret-hero">
<div class="pill-row">
<span class="pill ${decisionTone}"><span class="sr-only">Decision: </span>${escapeHtml(canonical.decision.toUpperCase())}</span>
<span class="pill ${operationTone}"><span class="sr-only">Operation: </span>${escapeHtml(canonical.operation.toUpperCase())}</span>
<span class="pill pill-warning"><span class="sr-only">Environment: </span>${escapeHtml(canonical.environment)}</span>
</div>
<div class="secret-target">
<span class="secret-folder"><span class="sr-only">Folder: </span>${escapeHtml(canonical.folder)}</span>
<span class="secret-key"><span class="sr-only">Key: </span>${escapeHtml(canonical.key)}</span>
</div>
</div>
${detailRows.length === 0 ? '' : `<dl class="details">\n${detailRows.join('\n')}\n</dl>\n`}</div>
<details class="disclosure">
<summary>Technical identifiers (Request &amp; Nonce)</summary>
<dl class="details">
<dt>Request</dt><dd><code>${escapeHtml(ref.requestId)}</code></dd>
<dt>Nonce</dt><dd><code>${escapeHtml(ref.nonce)}</code></dd>
</dl>
</details>
<div id="secret-crud-confirm" data-request-id="${escapeHtml(ref.requestId)}" data-nonce="${escapeHtml(ref.nonce)}" hidden></div>
<button type="button" id="secret-crud-confirm-button"${buttonClass} data-passkey>${PASSKEY_MARK}<span>Confirm with passkey</span></button>
<a class="button" id="secret-crud-account-settings" href="${escapeHtml(appProfileHref(deps.config.environment) ?? '/profile')}" hidden>Open account settings</a>
<a class="button" id="secret-crud-sign-in" href="${escapeHtml(kiloApiHref(deps, WEB_SIGN_IN_PATH))}" hidden>Sign in to Kilo</a>
<a class="button" id="secret-crud-admin-recovery" href="${escapeHtml(kiloApiHref(deps, PRODUCTION_SECRETS_REAUTH_PATH))}" hidden>Return to the admin secrets page and sign in again</a>
<a class="button" id="secret-crud-admin-secrets" href="${escapeHtml(kiloApiHref(deps, ADMIN_SECRETS_PRODUCTION_PATH))}" hidden>Return to the admin secrets page</a>`;
  return secretCrudConfirmPage(body, deps.config.relyingParty.rpId);
}

export async function handleSecretCrudConfirmStart(
  request: Request,
  deps: SignInDeps
): Promise<Response> {
  const body = await readSameOriginJson(request, StartSchema, MAX_BODY_BYTES);
  if (body instanceof Response) return body;
  // One network window bounds these starts before any session read reaches the store.
  const networkLimited = anonymousWriteRefusal(
    requestNetwork(request).clientIp,
    'secret_crud_confirm'
  );
  if (networkLimited !== null) return networkLimited;
  let session: BrowserSession | null;
  try {
    session = await requestSession(request, deps);
  } catch (error) {
    return failureResponse(error, 'secret_crud_start');
  }
  const sessionTokenHash = await sessionHashOf(request);
  if (session === null || sessionTokenHash === null) {
    return jsonResponse({ error: 'no_session' }, 401);
  }
  // The record is bound to the canonical change STS recorded for this nonce — and only
  // for the approver that challenge was issued to.
  const limited = anonymousWriteRefusal(session.accountId, 'secret_crud_lookup');
  if (limited !== null) return limited;
  const lookup = await canonicalOf(deps, body);
  if (lookup.status === 'unavailable') {
    return jsonResponse({ error: 'temporarily_unavailable' }, 503, {
      'Retry-After': String(RETRY_AFTER_SECONDS),
    });
  }
  const canonical = lookup.change;
  if (canonical === null) return jsonResponse({ error: 'unknown_challenge' }, 400);
  if (canonical.approverSub !== session.accountId) {
    return jsonResponse({ error: 'wrong_account' }, 403);
  }
  const { rpId } = deps.config.relyingParty;
  const challenge = await newChallenge();
  try {
    const created = await deps.signIn(store =>
      store.createSecretCrudConfirmation({
        sessionTokenHash,
        action: secretCrudApprovalActionFor(canonical.decision),
        requestId: body.requestId,
        nonce: body.nonce,
        target: `${canonical.folder}/${canonical.key}`,
        challengeHash: challenge.hash,
        rpId,
      })
    );
    if (created.outcome !== 'created') return jsonResponse({ error: created.outcome }, 400);
    const { generateAuthenticationOptions } = await import('@simplewebauthn/server');
    const options = await generateAuthenticationOptions({
      rpID: rpId,
      challenge: challenge.value,
      timeout: PASSKEY_CEREMONY_TIMEOUT_MS,
      userVerification: 'required',
      allowCredentials: created.passkeys.map(passkey => ({
        id: base64url(passkey.credentialId),
        transports: [...passkey.transports],
      })),
    });
    return jsonResponse({ options }, 200);
  } catch (error) {
    return failureResponse(error, 'secret_crud_start');
  }
}

export async function handleSecretCrudConfirmFinish(
  request: Request,
  deps: SignInDeps
): Promise<Response> {
  const body = await readSameOriginJson(request, FinishSchema, MAX_BODY_BYTES);
  if (body instanceof Response) return body;
  const sessionTokenHash = await sessionHashOf(request);
  if (sessionTokenHash === null) return jsonResponse({ error: 'no_session' }, 401);
  const challenge = await challengeHashOf(body.response.response.clientDataJSON);
  if (challenge === null) return jsonResponse({ error: 'unknown_challenge' }, 400);
  // The same per-network session-verify window the generic passkey verify applies, before
  // any store statement runs.
  const limited = anonymousWriteRefusal(requestNetwork(request).clientIp, 'passkey_session_verify');
  if (limited !== null) return limited;
  try {
    const outcome = await deps.signIn(async store => {
      const pendingRead = await store.readSecretCrudConfirmation({
        sessionTokenHash,
        challengeHash: challenge.hash,
      });
      if (pendingRead.outcome !== 'ok') return pendingRead.outcome;
      const pending = pendingRead.confirmation;
      if (pending.requestId !== body.requestId || pending.nonce !== body.nonce) {
        return 'unknown_challenge' as const;
      }
      const local = await store.readAssertion({
        ceremony: 'step_up',
        challengeHash: challenge.hash,
        credentialId: Buffer.from(body.response.rawId, 'base64url'),
        sessionTokenHash,
      });
      if (local.outcome !== 'ok') return local.outcome;
      const asserted = await verifyStepUpAssertion(
        body.response,
        challenge.challenge,
        local,
        deps,
        store
      );
      if (asserted.outcome !== 'verified') return asserted.outcome;
      // The confirmation spends its own assertion: no gate step-up and no handle freshness, so
      // this ceremony counts for this one decision alone.
      const code = randomCredential();
      const completed = await store.completeSecretCrudConfirmation({
        sessionTokenHash,
        challengeHash: challenge.hash,
        passkeyId: local.passkeyId,
        previousCount: local.signCount,
        newCount: asserted.newCount,
        backedUp: asserted.backedUp,
        codeHash: await sha256(code),
      });
      if (completed.outcome === 'confirmed') return { code, pending };
      return completed.outcome === 'no_session' ? completed.outcome : ('challenge_used' as const);
    });
    if (typeof outcome === 'string') {
      return jsonResponse({ error: outcome }, outcome === 'no_session' ? 401 : 400);
    }
    return jsonResponse(
      {
        outcome: 'confirmed',
        redirect_to: webReturnUrl(deps, outcome.code, outcome.pending),
      },
      200
    );
  } catch (error) {
    return failureResponse(error, 'secret_crud_finish');
  }
}
