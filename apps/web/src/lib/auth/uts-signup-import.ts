import {
  googleEmailIsAuthoritative,
  providerSubjectKeys,
  type UtsEnvironment,
  type UtsOAuthProvider,
} from '@kilocode/uts-contracts';
import {
  utsAuthMethodProofSchema,
  type UtsAuthMethodProof,
} from '@kilocode/web-shared/lib/uts-bff/auth-method-proof';
import {
  CLAUDE_OIDC_ISSUER,
  CLAUDE_SIGN_IN_CLIENT_ID,
} from '@kilocode/web-shared/lib/auth/claude/config';
import { hosted_domain_specials } from '@kilocode/web-shared/lib/auth/constants';
import {
  APPLE_CLIENT_ID,
  APPLE_TEAM_ID,
  ANACONDA_CLIENT_ID,
  DISCORD_OAUTH_CLIENT_ID,
  GITHUB_CLIENT_ID,
  GITLAB_CLIENT_ID,
  GOOGLE_CLIENT_ID,
  LINKEDIN_CLIENT_ID,
  OPENAI_CLIENT_ID,
} from '@kilocode/web-shared/lib/config.server';
import { getLowerDomainFromEmail } from '@kilocode/web-shared/lib/email-address';
import {
  createUtsImportContinuityReader,
  continuityContextFromEnv,
} from '@kilocode/web-shared/lib/uts-bff/account-import-provider-registration';
import {
  isContinuityProvider,
  resolveContinuityIdentity,
  type ContinuityContext,
  type ContinuityProof,
  type ContinuityProvider,
} from '@kilocode/web-shared/lib/uts-bff/account-import-provider-continuity';
import { OPENAI_ISSUER } from '@kilocode/web-shared/lib/auth/openai/config';

/** The identity a settled snapshot must carry for this signup. */
export type SignupIdentity = { provider: UtsOAuthProvider | 'email'; subject: string };

export type SignupImportPlan =
  | {
      importable: true;
      /** The proof stored on the new method row; absent for the email branch. */
      proof: UtsAuthMethodProof | null;
      hostedDomain: string;
      providerAccountId: string;
      identity: SignupIdentity;
    }
  | { importable: false; reason: string; retry?: true };

const PROVIDER_ISSUER: Readonly<Record<UtsOAuthProvider, string>> = {
  google: 'https://accounts.google.com',
  github: 'https://github.com',
  discord: 'https://discord.com',
  gitlab: 'https://gitlab.com',
  apple: 'https://appleid.apple.com',
  openai: OPENAI_ISSUER,
  anthropic: CLAUDE_OIDC_ISSUER,
  anaconda: 'https://auth.anaconda.com/api/auth',
  linkedin: 'https://www.linkedin.com/oauth',
};

const PROVIDER_CLIENT_ID: Readonly<Record<UtsOAuthProvider, string | undefined>> = {
  google: GOOGLE_CLIENT_ID,
  github: GITHUB_CLIENT_ID,
  discord: DISCORD_OAUTH_CLIENT_ID,
  gitlab: GITLAB_CLIENT_ID,
  apple: APPLE_CLIENT_ID,
  openai: OPENAI_CLIENT_ID,
  anthropic: CLAUDE_SIGN_IN_CLIENT_ID,
  anaconda: ANACONDA_CLIENT_ID,
  linkedin: LINKEDIN_CLIENT_ID,
};

const PROVIDER_HOSTED_DOMAIN: Readonly<Record<UtsOAuthProvider, string>> = {
  google: hosted_domain_specials.non_workspace_google_account,
  github: hosted_domain_specials.github,
  discord: hosted_domain_specials.discord,
  gitlab: hosted_domain_specials.gitlab,
  apple: hosted_domain_specials.apple,
  openai: hosted_domain_specials.openai,
  anthropic: hosted_domain_specials.claude,
  anaconda: hosted_domain_specials.anaconda,
  linkedin: hosted_domain_specials.linkedin,
};

/** The bare subject the snapshot carries for an issuer-qualified provider. */
export function signupIdentitySubject(
  provider: UtsOAuthProvider | 'email',
  subject: string,
  deliveredEmail: string
): string {
  if (provider === 'email') return deliveredEmail;
  const [bare] = providerSubjectKeys(provider, subject, CLAUDE_OIDC_ISSUER);
  return bare;
}

export function signupIdentity(
  provider: UtsOAuthProvider | 'email',
  subject: string,
  deliveredEmail: string
): SignupIdentity {
  return { provider, subject: signupIdentitySubject(provider, subject, deliveredEmail) };
}

function hostedDomainOf(provider: UtsOAuthProvider, hostedDomain: string | undefined): string {
  if (provider === 'google')
    return hostedDomain ?? hosted_domain_specials.non_workspace_google_account;
  return PROVIDER_HOSTED_DOMAIN[provider];
}

/**
 * Decides whether the account this signup would create can be mirrored to UTS as an active
 * account whose primary address some identity proved. Runs before Bouncer, Stripe or any row
 * write, against the same continuity rules the mirror applies, so an unimportable provider is
 * refused without creating an account the copy would reject.
 */
export async function planSignupImport(input: {
  provider: UtsOAuthProvider | 'email';
  subject: string;
  email: string;
  emailVerified: boolean;
  hostedDomain?: string;
  environment: UtsEnvironment;
}): Promise<SignupImportPlan> {
  const { provider, email } = input;
  if (provider === 'email') {
    return {
      importable: true,
      proof: null,
      hostedDomain: getLowerDomainFromEmail(email) ?? hosted_domain_specials.email,
      providerAccountId: email,
      identity: signupIdentity('email', email, email),
    };
  }
  const webProvider: Exclude<ContinuityProvider | UtsOAuthProvider, 'workos'> =
    provider === 'anthropic' ? 'claude' : provider;
  const [bare, qualified] = providerSubjectKeys(provider, input.subject, CLAUDE_OIDC_ISSUER);
  const providerAccountId = qualified ?? bare;
  const identity = signupIdentity(provider, input.subject, email);
  const continuity = continuityContextFromEnv(process.env, {
    openai: OPENAI_ISSUER,
    claude: CLAUDE_OIDC_ISSUER,
  });
  const registration = isContinuityProvider(webProvider)
    ? continuity.registrations[webProvider]
    : undefined;
  const appleTeamId =
    webProvider === 'apple' ? (registration?.teamId ?? APPLE_TEAM_ID ?? undefined) : undefined;
  const proof = utsAuthMethodProofSchema.safeParse({
    provider: webProvider,
    providerAccountId,
    subject: bare,
    issuer: registration?.issuer ?? PROVIDER_ISSUER[provider],
    clientId: registration?.clientId || PROVIDER_CLIENT_ID[provider] || `uts-signup-${webProvider}`,
    verifiedEmail: input.emailVerified ? email : null,
    ...(webProvider === 'google' ? { googleHostedDomain: input.hostedDomain ?? null } : {}),
    ...(appleTeamId === undefined ? {} : { appleTeamId }),
    observedAt: new Date().toISOString(),
    sourceEnvironment: input.environment,
  });
  if (!proof.success) return { importable: false, reason: 'proof_unavailable' };
  const hostedDomain = hostedDomainOf(provider, input.hostedDomain);

  if (isContinuityProvider(webProvider)) {
    const continuityProof: ContinuityProof = {
      provider: webProvider,
      providerAccountId: proof.data.providerAccountId,
      subject: proof.data.subject,
      issuer: proof.data.issuer,
      clientId: proof.data.clientId,
      appleTeamId: proof.data.appleTeamId ?? null,
      verifiedEmail: proof.data.verifiedEmail,
      workosConnectionId: null,
      workosOrganizationId: null,
      sourceEnvironment: proof.data.sourceEnvironment,
      observedAt: proof.data.observedAt,
    };
    const row = {
      provider: webProvider,
      providerAccountId,
      email,
      createdAt: new Date().toISOString(),
      observed: true,
    };
    let context: ContinuityContext = continuity;
    let decision = resolveContinuityIdentity(row, continuityProof, context);
    if (decision.status === 'needs_registration') {
      let read;
      try {
        read = await createUtsImportContinuityReader()();
      } catch {
        return { importable: false, reason: 'uts_registration_unavailable', retry: true };
      }
      if (read.status === 'budget_exhausted')
        return { importable: false, reason: 'uts_registration_budget', retry: true };
      if (read.status === 'unavailable')
        return { importable: false, reason: 'uts_registration_unavailable', retry: true };
      if (read.status === 'invalid')
        return { importable: false, reason: 'uts_registration_evidence_invalid' };
      context = { ...continuity, uts: read.registrations };
      decision = resolveContinuityIdentity(row, continuityProof, context);
    }
    if (decision.status === 'refused') return { importable: false, reason: decision.reason };
    if (decision.status !== 'importable')
      return { importable: false, reason: 'continuity_unqualified' };
    if (decision.identity.verified_email !== email)
      return { importable: false, reason: 'unverified_primary_email' };
    return {
      importable: true,
      proof: proof.data,
      hostedDomain,
      providerAccountId,
      identity,
    };
  }

  // The non-continuity branch carries a mailbox only from the proof it stores.
  if (proof.data.verifiedEmail !== email)
    return { importable: false, reason: 'unverified_primary_email' };
  if (
    provider === 'google' &&
    !googleEmailIsAuthoritative(
      email,
      input.hostedDomain !== undefined &&
        input.hostedDomain !== hosted_domain_specials.non_workspace_google_account
    )
  )
    return { importable: false, reason: 'unverified_primary_email' };
  return {
    importable: true,
    proof: proof.data,
    hostedDomain,
    providerAccountId,
    identity,
  };
}
