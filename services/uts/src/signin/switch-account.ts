import { UTS_SIGNIN_CHOICE_PARAM } from '@kilocode/uts-contracts';
import { RETRY_AFTER_SECONDS, classifyFailure } from '../oauth/errors';
import {
  type BackchannelLogoutKickDeps,
  kickBackchannelLogouts,
} from '../oauth/backchannel-logout-outbox';
import { readForm } from '../oauth/params';
import type { FeedPublish } from '../revocation/publish';
import { jsonResponse } from '../responses';
import { sha256 } from '../token/credentials';
import { CLI_ORG_SSO_CONTINUATION } from './cli-org-continuation';
import type { SignInDeps } from './deps';
import { approvalSession } from './device/continuation';
import { returnPathOf } from './flows';
import { messagePage, page, type SwitchAccount, switchAccountForm, unavailablePage } from './pages';
import { isSameOriginPost } from './requests';
import { endSessionCookie, sessionCookieValue } from './session';

/**
 * The switch form's fields for an approval page the request's session sees, returning to the
 * page's own authorization request. The explicit method choice and a CLI organization
 * continuation (bound to the session that ends) are dropped. Undefined without a session cookie,
 * or when the request is not a return path as it stands (too long), so the form never returns
 * somewhere else.
 */
export async function switchAccountFor(request: Request): Promise<SwitchAccount | undefined> {
  const cookie = sessionCookieValue(request);
  if (cookie === null) return undefined;
  const url = new URL(request.url);
  url.searchParams.delete(UTS_SIGNIN_CHOICE_PARAM);
  url.searchParams.delete(CLI_ORG_SSO_CONTINUATION);
  const requested = `${url.pathname}${url.search}`;
  if (returnPathOf(requested) !== requested) return undefined;
  return { returnTo: requested, approvalSession: await approvalSession(cookie) };
}

function switchAccountRetryPage(switchAccount: SwitchAccount): Response {
  const response = page(
    'Switch account',
    'message',
    `<p class="notice notice-error" role="alert">Signing out is not available right now. Try again in a moment.</p>
${switchAccountForm(switchAccount, 'Try again')}`,
    503
  );
  response.headers.set('Retry-After', String(RETRY_AFTER_SECONDS));
  return response;
}

/**
 * POST from an approval page's "Switch account" form: end only the issuer session that page
 * rendered for, then return to the same authorization request so another account can sign in.
 */
export async function handleSwitchAccount(
  request: Request,
  deps: SignInDeps,
  publish: FeedPublish,
  backchannel?: BackchannelLogoutKickDeps
): Promise<Response> {
  if (request.method !== 'POST') {
    return jsonResponse({ error: 'method_not_allowed' }, 405, { Allow: 'POST' });
  }
  if (!isSameOriginPost(request)) {
    return messagePage('Switch account', 'Open this page again.', 403, null);
  }
  const form = await readForm(request);
  if (form.status === 'invalid') {
    return messagePage('Switch account', 'Open this page again.', 400, null);
  }
  const returnTo = form.params.one('return_to');
  const binding = form.params.one('approval_session');
  const target = returnPathOf(returnTo.status === 'present' ? returnTo.value : null);
  const headers = new Headers({
    Location: new URL(target, request.url).toString(),
    'Cache-Control': 'no-store',
  });
  const cookie = sessionCookieValue(request);
  if (cookie !== null) {
    if (binding.status !== 'present' || binding.value !== (await approvalSession(cookie))) {
      return messagePage('Switch account', 'Open this page again.', 403, target);
    }
    const switchAccount = { returnTo: target, approvalSession: binding.value };
    try {
      const hash = await sha256(cookie);
      const { feedEntries, targets } = await deps.signIn(store =>
        store.endSession(deps.config.environment, hash)
      );
      await kickBackchannelLogouts(deps.config, targets, backchannel);
      if ((await publish(feedEntries)) === 'unpublished')
        return switchAccountRetryPage(switchAccount);
    } catch (error) {
      if (classifyFailure(error, 'switch_account') === 'retryable') {
        return switchAccountRetryPage(switchAccount);
      }
      return unavailablePage(false, target);
    }
    headers.set('Set-Cookie', endSessionCookie());
  }
  return new Response(null, { status: 303, headers });
}
