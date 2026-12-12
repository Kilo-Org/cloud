import {
  SecretCrudChallengeLookupResultSchema,
  type SecretCrudChallengeLookupRequest,
  type SecretCrudChallengeLookupResult,
} from '@kilocode/sts-contracts';
import { resourceOriginOf } from '@kilocode/uts-contracts';
import { z } from 'zod';
import { jsonResponse } from '../responses';
import type { SignInDeps } from './deps';
import { requestSession } from './handoff';
import { escapeHtml, page, secretCrudConfirmPage } from './pages';
import {
  AuthenticationResponseSchema,
  challengeHashOf,
  verifyAssertion,
} from './passkey/assertion';
import { readSameOriginJson } from './requests';
import { sessionCookieValue } from './session';
import { base64url, randomCredential, sha256 } from '../token/credentials';
import { rateLimitedPage } from './flows';
import { anonymousWriteRefusal, anonymousWriteRetryAfter } from './limits';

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

/** The broker surface this page needs from the `STS` binding (caller `uts`). */
export type SecretCrudChallengeBinding = {
  secretCrudChallenge(
    request: SecretCrudChallengeLookupRequest
  ): Promise<SecretCrudChallengeLookupResult>;
};

/** Adapts the optional broker binding to the sign-in deps lookup; absent binding = no answer. */
export function secretCrudChallengeLookup(
  binding: Partial<SecretCrudChallengeBinding> | undefined
): SignInDeps['secretCrudChallenge'] {
  return async request => {
    if (binding === undefined || typeof binding.secretCrudChallenge !== 'function') return null;
    try {
      const raw: unknown = await binding.secretCrudChallenge(request);
      try {
        const parsed = SecretCrudChallengeLookupResultSchema.safeParse(raw);
        return parsed.success ? parsed.data : null;
      } finally {
        // workerd puts a disposer on an RPC result object; dropping it would hold STS's context.
        const disposer: unknown =
          typeof raw === 'object' && raw !== null ? Reflect.get(raw, Symbol.dispose) : undefined;
        if (typeof disposer === 'function') disposer.call(raw);
      }
    } catch {
      return null;
    }
  };
}

const MAX_BODY_BYTES = 16 * 1024;
const CEREMONY_TIMEOUT_MS = 5 * 60 * 1000;

const ChallengeRefSchema = z.strictObject({
  requestId: z.uuid(),
  nonce: z.string().min(32).max(128),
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

async function sessionHashOf(request: Request): Promise<Uint8Array | null> {
  const value = sessionCookieValue(request);
  return value === null ? null : await sha256(value);
}

function hexOf(bytes: Uint8Array): string {
  return [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

async function canonicalOf(
  deps: SignInDeps,
  ref: ChallengeRef
): Promise<Exclude<SecretCrudChallengeLookupResult, null> | null> {
  if (deps.secretCrudChallenge === undefined) return null;
  return deps.secretCrudChallenge({
    requestId: ref.requestId,
    nonceHash: hexOf(await sha256(ref.nonce)),
  });
}

async function newChallenge(): Promise<{ value: Uint8Array<ArrayBuffer>; hash: Uint8Array }> {
  const value = crypto.getRandomValues(new Uint8Array(32));
  return { value, hash: await sha256(base64url(value)) };
}

function webReturnUrl(
  deps: SignInDeps,
  code: string,
  confirmed: { requestId: string; action: string }
): string {
  const origin = resourceOriginOf(deps.config.environment, 'kilo-api');
  const base = origin === null ? '' : `${origin}/admin/secrets`;
  // Fragment, never query: the browser strips it from every request, so the single-use
  // code reaches no server, proxy or platform log on the way back.
  const fragment = new URLSearchParams({
    confirm_code: code,
    request_id: confirmed.requestId,
    decision: confirmed.action === 'secret_crud_approve' ? 'approve' : 'reject',
  });
  return `${base}#${fragment.toString()}`;
}

function invalidLinkPage(deps: SignInDeps): Response {
  const origin = resourceOriginOf(deps.config.environment, 'kilo-api');
  const href = origin === null ? '/admin/secrets' : `${origin}/admin/secrets`;
  const signIn = `/users/sign_in?callbackPath=${encodeURIComponent('/admin/secrets')}`;
  const signInHref = origin === null ? signIn : `${origin}${signIn}`;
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
  const origin = resourceOriginOf(deps.config.environment, 'kilo-api');
  const recovery = '/admin/secrets?reauth_required=1';
  const href = origin === null ? recovery : `${origin}${recovery}`;
  const signIn = `/users/sign_in?callbackPath=${encodeURIComponent('/admin/secrets')}`;
  const signInHref = origin === null ? signIn : `${origin}${signIn}`;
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
  const url = new URL(request.url);
  const ref = challengeRefOf(url);
  if (ref === null) {
    return invalidLinkPage(deps);
  }
  const session = await requestSession(request, deps);
  if (session === null || session.hasHandle !== true) {
    return webRecoveryPage(deps);
  }
  // Every lookup reaches STS's ledger before the approver check: one signed-in account gets 10 a
  // minute, whatever it names.
  const retryAfter = anonymousWriteRetryAfter(session.accountId, 'secret_crud_lookup');
  if (retryAfter !== null) return rateLimitedPage(retryAfter, null);
  const canonical = await canonicalOf(deps, ref);
  if (canonical === null || canonical.approverSub !== session.accountId) {
    return invalidLinkPage(deps);
  }
  const body = `<p>You are confirming a production secret change decision.</p>
<dl class="details">
<dt>Decision</dt><dd><strong>${escapeHtml(canonical.decision.toUpperCase())}</strong></dd>
<dt>Operation</dt><dd><strong>${escapeHtml(canonical.operation.toUpperCase())}</strong></dd>
<dt>Environment</dt><dd><code>${escapeHtml(canonical.environment)}</code></dd>
<dt>Folder</dt><dd><code>${escapeHtml(canonical.folder)}</code></dd>
<dt>Key</dt><dd><code>${escapeHtml(canonical.key)}</code></dd>
<dt>Request</dt><dd><code>${escapeHtml(ref.requestId)}</code></dd>
<dt>Nonce</dt><dd><code>${escapeHtml(ref.nonce)}</code></dd>
</dl>
<div id="secret-crud-confirm" data-request-id="${escapeHtml(ref.requestId)}" data-nonce="${escapeHtml(ref.nonce)}" hidden></div>
<button type="button" id="secret-crud-confirm-button" data-passkey>Confirm with passkey</button>`;
  return secretCrudConfirmPage(body, deps.config.relyingParty.rpId);
}

export async function handleSecretCrudConfirmStart(
  request: Request,
  deps: SignInDeps
): Promise<Response> {
  const body = await readSameOriginJson(request, StartSchema, MAX_BODY_BYTES);
  if (body instanceof Response) return body;
  const session = await requestSession(request, deps);
  const sessionTokenHash = await sessionHashOf(request);
  if (session === null || sessionTokenHash === null) {
    return jsonResponse({ error: 'no_session' }, 401);
  }
  // The record is bound to the canonical change STS recorded for this nonce — and only
  // for the approver that challenge was issued to.
  const limited = anonymousWriteRefusal(session.accountId, 'secret_crud_lookup');
  if (limited !== null) return limited;
  const canonical = await canonicalOf(deps, body);
  if (canonical === null) return jsonResponse({ error: 'unknown_challenge' }, 400);
  if (canonical.approverSub !== session.accountId) {
    return jsonResponse({ error: 'wrong_account' }, 403);
  }
  const { rpId } = deps.config.relyingParty;
  const challenge = await newChallenge();
  const created = await deps.signIn(async store => {
    const confirmation = await store.createSecretCrudConfirmation({
      sessionTokenHash,
      action: canonical.decision === 'approve' ? 'secret_crud_approve' : 'secret_crud_reject',
      requestId: body.requestId,
      nonce: body.nonce,
      target: `${canonical.folder}/${canonical.key}`,
      challengeHash: challenge.hash,
    });
    if (confirmation.outcome !== 'created') {
      return { outcome: confirmation.outcome, passkeys: [] } as const;
    }
    const challengeResult = await store.createChallenge({
      ceremony: 'step_up',
      challengeHash: challenge.hash,
      rpId,
      sessionTokenHash,
      newUserHandle: null,
    });
    return challengeResult.outcome === 'created'
      ? ({ outcome: 'created', passkeys: challengeResult.passkeys } as const)
      : ({ outcome: challengeResult.outcome, passkeys: [] } as const);
  });
  if (created.outcome !== 'created') return jsonResponse({ error: created.outcome }, 400);
  const { generateAuthenticationOptions } = await import('@simplewebauthn/server');
  const options = await generateAuthenticationOptions({
    rpID: rpId,
    challenge: challenge.value,
    timeout: CEREMONY_TIMEOUT_MS,
    userVerification: 'required',
    allowCredentials: created.passkeys.map(passkey => ({
      id: base64url(passkey.credentialId),
      transports: [...passkey.transports],
    })),
  });
  return jsonResponse({ options }, 200);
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
  const pending = await deps.signIn(store =>
    store.readSecretCrudConfirmation({ sessionTokenHash, challengeHash: challenge.hash })
  );
  if (pending === null || pending.requestId !== body.requestId || pending.nonce !== body.nonce) {
    return jsonResponse({ error: 'unknown_challenge' }, 400);
  }
  const outcome = await deps.signIn(async store => {
    const local = await store.readAssertion({
      ceremony: 'step_up',
      challengeHash: challenge.hash,
      credentialId: Buffer.from(body.response.rawId, 'base64url'),
      sessionTokenHash,
    });
    if (local.outcome !== 'ok') return local.outcome;
    const result = await verifyAssertion(
      body.response,
      challenge.challenge,
      local,
      deps,
      'step_up'
    );
    if (result === null) {
      await store.recordPasskeyFailure(
        deps.config.environment,
        local.passkeyId,
        'step_up',
        'assertion invalid'
      );
      return 'passkey_refused' as const;
    }
    // The confirmation spends its own assertion: no gate step-up and no handle freshness, so
    // this ceremony counts for this one decision alone.
    const code = randomCredential();
    const completed = await store.completeSecretCrudConfirmation({
      sessionTokenHash,
      challengeHash: challenge.hash,
      passkeyId: local.passkeyId,
      previousCount: local.signCount,
      newCount: result.newCount,
      backedUp: result.backedUp,
      codeHash: await sha256(code),
    });
    if (completed.outcome === 'confirmed') return { outcome: 'confirmed', code } as const;
    return completed.outcome === 'no_session' ? completed.outcome : ('challenge_used' as const);
  });
  if (typeof outcome === 'string') {
    return jsonResponse({ error: outcome }, outcome === 'no_session' ? 401 : 400);
  }
  return jsonResponse(
    {
      outcome: 'confirmed',
      redirect_to: webReturnUrl(deps, outcome.code, {
        requestId: pending.requestId,
        action: pending.action,
      }),
    },
    200
  );
}
