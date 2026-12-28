import { z } from 'zod';

/**
 * The user security view (design 5.13 and 8.4): recent sign-ins, live sessions, credentials and
 * security notices of the caller's account, from the identity store's read replica. The route is
 * on the issuer origin and takes a UTS access token for the `uts` audience with
 * `uts:security.read` that names its grant (`sid`).
 *
 * `device_label`, `platform`, `client_name` and `client_id` are the client's or app's own text,
 * which an attacker chooses when the event is an attack: a page renders them as escaped text,
 * never as markup or a link.
 */
export const UTS_SECURITY_PATH = '/account/security';

/** The view lists at most this many sign-ins and this many notices, newest first. */
export const UTS_SECURITY_LIST_LIMIT = 50;

/** The kinds of security notice (design 5.13), plus the two operational notices UTS sends. */
export const UTS_NOTICE_KINDS = [
  'new_device_network',
  'sign_in_method_changed',
  'primary_email_changed',
  'credential_created',
  'device_sign_in_approved',
  'ci_trust_policy_changed',
  'third_party_client_approved',
  'sessions_revoked',
  'suspicious_sign_in',
  'sign_in_code_stopped',
  'bot_key_flagged',
  'credential_leaked',
] as const;
export const UtsNoticeKindSchema = z.enum(UTS_NOTICE_KINDS);
export type UtsNoticeKind = z.infer<typeof UtsNoticeKindSchema>;

/** The credential kinds a `credential_created` notice and its audit event describe. */
export const UTS_CREDENTIAL_NOTICE_KINDS = ['pat', 'bot_key', 'oidc_policy'] as const;
export const UtsCredentialNoticeKindSchema = z.enum(UTS_CREDENTIAL_NOTICE_KINDS);
export type UtsCredentialNoticeKind = z.infer<typeof UtsCredentialNoticeKindSchema>;

/** The JSON identifier field each credential's audit event and notice details carry. */
export const UTS_CREDENTIAL_ID_FIELDS = {
  pat: 'patId',
  bot_key: 'botKeyId',
  oidc_policy: 'policyId',
} as const satisfies Record<UtsCredentialNoticeKind, string>;

/** Each `credential_created` event kind paired with the credential kind it describes. */
export const UTS_CREDENTIAL_CREATED_NOTICE_KINDS = {
  pat_created: 'pat',
  bot_key_created: 'bot_key',
  oidc_policy_created: 'oidc_policy',
} as const satisfies Record<`${UtsCredentialNoticeKind}_created`, UtsCredentialNoticeKind>;
export type UtsCredentialCreatedNoticeKind = keyof typeof UTS_CREDENTIAL_CREATED_NOTICE_KINDS;
export const UtsCredentialCreatedNoticeKindSchema = z.enum(
  Object.keys(UTS_CREDENTIAL_CREATED_NOTICE_KINDS) as [
    UtsCredentialCreatedNoticeKind,
    ...UtsCredentialCreatedNoticeKind[],
  ]
);

const Timestamp = z.iso.datetime();

/** Approximate place of a sign-in or session, derived from its network; never the address. */
export const ApproximateNetworkSchema = z.strictObject({
  asn: z.number().int().positive().nullable(),
  country: z
    .string()
    .regex(/^[A-Z]{2}$/)
    .nullable(),
  city: z.string().max(128).nullable(),
});

export const SecuritySignInSchema = z.strictObject({
  id: z.uuid(),
  signed_in_at: Timestamp,
  session_kind: z.enum(['browser', 'device']),
  device_label: z.string().nullable(),
  platform: z.string().nullable(),
  methods: z.array(z.string()),
  network: ApproximateNetworkSchema,
  new_device: z.boolean(),
  new_network: z.boolean(),
});

export const SecuritySessionSchema = z.strictObject({
  id: z.uuid(),
  kind: z.enum(['browser', 'device']),
  /** `desktop` or `mobile` for a device session; null for a browser session. */
  client_class: z.enum(['desktop', 'mobile']).nullable(),
  device_label: z.string().nullable(),
  platform: z.string().nullable(),
  signed_in_at: Timestamp,
  last_seen_at: Timestamp,
  methods: z.array(z.string()),
  network: ApproximateNetworkSchema,
});

export const SecurityCredentialsSchema = z.strictObject({
  passkeys: z.array(
    z.strictObject({
      id: z.uuid(),
      name: z.string(),
      backed_up: z.boolean(),
      added_at: Timestamp,
      last_used_at: Timestamp.nullable(),
    })
  ),
  sign_in_methods: z.array(
    z.strictObject({
      id: z.uuid(),
      provider: z.string(),
      added_at: Timestamp,
      last_used_at: Timestamp.nullable(),
    })
  ),
  pats: z.array(
    z.strictObject({
      id: z.uuid(),
      name: z.string(),
      audience: z.string(),
      scope: z.string(),
      last_four: z.string(),
      created_at: Timestamp,
      expires_at: Timestamp,
      last_used_at: Timestamp.nullable(),
    })
  ),
  third_party_clients: z.array(
    z.strictObject({
      id: z.uuid(),
      client_id: z.string(),
      client_name: z.string(),
      scopes: z.array(z.string()),
      granted_at: Timestamp,
    })
  ),
  ci_trust_policies: z.array(
    z.strictObject({
      id: z.uuid(),
      repository: z.string(),
      audience: z.string(),
      scopes: z.array(z.string()),
      created_at: Timestamp,
    })
  ),
});

/** The out-of-band channels of a notice, in the order they are tried. */
export const UTS_NOTICE_OUT_OF_BAND_CHANNELS = ['push', 'email'] as const;
export type UtsNoticeOutOfBandChannel = (typeof UTS_NOTICE_OUT_OF_BAND_CHANNELS)[number];

/** Every channel a notice can use, including the in-app notice the security page shows. */
export const UTS_NOTICE_CHANNELS = [...UTS_NOTICE_OUT_OF_BAND_CHANNELS, 'in_app'] as const;
export type UtsNoticeChannel = (typeof UTS_NOTICE_CHANNELS)[number];

/** Delivery rounds a notice gets at most (design 5.13). */
export const UTS_NOTICE_DELIVERY_MAX_ROUNDS = 3;

/** How one channel attempt of a notice can end. */
export const UTS_NOTICE_ATTEMPT_OUTCOMES = [
  'sent',
  'no_target',
  'not_configured',
  'retryable_failure',
  'permanent_failure',
] as const;
export type UtsNoticeAttemptOutcome = (typeof UTS_NOTICE_ATTEMPT_OUTCOMES)[number];

/** Outcomes that settle a channel for the notice; only `retryable_failure` does not. */
export const UTS_NOTICE_SETTLED_ATTEMPT_OUTCOMES = [
  'sent',
  'no_target',
  'not_configured',
  'permanent_failure',
] as const;
export type UtsNoticeSettledAttemptOutcome = (typeof UTS_NOTICE_SETTLED_ATTEMPT_OUTCOMES)[number];

/** How a notice's delivery stands. */
export const UTS_NOTICE_DELIVERY_STATES = ['pending', 'sending', 'delivered', 'failed'] as const;

/** One channel tried for a notice: push, then email, in each delivery round. */
export const SecurityNoticeAttemptSchema = z.strictObject({
  round: z.number().int().min(1).max(UTS_NOTICE_DELIVERY_MAX_ROUNDS),
  channel: z.enum(UTS_NOTICE_OUT_OF_BAND_CHANNELS),
  outcome: z.enum(UTS_NOTICE_ATTEMPT_OUTCOMES),
  attempted_at: Timestamp,
});

export const SecurityNoticeSchema = z.strictObject({
  id: z.uuid(),
  kind: UtsNoticeKindSchema,
  created_at: Timestamp,
  /** The same words the push and email carry; plain text without links. */
  title: z.string(),
  text: z.string(),
  delivery: z.enum(UTS_NOTICE_DELIVERY_STATES),
  attempts: z.array(SecurityNoticeAttemptSchema),
});

export const SecurityViewSchema = z.strictObject({
  sign_ins: z.array(SecuritySignInSchema).max(UTS_SECURITY_LIST_LIMIT),
  sessions: z.array(SecuritySessionSchema),
  credentials: SecurityCredentialsSchema,
  notices: z.array(SecurityNoticeSchema).max(UTS_SECURITY_LIST_LIMIT),
});
export type SecurityView = z.infer<typeof SecurityViewSchema>;
