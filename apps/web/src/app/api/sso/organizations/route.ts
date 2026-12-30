import { NextResponse } from 'next/server';
import { captureException } from '@sentry/nextjs';
import { sentryLogger } from '@kilocode/web-shared/lib/utils.server';
import { verifyTurnstileJWT } from '@/lib/auth/verify-turnstile-jwt';
import { getLowerDomainFromEmail } from '@kilocode/web-shared/lib/email-address';
import { getAllUserProviders } from '@/lib/user';
import {
  resolveSsoAuthoritiesForDomains,
  type SsoDomainAuthority,
} from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import {
  SignInDiscoveryRequestSchema,
  SignInDiscoveryResponseSchema,
  type SignInDiscoveryResponse,
} from '@/lib/schemas/sso-organizations';
import { isNewAccountEligibleForMagicLink } from '@/lib/auth/email-signin-eligibility';
import { isEmailSignupDisabled } from '@/lib/auth/email-signup-switch';
import { ProdNonSSOAuthProviders } from '@/lib/auth/provider-metadata';
import { CLAUDE_SIGN_IN_CLIENT_ID } from '@kilocode/web-shared/lib/auth/claude/config';
import { resolveSsoDiscoveryWorkosOrganization } from '@/lib/auth/sso-discovery-workos-fallback';
import { isSameOriginSubmission } from '@/lib/auth/same-origin';
import { BoundedJsonTooLargeError, readBoundedJson } from '@/lib/auth/bounded-json';

const MAX_DISCOVERY_BODY_BYTES = 4 * 1024;

const warnInSentry = sentryLogger('sso-organizations', 'warning');

function discoveryResponse(response: SignInDiscoveryResponse, init?: ResponseInit): NextResponse {
  return NextResponse.json(SignInDiscoveryResponseSchema.parse(response), init);
}

/**
 * Checks if an email domain has SSO configured and returns the WorkOS organization ID.
 * Also checks if the user has an existing account and returns all their auth providers
 * for provider selection UI (if they have multiple options).
 *
 * IMPORTANT: This API determines routing/UI options only. The email provided here is NOT
 * used for authentication. The actual login email comes from the OAuth provider response.
 *
 * We ask for email first to route users correctly:
 * - SSO domains (e.g., company.com) → WorkOS Google (enterprise)
 * - Personal domains (e.g., gmail.com) → Personal Google OAuth
 *
 * @method POST
 */
export async function POST(request: Request): Promise<NextResponse> {
  let userProviders: string[] | null = null;

  if (!isSameOriginSubmission(request)) {
    return NextResponse.json({ error: 'INVALID_ORIGIN' }, { status: 403 });
  }

  try {
    const turnstileResult = await verifyTurnstileJWT('sso-organizations', 'discovery');
    if (!turnstileResult.success) {
      return turnstileResult.response;
    }

    const body = await readBoundedJson(request, MAX_DISCOVERY_BODY_BYTES);
    const parsedRequest = SignInDiscoveryRequestSchema.safeParse(body);
    if (!parsedRequest.success) {
      return NextResponse.json({ error: 'Invalid email address.' }, { status: 400 });
    }
    const { email } = parsedRequest.data;

    const providerLookup = await getAllUserProviders(email);
    if (providerLookup.kind === 'ambiguous') {
      warnInSentry('Ambiguous sign-in provider lookup');
      return NextResponse.json(
        { error: 'Unable to find sign-in methods. Please try again.' },
        { status: 503 }
      );
    }
    if (providerLookup.kind === 'found') {
      const userProviderInfo = providerLookup.user;
      userProviders = userProviderInfo.providers;

      // User already has WorkOS linked → enforce SSO via their linked domain
      const hostedDomain = userProviderInfo.workosHostedDomain;
      const checkedHostedDomain = hostedDomain ? hostedDomain.trim().toLowerCase() : null;

      // Check if PRIMARY email domain has SSO configured → force WorkOS
      // This prevents SSO bypass via linked personal accounts (gmail, etc.)
      const primaryEmailDomain = getLowerDomainFromEmail(userProviderInfo.primaryEmail);
      const domainsToCheck: string[] = [];
      if (hostedDomain) domainsToCheck.push(hostedDomain);
      if (primaryEmailDomain && primaryEmailDomain !== checkedHostedDomain) {
        domainsToCheck.push(primaryEmailDomain);
      }

      if (domainsToCheck.length > 0) {
        const authorities = await resolveSsoAuthoritiesForDomains(domainsToCheck);

        if (hostedDomain) {
          const ssoResponse = await resolveSsoResponse(
            hostedDomain,
            requiredAuthority(authorities, hostedDomain)
          );
          if (ssoResponse) return ssoResponse;

          warnInSentry('User has workos provider but no active SSO authority', {
            extra: { workosHostedDomain: hostedDomain },
          });
        }

        if (primaryEmailDomain && primaryEmailDomain !== checkedHostedDomain) {
          const ssoResponse = await resolveSsoResponse(
            primaryEmailDomain,
            requiredAuthority(authorities, primaryEmailDomain)
          );
          if (ssoResponse) {
            return ssoResponse;
          }
        }
      }

      // Return the matched account even when its methods are unsupported. The
      // client presents a recoverable error rather than broadening to signup.
      const providers = userProviderInfo.providers.filter(
        provider => provider !== 'claude' || Boolean(CLAUDE_SIGN_IN_CLIENT_ID)
      );
      return discoveryResponse({ kind: 'existing', providers });
    }

    // ─── New User Flow ────────────────────────────────────────────────────
    // Check if their email domain has SSO configured
    const domain = getLowerDomainFromEmail(email);
    if (domain) {
      const authorities = await resolveSsoAuthoritiesForDomains([domain]);
      const ssoResponse = await resolveSsoResponse(domain, requiredAuthority(authorities, domain));
      if (ssoResponse) {
        return ssoResponse;
      }
    }

    // No organization or provider found → new user signup flow. Resolve the
    // email option on the server so account-creation rules remain authoritative
    // without spending the magic-link rate-limit allowance during discovery.
    const offeredProviders = ProdNonSSOAuthProviders.filter(
      provider => provider !== 'claude' || Boolean(CLAUDE_SIGN_IN_CLIENT_ID)
    );
    const providers = (await isNewAccountEligibleForMagicLink(email))
      ? offeredProviders
      : offeredProviders.filter(provider => provider !== 'email');
    return discoveryResponse({
      kind: 'new',
      providers,
      ...(isEmailSignupDisabled() ? { emailSignupDisabled: true } : {}),
    });
  } catch (err: unknown) {
    if (err instanceof BoundedJsonTooLargeError) {
      return NextResponse.json({ error: 'PAYLOAD_TOO_LARGE' }, { status: 413 });
    }
    warnInSentry('sso error');
    captureException(err, {
      tags: { source: 'sso/organizations' },
      extra: { providerCount: userProviders?.length ?? 0 },
    });
    return NextResponse.json(
      { error: 'Unable to find sign-in methods. Please try again.' },
      { status: 503 }
    );
  }
}

function requiredAuthority(
  authorities: Map<string, SsoDomainAuthority>,
  domain: string
): SsoDomainAuthority {
  const authority = authorities.get(domain);
  if (!authority) {
    throw new Error(`Missing SSO authority for domain: ${domain}`);
  }
  return authority;
}

/**
 * If the domain has SSO configured, returns a WorkOS response.
 * Returns null if no SSO is configured or if WorkOS organization lookup fails.
 */
async function resolveSsoResponse(
  domain: string,
  authority: SsoDomainAuthority
): Promise<NextResponse | null> {
  if (authority.status === 'not_required') {
    return null;
  }
  if (authority.status === 'misconfigured') {
    warnInSentry('Local SSO authority is misconfigured', {
      extra: { domain, reason: authority.reason },
    });
    return NextResponse.json(
      { error: 'Unable to find sign-in methods. Please try again.' },
      { status: 503 }
    );
  }

  if (authority.workosOrganizationId && authority.workosOrganizationId.trim() !== '') {
    return discoveryResponse({ kind: 'sso', organizationId: authority.workosOrganizationId });
  }

  const organization = await resolveSsoDiscoveryWorkosOrganization(domain);
  if (organization) {
    return discoveryResponse({ kind: 'sso', organizationId: organization.id });
  }

  // DB says SSO exists but WorkOS doesn't have it - this is a config error
  warnInSentry('Local organization has SSO but WorkOS organization not found', {
    extra: { domain, localOrgId: authority.sourceOrganizationId },
  });
  return NextResponse.json(
    { error: 'Unable to find sign-in methods. Please try again.' },
    { status: 503 }
  );
}
