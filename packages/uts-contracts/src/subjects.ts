import { z } from 'zod';
import {
  ImportContinuityAttestationSchema,
  importContinuityProvider,
} from './account-import-continuity';
import { UTS_OAUTH_PROVIDERS } from './signin-methods';

/**
 * Subject operations, identity import and authority sync (design 5.2, 5.6). The web app and Workers
 * tell UTS about authority writes the app still owns: a block, a deletion, a recovery, an ended
 * session set, a primary email, an organization's SSO setup and a membership. UTS also hands the
 * app one event of its own, `user.created`, for each account a UTS sign-in creates.
 *
 * Workers call the mint Worker's named entrypoint `SubjectRevocation` with the bodies below. The
 * web app calls `POST <issuer>/internal/...` with `Authorization: Bearer <STS token>`, audience
 * `uts` and the scope of the route; each STS token carries one scope.
 */

/** Every STS token for these routes names this audience. */
export const UTS_INTERNAL_AUDIENCE = 'uts';

/**
 * The workloads whose STS tokens these routes accept. The STS policy decides which workload may
 * mint each scope; UTS checks the workload again, so a policy mistake cannot widen it.
 */
export const UTS_INTERNAL_WORKLOADS = ['web'] as const;

/** The mint Worker's named entrypoint for Worker callers, bound with `props.caller`. */
export const UTS_SUBJECT_REVOCATION_ENTRYPOINT = 'SubjectRevocation';

export const UTS_SUBJECT_OPERATIONS_PATH_PREFIX = '/internal/subjects/';
export const UTS_ACCOUNT_IMPORT_PATH = '/internal/accounts/import';
export const UTS_IMPORT_REPLAY_HEADER = 'UTS-Import-Replay';
export const UTS_EXACT_PORTABLE_REPLAY = 'exact_active_portable';
export type ImportReplayMode = typeof UTS_EXACT_PORTABLE_REPLAY;
export const UTS_AUTHORITY_PATH_PREFIX = '/internal/authority/';
export const UTS_UNCONFIRMED_MAILBOX_PATH = `${UTS_AUTHORITY_PATH_PREFIX}email-unconfirmed`;
export const UTS_APP_EVENTS_READ_PATH = '/internal/app-events/read';
export const UTS_APP_EVENTS_ACK_PATH = '/internal/app-events/ack';

/** `operation_id` is kept this long; a repeat within it answers `already_applied`. */
export const UTS_OPERATION_ID_RETENTION_DAYS = 7;

/** `unblock` is refused while the block is younger than this. */
export const UTS_UNBLOCK_MIN_BLOCK_AGE_SECONDS = 60;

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
export const SubjectOperationSchema = z.enum([
  'revoke',
  'unblock',
  'end-browser-sessions',
  'end-device-sessions',
  'revoke-api-credentials',
]);
export type SubjectOperation = z.infer<typeof SubjectOperationSchema>;

/** Each subject operation's RPC method, its STS scope and the reasons it accepts. */
export const UTS_SUBJECT_OPERATIONS = {
  revoke: {
    method: 'revokeSubject',
    scope: 'uts:subjects.revoke',
    reasons: ['access_block', 'account_recovery', 'account_reset', 'account_deleted'],
  },
  unblock: {
    method: 'unblockSubject',
    scope: 'uts:subjects.revoke',
    reasons: ['access_unblock'],
  },
  'end-browser-sessions': {
    method: 'endBrowserSessions',
    scope: 'uts:browser-sessions.end',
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
    method: 'endDeviceSessions',
    scope: 'uts:device-sessions.end',
    reasons: ['apple_consent_revoked'],
  },
  'revoke-api-credentials': {
    method: 'revokeApiCredentials',
    scope: 'uts:api-credentials.revoke',
    reasons: ['staff_api_reset'],
  },
} as const satisfies Record<
  SubjectOperation,
  { method: string; scope: string; reasons: readonly [string, ...string[]] }
>;

/** Whether `reason` is one the operation accepts; any other is `reason_not_allowed`. */
export function reasonAllowed(operation: SubjectOperation, reason: string): boolean {
  const reasons: readonly string[] = UTS_SUBJECT_OPERATIONS[operation].reasons;
  return reasons.includes(reason);
}

/**
 * The body of every subject operation, over HTTPS and RPC alike. `reason` is checked against the
 * operation after this parse, so an unknown reason is `409 reason_not_allowed`, not `400`.
 */
export const SubjectOperationRequestSchema = z.strictObject({
  operation_id: z.uuid(),
  subject: SubjectSchema,
  reason: z.string().regex(/^[a-z_]{1,64}$/),
  actor: OperationActorSchema,
  source_version: SourceVersionSchema,
});
export type SubjectOperationRequest = z.infer<typeof SubjectOperationRequestSchema>;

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
      error: 'account_deleted' | 'reason_not_allowed' | 'credential_recovery_required';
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
    error: z.enum(['account_deleted', 'reason_not_allowed', 'credential_recovery_required']),
  }),
]);
export type SubjectOperationAnswer = z.infer<typeof SubjectOperationAnswerSchema>;

/** The Worker RPC surface of `SubjectRevocation`; each method takes the request body above. */
export type SubjectRevocationRpc = {
  [Operation in SubjectOperation as (typeof UTS_SUBJECT_OPERATIONS)[Operation]['method']]: (
    request: unknown
  ) => Promise<SubjectOperationResult>;
};

const ProviderSchema = z.enum([...UTS_OAUTH_PROVIDERS, 'workos', 'email']);
const ProviderSubjectSchema = z.string().min(1).max(512);
const PastTimeSchema = z.iso.datetime({ offset: true });
const Base64UrlSchema = z.string().regex(/^[A-Za-z0-9_-]+$/);
const PasskeyCredentialIdSchema = Base64UrlSchema.min(22).max(1364);
const EmailSchema = z
  .string()
  .max(320)
  .regex(/^[^@\s]+@[^@\s]+$/)
  .refine(value => value === value.toLowerCase(), 'a lower-case address');
const WorkosIdSchema = z.string().min(1).max(255);
export const OrgRoleSchema = z.enum(['owner', 'admin', 'member', 'billing_manager']);

/**
 * One provider identity the app verified. `workos_connection_id` names the WorkOS connection of a
 * `workos` identity and nothing else; the connection must already be synced
 * (`sso-organization`). `linked_at` is when the app linked it, so the 24-hour cooling-off of a
 * new method (design 5.11) does not start again at import.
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
 * an assertion, so a value that is not a strict RFC 9562 UUID is recorded as none rather than
 * refusing the credential. Enrollment and import both apply this rule.
 */
export const PasskeyAaguidSchema = z.uuid().nullable();

export function aaguidOrNull(value: string | null): string | null {
  return PasskeyAaguidSchema.safeParse(value).data ?? null;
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
export const SsoAuthoritySchema = z.strictObject({
  app_organization_id: z.uuid(),
  workos_organization_id: WorkosIdSchema,
  workos_connection_id: WorkosIdSchema,
  role: OrgRoleSchema,
});

/** `POST /internal/accounts/import`, scope `uts:accounts.import`; idempotent by `app_user_id`. */
export const AccountImportRequestSchema = z
  .strictObject({
    app_user_id: SubjectSchema.refine(
      id => !id.startsWith('uts_'),
      'an app user id never takes the uts_ prefix'
    ),
    primary_email: EmailSchema,
    status: z.enum(['active', 'blocked']),
    verified_identities: z.array(ImportedIdentitySchema).max(32),
    sso_authority: SsoAuthoritySchema.nullable(),
    passkeys: z.array(ImportedPasskeySchema).max(16),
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
export type AccountImportRequest = z.infer<typeof AccountImportRequestSchema>;

export const UTS_WEB_MIRROR_PASSKEY_LIMIT = 18;
export const WebMirrorImportRequestSchema = z.union([
  AccountImportRequestSchema.safeExtend({
    mode: z.literal('web_mirror'),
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

export function canAttestPortableImport(snapshot: AccountImportRequest): boolean {
  return (
    snapshot.status === 'active' &&
    snapshot.verified_identities.every(
      identity => identity.legacy_provider_subject === undefined
    ) &&
    snapshot.verified_identities.some(
      identity => identity.verified_email === snapshot.primary_email
    )
  );
}

/**
 * `imported` and `already_imported` are 200. `retry_later` (409 with `Retry-After`) means the SSO
 * connection is not synced yet. `refused` (409) is final for this snapshot: `deleted` (the subject
 * was deleted; it never comes back), `stale` (an operation with a newer source version reached
 * UTS first: read the account again and import the new snapshot), or a conflict with another
 * account (`identity_taken`, `email_taken`, `passkey_taken`) or with the synced SSO setup
 * (`sso_authority_mismatch`).
 * `credential_recovery_required` needs a recovery path, not a retry of the same snapshot.
 * A portable replay attests exact credential inclusion, not full reconciliation.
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
    replay_attestation: z.literal(UTS_EXACT_PORTABLE_REPLAY).optional(),
  }),
  z.strictObject({ outcome: z.literal('retry_later'), error: z.literal('sso_connection_unknown') }),
  z.strictObject({
    outcome: z.literal('refused'),
    error: z.enum([
      'deleted',
      'stale',
      'mirror_conflict',
      'credential_recovery_required',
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
export const UTS_AUTHORITY_SCOPE = 'uts:authority.sync';
export const UTS_ACCOUNT_IMPORT_SCOPE = 'uts:accounts.import';
export const UTS_APP_EVENTS_SCOPE = 'uts:app-events.read';

/**
 * `POST /internal/accounts/check`, scope `uts:accounts.read`: whether UTS holds an account with
 * exactly the given id. It reads the read replica's `uts_read.accounts` view, so it reports what
 * the replica has applied; a replica that cannot answer fails the route (503/500) rather than
 * answering `exists: false`.
 */
export const UTS_ACCOUNT_CHECK_PATH = '/internal/accounts/check';
export const UTS_ACCOUNT_EMAIL_EXISTS_PATH = '/internal/accounts/email-exists';
export const UTS_ACCOUNT_EMAIL_RESERVED_PATH = '/internal/accounts/email-reserved';
export const UTS_ACCOUNT_CHECK_SCOPE = 'uts:accounts.read';

export const AccountCheckRequestSchema = z.strictObject({ app_user_id: SubjectSchema });
export type AccountCheckRequest = z.infer<typeof AccountCheckRequestSchema>;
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
export const UTS_GRANTS_LIVE_SCOPE = 'uts:grants.live.read';
export const UTS_GRANTS_LIVE_WORKLOADS = ['notifications', 'web'] as const;
export const UTS_GRANTS_LIVE_MAX_PAIRS = 200;

export const GrantPairSchema = z.strictObject({ user_id: SubjectSchema, sid: z.uuid() });
export type GrantPair = z.infer<typeof GrantPairSchema>;

export const GrantsLiveRequestSchema = z.strictObject({
  pairs: z.array(GrantPairSchema).min(1).max(UTS_GRANTS_LIVE_MAX_PAIRS),
});
export type GrantsLiveRequest = z.infer<typeof GrantsLiveRequestSchema>;

/** The live subset of the asked pairs, each exactly as asked. */
export const GrantsLiveAnswerSchema = z.strictObject({
  live: z.array(GrantPairSchema).max(UTS_GRANTS_LIVE_MAX_PAIRS),
});
export type GrantsLiveAnswer = z.infer<typeof GrantsLiveAnswerSchema>;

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

export const MembershipRepairSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('missing') }),
  z.strictObject({ kind: z.literal('role'), source_version: SourceVersionSchema }),
]);
export type MembershipRepair = z.infer<typeof MembershipRepairSchema>;

/** A membership was added, changed (`role`) or removed (`role: null`). */
export const MembershipSyncRequestSchema = z.strictObject({
  ...AuthorityCommon,
  subject: SubjectSchema,
  app_organization_id: z.uuid(),
  role: OrgRoleSchema.nullable(),
  repair: MembershipRepairSchema.optional(),
});

export const UTS_MEMBERSHIP_PROJECTION_PATH = '/internal/authority/membership-projection';
export const UTS_MEMBERSHIP_PROJECTION_LIMIT = 64;
export const MembershipProjectionRequestSchema = z.strictObject({
  subject: SubjectSchema,
  organization_ids: z.array(z.uuid().toLowerCase()).min(1).max(UTS_MEMBERSHIP_PROJECTION_LIMIT),
});
export type MembershipProjectionRequest = z.infer<typeof MembershipProjectionRequestSchema>;

export const MembershipProjectionAnswerSchema = z.discriminatedUnion('outcome', [
  z.strictObject({ outcome: z.literal('absent') }),
  z.strictObject({ outcome: z.literal('inactive') }),
  z.strictObject({
    outcome: z.literal('active'),
    memberships: z
      .array(
        z.strictObject({
          organization_id: z.uuid(),
          role: OrgRoleSchema,
          status: z.enum(['active', 'removed']),
          source_version: SourceVersionSchema,
        })
      )
      .max(UTS_MEMBERSHIP_PROJECTION_LIMIT),
  }),
]);
export type MembershipProjectionAnswer = z.infer<typeof MembershipProjectionAnswerSchema>;

/** The exact legacy credential removed by Web. No replacement credential is accepted here. */
export const CredentialRemovalRequestSchema = z.strictObject({
  ...AuthorityCommon,
  subject: SubjectSchema.refine(
    id => !id.startsWith('uts_'),
    'an app user id never takes the uts_ prefix'
  ),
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
 * A domain an organization verified, as WorkOS lists it: lower-case labels of 1-63 letters, digits
 * and hyphens that neither start nor end with a hyphen, at most 253 characters in all, and a last
 * label of 2-63 letters or a punycode label (`xn--…`). The app lower-cases each domain before it
 * sends it. One domain this refuses refuses the organization's whole sync (`400`).
 */
export const SsoDomainSchema = z
  .string()
  .max(253)
  .regex(
    /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{0,58}[a-z0-9])$/
  );

/**
 * An organization's SSO setup: the WorkOS organization whose `externalId` is this app
 * organization, its connections (a connection left out becomes inactive), its verified domains
 * (the set replaces the organization's domains; a domain left out is deleted), and the SSO policy.
 * `source_version` is the organization's own authority version.
 */
export const SsoOrganizationSyncRequestSchema = z.strictObject({
  operation_id: z.uuid(),
  actor: OperationActorSchema,
  source_version: SourceVersionSchema,
  app_organization_id: z.uuid(),
  workos_organization_id: WorkosIdSchema,
  workos_connection_ids: z
    .array(WorkosIdSchema)
    .max(16)
    .refine(ids => new Set(ids).size === ids.length, 'each connection once'),
  verified_domains: z
    .array(SsoDomainSchema)
    .max(100)
    .refine(domains => new Set(domains).size === domains.length, 'each domain once'),
  enforcement: z.enum(['off', 'optional', 'required']),
});

/** The path segment of each authority sync: `POST /internal/authority/<kind>`. */
export const AuthorityKindSchema = z.enum([
  'email',
  'membership',
  'sso-organization',
  'credential-removal',
]);
export type AuthorityKind = z.infer<typeof AuthorityKindSchema>;

/**
 * `applied`, `already_applied` (the same `operation_id`, an effect that already holds, or a
 * source version older than one UTS applied) and `no_subject` are 200. `retry_later` (409,
 * `Retry-After: 30`) writes nothing, and the outbox retries it: with `connection_conflict`, a
 * WorkOS connection is still active in another organization; with `domain_conflict`, a domain is
 * still verified by another organization (each until that organization's sync releases it); with
 * `email_taken`, another account still holds the address, until the email sync that moves that
 * account away arrives (deliveries of two subjects' syncs can arrive in either order).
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
    error: z.enum(['connection_conflict', 'domain_conflict', 'email_taken']),
    operation_id: z.uuid(),
  }),
  z.strictObject({
    outcome: z.literal('refused'),
    error: z.literal('credential_recovery_required'),
    operation_id: z.uuid(),
    mailbox_action: z.literal('assisted_recovery').optional(),
    mailbox_move: z.literal('unconfirmed').optional(),
  }),
]);

/**
 * Seconds an authority sync waits before its retry: for another organization to release a
 * connection or a domain, or for another account to release an address.
 */
export const UTS_AUTHORITY_CONFLICT_RETRY_SECONDS = 30;
export type AuthorityAnswer = z.infer<typeof AuthorityAnswerSchema>;

/**
 * The event UTS writes, in the statement that creates the account, for every account a UTS
 * sign-in creates (`uts_` ids only; an imported account already has its app row). The app creates
 * its user row with `account.id` as the user id, so the account's `sub` names the same user in
 * both places. The app applies it idempotently by `account.id` and acknowledges `event_id`.
 */
export const AppUserCreatedEventSchema = z.strictObject({
  event_id: z.uuid(),
  type: z.literal('user.created'),
  occurred_at: z.iso.datetime(),
  account: z.strictObject({
    id: z.string().regex(UTS_CREATED_ACCOUNT_ID),
    primary_email: EmailSchema,
  }),
});
export type AppUserCreatedEvent = z.infer<typeof AppUserCreatedEventSchema>;

/** `POST /internal/app-events/read`: the oldest unacknowledged events, at most `limit`. */
export const AppEventsReadRequestSchema = z.strictObject({
  limit: z.number().int().min(1).max(100),
});
export const AppEventsReadAnswerSchema = z.strictObject({
  events: z.array(AppUserCreatedEventSchema).max(100),
});

/** `POST /internal/app-events/ack`: acknowledged events leave the outbox; unknown ids count 0. */
export const AppEventsAckRequestSchema = z.strictObject({
  event_ids: z.array(z.uuid()).min(1).max(100),
});
export const AppEventsAckAnswerSchema = z.strictObject({
  acknowledged: z.number().int().min(0).max(100),
});
