import {
  UTS_DEVICE_SIGN_OUT_PATH,
  UTS_DEVICE_VERIFICATION_PATH,
  UTS_MAX_TOKENS_PER_CALL,
} from '@kilocode/uts-contracts';
import { timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import {
  type BackchannelLogoutKickDeps,
  kickBackchannelLogouts,
} from '../../oauth/backchannel-logout-outbox';
import { identifyClient } from '../../oauth/clients';
import { RETRY_AFTER_SECONDS, classifyFailure } from '../../oauth/errors';
import { readForm, type Params } from '../../oauth/params';
import type { FeedPublish } from '../../revocation/publish';
import { jsonResponse } from '../../responses';
import { localSsoActivation } from '../../subjects/selected-sso';
import {
  authorizationDetailLines,
  consentLines,
  consentOrganizationPicker,
} from '../../third-party/consent';
import { base64url, sha256 } from '../../token/credentials';
import { CLI_ORG_SSO_CONTINUATION, cliOrgSsoContinuation } from '../cli-org-continuation';
import type { SignInDeps } from '../deps';
import { beginConnectionFlow, signInChoices } from '../flows';
import { ssoDomain } from '../identity-settlement';
import { requestNetwork } from '../network';
import {
  deviceApprovalPage,
  deviceCodeEntryPage,
  deviceMessagePage,
  deviceNoPasskeyBlocked,
  escapeHtml,
  grantLimitManageHref,
  signInPage,
  unavailablePage,
  page,
} from '../pages';
import type { SsoConfig } from '../providers/config';
import { isSameOriginPost, readSameOriginJson } from '../requests';
import { endSessionCookie, sessionCookieValue } from '../session';
import { startSso } from '../sso/routes';
import type { DeviceOrganization, PendingDevice, UserCodeSource } from '../store';
import { type DeviceDeps, resolveDeviceClient } from './authorization';
import {
  approvalSession,
  continuationOf,
  newContinuation,
  newTypedContinuation,
  verifiedTypedBinding,
  type TypedContinuationBinding,
} from './continuation';
import {
  type UserCodeKey,
  formatUserCode,
  importUserCodeKey,
  normalizeUserCode,
  userCodeHash,
} from './user-code';

/**
 * The device verification page (RFC 8628 section 3.3) and its decision. The user signs in on the
 * page if needed and enters the code. A code from a link reaches the page in the tab's
 * `sessionStorage`, from the fragment of `verification_uri_complete` or from a continuation
 * (src/signin/device/continuation.ts); the page script fills the field from it, before and after
 * a sign-in, and no URL, return path or `Referer` after the first request holds the code. The page
 * posts the code back to itself from this origin, and only that POST looks the code up and counts
 * a wrong one, so a link from another site cannot use up the account's wrong codes. The approval
 * page shows what asks and from where (section 5.4); the user approves or denies. An approval
 * needs the tier B check (design 5.11): a passkey step-up of the session within 10 minutes, or,
 * for a code the user typed, a sign-in within 10 minutes; otherwise the page asks for the step-up
 * and sends the decision again.
 */

const BindingSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

const DecisionSchema = z.strictObject({
  user_code: z.string().max(32),
  source: z.enum(['typed', 'link']),
  approval_session: z.string().length(43),
  /** The first-party page's own proof of the source and code it showed. */
  approval_binding: BindingSchema.optional(),
  /** The first-party pending row the page showed, which its decision must match. */
  device_code_id: z.uuid().optional(),
  approve: z.boolean(),
  third_party: z
    .strictObject({
      device_code_id: z.uuid(),
      page_binding: BindingSchema,
      binding: BindingSchema,
      organization: z.uuid().nullable(),
      consent: z.array(z.string()).max(UTS_MAX_TOKENS_PER_CALL),
    })
    .optional(),
});

const UNKNOWN_CODE = 'That code is unknown or has expired. Check the code on your device.';
const TOO_MANY = 'Too many wrong codes. Try again in an hour.';

/** Runs `work` in the request's identity-store reuse scope when the caller provides one. */
function runInStoreScope<Result>(deps: DeviceDeps, work: () => Promise<Result>): Promise<Result> {
  return deps.withStoreScope === undefined ? work() : deps.withStoreScope(work);
}

/**
 * What a code look-up may offer as SSO. A page that can approve gets the configured setting: its
 * hidden form is only for the reactive refusal, which reads the live authority itself. Only a
 * look-up whose session cannot approve reads the address's domain now, to start that SSO or to
 * offer the sign-in that can, so an ordinary approval costs no read, and none of them opens a
 * database connection.
 */
async function ssoAvailableFor(
  deps: DeviceDeps,
  source: UserCodeSource,
  device: PendingDevice,
  noEligibleOrganization: boolean
): Promise<boolean> {
  const ssoConfigured = deps.methods.settings.sso.status === 'on';
  if (!deviceNoPasskeyBlocked(source, device, noEligibleOrganization)) return ssoConfigured;
  const ssoStartAvailable = deps.methods.ssoStartAvailable;
  // A recent sign-in reaches here only through a link page, whose recovery is typing the code.
  if (!ssoConfigured || !device.sso || device.recent || ssoStartAvailable === undefined) {
    return false;
  }
  try {
    // The availability read leaves the Worker for STS: end any held identity-store
    // connection before it instead of pinning a pooled socket across the request.
    deps.releaseStore?.();
    return await ssoStartAvailable(ssoDomain(device.accountEmail));
  } catch {
    return false;
  }
}

/**
 * What the approval page may offer for a first-party code's organization. A required SSO the
 * session does not satisfy offers the selected-organization flow; no Web read happens here.
 */
function firstPartyOrganizationFor(
  deps: DeviceDeps,
  read: PendingDevice & { organization?: DeviceOrganization }
) {
  const organization = read.organization;
  if (organization === undefined) return undefined;
  return {
    ...organization,
    ssoAvailable: organization.canStartSso && deps.methods.settings.sso.status === 'on',
  };
}

/**
 * Starts the selected organization's SSO flow for the approval page's refusal. The pending code
 * names the organization; the live session and the page's approval binding decide whether this
 * request may start it. The code rides a continuation (source included) to the return, so a
 * typed code lands straight on its review after the SSO callback. The typed source is honored
 * only when the approval binding proves, in constant time, that the page rendered it for the
 * typed source; anything else falls back to `link`, the stricter tier, so a form edit can never
 * upgrade a link code, and the typed continuation is sealed to this account and row.
 */
async function startOrganizationSso(
  request: Request,
  deps: DeviceDeps,
  params: Params,
  normalized: string,
  cookie: string
): Promise<Response> {
  return await runInStoreScope(deps, () =>
    startOrganizationSsoWork(request, deps, params, normalized, cookie)
  );
}

async function startOrganizationSsoWork(
  request: Request,
  deps: DeviceDeps,
  params: Params,
  normalized: string,
  cookie: string
): Promise<Response> {
  try {
    const sso = deps.methods.settings.sso;
    if (sso.status !== 'on') {
      return unavailablePage(sso.status === 'unavailable', UTS_DEVICE_VERIFICATION_PATH);
    }
    const approval = params.one('approval_session');
    if (approval.status !== 'present' || approval.value !== (await approvalSession(cookie))) {
      return deviceMessagePage('Open this page again.', 403);
    }
    const key = await importUserCodeKey(deps.userCodeSecret);
    const codeHash = await userCodeHash(key, normalized);
    const sessionHash = await sha256(cookie);
    const read = await deps.signIn(store =>
      store.readDeviceCode({
        userCodeHash: codeHash,
        sessionTokenHash: sessionHash,
        clientIp: requestNetwork(request).clientIp,
        rpId: deps.config.relyingParty.rpId,
      })
    );
    if (
      read.outcome !== 'pending' ||
      read.organization === undefined ||
      !read.organization.ssoRequired ||
      read.organization.eligible ||
      !read.organization.canStartSso
    ) {
      return deviceCodeEntryPage(UNKNOWN_CODE, null);
    }
    const organization = read.organization;
    const binding = params.one('approval_binding');
    const expected = await firstPartyApprovalBinding(key, {
      cookie,
      code: normalized,
      source: 'typed',
      deviceCodeId: read.deviceCodeId,
    });
    const typed = binding.status === 'present' && matchesBinding(binding.value, expected);
    const source: UserCodeSource = typed ? 'typed' : 'link';
    const continuation =
      source === 'typed'
        ? await newTypedContinuation(key, {
            accountId: read.accountId,
            deviceCodeId: read.deviceCodeId,
            normalized,
          })
        : newContinuation(normalized);
    const start = await beginConnectionFlow(
      request,
      deps.methods,
      sso,
      {
        orgId: organization.id,
        sessionId: read.sessionId,
        activation: localSsoActivation(read.sessionId, organization.id),
      },
      continuation.location,
      'page'
    );
    if (start.kind === 'started') {
      start.response.headers.append('Set-Cookie', continuation.cookie);
      return start.response;
    }
    return start.kind === 'changed'
      ? deviceMessagePage('Your sign-in changed. Start again.', 409)
      : unavailablePage(true, UTS_DEVICE_VERIFICATION_PATH);
  } catch (error) {
    return unavailablePage(
      classifyFailure(error, 'device_sso') === 'retryable',
      UTS_DEVICE_VERIFICATION_PATH
    );
  }
}

/**
 * The proof that a first-party approval page showed this source for this code in this browser.
 * The decision only echoes `source`, so without this a page rendered for a code that arrived in a
 * link could approve it as typed and skip the passkey tier B check the link requires. The value
 * rides in the page that rendered it, so two pending approvals in one browser, or the same code
 * opened twice with another source, never overwrite each other. A first-party decision finds its
 * code by its `user_code_hash` and the row id the page showed, so binding both decides the same
 * row the statement will decide: a short code reused by a newer row never accepts an older page.
 */
async function firstPartyApprovalBinding(
  key: UserCodeKey,
  context: Pick<ApprovalContext, 'cookie' | 'code' | 'source' | 'deviceCodeId'>
): Promise<string> {
  return base64url(
    await userCodeHash(key, JSON.stringify(['uts-first-party-device-approval', context]))
  );
}

type ApprovalContext = {
  cookie: string;
  code: string;
  source: UserCodeSource;
  deviceCodeId: string;
};

async function approvalBinding(
  key: UserCodeKey,
  context: ApprovalContext,
  page: string,
  choice: string | null
): Promise<string> {
  return base64url(
    await userCodeHash(
      key,
      JSON.stringify(['uts-third-party-device-choice', context, page, choice])
    )
  );
}

/** GET /device shows the code entry page; POST /device, from that page, looks the code up. */
export async function handleDevicePage(request: Request, deps: DeviceDeps): Promise<Response> {
  if (request.method === 'GET') return await showEntryPage(request, deps);
  if (request.method === 'POST') return await lookUpCode(request, deps);
  return jsonResponse({ error: 'method_not_allowed' }, 405, { Allow: 'GET, POST' });
}

/**
 * A link of the query form (`?user_code=`), issued before the fragment form: a 303 that takes the
 * code out of the URL. It starts a continuation only for a navigation from no site or this origin;
 * from another site, or with a malformed code, the 303 goes to the empty page.
 */
function queryLinkRedirect(request: Request, fromUrl: string): Response {
  const normalized = normalizeUserCode(fromUrl);
  // A navigation the user started outside any site (address bar, another app) or on this origin.
  const site = request.headers.get('Sec-Fetch-Site');
  const continuation =
    normalized !== null && (site === 'none' || site === 'same-origin')
      ? newContinuation(normalized)
      : null;
  const headers = new Headers({
    Location: new URL(
      continuation?.location ?? UTS_DEVICE_VERIFICATION_PATH,
      request.url
    ).toString(),
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
  });
  if (continuation !== null) headers.set('Set-Cookie', continuation.cookie);
  return new Response(null, { status: 303, headers });
}

/**
 * Whether the request is a top-level navigation the user started outside a site (the address bar,
 * another app, a redirect) or on this origin. Every Fetch Metadata header must be present and
 * name a navigation: a browser that omits them still sends the `SameSite=Lax` session cookie on a
 * cross-site top-level GET, so a missing header fails closed. A cross-site subresource, a frame
 * or a fetch never starts the sign-in, so another site cannot make the browser leave for WorkOS.
 */
function isTopLevelNavigation(request: Request): boolean {
  const site = request.headers.get('Sec-Fetch-Site');
  const destination = request.headers.get('Sec-Fetch-Dest');
  const mode = request.headers.get('Sec-Fetch-Mode');
  return (
    (site === 'none' || site === 'same-origin') && destination === 'document' && mode === 'navigate'
  );
}

/**
 * The domain SSO a stale SSO session with no passkey starts instead of showing a recovery. Its
 * approval would fail the decision's tier B check, and the callback returns to `/device` with a
 * fresh session, where the user types the code once. Every answer of the start is the page that
 * follows it (the WorkOS continuation, or a refusal with the session-bound sign-in), so no
 * answer loops back to a start.
 */
async function startStaleSso(
  request: Request,
  deps: DeviceDeps,
  sso: Extract<SsoConfig, { status: 'on' }>,
  accountEmail: string,
  accountId: string,
  sessionId: string,
  cookie: string,
  failureReturnTo: string | null,
  returnTo: string = UTS_DEVICE_VERIFICATION_PATH
): Promise<Response> {
  return await startSso(
    request,
    deps.methods,
    sso,
    new URLSearchParams(),
    accountEmail,
    returnTo,
    await approvalSession(cookie),
    { accountId, sessionId },
    failureReturnTo
  );
}

/**
 * The stale-SSO start that keeps a code the user already entered: a fresh continuation carries
 * it (in this browser's cookie, never a URL) to the entry page the SSO callback returns to, so
 * the code is filled in there instead of typed again. Its cookie rides only on the page that
 * leaves for WorkOS; a refused or failed start keeps no new continuation.
 */
async function staleSsoRedirect(
  request: Request,
  deps: DeviceDeps,
  key: UserCodeKey,
  device: PendingDevice,
  cookie: string,
  normalized: string,
  source: UserCodeSource,
  ssoAvailable: boolean,
  noEligibleOrganization: boolean
): Promise<Response | null> {
  const sso = deps.methods.settings.sso;
  if (
    !ssoAvailable ||
    !deviceNoPasskeyBlocked(source, device, noEligibleOrganization) ||
    device.recent ||
    !device.sso ||
    sso.status !== 'on'
  ) {
    return null;
  }
  const continuation =
    source === 'typed'
      ? await newTypedContinuation(key, {
          accountId: device.accountId,
          deviceCodeId: device.deviceCodeId,
          normalized,
        })
      : newContinuation(normalized);
  // A refused or failed start sets no continuation cookie, so its failure pages must not link
  // back to `?flow=`: the fresh sign-in gets this browser there instead.
  const started = await startStaleSso(
    request,
    deps,
    sso,
    device.accountEmail,
    device.accountId,
    device.sessionId,
    cookie,
    UTS_DEVICE_VERIFICATION_PATH,
    continuation.location
  );
  if (started.status === 200) started.headers.append('Set-Cookie', continuation.cookie);
  return started;
}

/**
 * The 303 of a query link, or the sign-in page, or the entry page. A continuation's code goes to
 * the page's script, and the response ends its cookie; a store failure keeps it for the retry.
 * One store read, before any code: an SSO session too old to approve starts its domain SSO now.
 */
async function showEntryPage(request: Request, deps: DeviceDeps): Promise<Response> {
  const url = new URL(request.url);
  // The selected-organization SSO callback returns here with its signed outcome. A verified
  // sign-in shows the entry page with the updated session; a refusal says so; an unavailable
  // start offers the page again.
  const cookie = sessionCookieValue(request);
  const outcome = url.searchParams.has(CLI_ORG_SSO_CONTINUATION)
    ? cookie === null
      ? null
      : cliOrgSsoContinuation(url, cookie)
    : undefined;
  if (outcome !== undefined) {
    if (outcome === null || outcome === 'denied' || outcome === 'refused') {
      return deviceMessagePage(
        'Your organization did not complete the sign-in. Start again from your device.',
        403
      );
    }
    if (outcome === 'unavailable') {
      return unavailablePage(true, UTS_DEVICE_VERIFICATION_PATH);
    }
    const clean = new URL(request.url);
    clean.searchParams.delete(CLI_ORG_SSO_CONTINUATION);
    return new Response(null, {
      status: 303,
      headers: {
        Location: `${clean.pathname}${clean.search}`,
        'Cache-Control': 'no-store',
      },
    });
  }
  const fromUrl = url.searchParams.get('user_code');
  if (fromUrl !== null) return queryLinkRedirect(request, fromUrl);
  const continuation = continuationOf(request);
  const state = { handoff: continuation?.code ?? null };
  const ended = (response: Response) => {
    if (continuation !== null) response.headers.append('Set-Cookie', continuation.endCookie);
    return response;
  };
  // A provider, SSO or email sign-in returns to this device page; the tab keeps the code.
  const signIn = (notice?: string) =>
    ended(
      signInPage({
        ...signInChoices(deps.methods, request, UTS_DEVICE_VERIFICATION_PATH),
        device: { handoff: state.handoff },
        ...(notice === undefined ? {} : { notice }),
      })
    );
  if (cookie === null) return signIn();
  return await runInStoreScope(deps, () =>
    showEntryPageWithSession(request, deps, cookie, continuation, state, ended, signIn)
  );
}

async function showEntryPageWithSession(
  request: Request,
  deps: DeviceDeps,
  cookie: string,
  continuation: ReturnType<typeof continuationOf>,
  state: { handoff: string | null },
  ended: (response: Response) => Response,
  signIn: (notice?: string) => Response
): Promise<Response> {
  try {
    const tokenHash = await sha256(cookie);
    const session = await deps.signIn(store =>
      store.readDeviceEntrySession(tokenHash, deps.config.relyingParty.rpId)
    );
    if (session === null) return signIn();
    // A sealed typed continuation names the account that typed its code: verify its MAC now,
    // before the code is handed to the tab or its source is honored for this session.
    const typed: TypedContinuationBinding | null =
      continuation === null
        ? null
        : await verifiedTypedBinding(request, await importUserCodeKey(deps.userCodeSecret));
    if (typed !== null) state.handoff = formatUserCode(typed.normalized);
    const sso = deps.methods.settings.sso;
    const ssoStartAvailable = deps.methods.ssoStartAvailable;
    // The entry page reads the session's approval state whenever a session is present. A stale
    // SSO session with no passkey cannot approve, so sign it in through its organization first:
    // the callback returns here with a recent session. The continuation's code rides along as
    // the flow's return path, so it is filled in on return instead of typed again.
    const approval = session.approval;
    if (
      approval !== null &&
      sso.status === 'on' &&
      ssoStartAvailable !== undefined &&
      isTopLevelNavigation(request) &&
      !session.recent &&
      session.sso &&
      !approval.hasPasskey &&
      !approval.hasFreshStepUp
    ) {
      let available = false;
      try {
        // The availability read leaves the Worker for STS: end any held identity-store
        // connection before it instead of pinning a pooled socket across the request.
        deps.releaseStore?.();
        available = await ssoStartAvailable(ssoDomain(session.accountEmail));
      } catch {
        // A failed availability read falls through to the code entry page.
      }
      if (available) {
        const started = await startStaleSso(
          request,
          deps,
          sso,
          session.accountEmail,
          session.accountId,
          session.sessionId,
          cookie,
          continuation?.location ?? null,
          continuation?.location ?? UTS_DEVICE_VERIFICATION_PATH
        );
        // The continuation stays alive for the return: ending it here would lose the code.
        return started;
      }
    }
    // A stale non-SSO session with neither a passkey nor a fresh step-up cannot approve any
    // code, so sign in again before the user types one, instead of after.
    if (
      approval !== null &&
      !session.recent &&
      !session.sso &&
      !approval.hasPasskey &&
      !approval.hasFreshStepUp
    ) {
      return signIn(
        'Your sign-in is more than 10 minutes old and this account has no passkey. Sign in again, then enter the code from your device.'
      );
    }
    // A typed continuation returning from SSO goes straight to its review only when its sealed
    // binding names this session's account: the MAC proves this server minted it from that
    // account's own typed POST, so the source stays `typed` and a no-passkey user on the fresh
    // sign-in gets an enabled Approve instead of retyping. The look-up rechecks the pending
    // row id, expiry, organization and freshness; its cookie ends here, not on a retryable
    // failure whose way back still names this continuation. An account switch (or a forged
    // cookie) downgrades the code to `link` below, the stricter tier.
    if (typed !== null && typed.accountId === session.accountId && continuation !== null) {
      const response = await renderDeviceLookup(request, deps, cookie, typed.normalized, 'typed', {
        typedDeviceCodeId: typed.deviceCodeId,
        retryReturnTo: continuation.location,
      });
      if (response.status !== 503) {
        response.headers.append('Set-Cookie', continuation.endCookie);
      }
      return response;
    }
    // A code from a link (or a downgraded typed one) needs a passkey (or a fresh step-up) to
    // approve: on a fresh session without either, drop the handed-over code and land on empty
    // manual entry, where the same code typed passes on the recent sign-in. This holds when no
    // continuation handed a code over at all (a fragment link or a tab-kept code): the page
    // tells the script to discard both. The retry page ends the tab's kept code
    // (src/signin/script.ts), so nothing refills the field.
    if (approval !== null && session.recent && !approval.hasPasskey && !approval.hasFreshStepUp) {
      return ended(
        deviceCodeEntryPage(
          state.handoff !== null
            ? 'Approving a code from a link needs a passkey this account does not have. Type the code shown on your device instead.'
            : null,
          null,
          true
        )
      );
    }
    return ended(deviceCodeEntryPage(null, state.handoff));
  } catch (error) {
    // The way back keeps the continuation, whose cookie this failure leaves in place.
    return unavailablePage(
      classifyFailure(error, 'device_page') === 'retryable',
      continuation?.location ?? UTS_DEVICE_VERIFICATION_PATH
    );
  }
}

/**
 * The entry page's POST: `user_code`, and `linked_code` when the tab's code from a link filled the
 * field. The code counts as typed unless it is the linked one. Without a live session the browser
 * goes back to the entry page, which signs the user in first; the tab keeps its code. One
 * statement. Every page this answers after a lookup ends the tab's code (src/signin/script.ts).
 */
async function lookUpCode(request: Request, deps: DeviceDeps): Promise<Response> {
  if (!isSameOriginPost(request)) return deviceMessagePage('Open this page again.', 403);
  const entryPage = new URL(UTS_DEVICE_VERIFICATION_PATH, request.url).toString();
  const cookie = sessionCookieValue(request);
  if (cookie === null) return Response.redirect(entryPage, 303);
  const form = await readForm(request);
  if (form.status === 'invalid') return deviceMessagePage('Open this page again.', 400);
  const entered = form.params.one('user_code');
  const normalized = entered.status === 'present' ? normalizeUserCode(entered.value) : null;
  if (normalized === null) return deviceCodeEntryPage(UNKNOWN_CODE, null);
  return await runInStoreScope(deps, async () => {
    if (form.params.one('sso_org').status === 'present') {
      return startOrganizationSso(request, deps, form.params, normalized, cookie);
    }
    const linkedParam = form.params.one('linked_code');
    const source: UserCodeSource =
      linkedParam.status === 'present' && normalizeUserCode(linkedParam.value) === normalized
        ? 'link'
        : 'typed';
    return await renderDeviceLookup(request, deps, cookie, normalized, source);
  });
}

/**
 * One look-up of a pending code, shared by the entry page's POST and by a typed continuation's
 * return from SSO: expiry, organization eligibility and session freshness all come from this
 * read, and the rendered page binds the source it shows. A stale SSO session that cannot
 * approve goes through SSO first, keeping the code and its source in a fresh continuation.
 */
async function renderDeviceLookup(
  request: Request,
  deps: DeviceDeps,
  cookie: string,
  normalized: string,
  source: UserCodeSource,
  continuationOptions?: { typedDeviceCodeId?: string; retryReturnTo?: string | null }
): Promise<Response> {
  return await runInStoreScope(deps, () =>
    renderDeviceLookupInScope(request, deps, cookie, normalized, source, continuationOptions)
  );
}

async function renderDeviceLookupInScope(
  request: Request,
  deps: DeviceDeps,
  cookie: string,
  normalized: string,
  source: UserCodeSource,
  continuationOptions?: { typedDeviceCodeId?: string; retryReturnTo?: string | null }
): Promise<Response> {
  const entryPage = new URL(UTS_DEVICE_VERIFICATION_PATH, request.url).toString();
  try {
    const key = await importUserCodeKey(deps.userCodeSecret);
    const entry = {
      userCodeHash: await userCodeHash(key, normalized),
      sessionTokenHash: await sha256(cookie),
      clientIp: requestNetwork(request).clientIp,
      rpId: deps.config.relyingParty.rpId,
    };
    const read = await deps.signIn(store => store.readDeviceCode(entry));
    // A typed continuation is honored only for the pending row it was sealed to.
    const effectiveSource =
      source === 'typed' &&
      continuationOptions?.typedDeviceCodeId !== undefined &&
      (read.outcome === 'pending' || read.outcome === 'pending_third_party') &&
      read.deviceCodeId !== continuationOptions.typedDeviceCodeId
        ? 'link'
        : source;
    // Both pending branches gate SSO the same way before rendering their approval page.
    const pendingSsoGate = async (device: PendingDevice, noEligibleOrganization: boolean) => {
      const ssoAvailable = await ssoAvailableFor(
        deps,
        effectiveSource,
        device,
        noEligibleOrganization
      );
      const redirect = await staleSsoRedirect(
        request,
        deps,
        key,
        device,
        cookie,
        normalized,
        effectiveSource,
        ssoAvailable,
        noEligibleOrganization
      );
      return { ssoAvailable, redirect };
    };
    switch (read.outcome) {
      case 'pending': {
        const client = identifyClient(read.clientId);
        const name = client.kind === 'first_party' ? client.client.name : read.clientId;
        // An organization the session may not approve for is a refusal the page owns: its
        // `sso_org` recovery starts the selected organization's flow, so a mailbox-domain renewal
        // would only delay the same refusal.
        const organization = firstPartyOrganizationFor(deps, read);
        const noEligibleOrganization = organization !== undefined && !organization.eligible;
        const { ssoAvailable, redirect } = await pendingSsoGate(read, noEligibleOrganization);
        if (redirect !== null) return redirect;
        return deviceApprovalPage(
          formatUserCode(normalized),
          effectiveSource,
          name,
          read,
          deps.config.relyingParty.rpId,
          await approvalSession(cookie),
          ssoAvailable,
          undefined,
          await firstPartyApprovalBinding(key, {
            cookie,
            code: normalized,
            source: effectiveSource,
            deviceCodeId: read.deviceCodeId,
          }),
          organization,
          requestNetwork(request).country
        );
      }
      case 'pending_third_party': {
        const thirdParty = deps.thirdParty;
        const client = await resolveDeviceClient(thirdParty.clients, read.clientId, entry.clientIp);
        if (client instanceof Response) {
          return client.status === 503 || client.status === 429
            ? unavailablePage(
                true,
                continuationOptions?.retryReturnTo ?? UTS_DEVICE_VERIFICATION_PATH
              )
            : deviceCodeEntryPage(UNKNOWN_CODE, null);
        }
        const lines = consentLines(read.scopes, deps.scopes);
        if (lines === null) return deviceCodeEntryPage(UNKNOWN_CODE, null);
        const picker = await consentOrganizationPicker(
          (accountId, clientId) =>
            thirdParty.store(store => store.consentOrganizations(accountId, clientId)),
          read.accountId,
          read.clientId,
          read.scopes,
          deps.scopes,
          null
        );
        const context = {
          cookie,
          code: normalized,
          source: effectiveSource,
          deviceCodeId: read.deviceCodeId,
        };
        // An organization-only request with no eligible membership has no Approve to offer, so it
        // never shows the no-passkey recovery either.
        const noEligibleOrganization = !picker.allowPersonal && picker.organizations.length === 0;
        const { ssoAvailable, redirect } = await pendingSsoGate(read, noEligibleOrganization);
        if (redirect !== null) return redirect;
        const detailLines =
          read.authorizationDetails === undefined
            ? undefined
            : authorizationDetailLines(read.authorizationDetails);
        // A choice proof authenticates the displayed set (including RFC 9396 details), so the
        // browser only has to echo the chosen proof, not every organization on the page.
        const options = picker.organizations.map(org => org.id);
        const page = base64url(
          await userCodeHash(
            key,
            JSON.stringify([
              'uts-third-party-device-page',
              context,
              options,
              picker.allowPersonal,
              read.authorizationDetails ?? null,
            ])
          )
        );
        const [deny, personal, ...organizations] = await Promise.all([
          approvalBinding(key, context, page, 'deny'),
          picker.allowPersonal ? approvalBinding(key, context, page, null) : undefined,
          ...options.map(async id => [id, await approvalBinding(key, context, page, id)] as const),
        ]);
        return deviceApprovalPage(
          formatUserCode(normalized),
          effectiveSource,
          client.name,
          read,
          deps.config.relyingParty.rpId,
          await approvalSession(cookie),
          ssoAvailable,
          {
            deviceCodeId: read.deviceCodeId,
            page,
            deny,
            personal,
            organizations: new Map(organizations),
            lines,
            picker,
            ...(detailLines === undefined ? {} : { authorizationDetails: detailLines }),
          },
          undefined,
          undefined,
          requestNetwork(request).country
        );
      }
      case 'no_session':
        return Response.redirect(entryPage, 303);
      case 'unknown_code':
        return deviceCodeEntryPage(UNKNOWN_CODE, null);
      case 'too_many_attempts':
        return deviceMessagePage(TOO_MANY, 429);
    }
  } catch (error) {
    // A retryable failure keeps a typed continuation's cookie, so its back link names the
    // continuation again; every other answer leaves for the bare device page.
    return unavailablePage(
      classifyFailure(error, 'device_page') === 'retryable',
      continuationOptions?.retryReturnTo ?? UTS_DEVICE_VERIFICATION_PATH
    );
  }
}

/** The bound sign-out retry: re-posting the same binding ends the session once publishing recovers. */
function deviceSignOutRetryPage(bindingValue: string): Response {
  const response = page(
    'Sign in on a device',
    'message',
    `<p class="notice notice-error" role="alert">Sign-in is not available right now. Try again in a moment.</p>
<form method="post" action="${UTS_DEVICE_SIGN_OUT_PATH}" id="device-sign-out-retry-form">
<input type="hidden" name="approval_session" value="${escapeHtml(bindingValue)}">
<button type="submit">Try signing out again</button>
</form>
<p><a href="${UTS_DEVICE_VERIFICATION_PATH}" class="back-link">Open device sign-in</a></p>`,
    503
  );
  response.headers.set('Retry-After', String(RETRY_AFTER_SECONDS));
  return response;
}

/** POST from the approval form. End only the issuer session shown on that page. */
export async function handleDeviceSignOut(
  request: Request,
  deps: SignInDeps,
  publish: FeedPublish,
  backchannel?: BackchannelLogoutKickDeps
): Promise<Response> {
  if (request.method !== 'POST') {
    return jsonResponse({ error: 'method_not_allowed' }, 405, { Allow: 'POST' });
  }
  if (!isSameOriginPost(request)) return deviceMessagePage('Open this page again.', 403);
  const headers = new Headers({
    Location: new URL(UTS_DEVICE_VERIFICATION_PATH, request.url).toString(),
    'Cache-Control': 'no-store',
  });
  const cookie = sessionCookieValue(request);
  if (cookie !== null) {
    let verifiedBinding: string | null = null;
    try {
      const form = await readForm(request);
      const binding = form.status === 'invalid' ? null : form.params.one('approval_session');
      if (binding?.status === 'present' && binding.value === (await approvalSession(cookie))) {
        verifiedBinding = binding.value;
        const hash = await sha256(cookie);
        const { feedEntries, targets } = await deps.signIn(store =>
          store.endSession(deps.config.environment, hash)
        );
        await kickBackchannelLogouts(deps.config, targets, backchannel);
        if ((await publish(feedEntries)) === 'unpublished')
          return deviceSignOutRetryPage(verifiedBinding);
        headers.set('Set-Cookie', endSessionCookie());
      }
    } catch (error) {
      const retryable = classifyFailure(error, 'device_sign_out') === 'retryable';
      if (verifiedBinding !== null && retryable) return deviceSignOutRetryPage(verifiedBinding);
      return unavailablePage(retryable, UTS_DEVICE_VERIFICATION_PATH);
    }
  }
  return new Response(null, { status: 303, headers });
}

const DECISION_STATUS = {
  approved: 200,
  denied: 200,
  no_session: 401,
  unknown_code: 404,
  too_many_attempts: 429,
  rate_limited: 429,
  grant_limit: 403,
  gate_required: 403,
  consent_required: 400,
  org_denied: 403,
  client_denied: 404,
} as const;

/** POST /device/decision from the approval page. */
export async function handleDeviceDecision(request: Request, deps: DeviceDeps): Promise<Response> {
  const body = await readSameOriginJson(request, DecisionSchema, 4096);
  if (body instanceof Response) return body;
  const cookie = sessionCookieValue(request);
  if (cookie === null) return jsonResponse({ error: 'no_session' }, 401);
  const normalized = normalizeUserCode(body.user_code);
  if (normalized === null) return jsonResponse({ error: 'unknown_code' }, 404);
  try {
    if (body.approval_session !== (await approvalSession(cookie))) {
      return jsonResponse({ error: 'session_changed' }, 409);
    }
    const thirdParty = body.third_party;
    const key = await importUserCodeKey(deps.userCodeSecret);
    const codeHash = await userCodeHash(key, normalized);
    let deviceCodeId: string;
    let expected: string;
    if (thirdParty === undefined) {
      // The page's own proof names the source and the pending row it showed: a link page cannot
      // approve as typed and skip the passkey check the link requires, and an older page cannot
      // decide a newer row that reused its short code.
      if (body.device_code_id === undefined) return jsonResponse({ error: 'client_denied' }, 404);
      deviceCodeId = body.device_code_id;
      expected = await firstPartyApprovalBinding(key, {
        cookie,
        code: normalized,
        source: body.source,
        deviceCodeId,
      });
    } else {
      deviceCodeId = thirdParty.device_code_id;
      const context = {
        cookie,
        code: normalized,
        source: body.source,
        deviceCodeId,
      };
      expected = await approvalBinding(
        key,
        context,
        thirdParty.page_binding,
        body.approve ? thirdParty.organization : 'deny'
      );
    }
    const consent = thirdParty ?? { binding: body.approval_binding ?? '' };
    if (!matchesBinding(consent.binding, expected)) {
      return jsonResponse({ error: 'client_denied' }, 404);
    }
    const sessionHash = await sha256(cookie);
    const outcome = await deps.signIn(store =>
      store.decideDeviceCode({
        environment: deps.config.environment,
        userCodeHash: codeHash,
        sessionTokenHash: sessionHash,
        clientIp: requestNetwork(request).clientIp,
        source: body.source,
        approve: body.approve,
        deviceCodeId,
        ...(thirdParty !== undefined && {
          thirdParty: {
            orgId: thirdParty.organization,
            consent: thirdParty.consent,
            scopes: deps.scopes,
          },
        }),
      })
    );
    const status = DECISION_STATUS[outcome];
    // The grant cap names the page where the user removes a device, or an app, to free a slot.
    const manageUrl =
      outcome === 'grant_limit'
        ? grantLimitManageHref(
            deps.config.environment,
            thirdParty === undefined ? 'first_party' : 'third_party'
          )
        : null;
    return jsonResponse(
      status === 200
        ? { outcome }
        : { error: outcome, ...(manageUrl === null ? {} : { manage_url: manageUrl }) },
      status,
      outcome === 'rate_limited' ? { 'Retry-After': '60' } : {}
    );
  } catch (error) {
    const retryable = classifyFailure(error, 'device_decision') === 'retryable';
    return jsonResponse(
      { error: retryable ? 'temporarily_unavailable' : 'server_error' },
      retryable ? 503 : 500,
      retryable ? { 'Retry-After': String(RETRY_AFTER_SECONDS) } : {}
    );
  }
}

/** Constant-time string comparison by UTF-8 byte length so malformed non-ASCII never throws. */
function matchesBinding(actual: string, expected: string): boolean {
  const encoder = new TextEncoder();
  const actualBytes = encoder.encode(actual);
  const expectedBytes = encoder.encode(expected);
  return (
    actualBytes.byteLength === expectedBytes.byteLength &&
    timingSafeEqual(actualBytes, expectedBytes)
  );
}
