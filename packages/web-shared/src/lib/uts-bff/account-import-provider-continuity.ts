import {
  type AccountImportContinuity,
  type AccountImportRequest,
  type ImportContinuityAttestation,
  type UtsEnvironment,
  isGitLabRestSubject,
  sameImportRegistration,
} from '@kilocode/uts-contracts';
import { utsProviderIdForWebProvider } from '@kilocode/web-shared/lib/auth/constants';
import { getDeliveredEmailAddress } from '@kilocode/web-shared/lib/email-address';
import { verifiedProviderEmail } from '@kilocode/web-shared/lib/user/verified-provider-email';

/**
 * Provider continuity for the one-time Web-to-UTS account import.
 *
 * A legacy `user_auth_provider` row names a provider subject the Web client
 * registered. That subject is only portable to UTS when the provider's own
 * rules say the two client registrations observe the same identity. This
 * module decides that for each provider; it never touches the database,
 * network or environment.
 *
 * A row is portable in one of two ways. With a stored proof, an authenticated
 * callback re-observed the subject for this exact method, and the proof must
 * match the row and Web's registration. Without one, the registration is the
 * proof: UTS attests that it observes the same subject namespace as Web's
 * current registration, and the row was linked under that registration.
 *
 * `UTS_ACCOUNT_IMPORT_PROVIDERS` opts in each provider. The UTS deployment must also attest the
 * exact pair against the registration its sign-in handler currently uses.
 */

export const UTS_ACCOUNT_IMPORT_PROVIDERS_ENV = 'UTS_ACCOUNT_IMPORT_PROVIDERS';

/** The legacy provider names this module maps; UTS names `claude` as `anthropic`. */
export const CONTINUITY_PROVIDERS = [
  'apple',
  'openai',
  'anaconda',
  'gitlab',
  'claude',
  'linkedin',
  'workos',
] as const;

export type ContinuityProvider = (typeof CONTINUITY_PROVIDERS)[number];

export const PROVIDER_CONTINUITY_REFUSALS = [
  'provider_not_approved',
  'registration_unavailable',
  'proof_missing',
  'proof_mismatch',
  'proof_mailbox_mismatch',
  'registration_mismatch',
  'uts_registration_unavailable',
  'uts_registration_evidence_invalid',
  'mailbox_proof_refresh_required',
  'uts_registration_mismatch',
  'proof_environment_mismatch',
  'subject_portability_unproven',
  'gitlab_subject_parity_unproven',
  'subject_mismatch',
  'proof_required_before_registration',
  'workos_authority_unavailable',
  'workos_authority_mismatch',
] as const;

export type ProviderContinuityRefusal = (typeof PROVIDER_CONTINUITY_REFUSALS)[number];

type ImportedIdentity = AccountImportRequest['verified_identities'][number];

/**
 * The first link time Web's current registration can have produced, for a provider whose Web
 * registration may have changed after its first linked row. An older row can name a subject of
 * an earlier registration, so it still needs a proof. A provider absent here linked every row
 * under its current registration.
 */
const REGISTRATION_LINKED_SINCE: Partial<Record<ContinuityProvider, number>> = {
  // Vercel updated the production OPENAI_CLIENT_ID at 2026-09-18T14:54:21Z, after the first rows
  // were linked; the first production deployment built after it was ready at 15:00:42Z.
  openai: Date.parse('2026-09-18T15:00:42Z'),
  // Production LINKEDIN_CLIENT_ID was created again at 2026-02-03T14:45:44Z, and production moved
  // from the previous repository to this one at 2026-02-04T07:56:48Z, when the first production
  // deployment from this repository was ready. No record ties earlier rows to this app, so the
  // cutoff is the later of the two.
  linkedin: Date.parse('2026-02-04T07:56:48Z'),
};

/**
 * The legacy row fields continuity needs. `created_at` is the row's link time. `observed` is
 * whether the row holds any stored callback observation, including one that asserted nothing.
 */
export type ContinuityMethodRow = {
  provider: string;
  providerAccountId: string;
  email: string;
  createdAt: string;
  observed: boolean;
};

/**
 * What an accepted provider callback observed for this exact method. The
 * parser that persists it is the proof module; here it is plain data.
 */
export type ContinuityProof = {
  provider: ContinuityProvider;
  providerAccountId: string;
  subject: string;
  issuer: string;
  clientId: string;
  appleTeamId: string | null;
  verifiedEmail: string | null;
  workosConnectionId: string | null;
  workosOrganizationId: string | null;
  sourceEnvironment: UtsEnvironment | undefined;
  observedAt: string;
};

/** One client registration the import trusts for a provider. */
export type ContinuityRegistration = {
  /** OIDC issuer; absent for WorkOS, which has no token issuer. */
  issuer?: string;
  /** The client id the authenticated Web callback observed. */
  clientId: string;
  /** Apple only: the developer team that scopes the Services ID's subjects. */
  teamId?: string | null;
};

/** The app organization's synced SSO tie; WorkOS continuity needs all three. */
export type WorkosAuthority = {
  appOrganizationId: string;
  workosOrganizationId: string;
  workosConnectionId: string;
};

export type ContinuityContext = {
  approvedProviders: ReadonlySet<ContinuityProvider>;
  registrations: Partial<Record<ContinuityProvider, ContinuityRegistration>>;
  uts?: AccountImportContinuity;
  sourceEnvironment: UtsEnvironment | null;
  workosAuthority?: WorkosAuthority;
};

export type ContinuityDecision =
  | { status: 'not_applicable' }
  | { status: 'importable'; identity: ImportedIdentity }
  | { status: 'needs_registration'; identity: ImportedIdentity }
  | { status: 'refused'; reason: ProviderContinuityRefusal };

export function isContinuityProvider(provider: string): provider is ContinuityProvider {
  return (CONTINUITY_PROVIDERS as readonly string[]).includes(provider);
}

/**
 * Reads the default-off approval list. Unknown names throw instead of being
 * ignored: a typo must not silently leave a provider disabled where an
 * operator intended it on, nor enable one they did not name.
 */
export function parseApprovedContinuityProviders(
  value: string | undefined
): ReadonlySet<ContinuityProvider> {
  if (!value) return new Set();
  const approved = new Set<ContinuityProvider>();
  for (const entry of value.split(',')) {
    const name = entry.trim();
    if (name === '') continue;
    if (!isContinuityProvider(name)) {
      throw new Error(`unknown UTS account import provider: ${name}`);
    }
    approved.add(name);
  }
  return approved;
}

function refuse(reason: ProviderContinuityRefusal): ContinuityDecision {
  return { status: 'refused', reason };
}

/**
 * The proof's mailbox may only be carried when the provider asserted it and it
 * is the mailbox this row was linked with. An absent or unverified claim stays
 * null; it is never inferred from the row or the primary address.
 */
function verifiedMailbox(
  proof: ContinuityProof,
  row: ContinuityMethodRow
): { ok: true; email: string | null } | { ok: false } {
  if (proof.verifiedEmail === null) return { ok: true, email: null };
  const mailbox = getDeliveredEmailAddress(proof.verifiedEmail);
  if (mailbox !== getDeliveredEmailAddress(row.email)) return { ok: false };
  return { ok: true, email: mailbox };
}

/** Exactly one expected prefix; the remainder is the subject and nothing else is stripped. */
function unprefixedSubject(row: ContinuityMethodRow, issuer: string): string | null {
  const prefix = `${issuer}#`;
  if (!row.providerAccountId.startsWith(prefix)) return null;
  const subject = row.providerAccountId.slice(prefix.length);
  return subject === '' ? null : subject;
}

type UtsPair =
  | { status: 'unread' }
  | { status: 'unattested' }
  | { status: 'attested'; pair: ImportContinuityAttestation }
  | { status: 'refused'; reason: ProviderContinuityRefusal };

/** The pair UTS attests for this provider, checked against Web's own registration. */
function utsPair(
  provider: Exclude<ContinuityProvider, 'workos'>,
  registration: ContinuityRegistration,
  context: ContinuityContext
): UtsPair {
  if (context.uts === undefined) return { status: 'unread' };
  const result = context.uts[provider === 'claude' ? 'anthropic' : provider];
  if (result?.status === 'unavailable')
    return { status: 'refused', reason: 'uts_registration_unavailable' };
  if (result?.status === 'invalid')
    return { status: 'refused', reason: 'uts_registration_evidence_invalid' };
  if (result?.status === 'mismatch')
    return { status: 'refused', reason: 'uts_registration_mismatch' };
  if (result?.status !== 'attested') return { status: 'unattested' };
  if (
    !registration.issuer ||
    result.pair.uts.issuer !== registration.issuer ||
    !sameImportRegistration(result.pair.legacy, {
      issuer: registration.issuer,
      clientId: registration.clientId,
      teamId: registration.teamId ?? null,
    })
  )
    return { status: 'refused', reason: 'uts_registration_mismatch' };
  return { status: 'attested', pair: result.pair };
}

/**
 * One client registration is one subject namespace, so UTS observes the subject Web linked under
 * it. Anaconda's OIDC subject is public across its clients. Every other basis still needs the
 * authenticated callback's proof for the exact method.
 */
function registrationIsProof(
  provider: ContinuityProvider,
  basis: ImportContinuityAttestation['basis']
): boolean {
  return (
    basis === 'same_registration' || (provider === 'anaconda' && basis === 'public_oidc_subject')
  );
}

function importedIdentity(
  provider: ContinuityProvider,
  subject: string,
  row: ContinuityMethodRow,
  verifiedEmail: string | null,
  workosConnectionId: string | null,
  linkedAt: number,
  continuity: ImportContinuityAttestation | undefined
): ImportedIdentity {
  return {
    provider: utsProviderIdForWebProvider(provider),
    provider_subject: subject,
    // Web stores and removes credentials by the exact row key. When normalization changed
    // the exported subject, keep that exact key so UTS stamps its provenance and matches
    // the removal Web sends.
    ...(subject === row.providerAccountId
      ? {}
      : { legacy_provider_subject: row.providerAccountId }),
    verified_email: verifiedEmail,
    workos_connection_id: workosConnectionId,
    linked_at: new Date(linkedAt).toISOString(),
    ...(continuity === undefined ? {} : { continuity }),
  };
}

/** A row without a proof, admitted only when UTS attests Web's registration as the proof. */
function registrationIdentity(
  provider: ContinuityProvider,
  row: ContinuityMethodRow,
  registration: ContinuityRegistration,
  context: ContinuityContext
): ContinuityDecision {
  // WorkOS needs the callback's connection, and GitLab's REST key needs its own parity proof.
  if (provider === 'workos' || provider === 'gitlab') return refuse('proof_missing');
  if (context.sourceEnvironment !== 'production') return refuse('proof_environment_mismatch');
  const linkedAt = Date.parse(row.createdAt);
  if (!Number.isFinite(linkedAt)) return refuse('proof_missing');
  const since = REGISTRATION_LINKED_SINCE[provider];
  if (since !== undefined && linkedAt < since) return refuse('proof_required_before_registration');

  let subject: string | null = row.providerAccountId;
  if (provider === 'openai' || provider === 'claude') {
    if (!registration.issuer) return refuse('registration_unavailable');
    subject = unprefixedSubject(row, registration.issuer);
  }
  if (subject === null || subject === '' || subject.length > 512) {
    return refuse('subject_mismatch');
  }

  const uts = utsPair(provider, registration, context);
  if (uts.status === 'refused') return refuse(uts.reason);
  if (uts.status === 'unattested') return refuse('proof_missing');
  if (uts.status === 'attested' && !registrationIsProof(provider, uts.pair.basis)) {
    return refuse('proof_missing');
  }
  // No callback asserted a mailbox, so only an address every legacy Web writer verified travels,
  // and never after a callback observed the method without asserting it.
  const identity = importedIdentity(
    provider,
    subject,
    row,
    row.observed
      ? null
      : verifiedProviderEmail({ provider, email: row.email, hosted_domain: null }),
    null,
    linkedAt,
    uts.status === 'attested' ? uts.pair : undefined
  );
  return { status: uts.status === 'unread' ? 'needs_registration' : 'importable', identity };
}

/**
 * Resolves one legacy method. `not_applicable` means a provider this module
 * does not map, which the snapshot's existing rules continue to handle.
 */
export function resolveContinuityIdentity(
  row: ContinuityMethodRow,
  proof: ContinuityProof | null,
  context: ContinuityContext
): ContinuityDecision {
  if (!isContinuityProvider(row.provider)) return { status: 'not_applicable' };
  const provider = row.provider;

  if (!context.approvedProviders.has(provider)) return refuse('provider_not_approved');

  const registration = context.registrations[provider];
  if (!registration) return refuse('registration_unavailable');
  if (proof === null) return registrationIdentity(provider, row, registration, context);
  if (proof.sourceEnvironment === undefined) return refuse('mailbox_proof_refresh_required');
  if (proof.sourceEnvironment !== 'production' || context.sourceEnvironment !== 'production') {
    return refuse('proof_environment_mismatch');
  }

  if (
    proof.provider !== provider ||
    proof.providerAccountId !== row.providerAccountId ||
    proof.subject === ''
  ) {
    return refuse('proof_mismatch');
  }
  const linkedAt = Date.parse(row.createdAt);
  // The persistence side writes a proof only after the method and its owner are
  // accepted, keeps the newest observation, and deletes it with the row, so an
  // earlier callback time is not a contradiction (Apple's cross-site and
  // pending-link flows authenticate before the method is attached).
  if (!Number.isFinite(Date.parse(proof.observedAt)) || !Number.isFinite(linkedAt)) {
    return refuse('proof_mismatch');
  }

  if (provider !== 'workos' && (!registration.issuer || proof.issuer !== registration.issuer)) {
    return refuse('registration_mismatch');
  }
  if (proof.clientId !== registration.clientId) return refuse('registration_mismatch');
  if (provider === 'apple') {
    if (!registration.teamId || proof.appleTeamId !== registration.teamId) {
      return refuse('registration_mismatch');
    }
  } else if (proof.appleTeamId !== null) {
    return refuse('proof_mismatch');
  }

  let subject: string;
  if (provider === 'openai' || provider === 'claude') {
    const issuer = registration.issuer;
    if (!issuer) return refuse('registration_unavailable');
    const stored = unprefixedSubject(row, issuer);
    if (stored === null || stored !== proof.subject) return refuse('subject_mismatch');
    subject = stored;
  } else {
    if (proof.subject !== row.providerAccountId) return refuse('subject_mismatch');
    subject = proof.subject;
  }
  if (subject.length > 512 || (provider === 'gitlab' && !isGitLabRestSubject(subject))) {
    return refuse('subject_mismatch');
  }

  if (provider === 'workos') {
    const authority = context.workosAuthority;
    if (!authority || proof.workosConnectionId === null || proof.workosOrganizationId === null) {
      return refuse('workos_authority_unavailable');
    }
    if (
      proof.workosConnectionId !== authority.workosConnectionId ||
      proof.workosOrganizationId !== authority.workosOrganizationId
    ) {
      return refuse('workos_authority_mismatch');
    }
  } else if (proof.workosConnectionId !== null || proof.workosOrganizationId !== null) {
    return refuse('proof_mismatch');
  }

  // WorkOS proves the SSO tie and GitLab REST proves the portable ID. Neither proves a mailbox.
  const mailbox =
    provider === 'workos' || provider === 'gitlab'
      ? { ok: true as const, email: null }
      : verifiedMailbox(proof, row);
  if (!mailbox.ok) return refuse('proof_mailbox_mismatch');

  if (provider === 'workos') {
    return {
      status: 'importable',
      identity: importedIdentity(
        provider,
        subject,
        row,
        mailbox.email,
        proof.workosConnectionId,
        linkedAt,
        undefined
      ),
    };
  }
  const uts = utsPair(provider, registration, context);
  if (uts.status === 'refused') return refuse(uts.reason);
  if (uts.status === 'unattested') {
    if (provider === 'gitlab') return refuse('gitlab_subject_parity_unproven');
    if (provider === 'openai' || provider === 'anaconda')
      return refuse('subject_portability_unproven');
    return refuse('uts_registration_evidence_invalid');
  }
  const identity = importedIdentity(
    provider,
    subject,
    row,
    mailbox.email,
    null,
    linkedAt,
    uts.status === 'attested' ? uts.pair : undefined
  );
  return { status: uts.status === 'unread' ? 'needs_registration' : 'importable', identity };
}
