import { ORGANIZATION_ROLES, type OrganizationRole } from '@kilocode/app-shared/organizations';
import {
  STS_UTS_ACCOUNTS_IMPORT,
  STS_UTS_ACCOUNTS_READ,
  STS_UTS_API_CREDENTIALS_REVOKE,
  STS_UTS_AUTHORITY_SYNC,
  STS_UTS_BROWSER_SESSIONS_END,
  STS_UTS_DEVICE_SESSIONS_END,
  STS_UTS_GRANTS_LIVE_READ,
  STS_UTS_SUBJECTS_REVOKE,
} from '@kilocode/sts-contracts/service-names';
import { z } from 'zod';
import {
  ImportContinuityAttestationSchema,
  importContinuityProvider,
} from './account-import-continuity';
import { UTS_SIGN_IN_PROVIDERS } from './signin-methods';

/**
 * Subject operations, identity import and authority sync (design 5.2, 5.6). The web app and Workers
 * tell UTS about authority writes the app still owns: a block, a deletion, a recovery, an ended
 * session set and a primary email.
 *
 * The web app calls `POST <issuer>/internal/...` with `Authorization: Bearer <STS token>`, audience
 * `uts` and the scope of the route; each STS token carries one scope.
 */

/** Every STS token for these routes names this audience. */
export const UTS_INTERNAL_AUDIENCE = STS_UTS_AUTHORITY_SYNC.audience;

/**
 * The workloads whose STS tokens these routes accept. The STS policy decides which workload may
 * mint each scope; UTS checks the workload again, so a policy mistake cannot widen it.
 */
export const UTS_INTERNAL_WORKLOADS = ['web'] as const;

export const UTS_SUBJECT_OPERATIONS_PATH_PREFIX = '/internal/subjects/';
export const UTS_ACCOUNT_IMPORT_PATH = '/internal/accounts/import';
export const UTS_AUTHORITY_PATH_PREFIX = '/internal/authority/';
export const UTS_UNCONFIRMED_MAILBOX_PATH = `${UTS_AUTHORITY_PATH_PREFIX}email-unconfirmed`;

/** The app's authoritative per-subject (or per-organization) authority version: 0 to 2^53 - 1. */
export const SourceVersionSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

/**
 * Who asked, as the app derived it after its own authorization; never taken from a client. UTS
 * stores it in the audit row and never authorizes with it: the STS token's workload and scope do.
 */
export const OperationActorSchema = z
  .string()
  .regex(/^(?:(?:user|admin):[^\s]{1,255}|system:[a-z0-9_.-]{1,64})$/);

/** A UTS account id: an imported app user id, or `uts_` plus 26 base32 characters. */
export const SubjectSchema = z.string().min(1).max(255);

/** The id format of an account a UTS sign-in creates; no app user id has it. */
export const UTS_CREATED_ACCOUNT_ID = /^uts_[a-z2-7]{26}$/;

/** The path segment of each subject operation: `POST /internal/subjects/<operation>`. */
export const UTS_SUBJECT_OPERATION_KINDS = [
  'revoke',
  'unblock',
  'end-browser-sessions',
  'end-device-sessions',
  'revoke-api-credentials',
] as const;
export const SubjectOperationSchema = z.enum(UTS_SUBJECT_OPERATION_KINDS);
export type SubjectOperation = z.infer<typeof SubjectOperationSchema>;

/** The refusal errors shared by subject operations, authority syncs, and their hold effects. */
export const UTS_REFUSAL_ACCOUNT_DELETED = 'account_deleted' as const;
export const UTS_REFUSAL_CREDENTIAL_RECOVERY_REQUIRED = 'credential_recovery_required' as const;
export const UTS_SUBJECT_OPERATION_REFUSAL_ERRORS = [
  UTS_REFUSAL_ACCOUNT_DELETED,
  'reason_not_allowed',
  UTS_REFUSAL_CREDENTIAL_RECOVERY_REQUIRED,
] as const;

/** Each subject operation's STS scope and the reasons it accepts. */
export const UTS_SUBJECT_OPERATIONS = {
  revoke: {
    scope: STS_UTS_SUBJECTS_REVOKE.scope,
    reasons: ['access_block', 'account_recovery', 'account_reset', 'account_deleted'],
  },
  unblock: {
    scope: STS_UTS_SUBJECTS_REVOKE.scope,
    reasons: ['access_unblock'],
  },
  'end-browser-sessions': {
    scope: STS_UTS_BROWSER_SESSIONS_END.scope,
    // `sign_out`: the user's own sign out everywhere from a browser with no UTS session handle.
    reasons: [
      'staff_signout',
      'workos_relink',
      'scim_mailbox_move',
      'apple_consent_revoked',
      'sign_out',
    ],
  },
  'end-device-sessions': {
    scope: STS_UTS_DEVICE_SESSIONS_END.scope,
    reasons: ['apple_consent_revoked'],
  },
  'revoke-api-credentials': {
    scope: STS_UTS_API_CREDENTIALS_REVOKE.scope,
    reasons: ['staff_api_reset'],
  },
} as const satisfies Record<
  SubjectOperation,
  { scope: string; reasons: readonly [string, ...string[]] }
>;

/** Whether `reason` is one the operation accepts; any other is `reason_not_allowed`. */
export function reasonAllowed(operation: SubjectOperation, reason: string): boolean {
  const reasons: readonly string[] = UTS_SUBJECT_OPERATIONS[operation].reasons;
  return reasons.includes(reason);
}

/** The reasons `end-browser-sessions` accepts, derived from the contract's canonical list. */
export type EndBrowserSessionsReason =
  (typeof UTS_SUBJECT_OPERATIONS)['end-browser-sessions']['reasons'][number];

/**
 * The Web workload's actor-shape policy for each `end-browser-sessions` reason. The mapped type
 * requires an entry for every contract reason, so a new reason cannot compile until it is given
 * a policy here. `actor` narrows the shape only: the trust boundary is the Web workload itself,
 * not a proof from the end user.
 */
const WEB_END_BROWSER_SESSIONS_ACTOR_POLICY: Record<
  EndBrowserSessionsReason,
  (subject: string, actor: string) => boolean
> = {
  sign_out: (subject, actor) => actor === `user:${subject}`,
  staff_signout: (_subject, actor) => actor.startsWith('admin:') && actor.length > 'admin:'.length,
  workos_relink: () => true,
  scim_mailbox_move: (_subject, actor) => actor === 'system:scim-mailbox-move',
  apple_consent_revoked: () => true,
};

/** Whether the Web workload may use `reason` with this subject and actor shape. */
export function webEndBrowserSessionsActorAllowed(
  reason: EndBrowserSessionsReason,
  subject: string,
  actor: string
): boolean {
  return WEB_END_BROWSER_SESSIONS_ACTOR_POLICY[reason](subject, actor);
}

/**
 * The body of every subject operation over HTTPS. `reason` is checked against the operation after
 * this parse, so an unknown reason is `409 reason_not_allowed`, not `400`.
 */
export const SubjectOperationRequestSchema = z.strictObject({
  operation_id: z.uuid(),
  subject: SubjectSchema,
  reason: z.string().regex(/^[a-z_]{1,64}$/),
  actor: OperationActorSchema,
  source_version: SourceVersionSchema,
});

/**
 * The typed outcomes. Over HTTPS: `applied`, `already_applied` and `no_subject` are 200;
 * `retry_later` and `refused` are 409 (only `retry_later` carries `Retry-After`); a malformed body
 * is `400 invalid_request`; `unavailable` is `503 temporarily_unavailable` with `Retry-After`.
 * An outbox marks an operation done on the three 200 outcomes, retries `retry_later` and
 * `unavailable` after the wait, and stops on the others.
 */
export type SubjectOperationResult =
  | { outcome: 'applied' | 'already_applied' | 'no_subject'; operationId: string }
  | {
      outcome: 'retry_later';
      error: 'unblock_too_soon';
      operationId: string;
      retryAfterSeconds: number;
    }
  | {
      outcome: 'refused';
      error: (typeof UTS_SUBJECT_OPERATION_REFUSAL_ERRORS)[number];
    }
  | { outcome: 'invalid_request' }
  | { outcome: 'unavailable'; retryAfterSeconds: number };

export const SubjectOperationAnswerSchema = z.discriminatedUnion('outcome', [
  z.strictObject({
    outcome: z.enum(['applied', 'already_applied', 'no_subject']),
    operation_id: z.uuid(),
  }),
  z.strictObject({
    outcome: z.literal('retry_later'),
    error: z.literal('unblock_too_soon'),
    operation_id: z.uuid(),
  }),
  z.strictObject({
    outcome: z.literal('refused'),
    error: z.enum(UTS_SUBJECT_OPERATION_REFUSAL_ERRORS),
  }),
]);
export type SubjectOperationAnswer = z.infer<typeof SubjectOperationAnswerSchema>;

const IMPORTABLE_PROVIDERS = UTS_SIGN_IN_PROVIDERS;
const ProviderSchema = z.enum(IMPORTABLE_PROVIDERS);

/**
 * The providers the bulk import admits without an additional-provider setting: the Web fallback
 * list and the UTS eligibility check name this one list. Deployment approvals, continuity
 * evidence, and Web fallback timing stay with their callers.
 */
export const UTS_BASE_IMPORT_PROVIDERS = [
  'google',
  'github',
  'gitlab',
  'discord',
  'email',
] as const;
export type UtsBaseImportProvider = (typeof UTS_BASE_IMPORT_PROVIDERS)[number];

/** Whether `provider` is one the bulk import admits without an additional-provider setting. */
export function isUtsBaseImportProvider(provider: string): provider is UtsBaseImportProvider {
  return UTS_BASE_IMPORT_PROVIDERS.some(base => base === provider);
}

/** Every importable provider beyond the base list; derived so new OAuth providers never drift. */
export type UtsAdditionalImportProvider = Exclude<
  (typeof IMPORTABLE_PROVIDERS)[number],
  UtsBaseImportProvider
>;
const additionalImportProviders = IMPORTABLE_PROVIDERS.filter(
  (provider): provider is UtsAdditionalImportProvider => !isUtsBaseImportProvider(provider)
);
const [firstAdditionalImportProvider, ...restAdditionalImportProviders] = additionalImportProviders;
if (firstAdditionalImportProvider === undefined) {
  throw new Error('there must be at least one additional import provider');
}
export const UTS_ADDITIONAL_IMPORT_PROVIDERS: readonly [
  UtsAdditionalImportProvider,
  ...UtsAdditionalImportProvider[],
] = [firstAdditionalImportProvider, ...restAdditionalImportProviders];
export const UtsAdditionalImportProviderSchema = z.enum(UTS_ADDITIONAL_IMPORT_PROVIDERS);
const ProviderSubjectSchema = z.string().min(1).max(512);
const PastTimeSchema = z.iso.datetime({ offset: true });
const Base64UrlSchema = z.string().regex(/^[A-Za-z0-9_-]+$/);
export const PasskeyCredentialIdSchema = Base64UrlSchema.min(22).max(1364);
const EmailSchema = z
  .string()
  .max(320)
  .regex(/^[^@\s]+@[^@\s]+$/)
  .refine(value => value === value.toLowerCase(), 'a lower-case address');
const WorkosIdSchema = z.string().min(1).max(255);
/**
 * The roles of an organization membership (`uts.org_role`), derived from the canonical
 * `@kilocode/app-shared/organizations` list and shared with the scope registry.
 */
export const UTS_ORG_ROLES = ORGANIZATION_ROLES;
export type UtsOrgRole = OrganizationRole;
export const OrgRoleSchema = z.enum(UTS_ORG_ROLES);

/**
 * One provider identity the app verified. `workos_connection_id` names the WorkOS connection of a
 * `workos` identity and nothing else; the import checks it against the organization's live SSO
 * authority resolved from Web. When that authority is unknown or unavailable the import answers
 * `retry_later` (`sso_connection_unknown`); when the connection is not one the live authority
 * lists for the organization the import refuses it (`sso_authority_mismatch`). `linked_at` is when
 * the app linked it, so the 24-hour cooling-off of a new method (design 5.11) does not start again
 * at import.
 */
export const ImportedIdentitySchema = z
  .strictObject({
    provider: ProviderSchema,
    provider_subject: ProviderSubjectSchema,
    // Exact Web-stored subject when the verified UTS subject differs, including normalization.
    legacy_provider_subject: ProviderSubjectSchema.optional(),
    verified_email: EmailSchema.nullable(),
    workos_connection_id: WorkosIdSchema.nullable(),
    linked_at: PastTimeSchema,
    continuity: ImportContinuityAttestationSchema.optional(),
  })
  .refine(
    identity => (identity.provider === 'workos') === (identity.workos_connection_id !== null),
    'a WorkOS identity names its connection, and only a WorkOS identity does'
  )
  .refine(
    identity =>
      identity.continuity === undefined ||
      importContinuityProvider(identity.provider) !== undefined,
    'a continuity claim belongs to a scoped provider'
  );

/**
 * AAGUID metadata is optional. It identifies the authenticator model and takes no part in verifying
 * an assertion. An AAGUID is any 16 bytes (WebAuthn section 6.5.1), not an RFC 9562 UUID: Google
 * Password Manager, Bitwarden, Proton Pass and others carry no RFC version or variant nibbles. So
 * any canonical 8-4-4-4-12 hex form is kept, as Postgres `uuid` stores it, and anything else is
 * recorded as none rather than refusing the credential.
 */
export const PasskeyAaguidSchema = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i)
  .nullable();

/** The AAGUID in lowercase canonical form, or null when it is absent or not canonical hex. */
export function aaguidOrNull(value: string | null): string | null {
  return PasskeyAaguidSchema.safeParse(value).data?.toLowerCase() ?? null;
}

/**
 * The AAGUID an account import may send while an earlier UTS receiver is live: that receiver's
 * strict schema took only RFC 9562 UUIDs and refuses the whole snapshot for any other value. Web's
 * import sender keeps this rule until every UTS receiver runs `PasskeyAaguidSchema` above; then it
 * switches to `aaguidOrNull` and this function goes.
 */
export function rfc9562AaguidOrNull(value: string | null): string | null {
  return z.uuid().safeParse(value).data ?? null;
}

/**
 * One passkey the app registered under the app host, with the WebAuthn user handle it was created
 * under. A user handle alone cannot verify an assertion, so the credential travels whole.
 */
export const ImportedPasskeySchema = z.strictObject({
  credential_id: PasskeyCredentialIdSchema,
  public_key: Base64UrlSchema.min(1).max(2731),
  sign_count: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  transports: z.array(z.string().regex(/^[a-z-]{1,32}$/)).max(8),
  backup_eligible: z.boolean(),
  backed_up: z.boolean(),
  aaguid: PasskeyAaguidSchema,
  name: z.string().min(1).max(100),
  user_handle: Base64UrlSchema.min(22).max(86),
  created_at: PastTimeSchema,
});

/** The account's tie to an organization's SSO: the WorkOS ids and the app organization. */
const SsoAuthorityIds = {
  app_organization_id: z.uuid(),
  workos_organization_id: WorkosIdSchema,
  workos_connection_id: WorkosIdSchema,
};
export const SsoAuthoritySchema = z.strictObject({ ...SsoAuthorityIds, role: OrgRoleSchema });

/** The method ceiling of the legacy (pre-mirror) import; the mirror cap below stays separate. */
export const UTS_LEGACY_IMPORT_METHOD_LIMIT = 32;
/** The passkey ceiling of the legacy (pre-mirror) import; the mirror cap below stays separate. */
export const UTS_LEGACY_IMPORT_PASSKEY_LIMIT = 16;

const AccountImportSnapshotSchema = z
  .strictObject({
    app_user_id: SubjectSchema.refine(
      id => !id.startsWith('uts_'),
      'an app user id never takes the uts_ prefix'
    ),
    primary_email: EmailSchema,
    status: z.enum(['active', 'blocked']),
    verified_identities: z.array(ImportedIdentitySchema).max(UTS_LEGACY_IMPORT_METHOD_LIMIT),
    passkeys: z.array(ImportedPasskeySchema).max(UTS_LEGACY_IMPORT_PASSKEY_LIMIT),
    source_version: SourceVersionSchema,
  })
  .refine(
    request =>
      new Set(
        request.verified_identities.map(item => `${item.provider}\u0000${item.provider_subject}`)
      ).size === request.verified_identities.length,
    'each provider identity once'
  )
  .refine(
    request =>
      new Set(
        request.verified_identities.map(
          item => `${item.provider}\u0000${item.legacy_provider_subject ?? item.provider_subject}`
        )
      ).size === request.verified_identities.length,
    'each legacy provider identity once'
  )
  .refine(
    request =>
      new Set(request.passkeys.map(item => item.credential_id)).size === request.passkeys.length,
    'each passkey once'
  );

/** `POST /internal/accounts/import`, scope `uts:accounts.import`; idempotent by `app_user_id`. */
export const AccountImportRequestSchema = AccountImportSnapshotSchema.safeExtend({
  sso_authority: SsoAuthoritySchema.nullable(),
});
export type AccountImportRequest = z.infer<typeof AccountImportRequestSchema>;

export const UTS_WEB_MIRROR_PASSKEY_LIMIT = 18;
export const WebMirrorImportRequestSchema = z.union([
  AccountImportSnapshotSchema.safeExtend({
    mode: z.literal('web_mirror'),
    // Older mirror writers include a role. It is not proof of organization access.
    sso_authority: z
      .strictObject({ ...SsoAuthorityIds, role: OrgRoleSchema.optional() })
      .nullable(),
    passkeys: z.array(ImportedPasskeySchema).max(UTS_WEB_MIRROR_PASSKEY_LIMIT),
    rp_id: z.string().min(1).max(253),
  }),
  z.strictObject({
    mode: z.literal('web_mirror'),
    app_user_id: AccountImportRequestSchema.shape.app_user_id,
    status: z.literal('deleted'),
    source_version: SourceVersionSchema,
  }),
]);
export type WebMirrorImportRequest = z.infer<typeof WebMirrorImportRequestSchema>;

/**
 * `imported` and `already_imported` are 200. `retry_later` (409 with `Retry-After`) means the
 * organization's live SSO authority resolved from Web is unknown or unavailable
 * (`sso_connection_unknown`). `refused` (409) is final for this snapshot: `deleted` (the subject
 * was deleted; it never comes back), `stale` (an operation with a newer source version reached
 * UTS first: read the account again and import the new snapshot), or a conflict with another
 * account (`identity_taken`, `email_taken`, `passkey_taken`) or with the organization's live SSO
 * authority (`sso_authority_mismatch`).
 * `credential_recovery_required` needs a recovery path, not a retry of the same snapshot.
 */
export const AccountImportAnswerSchema = z.discriminatedUnion('outcome', [
  z.strictObject({
    outcome: z.literal('imported'),
    account_id: SubjectSchema,
    source_version: SourceVersionSchema.optional(),
  }),
  z.strictObject({
    outcome: z.literal('already_imported'),
    account_id: SubjectSchema,
    source_version: SourceVersionSchema.optional(),
  }),
  z.strictObject({ outcome: z.literal('retry_later'), error: z.literal('sso_connection_unknown') }),
  z.strictObject({
    outcome: z.literal('refused'),
    error: z.enum([
      'deleted',
      'stale',
      'mirror_conflict',
      UTS_REFUSAL_CREDENTIAL_RECOVERY_REQUIRED,
      'identity_taken',
      'email_taken',
      'passkey_taken',
      'sso_authority_mismatch',
      'provider_continuity_mismatch',
      'unsupported_provider',
      'unverified_primary_email',
    ]),
  }),
]);
export type AccountImportAnswer = z.infer<typeof AccountImportAnswerSchema>;

/** The authority sync kinds: `POST /internal/authority/<kind>`, scope `uts:authority.sync`. */
export const UTS_AUTHORITY_SCOPE = STS_UTS_AUTHORITY_SYNC.scope;
export const UTS_ACCOUNT_IMPORT_SCOPE = STS_UTS_ACCOUNTS_IMPORT.scope;

/**
 * `POST /internal/accounts/check`, scope `uts:accounts.read`: whether UTS holds an account with
 * exactly the given id. It reads the read replica's `uts_read.accounts` view, so it reports what
 * the replica has applied; a replica that cannot answer fails the route (503/500) rather than
 * answering `exists: false`.
 */
export const UTS_ACCOUNT_CHECK_PATH = '/internal/accounts/check';
export const UTS_ACCOUNT_EMAIL_EXISTS_PATH = '/internal/accounts/email-exists';
export const UTS_ACCOUNT_EMAIL_RESERVED_PATH = '/internal/accounts/email-reserved';
export const UTS_ACCOUNT_CHECK_SCOPE = STS_UTS_ACCOUNTS_READ.scope;

export const AccountCheckRequestSchema = z.strictObject({ app_user_id: SubjectSchema });
export const AccountEmailExistsRequestSchema = z.strictObject({ email: EmailSchema });
export const AccountEmailReservedRequestSchema = AccountEmailExistsRequestSchema.extend({
  app_user_id: SubjectSchema,
});

/** The one boolean the route answers: the id is never echoed. */
export const AccountCheckAnswerSchema = z.strictObject({ exists: z.boolean() });
export type AccountCheckAnswer = z.infer<typeof AccountCheckAnswerSchema>;

/**
 * `POST /internal/grants/live`, scope `uts:grants.live.read`, for the notifications Worker (before a
 * send) and the web app (before a registration replaces another account's row): which of the given exact (user, sid) pairs name a live `kilo-mobile` refresh grant of that user
 * now. It reads the primary, answers only pairs it was given, and never lists grants. Over
 * `UTS_GRANTS_LIVE_MAX_PAIRS` pairs is a 400: a caller treats the pairs it could not ask about as
 * not live.
 */
export const UTS_GRANTS_LIVE_PATH = '/internal/grants/live';
export const UTS_GRANTS_LIVE_SCOPE = STS_UTS_GRANTS_LIVE_READ.scope;
export const UTS_GRANTS_LIVE_WORKLOADS = ['notifications', 'web'] as const;
export const UTS_GRANTS_LIVE_MAX_PAIRS = 200;

export const GrantPairSchema = z.strictObject({ user_id: SubjectSchema, sid: z.uuid() });
export type GrantPair = z.infer<typeof GrantPairSchema>;

export const GrantsLiveRequestSchema = z.strictObject({
  pairs: z.array(GrantPairSchema).min(1).max(UTS_GRANTS_LIVE_MAX_PAIRS),
});

/** The live subset of the asked pairs, each exactly as asked. */
export const GrantsLiveAnswerSchema = z.strictObject({
  live: z.array(GrantPairSchema).max(UTS_GRANTS_LIVE_MAX_PAIRS),
});

/**
 * The request with the request-gated `held` opt-in, so a caller of an earlier release, which
 * parses strictly, never receives a field it rejects.
 */
export const GrantsLiveHeldRequestSchema = GrantsLiveRequestSchema.extend({
  held: z.boolean().optional(),
});
export type GrantsLiveHeldRequest = z.infer<typeof GrantsLiveHeldRequestSchema>;

/**
 * The answer with the request-gated `held` separation. `held` is optional so an earlier producer
 * that omits the field still parses; the caller treats its absence as retryable.
 */
export const GrantsLiveHeldAnswerSchema = GrantsLiveAnswerSchema.extend({
  held: z.array(GrantPairSchema).max(UTS_GRANTS_LIVE_MAX_PAIRS).optional(),
});
export type GrantsLiveHeldAnswer = z.infer<typeof GrantsLiveHeldAnswerSchema>;

const AuthorityCommon = {
  operation_id: z.uuid(),
  actor: OperationActorSchema,
  source_version: SourceVersionSchema,
};

/** The subject's primary email changed in the app (an email change, a SCIM mailbox move). */
export const EmailSyncRequestSchema = z.strictObject({
  ...AuthorityCommon,
  subject: SubjectSchema,
  primary_email: EmailSchema,
  move: z.strictObject({ kind: z.literal('unconfirmed') }).optional(),
});

const AppUserSubjectSchema = SubjectSchema.refine(
  id => !id.startsWith('uts_'),
  'an app user id never takes the uts_ prefix'
);

/** The exact legacy credential removed by Web. No replacement credential is accepted here. */
export const CredentialRemovalRequestSchema = z.strictObject({
  ...AuthorityCommon,
  subject: AppUserSubjectSchema,
  credential: z.discriminatedUnion('kind', [
    z.strictObject({
      kind: z.literal('identity'),
      provider: ProviderSchema,
      provider_subject: ProviderSubjectSchema,
    }),
    z.strictObject({ kind: z.literal('passkey'), credential_id: PasskeyCredentialIdSchema }),
  ]),
  // Current Web writers cannot attest a deliberate, target-bound Tier A downgrade.
  assurance: z.strictObject({ kind: z.literal('not_attested') }),
});
export type CredentialRemovalRequest = z.infer<typeof CredentialRemovalRequestSchema>;

/**
 * Web reset the account to sign-in by its mailbox alone: every other method and every passkey is
 * gone. UTS keeps or adds the `email` method of `primary_email` only where that address is the
 * account's own, unclaimed and usable under its domain's policy, and quarantines it otherwise.
 */
export const CredentialResetRequestSchema = z.strictObject({
  ...AuthorityCommon,
  subject: AppUserSubjectSchema,
  primary_email: EmailSchema,
});
export type CredentialResetRequest = z.infer<typeof CredentialResetRequestSchema>;

/**
 * Web relinked the account to one verified WorkOS identity: every other method is gone, and every
 * passkey too when `delete_passkeys`. UTS keeps or adds that `workos` method only where its
 * connection serves the domain of `verified_email`, that address is the account's own and no other
 * account holds the identity, and quarantines the account otherwise. A null
 * `workos_connection_id` names no proven connection (a SCIM takeover): the method can never be
 * kept, so the account is quarantined.
 */
export const WorkosRelinkRequestSchema = z.strictObject({
  ...AuthorityCommon,
  subject: AppUserSubjectSchema,
  provider_subject: ProviderSubjectSchema,
  verified_email: EmailSchema,
  workos_connection_id: WorkosIdSchema.nullable(),
  delete_passkeys: z.boolean(),
});
export type WorkosRelinkRequest = z.infer<typeof WorkosRelinkRequestSchema>;

/** The longest list of accounts a membership removal notifies. */
export const UTS_MEMBERSHIP_NOTIFY_MAX = 64;

/**
 * The subject left an organization (`removed`) or lost its owner or admin role (`demoted`) in the
 * app. `notify` names the organization's owners and admins Web read after the change: UTS keeps
 * no membership table, so it cannot find them itself.
 */
export const MembershipRemovedRequestSchema = z.strictObject({
  ...AuthorityCommon,
  subject: SubjectSchema,
  org_id: z.uuid(),
  change: z.enum(['removed', 'demoted']),
  notify: z.array(SubjectSchema).max(UTS_MEMBERSHIP_NOTIFY_MAX),
});
export type MembershipRemovedRequest = z.infer<typeof MembershipRemovedRequestSchema>;

/**
 * A domain an organization verified, as WorkOS lists it: lower-case labels of 1-63 letters, digits
 * and hyphens that neither start nor end with a hyphen, at most 253 characters in all, and a last
 * label of 2-63 letters or a punycode label (`xn--…`). The app lower-cases each domain before it
 * sends it. A domain this refuses makes a resolve request body malformed (`400`).
 */
export const SsoDomainSchema = z
  .string()
  .max(253)
  .regex(
    /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{0,58}[a-z0-9])$/
  );

/**
 * How an organization holds its members to SSO: `off` is no SSO setup, `optional` is a hosted
 * connection a member may use, and `required` refuses every other sign-in method.
 */
export const SsoEnforcementSchema = z.enum(['off', 'optional', 'required']);
export type SsoEnforcement = z.output<typeof SsoEnforcementSchema>;

/** The longest organization name an internal UTS answer carries, in UTF-16 code units. */
export const UTS_ORGANIZATION_NAME_MAX = 255;
export const UtsOrganizationNameSchema = z.string().min(1).max(UTS_ORGANIZATION_NAME_MAX);

/**
 * An organization's display name as an internal answer carries it. Postgres stores the name
 * unbounded (its `organizations_name_not_empty_check` refuses a blank one), so a name past the
 * wire bound is cut and a blank one falls back to the organization id: one pathological row must
 * not fail the whole answer at UTS.
 */
export function utsOrganizationDisplayName(name: string, organizationId: string): string {
  const trimmed = name.trim();
  const full = trimmed.length > 0 ? trimmed : organizationId;
  if (full.length <= UTS_ORGANIZATION_NAME_MAX) return full;
  const last = full.charCodeAt(UTS_ORGANIZATION_NAME_MAX - 1);
  const next = full.charCodeAt(UTS_ORGANIZATION_NAME_MAX);
  // A high surrogate followed by a low one is a single code point the cut would split, leaving a
  // lone unit the wire cannot carry; backing off one code unit keeps the name well formed.
  const splitsPair = last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff;
  return full.slice(0, splitsPair ? UTS_ORGANIZATION_NAME_MAX - 1 : UTS_ORGANIZATION_NAME_MAX);
}

export const UTS_AUTHORITY_KIND_EMAIL = 'email' as const;
export const UTS_AUTHORITY_KIND_CREDENTIAL_REMOVAL = 'credential-removal' as const;
export const UTS_AUTHORITY_KIND_CREDENTIAL_RESET = 'credential-reset' as const;
export const UTS_AUTHORITY_KIND_WORKOS_RELINK = 'workos-relink' as const;
export const UTS_AUTHORITY_KIND_MEMBERSHIP_REMOVED = 'membership-removed' as const;

/** The path segment of each authority sync: `POST /internal/authority/<kind>`. */
export const UTS_AUTHORITY_KINDS = [
  UTS_AUTHORITY_KIND_EMAIL,
  UTS_AUTHORITY_KIND_CREDENTIAL_REMOVAL,
  UTS_AUTHORITY_KIND_CREDENTIAL_RESET,
  UTS_AUTHORITY_KIND_WORKOS_RELINK,
  UTS_AUTHORITY_KIND_MEMBERSHIP_REMOVED,
] as const;
export const AuthorityKindSchema = z.enum(UTS_AUTHORITY_KINDS);
export type AuthorityKind = z.infer<typeof AuthorityKindSchema>;

/** The request schema of every authority sync, keyed exhaustively by its kind. */
export const UTS_AUTHORITY_REQUEST_SCHEMAS = {
  [UTS_AUTHORITY_KIND_EMAIL]: EmailSyncRequestSchema,
  [UTS_AUTHORITY_KIND_CREDENTIAL_REMOVAL]: CredentialRemovalRequestSchema,
  [UTS_AUTHORITY_KIND_CREDENTIAL_RESET]: CredentialResetRequestSchema,
  [UTS_AUTHORITY_KIND_WORKOS_RELINK]: WorkosRelinkRequestSchema,
  [UTS_AUTHORITY_KIND_MEMBERSHIP_REMOVED]: MembershipRemovedRequestSchema,
} as const satisfies Record<AuthorityKind, z.ZodObject>;

/** The authority kinds whose effects may leave an account needing credential recovery. */
export const UTS_CREDENTIAL_AUTHORITY_KINDS = [
  UTS_AUTHORITY_KIND_EMAIL,
  UTS_AUTHORITY_KIND_CREDENTIAL_REMOVAL,
  UTS_AUTHORITY_KIND_CREDENTIAL_RESET,
  UTS_AUTHORITY_KIND_WORKOS_RELINK,
] as const;

/**
 * `applied`, `already_applied` (the same `operation_id`, an effect that already holds, or a
 * source version older than one UTS applied) and `no_subject` are 200. `retry_later` (409,
 * `Retry-After: 30`) writes nothing, and the outbox retries it while another account still holds
 * the address, until the email sync that moves that account away arrives (deliveries of two
 * subjects' syncs can arrive in either order).
 */
export const AuthorityAnswerSchema = z.discriminatedUnion('outcome', [
  z.strictObject({
    outcome: z.enum(['applied', 'already_applied', 'no_subject']),
    operation_id: z.uuid(),
    mailbox_action: z.literal('confirm_with_existing_method').optional(),
    mailbox_move: z.literal('unconfirmed').optional(),
  }),
  z.strictObject({
    outcome: z.literal('retry_later'),
    error: z.literal('email_taken'),
    operation_id: z.uuid(),
  }),
  z.strictObject({
    outcome: z.literal('refused'),
    error: z.literal(UTS_REFUSAL_CREDENTIAL_RECOVERY_REQUIRED),
    operation_id: z.uuid(),
    mailbox_action: z.literal('assisted_recovery').optional(),
    mailbox_move: z.literal('unconfirmed').optional(),
  }),
]);

/**
 * Seconds an authority sync waits before its retry: `retry_later` is only `email_taken`, waiting
 * while another account still holds the address.
 */
export const UTS_AUTHORITY_CONFLICT_RETRY_SECONDS = 30;
export type AuthorityAnswer = z.infer<typeof AuthorityAnswerSchema>;
