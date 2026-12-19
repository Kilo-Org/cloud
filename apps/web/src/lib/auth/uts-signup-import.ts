import type * as z from 'zod';
import {
  googleEmailIsAuthoritative,
  ImportedIdentitySchema,
  providerSubjectKeys,
  type AccountImportContinuityRead,
  type UtsEnvironment,
  type UtsOAuthProvider,
} from '@kilocode/uts-contracts';
import {
  utsAuthMethodProofSchema,
  type UtsAuthMethodProof,
} from '@kilocode/web-shared/lib/uts-bff/auth-method-proof';
import { CLAUDE_OIDC_ISSUER } from '@kilocode/web-shared/lib/auth/claude/config';
import {
  hosted_domain_specials,
  webProviderIdForUtsProvider,
} from '@kilocode/web-shared/lib/auth/constants';
import { APPLE_TEAM_ID } from '@kilocode/web-shared/lib/config.server';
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

type ImportedIdentity = z.output<typeof ImportedIdentitySchema>;

/** Provider registration evidence readback, for reuse by the first post-provisioning snapshot. */
export type SignupImportPlanContinuityRegistrations = Extract<
  AccountImportContinuityRead,
  { status: 'read' }
>['registrations'];

export type SignupImportPlan =
  | {
      importable: true;
      /** The proof stored on the new method row; absent for the email branch and Anaconda. */
      proof: UtsAuthMethodProof | null;
      hostedDomain: string;
      providerAccountId: string;
      identity: SignupIdentity;
      /**
       * Registration evidence this planning already read back, when the continuity decision
       * needed it. The caller passes it into the first post-provisioning snapshot read so a
       * qualifying account is built once, qualified, instead of read unqualified, then re-read.
       */
      continuityRegistrations?: SignupImportPlanContinuityRegistrations;
    }
  | { importable: false; reason: string; retry?: true };

const PROVIDER_ISSUER: Readonly<Record<UtsOAuthProvider, string>> = {
  google: 'https://accounts.google.com',
  github: 'https://github.com/login/oauth',
  discord: 'https://discord.com',
  gitlab: 'https://gitlab.com',
  apple: 'https://appleid.apple.com',
  openai: OPENAI_ISSUER,
  anthropic: CLAUDE_OIDC_ISSUER,
  anaconda: 'https://auth.anaconda.com/api/auth',
  linkedin: 'https://www.linkedin.com/oauth',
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

export function hostedDomainOf(
  provider: UtsOAuthProvider,
  hostedDomain: string | undefined
): string {
  if (provider === 'google')
    return hostedDomain ?? hosted_domain_specials.non_workspace_google_account;
  return PROVIDER_HOSTED_DOMAIN[provider];
}

/** The identity the mirror would emit for an ordinary (non-continuity) method row. */
function mirrorIdentity(
  provider: UtsOAuthProvider,
  providerSubject: string,
  storedSubject: string,
  email: string | null
): ImportedIdentity {
  return {
    provider,
    provider_subject: providerSubject,
    ...(providerSubject === storedSubject ? {} : { legacy_provider_subject: storedSubject }),
    verified_email: email,
    workos_connection_id: null,
    linked_at: new Date().toISOString(),
  };
}

export type LinkImportPlan =
  | {
      importable: true;
      proof: UtsAuthMethodProof | null;
      hostedDomain: string;
      providerAccountId: string;
      bareSubject: string;
      verifiedEmail: string | null;
      continuityRegistrations?: SignupImportPlanContinuityRegistrations;
    }
  | { importable: false; reason: string; retry?: true };

/**
 * Decides whether an OAuth method UTS authenticated for explicit account linking can be written to
 * `user_auth_provider` and mirrored back to UTS without violating mailbox-proof invariants or
 * turning the account's mirror snapshot into `unsupported_snapshot`.
 *
 * Mirrors `planSignupImport`'s proof, continuity, and identity-contract checks before any DB write:
 * - Refuses unverified/missing email on `anaconda` (proofless Anaconda rows are treated as
 *   mailbox-verified by `verifiedProviderEmail`).
 * - Refuses any non-Anaconda method whose `uts_import_proof` cannot be parsed (never silently
 *   falls back to `proof: null`).
 * - Enforces continuity qualification and Anaconda/GitLab UTS clientId attestation.
 */
export async function planLinkImport(
  input: {
    provider: UtsOAuthProvider;
    subject: string;
    email: string | null;
    emailVerified: boolean;
    clientId: string;
    hostedDomain?: string;
    observedAt: string;
    environment: UtsEnvironment;
  },
  options?: { readContinuity?: ReturnType<typeof createUtsImportContinuityReader> }
): Promise<LinkImportPlan> {
  const { provider } = input;
  const webProvider: Exclude<ContinuityProvider | UtsOAuthProvider, 'workos'> =
    webProviderIdForUtsProvider(provider);

  const rawVerifiedEmail = input.emailVerified && input.email !== null ? input.email : null;
  const verifiedEmail =
    provider === 'google' &&
    rawVerifiedEmail !== null &&
    !googleEmailIsAuthoritative(
      rawVerifiedEmail,
      input.hostedDomain !== undefined &&
        input.hostedDomain !== hosted_domain_specials.non_workspace_google_account
    )
      ? null
      : rawVerifiedEmail;
  if (webProvider === 'anaconda' && verifiedEmail === null) {
    return { importable: false, reason: 'email_unverified' };
  }

  const [bare, qualified] = providerSubjectKeys(provider, input.subject, CLAUDE_OIDC_ISSUER);
  const providerAccountId = qualified ?? bare;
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
    clientId: input.clientId,
    verifiedEmail,
    ...(webProvider === 'google' ? { googleHostedDomain: input.hostedDomain ?? null } : {}),
    ...(appleTeamId === undefined ? {} : { appleTeamId }),
    observedAt: input.observedAt,
    sourceEnvironment: input.environment,
  });
  if (!proof.success) return { importable: false, reason: 'proof_unavailable' };
  const hostedDomain = hostedDomainOf(provider, input.hostedDomain);

  if (
    isContinuityProvider(webProvider) &&
    (webProvider !== 'gitlab' || continuity.approvedProviders.has('gitlab'))
  ) {
    const storedProof = webProvider === 'anaconda' ? null : proof.data;
    const continuityProof: ContinuityProof | null =
      storedProof === null
        ? null
        : {
            provider: webProvider,
            providerAccountId: storedProof.providerAccountId,
            subject: storedProof.subject,
            issuer: storedProof.issuer,
            clientId:
              webProvider === 'gitlab'
                ? (registration?.clientId ?? storedProof.clientId)
                : storedProof.clientId,
            appleTeamId: storedProof.appleTeamId ?? null,
            verifiedEmail: storedProof.verifiedEmail,
            workosConnectionId: null,
            workosOrganizationId: null,
            sourceEnvironment:
              storedProof.sourceEnvironment === 'staging'
                ? undefined
                : storedProof.sourceEnvironment,
            observedAt: storedProof.observedAt,
          };
    const row = {
      provider: webProvider,
      providerAccountId,
      email: verifiedEmail ?? '',
      createdAt: new Date().toISOString(),
      observed: continuityProof !== null,
    };
    let context: ContinuityContext = continuity;
    let registrations: SignupImportPlanContinuityRegistrations | undefined;
    let decision = resolveContinuityIdentity(row, continuityProof, context);
    if (decision.status === 'needs_registration') {
      let read;
      try {
        read = await (options?.readContinuity ?? createUtsImportContinuityReader())();
      } catch {
        return { importable: false, reason: 'uts_registration_unavailable', retry: true };
      }
      if (read.status === 'budget_exhausted')
        return { importable: false, reason: 'uts_registration_budget', retry: true };
      if (read.status === 'unavailable')
        return { importable: false, reason: 'uts_registration_unavailable', retry: true };
      if (read.status === 'invalid')
        return { importable: false, reason: 'uts_registration_evidence_invalid' };
      registrations = read.registrations;
      context = { ...continuity, uts: registrations };
      decision = resolveContinuityIdentity(row, continuityProof, context);
    }
    if (decision.status === 'refused')
      return decision.reason === 'uts_registration_unavailable'
        ? { importable: false, reason: decision.reason, retry: true }
        : { importable: false, reason: decision.reason };
    if (decision.status !== 'importable')
      return { importable: false, reason: 'continuity_unqualified' };
    if (
      (webProvider === 'anaconda' || webProvider === 'gitlab') &&
      decision.identity.continuity?.uts.clientId !== input.clientId
    )
      return { importable: false, reason: 'client_id_mismatch' };
    if (validIdentity(decision.identity) === null)
      return { importable: false, reason: 'identity_contract_invalid' };
    return {
      importable: true,
      proof: storedProof,
      hostedDomain,
      providerAccountId,
      bareSubject: bare,
      verifiedEmail,
      ...(registrations === undefined ? {} : { continuityRegistrations: registrations }),
    };
  }

  if (validIdentity(mirrorIdentity(provider, bare, providerAccountId, verifiedEmail)) === null) {
    return { importable: false, reason: 'identity_contract_invalid' };
  }
  return {
    importable: true,
    proof: proof.data,
    hostedDomain,
    providerAccountId,
    bareSubject: bare,
    verifiedEmail,
  };
}

function validIdentity(identity: ImportedIdentity): ImportedIdentity | null {
  return ImportedIdentitySchema.safeParse(identity).success ? identity : null;
}

/**
 * Decides whether the account this signup would create can be mirrored to UTS as an active
 * account whose primary address some identity proved. Runs before Bouncer, Stripe or any row
 * write, against the same continuity and identity-contract rules the mirror applies, so an
 * unimportable provider is refused without creating an account the copy would reject.
 */
export async function planSignupImport(
  input: {
    provider: UtsOAuthProvider | 'email';
    subject: string;
    email: string;
    emailVerified: boolean;
    clientId?: string;
    hostedDomain?: string;
    environment: UtsEnvironment;
  },
  options?: { readContinuity?: ReturnType<typeof createUtsImportContinuityReader> }
): Promise<SignupImportPlan> {
  const { provider, email } = input;
  if (provider === 'email') {
    const identity: ImportedIdentity = {
      provider: 'email',
      provider_subject: email,
      verified_email: email,
      workos_connection_id: null,
      linked_at: new Date().toISOString(),
    };
    return validIdentity(identity) === null
      ? { importable: false, reason: 'identity_contract_invalid' }
      : {
          importable: true,
          proof: null,
          hostedDomain: getLowerDomainFromEmail(email) ?? hosted_domain_specials.email,
          providerAccountId: email,
          identity: signupIdentity('email', email, email),
        };
  }
  const webProvider: Exclude<ContinuityProvider | UtsOAuthProvider, 'workos'> =
    webProviderIdForUtsProvider(provider);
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
  // The UTS callback's own client, never Web's registration value: a UTS observation proves what
  // UTS configured, and Anaconda's UTS and Web clients differ.
  const proof = utsAuthMethodProofSchema.safeParse({
    provider: webProvider,
    providerAccountId,
    subject: bare,
    issuer: registration?.issuer ?? PROVIDER_ISSUER[provider],
    clientId: input.clientId ?? '',
    verifiedEmail: input.emailVerified ? email : null,
    ...(webProvider === 'google' ? { googleHostedDomain: input.hostedDomain ?? null } : {}),
    ...(appleTeamId === undefined ? {} : { appleTeamId }),
    observedAt: new Date().toISOString(),
    sourceEnvironment: input.environment,
  });
  if (!proof.success) return { importable: false, reason: 'proof_unavailable' };
  const hostedDomain = hostedDomainOf(provider, input.hostedDomain);

  // GitLab keeps its ordinary path until continuity is approved for it, as the mirror does.
  if (
    isContinuityProvider(webProvider) &&
    (webProvider !== 'gitlab' || continuity.approvedProviders.has('gitlab'))
  ) {
    // Anaconda's OIDC subject is portable across clients, so its continuity is the UTS
    // registration attestation and never a UTS-observed Web registration proof.
    const storedProof = webProvider === 'anaconda' ? null : proof.data;
    const continuityProof: ContinuityProof | null =
      storedProof === null
        ? null
        : {
            provider: webProvider,
            providerAccountId: storedProof.providerAccountId,
            subject: storedProof.subject,
            issuer: storedProof.issuer,
            // The resolver checks a proof against Web's legacy registration. GitLab's approved
            // basis is exactly distinct legacy and UTS clients; the UTS side is checked below
            // against the attested pair, so evaluate with the legacy registration's client.
            clientId:
              webProvider === 'gitlab'
                ? (registration?.clientId ?? storedProof.clientId)
                : storedProof.clientId,
            appleTeamId: storedProof.appleTeamId ?? null,
            verifiedEmail: storedProof.verifiedEmail,
            workosConnectionId: null,
            workosOrganizationId: null,
            sourceEnvironment:
              storedProof.sourceEnvironment === 'staging'
                ? undefined
                : storedProof.sourceEnvironment,
            observedAt: storedProof.observedAt,
          };
    const row = {
      provider: webProvider,
      providerAccountId,
      email,
      createdAt: new Date().toISOString(),
      observed: continuityProof !== null,
    };
    let context: ContinuityContext = continuity;
    let registrations: SignupImportPlanContinuityRegistrations | undefined;
    let decision = resolveContinuityIdentity(row, continuityProof, context);
    if (decision.status === 'needs_registration') {
      let read;
      try {
        read = await (options?.readContinuity ?? createUtsImportContinuityReader())();
      } catch {
        return { importable: false, reason: 'uts_registration_unavailable', retry: true };
      }
      if (read.status === 'budget_exhausted')
        return { importable: false, reason: 'uts_registration_budget', retry: true };
      if (read.status === 'unavailable')
        return { importable: false, reason: 'uts_registration_unavailable', retry: true };
      if (read.status === 'invalid')
        return { importable: false, reason: 'uts_registration_evidence_invalid' };
      registrations = read.registrations;
      context = { ...continuity, uts: registrations };
      decision = resolveContinuityIdentity(row, continuityProof, context);
    }
    if (decision.status === 'refused')
      return decision.reason === 'uts_registration_unavailable'
        ? { importable: false, reason: decision.reason, retry: true }
        : { importable: false, reason: decision.reason };
    if (decision.status !== 'importable')
      return { importable: false, reason: 'continuity_unqualified' };
    // Anaconda and approved distinct-client GitLab carry continuity through the attested pair:
    // the callback must have used the UTS registration the pair names, not merely Web's.
    if (
      (webProvider === 'anaconda' || webProvider === 'gitlab') &&
      decision.identity.continuity?.uts.clientId !== input.clientId
    )
      return { importable: false, reason: 'client_id_mismatch' };
    if (decision.identity.verified_email !== email)
      return { importable: false, reason: 'unverified_primary_email' };
    if (validIdentity(decision.identity) === null)
      return { importable: false, reason: 'identity_contract_invalid' };
    return {
      importable: true,
      proof: storedProof,
      hostedDomain,
      providerAccountId,
      identity,
      ...(registrations === undefined ? {} : { continuityRegistrations: registrations }),
    };
  }

  // The ordinary branch carries a mailbox only from the proof it stores.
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
  if (validIdentity(mirrorIdentity(provider, bare, providerAccountId, email)) === null)
    return { importable: false, reason: 'identity_contract_invalid' };
  return {
    importable: true,
    proof: proof.data,
    hostedDomain,
    providerAccountId,
    identity,
  };
}
