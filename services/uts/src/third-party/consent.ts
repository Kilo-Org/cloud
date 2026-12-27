import {
  KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
  UTS_APPS_PAGE_PATH,
  KILO_GATEWAY_INFERENCE_SCOPE,
  UTS_AUTHORIZE_PATH,
  UTS_BROWSER_REAUTH_MAX_AGE_SECONDS,
  UTS_SIGNIN_CHOICE_PARAM,
  UTS_SIGNIN_MODE_PARAM,
  type UtsAuthorizationDetail,
  isPreregisteredThirdPartyClientId,
  isServiceAccountUserId,
} from '@kilocode/uts-contracts';
import { IdentityStoreError } from '../db/client';
import {
  orgMembershipOf,
  type OrgsDirectory,
  type ServiceAccountCreator,
} from '../sso-authority/ports';
import { z } from 'zod';
import type { UtsConfig } from '../env';
import type { HandoffResult, PendingAuthorization } from '../oauth/authorize';
import { classifyFailure } from '../oauth/errors';
import { paramsOf, readForm } from '../oauth/params';
import type { FeedPublish } from '../revocation/publish';
import { type ScopeRegistry, accountOnlyRefusal, orgScopeRefusal } from '../scopes/policy';
import {
  isValidAccountParam,
  returnPathOf,
  signInChoices,
  type SignInMethods,
} from '../signin/flows';
import { PERSONAL_ORG_VALUE, SERVICE_ACCOUNT_CREATE_VALUE } from '../signin/consent-form';
import {
  type AppListing,
  type ConsentView,
  type OrganizationPicker,
  appSignInHref,
  appsPage,
  confirmAppPage,
  consentPage,
  messagePage,
  signInPage,
  unavailablePage,
} from '../signin/pages';
import { authorizationFormBinding, isSameOriginPost } from '../signin/requests';
import { sessionCookieValue } from '../signin/session';
import type { BrowserSession } from '../signin/store';
import { switchAccountFor } from '../signin/switch-account';
import { base64url, sha256 } from '../token/credentials';
import type {
  AccountConsents,
  ConsentCursor,
  ConsentOrganization,
  ThirdPartyAccess,
  ThirdPartyStore,
} from './store';

/**
 * The consent screen of third-party clients (design 5.9, 5.11). It runs inside the sign-in pages'
 * hand-off once the user has a browser session. Consent is per client, organization and scope
 * set. A discovered client can reuse an active consent at once. A pre-registered client always
 * asks the user to review the scopes and choose the organization or Personal account. The store
 * reuses consent for that choice when it can. Allowing is a tier B action, decided inside the
 * consent statement: a sign-in of this session within 10 minutes, or a passkey step-up of it. The
 * form posts the same authorization URL back from this origin, so a page of another site cannot
 * allow anything for the user.
 *
 * The apps page lists the account's consents and withdraws one: the statement revokes the
 * consent and ends its grant families, and their `third_party_family` feed entries are published
 * before the page answers.
 */

export type ConsentDeps = {
  config: UtsConfig;
  thirdParty: ThirdPartyAccess;
  scopes: ScopeRegistry;
  orgs?: OrgsDirectory;
  createServiceAccount?: ServiceAccountCreator;
  /** The clock the consent screen reads to decide whether the sign-in is recent; tests fix it. */
  now?: () => number;
};

/** Design 5.11: a tier B approval accepts a sign-in this recent, or a passkey step-up. */
const TIER_B_RECENT_SIGN_IN_MS = UTS_BROWSER_REAUTH_MAX_AGE_SECONDS * 1000;

/** The validated organization a review-only retry (`prompt=consent`) pre-selects in the picker. */
const RETRY_ORG_PARAM = 'retry_org';
/** The submitted Service Account selection a review-only retry pre-selects (`__create__` or id). */
const RETRY_SERVICE_ACCOUNT_PARAM = 'retry_sa';
/** The submitted new Service Account name a review-only retry pre-fills. */
const RETRY_SERVICE_ACCOUNT_NAME_PARAM = 'retry_sa_name';
const SERVICE_ACCOUNT_NAME_INVISIBLE_RE = /[\s\u200b-\u200f\u2028-\u202f\u2060-\u206f\ufeff]/g;

/** The form's Service Account name rule, shared by submissions and retry pre-fills. */
function isValidNewServiceAccountName(name: string): boolean {
  if (name.length === 0 || name.length > 100) return false;
  for (let i = 0; i < name.length; i++) {
    const code = name.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return false;
  }
  return name.replace(SERVICE_ACCOUNT_NAME_INVISIBLE_RE, '').length > 0;
}

/**
 * The authorization URL a Service Account creation belongs to, without the parameters a failed
 * POST retry adds (`prompt=consent`, `retry_org`, `retry_sa`, `retry_sa_name`) or the grant-neutral
 * sign-in routing hints a completed re-authentication drops (`sso`, `domain`, `login_hint`,
 * `connection_id`, `choose_method`, `mode`, `provider`). Query parameters are sorted so a retry
 * before or after session rotation reaches the same canonical URL and idempotency key.
 */
function canonicalServiceAccountRequestUrl(url: URL): string {
  const canonical = new URL(url.href);
  canonical.hash = '';
  canonical.searchParams.delete('prompt');
  canonical.searchParams.delete(RETRY_ORG_PARAM);
  canonical.searchParams.delete(RETRY_SERVICE_ACCOUNT_PARAM);
  canonical.searchParams.delete(RETRY_SERVICE_ACCOUNT_NAME_PARAM);
  canonical.searchParams.delete('sso');
  canonical.searchParams.delete('domain');
  canonical.searchParams.delete('login_hint');
  canonical.searchParams.delete('connection_id');
  canonical.searchParams.delete(UTS_SIGNIN_CHOICE_PARAM);
  canonical.searchParams.delete(UTS_SIGNIN_MODE_PARAM);
  canonical.searchParams.delete('provider');
  canonical.searchParams.sort();
  return canonical.href;
}

/**
 * Whether allowing needs a passkey step-up first. This mirrors the store's tier B gate
 * (`auth_time > now() - interval '10 minutes' AND auth_time <= now()`): an older sign-in, or one
 * dated in the future, has no recent-sign-in check to satisfy.
 */
function needsPasskeyStepUp(authTime: Date, nowMs: number): boolean {
  const age = nowMs - authTime.getTime();
  return age >= TIER_B_RECENT_SIGN_IN_MS || age < 0;
}

/** The consent part of the hand-off, for a request of a third-party client with a session. */
export type ConsentStep = (
  request: Request,
  pending: PendingAuthorization,
  session: BrowserSession
) => Promise<HandoffResult>;

/** The consent line of each scope; null when a scope has none (the registry check forbids it). */
export function consentLines(
  scopes: readonly string[],
  registry: ScopeRegistry
): { scope: string; text: string }[] | null {
  const lines: { scope: string; text: string }[] = [];
  for (const scope of scopes) {
    const text = registry(scope)?.consentText ?? null;
    if (text === null) return null;
    lines.push({ scope, text });
  }
  return lines;
}

/**
 * One consent-page line per RFC 9396 authorization detail, in request order. The lines repeat what
 * the app says it will do; no Kilo service enforces them yet, so they never read as a limit.
 */
export function authorizationDetailLines(details: readonly UtsAuthorizationDetail[]): string[] {
  return details.map(detail => {
    const parts = [
      ...(detail.server === undefined ? [] : [`server ${detail.server}`]),
      ...(detail.actions === undefined ? [] : [`tools ${detail.actions.join(', ')}`]),
      ...(detail.repo === undefined ? [] : [`repository ${detail.repo}`]),
      ...(detail.locations === undefined ? [] : [`locations ${detail.locations.join(', ')}`]),
      ...(detail.max_usd === undefined ? [] : [`stated budget US$${detail.max_usd.toFixed(2)}`]),
    ];
    return parts.length === 0
      ? 'MCP tool use, with no further details.'
      : `MCP tool use: ${parts.join('; ')}.`;
  });
}

function interaction(response: Response): HandoffResult {
  return { status: 'interaction', response };
}

function organizationPickerOf(
  organizations: readonly ConsentOrganization[],
  scopes: readonly string[],
  registry: ScopeRegistry,
  hint: string | null,
  submitted?: string | null
): OrganizationPicker {
  const allowPersonal = orgScopeRefusal(scopes, null, null, registry) === null;
  const selected =
    submitted !== undefined
      ? submitted
      : (organizations.find(org => org.lastConsented)?.id ?? hint);
  return { organizations, selected, allowPersonal };
}

export async function consentOrganizationPicker(
  readOrganizations: ThirdPartyStore['consentOrganizations'],
  accountId: string,
  clientId: string,
  scopes: readonly string[],
  registry: ScopeRegistry,
  hint: string | null,
  submitted?: string | null
): Promise<OrganizationPicker> {
  const organizations = scopes.some(scope => registry(scope)?.accountOnly === true)
    ? []
    : await readOrganizations(accountId, clientId);
  return organizationPickerOf(organizations, scopes, registry, hint, submitted);
}

export function consentStep(deps: ConsentDeps, methods: SignInMethods): ConsentStep {
  const now = deps.now ?? Date.now;
  return async (request, pending, session) => {
    const lines = consentLines(pending.scopes, deps.scopes);
    if (lines === null || pending.client.kind !== 'third_party') {
      console.error(JSON.stringify({ event: 'uts.consent.no_consent_line' }));
      return { status: 'denied' };
    }
    const client = pending.client;
    const preregistered = isPreregisteredThirdPartyClientId(client.clientId);
    // RFC 9396 details are not part of a stored consent, so the user reviews every request that
    // carries them, as for a pre-registered client: an earlier consent never approves them unseen.
    const reviewEach = preregistered || pending.authorizationDetails !== undefined;
    const detailLines =
      pending.authorizationDetails === undefined
        ? undefined
        : authorizationDetailLines(pending.authorizationDetails);
    // Every consent and confirm page is bound to the browser session that rendered it, so a form
    // from another account's tab cannot approve this request under the signed-in account.
    const requestUrl = new URL(request.url);
    const formAction = `${requestUrl.pathname}${requestUrl.search}`;
    const formBinding = await authorizationFormBinding(session.sessionId, request);
    const switchAccount = await switchAccountFor(request);
    const selected =
      pending.orgHint !== null && pending.scopes.includes(KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE)
        ? { organizationId: pending.orgHint, binding: formBinding }
        : undefined;
    const view = async (
      state: ConsentView['state'],
      submitted?: string | null,
      checkedScopes?: ReadonlySet<string>,
      submittedServiceAccountId?: string,
      submittedNewServiceAccountName?: string,
      customWarning?: string,
      findReusableConsent = false
    ): Promise<HandoffResult> => {
      try {
        const showPicker = selected === undefined;
        const stale = state === 'gate' || needsPasskeyStepUp(session.authTime, now());
        const needsOrganizations =
          showPicker && !pending.scopes.some(scope => deps.scopes(scope)?.accountOnly === true);
        let picker: OrganizationPicker | undefined;
        let sessionNeedsStepUp = false;
        let hasPasskey = true;
        let consentedOrgs: ReadonlySet<string | null> | undefined;
        if (needsOrganizations || stale || findReusableConsent) {
          try {
            const viewRead = await deps.thirdParty(store =>
              store.readConsentView({
                accountId: session.accountId,
                clientId: client.clientId,
                browserSessionId: session.sessionId,
                rpId: deps.config.relyingParty.rpId,
                scopes: pending.scopes,
                ...(pending.resources !== undefined && { resources: pending.resources }),
                organizations: needsOrganizations,
                freshGateStepUp: stale && state !== 'gate',
                passkey: stale,
                exactConsentedOrganizations:
                  showPicker && stale && pending.authorizationDetails === undefined,
                ...(findReusableConsent && { reusableConsent: { orgId: pending.orgHint } }),
              })
            );
            if (findReusableConsent && viewRead.reusableConsentId) {
              if (client.redirectKind !== 'https') return confirmApp();
              return approved(session, pending, viewRead.reusableConsentId);
            }
            if (showPicker) {
              picker = organizationPickerOf(
                needsOrganizations ? viewRead.organizations : [],
                pending.scopes,
                deps.scopes,
                pending.orgHint,
                submitted
              );
            }
            const denyOnly =
              picker !== undefined && !picker.allowPersonal && picker.organizations.length === 0;
            sessionNeedsStepUp =
              !denyOnly && stale && (state === 'gate' || !viewRead.hasFreshGateStepUp);
            if (sessionNeedsStepUp) {
              hasPasskey = viewRead.hasPasskey ?? true;
              consentedOrgs =
                picker === undefined ? undefined : viewRead.exactConsentedOrganizations;
            }
          } catch (error) {
            return failed(
              error,
              submitted,
              submittedServiceAccountId,
              submittedNewServiceAccountName
            );
          }
        } else if (showPicker) {
          picker = organizationPickerOf(
            [],
            pending.scopes,
            deps.scopes,
            pending.orgHint,
            submitted
          );
        }
        const retryUnavailable =
          picker !== undefined &&
          typeof submitted === 'string' &&
          !picker.organizations.some(org => org.id === submitted);
        const noEligibleChoice =
          picker !== undefined && !picker.allowPersonal && picker.organizations.length === 0;
        const effectivePicker: OrganizationPicker | undefined =
          picker === undefined
            ? undefined
            : retryUnavailable
              ? { ...picker, selected: null, requireExplicitChoice: true }
              : picker;
        const warning =
          customWarning ??
          (retryUnavailable
            ? noEligibleChoice
              ? 'The requested organization is not available and your account has no organization this app can use. Deny this request to return to the app.'
              : 'The requested organization is not available for this account. Choose another option below or deny this request.'
            : undefined);
        const signInAgainHref = sessionNeedsStepUp ? signInAgainUrl(request.url) : undefined;
        return interaction(
          consentPage({
            clientName: client.name,
            clientId: client.clientId,
            lines,
            ...(detailLines === undefined ? {} : { authorizationDetails: detailLines }),
            orgId: effectivePicker === undefined ? pending.orgHint : null,
            picker: effectivePicker,
            ...(warning === undefined ? {} : { warning }),
            redirectUri: pending.redirectUri,
            rpId: deps.config.relyingParty.rpId,
            confirmation: formBinding,
            sessionId: session.sessionId,
            state,
            stepUp: sessionNeedsStepUp,
            stepUpBlocked: sessionNeedsStepUp && !hasPasskey,
            ...(signInAgainHref === undefined ? {} : { signInAgainHref }),
            signedInAs: session.primaryEmail ?? null,
            ...(switchAccount === undefined ? {} : { switchAccount }),
            consentedOrgs,
            checkedScopes,
            allowServiceAccount:
              pending.scopes.length === 1 && pending.scopes[0] === KILO_GATEWAY_INFERENCE_SCOPE,
            ...(submittedServiceAccountId !== undefined
              ? { serviceAccountId: submittedServiceAccountId }
              : {}),
            ...(submittedNewServiceAccountName !== undefined
              ? { newServiceAccountName: submittedNewServiceAccountName }
              : {}),
            formAction,
          })
        );
      } catch (error) {
        return failed(error, submitted, submittedServiceAccountId, submittedNewServiceAccountName);
      }
    };
    const failed = (
      error: unknown,
      retryOrg?: string | null,
      retryServiceAccountId?: string,
      retryNewServiceAccountName?: string
    ): HandoffResult => {
      if (classifyFailure(error, 'consent') !== 'retryable') {
        return interaction(
          unavailablePage(false, null, null, appSignInHref(deps.config.environment))
        );
      }
      // Retry the authorization request itself, but a POST retry must review again
      // (`prompt=consent`) instead of replaying as a bare GET that could auto-approve. The
      // submitted organization and Service Account choice ride along so the review pre-selects
      // them without approving anything.
      const url = new URL(request.url);
      if (request.method === 'POST') {
        url.searchParams.set('prompt', 'consent');
        if (retryOrg !== undefined) {
          url.searchParams.set(RETRY_ORG_PARAM, retryOrg === null ? PERSONAL_ORG_VALUE : retryOrg);
        } else {
          url.searchParams.delete(RETRY_ORG_PARAM);
        }
        const retrySa =
          retryServiceAccountId === SERVICE_ACCOUNT_CREATE_VALUE ||
          (retryServiceAccountId !== undefined && isServiceAccountUserId(retryServiceAccountId))
            ? retryServiceAccountId
            : undefined;
        if (retrySa === undefined) {
          url.searchParams.delete(RETRY_SERVICE_ACCOUNT_PARAM);
          url.searchParams.delete(RETRY_SERVICE_ACCOUNT_NAME_PARAM);
        } else {
          url.searchParams.set(RETRY_SERVICE_ACCOUNT_PARAM, retrySa);
          if (
            retrySa === SERVICE_ACCOUNT_CREATE_VALUE &&
            retryNewServiceAccountName !== undefined &&
            isValidNewServiceAccountName(retryNewServiceAccountName)
          ) {
            url.searchParams.set(RETRY_SERVICE_ACCOUNT_NAME_PARAM, retryNewServiceAccountName);
          } else {
            url.searchParams.delete(RETRY_SERVICE_ACCOUNT_NAME_PARAM);
          }
        }
      }
      return interaction(
        unavailablePage(
          true,
          `${UTS_AUTHORIZE_PATH}${url.search}`,
          null,
          appSignInHref(deps.config.environment)
        )
      );
    };

    const confirmApp = () =>
      interaction(
        confirmAppPage({
          appName: client.name,
          redirectUri: pending.redirectUri,
          clientId: client.clientId,
          selected,
          confirmation: formBinding,
          signedInAs: session.primaryEmail ?? null,
          ...(switchAccount === undefined ? {} : { switchAccount }),
          allowDenial: true,
          formAction,
        })
      );

    const existing = () =>
      deps.thirdParty(store =>
        store.findConsent({
          accountId: session.accountId,
          clientId: client.clientId,
          orgId: pending.orgHint,
          scopes: pending.scopes,
          ...(pending.resources !== undefined && { resources: pending.resources }),
          ...(selected !== undefined && {
            selectedOrganizationBrowser: {
              sessionId: session.sessionId,
              authTime: session.authTime,
            },
          }),
        })
      );

    /**
     * The page the current session must see after a form whose binding does not name it (a tab
     * that signed into another account): the request is never approved from that form, and the
     * account that is signed in now reviews it under its own session.
     */
    const fresh = async (): Promise<HandoffResult> => {
      if (reviewEach) return await view('ask');
      let consentId: string | null;
      try {
        consentId = await existing();
      } catch (error) {
        return failed(error);
      }
      if (consentId !== null && client.redirectKind !== 'https') return confirmApp();
      return await view('ask');
    };

    // OIDC Core 3.1.2.6 `prompt=none`: never a page. Only a consent the account already holds,
    // returning over HTTPS without the confirm page's POST, approves; anything else is an error.
    if (pending.oidc?.promptNone === true) {
      if (reviewEach) return { status: 'refused', error: 'consent_required' };
      let consentId: string | null;
      try {
        consentId = await existing();
      } catch (error) {
        return {
          status: 'refused',
          error:
            classifyFailure(error, 'consent') === 'retryable'
              ? 'temporarily_unavailable'
              : 'server_error',
        };
      }
      if (consentId === null) return { status: 'refused', error: 'consent_required' };
      if (client.redirectKind !== 'https') {
        return { status: 'refused', error: 'interaction_required' };
      }
      return approved(session, pending, consentId);
    }

    if (request.method !== 'POST') {
      const query = new URL(request.url).searchParams;
      if (query.get('prompt')?.split(' ').includes('consent') ?? false) {
        const retryOrgRaw = query.get(RETRY_ORG_PARAM);
        const retrySubmitted =
          retryOrgRaw === null
            ? undefined
            : retryOrgRaw === PERSONAL_ORG_VALUE
              ? null
              : z.uuid().safeParse(retryOrgRaw).data;
        const retrySaRaw = query.get(RETRY_SERVICE_ACCOUNT_PARAM);
        const retryServiceAccountId =
          retrySaRaw === SERVICE_ACCOUNT_CREATE_VALUE ||
          (retrySaRaw !== null && isServiceAccountUserId(retrySaRaw))
            ? retrySaRaw
            : undefined;
        const retryNewSaNameRaw = query.get(RETRY_SERVICE_ACCOUNT_NAME_PARAM)?.trim();
        const retryNewSaName =
          retryServiceAccountId === SERVICE_ACCOUNT_CREATE_VALUE &&
          retryNewSaNameRaw !== undefined &&
          isValidNewServiceAccountName(retryNewSaNameRaw)
            ? retryNewSaNameRaw
            : undefined;
        return await view('ask', retrySubmitted, undefined, retryServiceAccountId, retryNewSaName);
      }
      if (reviewEach) return await view('ask');
      if (pending.scopes.includes(KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE)) {
        let consentId: string | null;
        try {
          consentId = await existing();
        } catch (error) {
          return failed(error);
        }
        if (consentId === null) return await view('ask');
        // RFC 8252 section 8.6: another app can claim a private-use scheme, and any local process
        // can listen on a loopback port, so a request that returns to either completes only from
        // the confirm page's same-origin POST, never a GET.
        if (client.redirectKind !== 'https') return confirmApp();
        return approved(session, pending, consentId);
      }
      return await view('ask', undefined, undefined, undefined, undefined, undefined, true);
    }

    if (!isSameOriginPost(request)) {
      return interaction(
        messagePage(
          'Allow an app',
          'Open this page again.',
          403,
          appSignInHref(deps.config.environment)
        )
      );
    }
    const form = await readForm(request);
    if (form.status === 'invalid') {
      return interaction(
        messagePage(
          'Allow an app',
          'Open this page again.',
          400,
          appSignInHref(deps.config.environment)
        )
      );
    }
    const confirmation = form.params.one('confirmation');
    if (confirmation.status !== 'present' || confirmation.value !== formBinding) {
      return selected !== undefined ? { status: 'denied' } : await fresh();
    }
    const decision = form.params.one('decision');
    if (decision.status === 'present' && decision.value === 'deny') return { status: 'denied' };
    if (decision.status === 'absent') {
      if (reviewEach) return await view('ask');
      // The confirm page's POST: it approves only under a consent the account already holds.
      let consentId: string | null;
      try {
        consentId = await existing();
      } catch (error) {
        return failed(error);
      }
      return consentId === null ? await view('ask') : approved(session, pending, consentId);
    }
    const orgField = form.params.one('organization');
    if (preregistered && orgField.status === 'absent') return await view('ask');
    const submittedOrg =
      orgField.status !== 'present'
        ? null
        : orgField.value === PERSONAL_ORG_VALUE
          ? null
          : z.uuid().safeParse(orgField.value).data;
    if (
      orgField.status === 'repeated' ||
      submittedOrg === undefined ||
      (orgField.status !== 'absent' && selected !== undefined)
    ) {
      return { status: 'denied' };
    }
    const orgId =
      selected?.organizationId ?? (orgField.status === 'present' ? submittedOrg : pending.orgHint);
    if (
      accountOnlyRefusal(pending.scopes, orgId, deps.scopes) !== null ||
      orgScopeRefusal(pending.scopes, orgId, undefined, deps.scopes) !== null
    ) {
      return { status: 'denied' };
    }
    const ticked = new Set(form.params.all('consent'));
    if (
      decision.status !== 'present' ||
      decision.value !== 'allow' ||
      ticked.size !== pending.scopes.length ||
      !pending.scopes.every(scope => ticked.has(scope))
    ) {
      return await view('untick', orgField.status === 'present' ? submittedOrg : undefined, ticked);
    }
    const saField = form.params.one('service_account_id');
    if (saField.status === 'repeated') return { status: 'denied' };
    const rawSa = saField.status === 'present' ? saField.value.trim() : '';
    const newSaNameField = form.params.one('new_service_account_name');
    if (newSaNameField.status === 'repeated') return { status: 'denied' };
    const rawNewSaName = newSaNameField.status === 'present' ? newSaNameField.value.trim() : '';
    const formServiceAccountId = rawSa.length > 0 ? rawSa : undefined;
    const formNewServiceAccountName =
      rawSa === SERVICE_ACCOUNT_CREATE_VALUE ? rawNewSaName : undefined;
    let serviceAccountId: string | null = null;
    if (rawSa.length > 0) {
      const isCreateRequest = rawSa === SERVICE_ACCOUNT_CREATE_VALUE;
      const isCanonicalSa = isServiceAccountUserId(rawSa);
      const isInferenceOnly =
        pending.scopes.length === 1 && pending.scopes[0] === KILO_GATEWAY_INFERENCE_SCOPE;
      if (
        (!isCreateRequest && !isCanonicalSa) ||
        !isInferenceOnly ||
        orgId === null ||
        !deps.orgs
      ) {
        return { status: 'denied' };
      }
      let callerMembership;
      try {
        callerMembership = await orgMembershipOf(deps.orgs, session.accountId, orgId);
        if (callerMembership.kind === 'unavailable') {
          return failed(
            new IdentityStoreError('retryable', {
              sqlState: undefined,
              constraint: undefined,
              table: undefined,
              systemCode: 'orgs_unavailable',
            }),
            orgField.status === 'present' ? submittedOrg : undefined,
            formServiceAccountId,
            formNewServiceAccountName
          );
        }
        if (
          callerMembership.kind !== 'ok' ||
          (callerMembership.organization.role !== 'owner' &&
            callerMembership.organization.role !== 'admin')
        ) {
          return { status: 'denied' };
        }
        if (isCreateRequest) {
          const preCreateCookie = sessionCookieValue(request);
          if (!deps.createServiceAccount || preCreateCookie === null) {
            return { status: 'denied' };
          }
          if (!isValidNewServiceAccountName(rawNewSaName)) {
            return await view(
              'ask',
              orgField.status === 'present' ? submittedOrg : undefined,
              ticked,
              SERVICE_ACCOUNT_CREATE_VALUE,
              rawNewSaName,
              'Enter a valid Service Account name (1–100 characters) to create one.'
            );
          }
          // Check live session & org SSO policy BEFORE creating a Service Account so a non-SSO
          // session on an SSO-enforced org never writes an orphan Service Account in Web.
          const preCreateHash = await sha256(preCreateCookie);
          const ssoAdmission = await deps.thirdParty(store =>
            store.checkOrgConsentSso
              ? store.checkOrgConsentSso(preCreateHash, orgId)
              : Promise.resolve('org_denied' as const)
          );
          if (ssoAdmission !== 'allowed') {
            return { status: 'denied' };
          }
          // Check Tier B step-up BEFORE creating a Service Account so a stale session never leaves an orphan row.
          if (needsPasskeyStepUp(session.authTime, now())) {
            const hasStepUp = await deps.thirdParty(store =>
              store.hasFreshGateStepUp(session.accountId, session.sessionId)
            );
            if (!hasStepUp) {
              return await view(
                'gate',
                orgField.status === 'present' ? submittedOrg : undefined,
                ticked,
                SERVICE_ACCOUNT_CREATE_VALUE,
                rawNewSaName
              );
            }
          }
          // Stable across POST retries and browser session rotation: the retry URL adds
          // `prompt`, `retry_org`, `retry_sa` and `retry_sa_name`, which the canonical URL
          // excludes, and the key is scoped by account, organization, name and request URL.
          const idempotencyKey = `sa-create.v1.${base64url(
            await sha256(
              JSON.stringify([
                'service-account-create',
                session.accountId,
                orgId.toLowerCase(),
                rawNewSaName,
                canonicalServiceAccountRequestUrl(requestUrl),
              ])
            )
          )}`;
          const created = await deps.createServiceAccount({
            appUserId: session.accountId,
            organizationId: orgId,
            name: rawNewSaName,
            idempotencyKey,
          });
          if (created.outcome === 'retry') {
            return failed(
              new IdentityStoreError('retryable', {
                sqlState: undefined,
                constraint: undefined,
                table: undefined,
                systemCode: 'service_account_create_unavailable',
              }),
              orgField.status === 'present' ? submittedOrg : undefined,
              formServiceAccountId,
              formNewServiceAccountName
            );
          }
          if (created.outcome === 'limit_reached') {
            return await view(
              'ask',
              orgField.status === 'present' ? submittedOrg : undefined,
              ticked,
              SERVICE_ACCOUNT_CREATE_VALUE,
              rawNewSaName,
              'This organization has reached its maximum number of active Service Accounts.'
            );
          }
          if (created.outcome === 'invalid_name') {
            return await view(
              'ask',
              orgField.status === 'present' ? submittedOrg : undefined,
              ticked,
              SERVICE_ACCOUNT_CREATE_VALUE,
              rawNewSaName,
              'Enter a valid Service Account name (1–100 characters).'
            );
          }
          if (created.outcome !== 'created') {
            return { status: 'denied' };
          }
          serviceAccountId = created.serviceAccount.kiloUserId;
        } else {
          const saMembership = await orgMembershipOf(deps.orgs, rawSa, orgId);
          if (saMembership.kind === 'unavailable') {
            return failed(
              new IdentityStoreError('retryable', {
                sqlState: undefined,
                constraint: undefined,
                table: undefined,
                systemCode: 'orgs_unavailable',
              }),
              orgField.status === 'present' ? submittedOrg : undefined,
              formServiceAccountId
            );
          }
          if (saMembership.kind !== 'ok') {
            return { status: 'denied' };
          }
          serviceAccountId = rawSa;
        }
      } catch (error) {
        return failed(
          error,
          orgField.status === 'present' ? submittedOrg : undefined,
          formServiceAccountId,
          formNewServiceAccountName
        );
      }
    }
    const cookie = sessionCookieValue(request);
    if (cookie === null) return { status: 'denied' };
    let granted;
    try {
      const sessionTokenHash = await sha256(cookie);
      granted = await deps.thirdParty(store =>
        store.grantConsent({
          environment: deps.config.environment,
          sessionTokenHash,
          clientId: client.clientId,
          orgId,
          scopes: pending.scopes,
          serviceAccountId,
          ...(pending.resources !== undefined && { resources: pending.resources }),
          ...(pending.authorizationDetails !== undefined && { requiresReview: true }),
        })
      );
    } catch (error) {
      return failed(
        error,
        orgField.status === 'present' ? submittedOrg : undefined,
        formServiceAccountId,
        formNewServiceAccountName
      );
    }
    switch (granted.outcome) {
      case 'granted':
        return approved(
          session,
          { ...pending, orgHint: orgId },
          granted.consentId,
          serviceAccountId
        );
      case 'gate_required':
        return await view('gate', orgId, ticked, serviceAccountId ?? undefined);
      case 'no_session': {
        const { pathname, search } = new URL(request.url);
        return interaction(
          signInPage(signInChoices(methods, request, returnPathOf(`${pathname}${search}`)))
        );
      }
      case 'unknown_client':
      case 'org_denied':
        return { status: 'denied' };
    }
  };
}

function signInAgainUrl(requestUrl: string): string {
  const url = new URL(requestUrl);
  url.searchParams.set(UTS_SIGNIN_CHOICE_PARAM, '1');
  return `${UTS_AUTHORIZE_PATH}${url.search}`;
}

function approved(
  session: BrowserSession,
  pending: PendingAuthorization,
  consentId: string,
  serviceAccountId: string | null = null
): HandoffResult {
  return {
    status: 'approved',
    approval: {
      clientKind: 'third_party',
      consentId,
      accountId: session.accountId,
      browserSessionId: session.sessionId,
      authTime: session.authTime,
      provenAuthTime: session.provenAuthTime,
      amr: session.amr,
      orgId: pending.orgHint,
      ...(serviceAccountId !== null ? { serviceAccountId } : {}),
    },
  };
}

export type AppsPageDeps = ConsentDeps & {
  methods: SignInMethods;
  /** Writes the withdrawn families' feed entries to the feed objects (src/revocation/publish.ts). */
  publish: FeedPublish;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The exact PostgreSQL timestamp text a cursor may carry: shape first, then a real calendar date. */
const CURSOR_TIMESTAMP =
  /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?(?:Z|[+-](?:0\d|1[0-5])(?::[0-5]\d)?)$/;

function isCursorTimestamp(value: string): boolean {
  const match = CURSOR_TIMESTAMP.exec(value);
  if (match === null) return false;
  const [, year, month, day, hour, minute, second] = match.map(Number);
  if (hour > 23 || minute > 59 || second > 59) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
  );
}

/** The `cursor` query value: base64url of `<grantedAt text>|<consentId>`, both revalidated here. The timestamp text is carried verbatim, so its microsecond precision survives. */
const CursorSchema = z.string().transform((value, context) => {
  let decoded: string;
  try {
    decoded = atob(value.replace(/-/g, '+').replace(/_/g, '/'));
  } catch {
    context.addIssue({ code: 'custom', message: 'cursor is not base64url' });
    return z.NEVER;
  }
  const [grantedAt, consentId, ...rest] = decoded.split('|');
  if (
    rest.length !== 0 ||
    consentId === undefined ||
    !UUID.test(consentId) ||
    grantedAt === undefined ||
    !isCursorTimestamp(grantedAt)
  ) {
    context.addIssue({ code: 'custom', message: 'cursor is malformed' });
    return z.NEVER;
  }
  return { grantedAt, consentId } satisfies ConsentCursor;
});

function encodeCursor(cursor: ConsentCursor): string {
  return btoa(`${cursor.grantedAt}|${cursor.consentId}`)
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

/** GET /signin/apps lists the account's apps; POST withdraws one, from this page only. */
export async function handleAppsPage(request: Request, deps: AppsPageDeps): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'POST') {
    const response = messagePage('Apps with access', 'Use the apps page.', 405, UTS_APPS_PAGE_PATH);
    response.headers.set('Allow', 'GET, POST');
    return response;
  }
  const accountParam = paramsOf(new URL(request.url).searchParams).one('account');
  if (
    accountParam.status === 'repeated' ||
    (accountParam.status === 'present' && !isValidAccountParam(accountParam.value))
  ) {
    return messagePage('Apps with access', 'Open this page again.', 400, UTS_APPS_PAGE_PATH);
  }
  const expectedQueryAccount = accountParam.status === 'present' ? accountParam.value : null;
  const cursorParam = paramsOf(new URL(request.url).searchParams).one('cursor');
  const parsedCursor =
    cursorParam.status === 'present' ? CursorSchema.safeParse(cursorParam.value) : null;
  if (cursorParam.status === 'repeated' || (parsedCursor !== null && !parsedCursor.success)) {
    return messagePage('Apps with access', 'Open this page again.', 400, UTS_APPS_PAGE_PATH);
  }
  const cursor =
    request.method === 'GET' && parsedCursor?.success === true ? parsedCursor.data : null;
  const appsReturnPath = (account: string | null) =>
    account === null
      ? UTS_APPS_PAGE_PATH
      : `${UTS_APPS_PAGE_PATH}?${new URLSearchParams({ account }).toString()}`;
  const returnPath = appsReturnPath(expectedQueryAccount);
  const wrongAccountNotice = (primaryEmail: string) =>
    `You are signed in as ${primaryEmail}, which is a different account. Sign in to the account you opened settings from to manage its connected apps.`;
  const signIn = (notice?: string, nextReturnPath = returnPath) => {
    const choices = signInChoices(deps.methods, request, nextReturnPath);
    return signInPage(notice === undefined ? choices : { ...choices, notice });
  };
  const cookie = sessionCookieValue(request);
  if (cookie === null) return signIn();
  let message: string | null = null;
  let status = 200;
  let expectedAccount: string | null = null;
  let listing: AccountConsents | null;
  try {
    const sessionTokenHash = await sha256(cookie);
    if (request.method === 'POST') {
      if (!isSameOriginPost(request)) {
        return messagePage('Apps with access', 'Open this page again.', 403, returnPath);
      }
      const form = await readForm(request);
      const consentParam = form.status === 'ok' ? form.params.one('consent_id') : null;
      if (consentParam?.status !== 'present' || !UUID.test(consentParam.value)) {
        return messagePage('Apps with access', 'Open this page again.', 400, returnPath);
      }
      const expectedParam = form.status === 'ok' ? form.params.one('expected_account') : null;
      if (
        expectedParam?.status !== 'present' ||
        !isValidAccountParam(expectedParam.value) ||
        (expectedQueryAccount !== null && expectedParam.value !== expectedQueryAccount)
      ) {
        return messagePage('Apps with access', 'Open this page again.', 400, returnPath);
      }
      const expectedAccountId = expectedParam.value;
      expectedAccount = expectedAccountId;
      const consentId = consentParam.value;
      const withdrawn = await deps.thirdParty(store =>
        store.withdrawConsent({
          environment: deps.config.environment,
          sessionTokenHash,
          consentId,
          expectedAccountId,
        })
      );
      if (withdrawn.outcome === 'no_session')
        return signIn(undefined, appsReturnPath(expectedAccountId));
      if (withdrawn.outcome === 'wrong_account') {
        return signIn(
          wrongAccountNotice(withdrawn.primaryEmail),
          appsReturnPath(expectedAccountId)
        );
      }
      if (withdrawn.outcome === 'not_found') {
        message = 'That access was already withdrawn.';
        listing = await deps.thirdParty(store => store.listConsents(sessionTokenHash, cursor));
      } else {
        const [published, listed] = await Promise.allSettled([
          deps.publish(withdrawn.feedEntries),
          deps.thirdParty(store => store.listConsents(sessionTokenHash, cursor)),
        ]);
        if (published.status === 'rejected') throw published.reason;
        if (listed.status === 'rejected') throw listed.reason;
        listing = listed.value;
        if (published.value === 'published') {
          message =
            withdrawn.remainingForClient > 0
              ? 'That access was withdrawn. The app still has other access you allowed.'
              : 'Access withdrawn. The app can no longer act for you.';
        } else {
          message =
            withdrawn.remainingForClient > 0
              ? 'That access was withdrawn. It can take a few minutes to stop everywhere. The app still has other access you allowed.'
              : 'Access withdrawn. It can take a few minutes to stop everywhere.';
          status = 202;
        }
      }
    } else {
      listing = await deps.thirdParty(store => store.listConsents(sessionTokenHash, cursor));
    }
    const boundAccount = expectedQueryAccount ?? expectedAccount;
    if (listing === null) {
      return signIn(message ?? undefined, appsReturnPath(boundAccount));
    }
    if (boundAccount !== null && listing.accountId !== boundAccount) {
      const mismatch = wrongAccountNotice(listing.primaryEmail);
      return signIn(
        message === null ? mismatch : `${message} ${mismatch}`,
        appsReturnPath(boundAccount)
      );
    }
    // A continuation page with nothing on it (its last consent was withdrawn, or the cursor is
    // stale) goes back to the first page instead of claiming no app has access at all.
    if (cursor !== null && listing.consents.length === 0) {
      return new Response(null, {
        status: 303,
        headers: { Location: appsReturnPath(listing.accountId) },
      });
    }
    const apps: AppListing[] = listing.consents.map(consent => ({
      consentId: consent.consentId,
      clientName: consent.clientName,
      clientId: consent.clientId,
      lines: consent.scopes.map(scope => deps.scopes(scope)?.consentText ?? scope),
      orgId: consent.orgId,
      grantedAt: consent.grantedAt,
    }));
    return appsPage(
      apps,
      message,
      status,
      { accountId: listing.accountId, primaryEmail: listing.primaryEmail },
      appsReturnPath(listing.accountId),
      listing.nextCursor === null
        ? null
        : `${appsReturnPath(listing.accountId)}&cursor=${encodeCursor(listing.nextCursor)}`
    );
  } catch (error) {
    return unavailablePage(classifyFailure(error, 'apps_page') === 'retryable', returnPath);
  }
}
