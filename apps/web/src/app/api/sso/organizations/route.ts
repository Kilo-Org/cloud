import { NextResponse } from 'next/server';
import { captureException } from '@sentry/nextjs';
import { sentryLogger } from '@kilocode/web-shared/lib/utils.server';
import { verifyTurnstileJWT, type TurnstileJwtPayload } from '@/lib/auth/verify-turnstile-jwt';
import { isSameOriginSubmission } from '@/lib/auth/same-origin';
import {
  clearTurnstileCookie,
  rotateTurnstileJwtCookie,
  useSecureTurnstileCookies,
} from '@/lib/auth/turnstile-cookie';
import type { TurnstileAction } from '@/lib/auth/turnstile-verification';
import { getLowerDomainFromEmail } from '@kilocode/web-shared/lib/email-address';
import { getAllUserProviders } from '@/lib/user';
import { resolveSsoAuthorityForDomain } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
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

const warnInSentry = sentryLogger('sso-organizations', 'warning');

function discoveryResponse(response: SignInDiscoveryResponse, init?: ResponseInit): NextResponse {
  return NextResponse.json(SignInDiscoveryResponseSchema.parse(response), init);
}

function nextActionForProviders(providers: readonly string[]): TurnstileAction | undefined {
  const hasEmail = providers.includes('email');
  const hasOAuth = providers.some(provider => provider !== 'email');
  if (hasEmail && hasOAuth) return 'post-discovery';
  if (hasEmail) return 'magic-link';
  if (hasOAuth) return 'oauth';
  return undefined;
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
  if (!isSameOriginSubmission(request)) {
    return NextResponse.json({ error: 'INVALID_ORIGIN' }, { status: 403 });
  }

  let userProviders: string[] | null = null;
  let consumedToken: TurnstileJwtPayload | null = null;
  const secureCookies = useSecureTurnstileCookies();
  const finish = async (
    response: NextResponse,
    nextAction?: TurnstileAction
  ): Promise<NextResponse> => {
    if (consumedToken !== null) {
      if (response.status === 200 && nextAction !== undefined) {
        await rotateTurnstileJwtCookie(response, consumedToken, nextAction, secureCookies);
      } else {
        clearTurnstileCookie(response, secureCookies);
      }
    }
    return response;
  };

  try {
    const body = await request.json().catch(() => undefined);
    const parsedRequest = SignInDiscoveryRequestSchema.safeParse(body);
    if (!parsedRequest.success) {
      return NextResponse.json({ error: 'Invalid email address.' }, { status: 400 });
    }
    const { email } = parsedRequest.data;

    const turnstileResult = await verifyTurnstileJWT('sso-organizations', 'sso-discovery');
    if (!turnstileResult.success) {
      return turnstileResult.response;
    }
    consumedToken = turnstileResult.token;

    const providerLookup = await getAllUserProviders(email);
    if (providerLookup.kind === 'ambiguous') {
      warnInSentry('Ambiguous sign-in provider lookup');
      return finish(
        NextResponse.json(
          { error: 'Unable to find sign-in methods. Please try again.' },
          { status: 503 }
        )
      );
    }
    if (providerLookup.kind === 'found') {
      const userProviderInfo = providerLookup.user;
      userProviders = userProviderInfo.providers;

      // User already has WorkOS linked → enforce SSO via their linked domain
      let checkedHostedDomain: string | null = null;
      if (userProviderInfo.workosHostedDomain) {
        checkedHostedDomain = userProviderInfo.workosHostedDomain.trim().toLowerCase();
        const ssoResponse = await tryGetSSOResponse(userProviderInfo.workosHostedDomain);
        if (ssoResponse) return finish(ssoResponse.response, ssoResponse.nextAction);

        warnInSentry('User has workos provider but no active SSO authority', {
          extra: { workosHostedDomain: userProviderInfo.workosHostedDomain },
        });
      }

      // Check if PRIMARY email domain has SSO configured → force WorkOS
      // This prevents SSO bypass via linked personal accounts (gmail, etc.)
      const primaryEmailDomain = getLowerDomainFromEmail(userProviderInfo.primaryEmail);
      if (primaryEmailDomain && primaryEmailDomain !== checkedHostedDomain) {
        const ssoResponse = await tryGetSSOResponse(primaryEmailDomain);
        if (ssoResponse) {
          return finish(ssoResponse.response, ssoResponse.nextAction);
        }
      }

      // Return the matched account even when its methods are unsupported. The
      // client presents a recoverable error rather than broadening to signup.
      const providers = userProviderInfo.providers.filter(
        provider => provider !== 'claude' || Boolean(CLAUDE_SIGN_IN_CLIENT_ID)
      );
      return finish(
        discoveryResponse({ kind: 'existing', providers }),
        nextActionForProviders(providers)
      );
    }

    // ─── New User Flow ────────────────────────────────────────────────────
    // Check if their email domain has SSO configured
    const domain = getLowerDomainFromEmail(email);
    if (domain) {
      const ssoResponse = await tryGetSSOResponse(domain);
      if (ssoResponse) {
        return finish(ssoResponse.response, ssoResponse.nextAction);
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
    return finish(
      discoveryResponse({
        kind: 'new',
        providers,
        ...(isEmailSignupDisabled() ? { emailSignupDisabled: true } : {}),
      }),
      nextActionForProviders(providers)
    );
  } catch (err: unknown) {
    warnInSentry('sso error');
    captureException(err, {
      tags: { source: 'sso/organizations' },
      extra: { providerCount: userProviders?.length ?? 0 },
    });
    return finish(
      NextResponse.json(
        { error: 'Unable to find sign-in methods. Please try again.' },
        { status: 503 }
      )
    );
  }
}

/**
 * If the domain has SSO configured, returns a WorkOS response.
 * Returns null if no SSO is configured or if WorkOS organization lookup fails.
 */
async function tryGetSSOResponse(
  domain: string
): Promise<{ response: NextResponse; nextAction?: TurnstileAction } | null> {
  const authority = await resolveSsoAuthorityForDomain(domain);
  if (authority.status === 'not_required') {
    return null;
  }
  if (authority.status === 'misconfigured') {
    warnInSentry('Local SSO authority is misconfigured', {
      extra: { domain, reason: authority.reason },
    });
    return {
      response: NextResponse.json(
        { error: 'Unable to find sign-in methods. Please try again.' },
        { status: 503 }
      ),
    };
  }

  if (authority.workosOrganizationId && authority.workosOrganizationId.trim() !== '') {
    return {
      response: discoveryResponse({
        kind: 'sso',
        organizationId: authority.workosOrganizationId,
      }),
      nextAction: 'oauth',
    };
  }

  const organization = await resolveSsoDiscoveryWorkosOrganization(domain);
  if (organization) {
    return {
      response: discoveryResponse({ kind: 'sso', organizationId: organization.id }),
      nextAction: 'oauth',
    };
  }

  // DB says SSO exists but WorkOS doesn't have it - this is a config error
  warnInSentry('Local organization has SSO but WorkOS organization not found', {
    extra: { domain, localOrgId: authority.sourceOrganizationId },
  });
  return {
    response: NextResponse.json(
      { error: 'Unable to find sign-in methods. Please try again.' },
      { status: 503 }
    ),
  };
}
