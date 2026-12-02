import {
  type AccountImportContinuity,
  type AccountImportRequest,
  type GuidedImportEvidence,
  type ImportContinuityAttestation,
  ImportContinuityAttestationSchema,
  ImportContinuityProviderSchema,
  type ImportContinuityProvider,
  type ImportRegistration,
  ImportRegistrationVersionSchema,
  importContinuityProvider,
  isGitLabRestSubject,
  sameImportRegistration,
} from '@kilocode/uts-contracts';
import { z } from 'zod';
import type { Env, UtsConfig } from '../env';
import type { UtsSecrets } from '../secrets';
import { guidedRegistrationCurrent } from '../signin/guided-registration';
import { type ProviderConfig, type SignInEnv, signInConfigFor } from '../signin/providers/config';

const AttestationsSchema = z.partialRecord(
  ImportContinuityProviderSchema,
  ImportContinuityAttestationSchema.nullable()
);

const RegistrationVersionsSchema = z.partialRecord(
  ImportContinuityProviderSchema,
  ImportRegistrationVersionSchema
);

function jsonSetting(raw: string | undefined): unknown {
  if (raw === undefined) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function registrationOf(configured: ProviderConfig): ImportRegistration | null {
  if (configured.status !== 'on' || configured.spec.protocol !== 'oidc') return null;
  const { credentials, spec } = configured;
  const [issuer] = spec.endpoints.issuers;
  if (issuer === undefined || spec.endpoints.issuers.length !== 1) return null;
  return {
    issuer,
    clientId: credentials.clientId,
    teamId: credentials.kind === 'apple' ? credentials.teamId : null,
  };
}

function validPair(provider: ImportContinuityProvider, pair: ImportContinuityAttestation) {
  const { legacy, uts, basis } = pair;
  if (legacy.issuer !== uts.issuer) return false;
  if (provider === 'apple') {
    return (
      basis === 'same_registration' && uts.teamId !== null && sameImportRegistration(legacy, uts)
    );
  }
  if (legacy.teamId !== null || uts.teamId !== null) return false;
  if (provider === 'anthropic')
    return basis === 'same_registration' && legacy.clientId === uts.clientId;
  const expected = provider === 'gitlab' ? 'gitlab_rest_id_equals_oidc_sub' : 'public_oidc_subject';
  return basis === expected && legacy.clientId !== uts.clientId;
}

export type ImportContinuityAdmission = 'admitted' | 'refused' | 'unavailable';

/** Only the guided route can supply these; SQL must verify the underlying attempt and mailbox. */
export type ImportAdmissionContext = {
  guidedReplay?: true;
  exactMailboxReplay?: true;
  guidedImport?: GuidedImportEvidence;
};

export type ImportContinuity = {
  read: () => Promise<AccountImportContinuity>;
  admits: (
    request: AccountImportRequest,
    context?: ImportAdmissionContext
  ) => Promise<ImportContinuityAdmission>;
};

/** Both the authenticated readback and the actual write read the mint Worker's sign-in settings. */
export function importContinuityFor(
  env: SignInEnv &
    Pick<
      Env,
      | 'UTS_ACCOUNT_IMPORT_PROVIDER_ATTESTATIONS'
      | 'UTS_ACCOUNT_IMPORT_PROVIDER_REGISTRATION_VERSIONS'
    >,
  config: UtsConfig,
  secrets: () => Promise<UtsSecrets>
): ImportContinuity {
  async function readSettings() {
    const current = await secrets();
    return signInConfigFor(
      env,
      current.status === 'read' && current.stale ? { status: 'unavailable' } : current,
      config
    );
  }

  async function read(): Promise<AccountImportContinuity> {
    if (config.environment !== 'production') return {};
    const attestations = AttestationsSchema.safeParse(
      jsonSetting(env.UTS_ACCOUNT_IMPORT_PROVIDER_ATTESTATIONS)
    ).data;
    const versions = RegistrationVersionsSchema.safeParse(
      jsonSetting(env.UTS_ACCOUNT_IMPORT_PROVIDER_REGISTRATION_VERSIONS)
    ).data;
    const statuses: AccountImportContinuity = {};
    let settings;
    for (const provider of ImportContinuityProviderSchema.options) {
      if (attestations === undefined) {
        statuses[provider] = { status: 'invalid' };
        continue;
      }
      const pair = attestations[provider];
      if (pair == null) {
        statuses[provider] = { status: 'unattested' };
        continue;
      }
      const version = versions?.[provider];
      if (version === undefined) {
        statuses[provider] = { status: 'invalid' };
        continue;
      }
      if (pair.utsRegistrationVersion !== version) {
        statuses[provider] = { status: 'mismatch' };
        continue;
      }
      if (!validPair(provider, pair)) {
        statuses[provider] = { status: 'invalid' };
        continue;
      }
      if (settings === undefined) {
        const current = await secrets();
        settings = signInConfigFor(
          env,
          current.status === 'read' && current.stale ? { status: 'unavailable' } : current,
          config
        );
      }
      const configured = settings.providers[provider];
      const registration = registrationOf(configured);
      if (registration === null) {
        statuses[provider] = {
          status: configured.status === 'unavailable' ? 'unavailable' : 'invalid',
        };
      } else if (!sameImportRegistration(pair.uts, registration)) {
        statuses[provider] = { status: 'mismatch' };
      } else {
        statuses[provider] = { status: 'attested', pair: { ...pair, uts: registration } };
      }
    }
    return statuses;
  }

  async function admits(
    request: AccountImportRequest,
    context?: ImportAdmissionContext
  ): Promise<ImportContinuityAdmission> {
    let registrations: AccountImportContinuity | undefined;
    let claimedAliases: Set<string> | undefined;
    if (context?.guidedImport !== undefined) {
      const settings = await readSettings();
      claimedAliases = new Set();
      for (const attempt of context.guidedImport.attempts) {
        const configured =
          attempt.provider === 'workos' ? settings.sso : settings.providers[attempt.provider];
        if (configured.status === 'unavailable') return 'unavailable';
        if (!guidedRegistrationCurrent(settings, attempt)) return 'refused';
        claimedAliases.add(`${attempt.provider}\u0000${attempt.legacy_provider_subject}`);
      }
    }
    let scoped = false;
    for (const identity of request.verified_identities) {
      const provider = importContinuityProvider(identity.provider);
      const claim = identity.continuity;
      if (context?.guidedReplay && identity.legacy_provider_subject !== undefined) {
        if (claimedAliases?.has(`${identity.provider}\u0000${identity.legacy_provider_subject}`)) {
          // The SQL import checks this exact reference before invoking the canonical importer.
          if (claim === undefined) continue;
        } else if (
          claim === undefined ||
          (provider !== 'openai' && provider !== 'anthropic') ||
          identity.legacy_provider_subject !== `${claim.legacy.issuer}#${identity.provider_subject}`
        ) {
          // A portable identity can still carry the canonical Web prefix, but an arbitrary alias
          // doesn't become portable just because the provider has historical registration proof.
          return 'refused';
        }
      }
      if (claim === undefined) {
        if (provider === undefined || config.environment !== 'production') continue;
        // Keep the legacy GitLab path only before either registration setting names GitLab.
        if (provider !== 'gitlab') return 'refused';
        const attestations = AttestationsSchema.safeParse(
          jsonSetting(env.UTS_ACCOUNT_IMPORT_PROVIDER_ATTESTATIONS)
        ).data;
        const versions = RegistrationVersionsSchema.safeParse(
          jsonSetting(env.UTS_ACCOUNT_IMPORT_PROVIDER_REGISTRATION_VERSIONS)
        ).data;
        if (
          attestations === undefined ||
          versions === undefined ||
          Object.hasOwn(attestations, 'gitlab') ||
          Object.hasOwn(versions, 'gitlab')
        ) {
          return 'refused';
        }
        continue;
      }
      if (provider === undefined || config.environment !== 'production') return 'refused';
      scoped = true;
      registrations ??= await read();
      const registration = registrations[provider];
      if (registration?.status === 'unavailable') return 'unavailable';
      if (
        registration?.status !== 'attested' ||
        claim.sourceEnvironment !== registration.pair.sourceEnvironment ||
        claim.basis !== registration.pair.basis ||
        claim.evidence !== registration.pair.evidence ||
        claim.utsRegistrationVersion !== registration.pair.utsRegistrationVersion ||
        !sameImportRegistration(claim.legacy, registration.pair.legacy) ||
        !sameImportRegistration(claim.uts, registration.pair.uts)
      )
        return 'refused';
      // A Web REST identity contains no affirmative mailbox claim. Its portable ID is independent.
      if (
        provider === 'gitlab' &&
        (!isGitLabRestSubject(identity.provider_subject) || identity.verified_email !== null)
      ) {
        return 'refused';
      }
    }
    // A scoped identity normally must carry the primary mailbox. The exact mailbox replay is the
    // one exception: its route-gated header is the mailbox evidence, and SQL 0035 attests that
    // intent. Nothing else here changes, so every registration and pair check still runs.
    return !scoped ||
      context?.exactMailboxReplay === true ||
      request.verified_identities.some(method => method.verified_email === request.primary_email)
      ? 'admitted'
      : 'refused';
  }

  return { read, admits };
}
