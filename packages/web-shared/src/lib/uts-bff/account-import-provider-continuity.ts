import {
  type AccountImportContinuity,
  type AccountImportRequest,
  type ImportContinuityAttestation,
  type UtsEnvironment,
  isGitLabRestSubject,
  sameImportRegistration,
} from '@kilocode/uts-contracts';
import { getDeliveredEmailAddress } from '@kilocode/web-shared/lib/email-address';

/**
 * Provider continuity for the one-time Web-to-UTS account import.
 *
 * A legacy `user_auth_provider` row names a provider subject the Web client
 * registered. That subject is only portable to UTS when the provider's own
 * rules say the two client registrations observe the same identity, and only
 * after an authenticated callback re-observed the subject for this exact
 * method. This module decides that for each provider; it never touches the
 * database, network or environment.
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
  'linkedin_reconnect_required',
  'workos_authority_unavailable',
  'workos_authority_mismatch',
] as const;

export type ProviderContinuityRefusal = (typeof PROVIDER_CONTINUITY_REFUSALS)[number];

type ImportedIdentity = AccountImportRequest['verified_identities'][number];

/** The legacy row fields continuity needs. `created_at` is the row's link time. */
export type ContinuityMethodRow = {
  provider: string;
  providerAccountId: string;
  email: string;
  createdAt: string;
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

  // LinkedIn's new UTS app issues pairwise subjects, so the legacy member
  // subject can never become a UTS identity. D165 keeps the old method and the
  // account on legacy until the guided reconnect flow binds the new method with
  // its own authenticated proof; no approval can bypass this.
  if (provider === 'linkedin') return refuse('linkedin_reconnect_required');

  if (!context.approvedProviders.has(provider)) return refuse('provider_not_approved');

  const registration = context.registrations[provider];
  if (!registration) return refuse('registration_unavailable');
  if (proof === null) return refuse('proof_missing');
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

  let continuity: ImportContinuityAttestation | undefined;
  if (provider !== 'workos' && context.uts !== undefined) {
    const result = context.uts[provider === 'claude' ? 'anthropic' : provider];
    if (result?.status === 'unavailable') return refuse('uts_registration_unavailable');
    if (result?.status === 'invalid') return refuse('uts_registration_evidence_invalid');
    if (result?.status === 'mismatch') return refuse('uts_registration_mismatch');
    if (result?.status !== 'attested') {
      if (provider === 'gitlab') return refuse('gitlab_subject_parity_unproven');
      if (provider === 'openai' || provider === 'anaconda')
        return refuse('subject_portability_unproven');
      return refuse('uts_registration_evidence_invalid');
    }
    if (
      !registration.issuer ||
      result.pair.uts.issuer !== registration.issuer ||
      !sameImportRegistration(result.pair.legacy, {
        issuer: registration.issuer,
        clientId: registration.clientId,
        teamId: registration.teamId ?? null,
      })
    )
      return refuse('uts_registration_mismatch');
    continuity = result.pair;
  }

  return {
    status:
      provider !== 'workos' && context.uts === undefined ? 'needs_registration' : 'importable',
    identity: {
      provider: provider === 'claude' ? 'anthropic' : provider,
      provider_subject: subject,
      // Web stores and removes credentials by the exact row key. When normalization changed
      // the exported subject, keep that exact key so UTS stamps its provenance and matches
      // the removal Web sends.
      ...(subject === row.providerAccountId
        ? {}
        : { legacy_provider_subject: row.providerAccountId }),
      verified_email: mailbox.email,
      workos_connection_id: provider === 'workos' ? proof.workosConnectionId : null,
      linked_at: new Date(linkedAt).toISOString(),
      ...(continuity === undefined ? {} : { continuity }),
    },
  };
}
