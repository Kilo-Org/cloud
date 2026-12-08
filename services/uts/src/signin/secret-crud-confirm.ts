import { STS_SECRET_CRUD_APPROVE_SCOPE, resourceOriginOf } from '@kilocode/uts-contracts';
import { z } from 'zod';
import { jsonResponse } from '../responses';
import type { SignInDeps } from './deps';
import { requestSession } from './handoff';
import { signInChoices } from './flows';
import { escapeHtml, page, signInPage } from './pages';
import {
  AuthenticationResponseSchema,
  challengeHashOf,
  verifyAssertion,
} from './passkey/assertion';
import { readSameOriginJson } from './requests';
import { sessionCookieValue } from './session';
import { base64url, randomCredential, sha256 } from '../token/credentials';

/**
 * The UTS-origin secret-CRUD approval confirmation (STS Step 14). The operator arrives
 * from `/admin/secrets` with the STS-issued challenge nonce in the query; this page — on
 * the UTS origin, under the operator's `__Host-` UTS browser session, outside `apps/web`
 * entirely — displays the exact decision, request and target, runs a live WebAuthn
 * passkey ceremony bound to a stored single-use confirmation record, and redirects back
 * with a single-use confirmation code. Only redeeming that code at the browser-session
 * mint can produce the `sts:secret-crud.approve` token, and its `decision_binding` claim
 * is taken from the consumed record, never from caller-supplied fields.
 */

const MAX_BODY_BYTES = 16 * 1024;
const CEREMONY_TIMEOUT_MS = 5 * 60 * 1000;

const BindingSchema = z.strictObject({
  action: z.enum(['secret_crud_approve', 'secret_crud_reject']),
  requestId: z.uuid(),
  nonce: z.string().min(32).max(128),
  target: z.string().min(1).max(300),
});
type Binding = z.output<typeof BindingSchema>;

const StartSchema = BindingSchema;
const FinishSchema = BindingSchema.extend({ response: AuthenticationResponseSchema });

function bindingOf(url: URL): Binding | null {
  const parsed = BindingSchema.safeParse({
    action: url.searchParams.get('action'),
    requestId: url.searchParams.get('request_id'),
    nonce: url.searchParams.get('nonce'),
    target: url.searchParams.get('target'),
  });
  return parsed.success ? parsed.data : null;
}

async function sessionHashOf(request: Request): Promise<Uint8Array | null> {
  const value = sessionCookieValue(request);
  return value === null ? null : await sha256(value);
}

async function newChallenge(): Promise<{ value: Uint8Array<ArrayBuffer>; hash: Uint8Array }> {
  const value = crypto.getRandomValues(new Uint8Array(32));
  return { value, hash: await sha256(base64url(value)) };
}

function webReturnUrl(deps: SignInDeps, code: string, binding: Binding): string {
  const origin = resourceOriginOf(deps.config.environment, 'kilo-api');
  const base = origin === null ? '' : `${origin}/admin/secrets`;
  const query = new URLSearchParams({
    confirm_code: code,
    request_id: binding.requestId,
    decision: binding.action === 'secret_crud_approve' ? 'approve' : 'reject',
  });
  return `${base}?${query.toString()}`;
}

export async function handleSecretCrudConfirmPage(
  request: Request,
  deps: SignInDeps
): Promise<Response> {
  const url = new URL(request.url);
  const binding = bindingOf(url);
  if (binding === null) {
    return page(
      'Confirm secret change',
      'message',
      '<p>This confirmation link is incomplete.</p>',
      400
    );
  }
  const session = await requestSession(request, deps);
  if (session === null) {
    return signInPage(signInChoices(deps.methods, request, `${url.pathname}${url.search}`));
  }
  const decision = binding.action === 'secret_crud_approve' ? 'APPROVE' : 'REJECT';
  const body = `<p>You are confirming a production secret change decision.</p>
<dl>
<dt>Decision</dt><dd><strong>${escapeHtml(decision)}</strong></dd>
<dt>Target</dt><dd><code>${escapeHtml(binding.target)}</code></dd>
<dt>Request</dt><dd><code>${escapeHtml(binding.requestId)}</code></dd>
<dt>Nonce</dt><dd><code>${escapeHtml(binding.nonce)}</code></dd>
</dl>
<div id="secret-crud-confirm" data-action="${escapeHtml(binding.action)}" data-request-id="${escapeHtml(binding.requestId)}" data-nonce="${escapeHtml(binding.nonce)}" data-target="${escapeHtml(binding.target)}"></div>
<button type="button" id="secret-crud-confirm-button" data-passkey>Confirm with passkey</button>`;
  return page('Confirm secret change', 'secret-crud-confirm', body, 200);
}

export async function handleSecretCrudConfirmStart(
  request: Request,
  deps: SignInDeps
): Promise<Response> {
  const body = await readSameOriginJson(request, StartSchema, MAX_BODY_BYTES);
  if (body instanceof Response) return body;
  const sessionTokenHash = await sessionHashOf(request);
  if (sessionTokenHash === null) return jsonResponse({ error: 'no_session' }, 401);
  const { rpId } = deps.config.relyingParty;
  const challenge = await newChallenge();
  const created = await deps.signIn(async store => {
    const confirmation = await store.createSecretCrudConfirmation({
      sessionTokenHash,
      action: body.action,
      requestId: body.requestId,
      nonce: body.nonce,
      target: body.target,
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
  if (pending === null) return jsonResponse({ error: 'unknown_challenge' }, 400);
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
    const stepUp = await store.completeStepUp({
      challengeHash: challenge.hash,
      passkeyId: local.passkeyId,
      previousCount: local.signCount,
      newCount: result.newCount,
      backedUp: result.backedUp,
      environment: deps.config.environment,
      sessionTokenHash,
    });
    if (stepUp.outcome !== 'completed') return 'challenge_used' as const;
    const code = randomCredential();
    const completed = await store.completeSecretCrudConfirmation({
      sessionTokenHash,
      challengeHash: challenge.hash,
      codeHash: await sha256(code),
    });
    return completed.outcome === 'confirmed'
      ? ({ outcome: 'confirmed', code } as const)
      : completed.outcome;
  });
  if (typeof outcome === 'string') {
    return jsonResponse({ error: outcome }, outcome === 'no_session' ? 401 : 400);
  }
  return jsonResponse(
    { outcome: 'confirmed', redirect_to: webReturnUrl(deps, outcome.code, body) },
    200
  );
}
