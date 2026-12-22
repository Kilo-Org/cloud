import { z } from 'zod';
import { AUDIT_QUEUE_PREFIX, AuditEventSchema, type AuditEvent } from './audit';

/**
 * The C4 completion receipt (`docs/token-issuance-policy.md`, "C4 completed issuance evidence"):
 * one event per returned credential kind, once a successful response has been prepared. The relay
 * consumes it from its dedicated `credential-issuance:<environment>:<producer>` streams. Every
 * producer builds its labels from server-owned facts only, never from a credential, subject, client
 * header or signed claim.
 */
export const CREDENTIAL_ISSUANCE_TYPE = 'ai.kilo.user_credential.issued';
export const CREDENTIAL_ISSUANCE_SOURCE = 'kilo:credential-issuance:';
export const CREDENTIAL_ISSUANCE_STREAM = 'credential-issuance:';

/** The credential-issuance audit queue prefix; each producer and environment has its own queue. */
export const CREDENTIAL_ISSUANCE_QUEUE_PREFIX = `${AUDIT_QUEUE_PREFIX}-credential-issuance-`;

export const CREDENTIAL_ISSUANCE_QUEUES = {
  production: {
    web: `${CREDENTIAL_ISSUANCE_QUEUE_PREFIX}web`,
    uts: `${CREDENTIAL_ISSUANCE_QUEUE_PREFIX}uts`,
  },
  development: {
    web: `${CREDENTIAL_ISSUANCE_QUEUE_PREFIX}web-local`,
    uts: `${CREDENTIAL_ISSUANCE_QUEUE_PREFIX}uts-local`,
  },
} as const;

export const CREDENTIAL_ISSUANCE_ENVIRONMENTS = ['production', 'development'] as const;
export type CredentialIssuanceEnvironment = (typeof CREDENTIAL_ISSUANCE_ENVIRONMENTS)[number];

/** The retry dimension of a UTS authorization-code issuance receipt. */
export const CREDENTIAL_ISSUANCE_RETRIES = ['initial', 'code_retry'] as const;
export const CredentialIssuanceRetrySchema = z.enum(CREDENTIAL_ISSUANCE_RETRIES);
export type CredentialIssuanceRetry = z.infer<typeof CredentialIssuanceRetrySchema>;

/** A creation is OCSF API Activity `create` (1); a validity extension is `update` (3). */
export const CREDENTIAL_ISSUANCE_CHANGE_ACTIVITY_IDS = {
  created: 1,
  validity_extended: 3,
} as const;

export function credentialIssuanceActivityId(change: 'created' | 'validity_extended'): 1 | 3 {
  return CREDENTIAL_ISSUANCE_CHANGE_ACTIVITY_IDS[change];
}

/** The receipt `source` for one deployment environment. */
export function credentialIssuanceSource(environment: CredentialIssuanceEnvironment): string {
  return `${CREDENTIAL_ISSUANCE_SOURCE}${environment}`;
}

/** The exact stream of one producer's credential-issuance receipts. */
export function credentialIssuanceStream(
  environment: CredentialIssuanceEnvironment,
  producer: 'web' | 'uts'
): string {
  return `${CREDENTIAL_ISSUANCE_STREAM}${environment}:${producer}`;
}

/** The deployment id of the serving Vercel build, the only version a Web receipt may name. */
const WebVersion = z.string().regex(/^dpl_[a-zA-Z0-9]{16,48}$/);
const Family = z.enum(['legacy', 'uts']);
const Change = z.enum(['created', 'validity_extended']);
const Kind = z.enum(['access', 'refresh']);

/**
 * A browser session is either the legacy NextAuth cookie or the UTS BFF session, never both, and a
 * renewal extends validity while a sign-in creates it.
 */
const BrowserSessionLabels = z
  .strictObject({
    producer: z.literal('web'),
    route: z.enum(['nextauth_session', 'uts_bff_browser']),
    version: WebVersion,
    family: Family,
    kind: z.literal('browser_session'),
    flow: z.enum(['sign_in', 'renewal']),
    change: Change,
  })
  .refine(
    labels =>
      labels.family === (labels.route === 'nextauth_session' ? 'legacy' : 'uts') &&
      labels.change === (labels.flow === 'sign_in' ? 'created' : 'validity_extended'),
    { message: 'a browser session label must agree with its route and flow' }
  );

/**
 * A one-time device-code redemption creates both credentials it returns: the access token and, for
 * a client that can rotate, the refresh token. Pairing, approval and a replayed redemption are not
 * issuance and produce no receipt.
 */
const DeviceCodeLabels = z.strictObject({
  producer: z.literal('web'),
  route: z.literal('device_auth_token'),
  version: WebVersion,
  family: z.literal('legacy'),
  kind: Kind,
  flow: z.literal('device_code'),
  change: z.literal('created'),
});

/**
 * The legacy CLI poll (`GET /api/device-auth/codes/[code]`) redeems the same one-time request and
 * returns only the 30-day access token and never a refresh credential.
 */
const DeviceCodesLabels = z.strictObject({
  producer: z.literal('web'),
  route: z.literal('device_auth_codes'),
  version: WebVersion,
  family: z.literal('legacy'),
  kind: z.literal('access'),
  flow: z.literal('device_code'),
  change: z.literal('created'),
});

/** A native sign-in or ticket exchange creates the pair it returns. */
const NativeSignInLabels = z.strictObject({
  producer: z.literal('web'),
  route: z.literal('native_token'),
  version: WebVersion,
  family: z.literal('legacy'),
  kind: Kind,
  flow: z.literal('native_sign_in'),
  change: z.literal('created'),
});

/**
 * The native exchange converts an already authenticated browser session or bearer into a device
 * session pair. The credentials it returns are created, not inherited.
 */
const NativeExchangeLabels = z.strictObject({
  producer: z.literal('web'),
  route: z.literal('native_exchange'),
  version: WebVersion,
  family: z.literal('legacy'),
  kind: Kind,
  flow: z.literal('native_exchange'),
  change: z.literal('created'),
});

/**
 * A rotation extends the session's validity with a new access token and, when the store returns
 * one, a new refresh credential. Reuse of an existing refresh credential is not by itself issuance.
 */
const NativeRefreshLabels = z
  .strictObject({
    producer: z.literal('web'),
    route: z.literal('native_refresh'),
    version: WebVersion,
    family: z.literal('legacy'),
    kind: Kind,
    flow: z.literal('refresh_token'),
    change: Change,
  })
  .refine(
    labels => labels.change === (labels.kind === 'access' ? 'validity_extended' : 'created'),
    {
      message: 'a rotated access credential extends validity; a rotated refresh credential is new',
    }
  );

/**
 * Every Web C4.5/C4.6 producer. A route only names a flow the route actually performs, so an
 * unrecognized producer/flow combination cannot support a measured zero.
 */
export const WebCredentialIssuanceLabelsSchema = z.union([
  BrowserSessionLabels,
  DeviceCodeLabels,
  DeviceCodesLabels,
  NativeSignInLabels,
  NativeExchangeLabels,
  NativeRefreshLabels,
]);
export type WebCredentialIssuanceLabels = z.infer<typeof WebCredentialIssuanceLabelsSchema>;

/**
 * Every UTS C4 producer. Scope membership is supplied by the caller's registry: the deployed
 * issuer validates against its scope registry and the development fixture against its fixture
 * scopes, while the labels, route/flow, retry and change invariants stay shared.
 */
export function utsCredentialIssuanceLabelsSchema(isKnownScope: (scope: string) => boolean) {
  return z
    .strictObject({
      producer: z.literal('uts'),
      route: z.enum(['oauth_token', 'device_token']),
      version: z.uuid(),
      family: z.literal('uts'),
      kind: Kind,
      flow: z.enum(['authorization_code', 'refresh_token', 'device_code']),
      change: Change,
      scope: z.string().refine(isKnownScope).optional(),
      retry: CredentialIssuanceRetrySchema.optional(),
    })
    .refine(
      labels =>
        (labels.scope !== undefined) === (labels.kind === 'access') &&
        (labels.route === 'device_token') === (labels.flow === 'device_code') &&
        (labels.retry !== undefined) === (labels.flow === 'authorization_code') &&
        labels.change ===
          (labels.flow === 'refresh_token' && labels.kind === 'access'
            ? 'validity_extended'
            : 'created'),
      { message: 'a UTS label must agree with its kind, route, flow, retry and change' }
    );
}
export type UtsCredentialIssuanceLabels = z.infer<
  ReturnType<typeof utsCredentialIssuanceLabelsSchema>
>;

function receiptSourceSchema(environment: CredentialIssuanceEnvironment | undefined) {
  return environment === undefined
    ? AuditEventSchema.shape.source
    : z.literal(credentialIssuanceSource(environment));
}

function credentialIssuanceReceiptFields<A extends z.ZodType, I extends z.ZodType>(input: {
  environment: CredentialIssuanceEnvironment | undefined;
  actorId: I;
  attributes: A;
}) {
  return {
    source: receiptSourceSchema(input.environment),
    type: z.literal(CREDENTIAL_ISSUANCE_TYPE),
    data: z.strictObject({
      classUid: z.literal(6003),
      activityId: z.union([z.literal(1), z.literal(3)]),
      outcome: z.literal('success'),
      actor: z.strictObject({ kind: z.literal('system'), id: input.actorId }),
      attributes: input.attributes,
    }),
  };
}

function webCredentialIssuanceReceiptSchema(environment?: CredentialIssuanceEnvironment) {
  return AuditEventSchema.extend(
    credentialIssuanceReceiptFields({
      environment,
      actorId: z.literal('web'),
      attributes: WebCredentialIssuanceLabelsSchema,
    })
  ).refine(
    receipt =>
      receipt.data.activityId === credentialIssuanceActivityId(receipt.data.attributes.change),
    {
      message: 'a creation is activity 1 and a validity extension is activity 3',
    }
  );
}

const WebCredentialIssuanceReceiptSchema = webCredentialIssuanceReceiptSchema();

/** Builds and validates one UTS receipt against the shared labels and envelope contract. */
export function utsCredentialIssuanceReceiptSchema(input: {
  isKnownScope: (scope: string) => boolean;
  environment?: CredentialIssuanceEnvironment;
}) {
  return AuditEventSchema.extend(
    credentialIssuanceReceiptFields({
      environment: input.environment,
      actorId: z.literal('uts'),
      attributes: utsCredentialIssuanceLabelsSchema(input.isKnownScope),
    })
  ).refine(
    receipt =>
      receipt.data.activityId === credentialIssuanceActivityId(receipt.data.attributes.change),
    {
      message: 'a creation is activity 1 and a validity extension is activity 3',
    }
  );
}

/** Validates either Web or UTS credential-issuance receipts for the audit relay. */
export function credentialIssuanceReceiptSchema(input: {
  isKnownScope: (scope: string) => boolean;
  environment?: CredentialIssuanceEnvironment;
}) {
  return AuditEventSchema.extend(
    credentialIssuanceReceiptFields({
      environment: input.environment,
      actorId: z.enum(['web', 'uts']),
      attributes: z.union([
        WebCredentialIssuanceLabelsSchema,
        utsCredentialIssuanceLabelsSchema(input.isKnownScope),
      ]),
    })
  ).refine(
    ({ data }) =>
      data.actor.id === data.attributes.producer &&
      data.activityId === credentialIssuanceActivityId(data.attributes.change),
    { message: 'a receipt must name its producer and activity for its change' }
  );
}

/**
 * Builds one validated Web receipt. The caller supplies the server-owned labels and the response
 * preparation time. The receipt `id` is independent of the credential, so a delivery retry reuses
 * it. Throws on a label combination the contract does not define.
 */
export function webCredentialIssuanceReceipt(input: {
  environment: CredentialIssuanceEnvironment;
  labels: unknown;
  time: string;
  id: string;
}): AuditEvent {
  const labels = WebCredentialIssuanceLabelsSchema.parse(input.labels);
  return WebCredentialIssuanceReceiptSchema.parse({
    specversion: '1.0',
    id: input.id,
    source: credentialIssuanceSource(input.environment),
    type: CREDENTIAL_ISSUANCE_TYPE,
    time: input.time,
    datacontenttype: 'application/json',
    data: {
      classUid: 6003,
      activityId: credentialIssuanceActivityId(labels.change),
      outcome: 'success',
      actor: { kind: 'system', id: 'web' },
      attributes: labels,
    },
  });
}

/**
 * Builds one validated UTS receipt. The caller supplies the server-owned labels, the scope
 * registry and the response preparation time.
 */
export function utsCredentialIssuanceReceipt(input: {
  environment: CredentialIssuanceEnvironment;
  labels: unknown;
  time: string;
  id: string;
  isKnownScope: (scope: string) => boolean;
}): AuditEvent {
  const labels = utsCredentialIssuanceLabelsSchema(input.isKnownScope).parse(input.labels);
  const receipt = utsCredentialIssuanceReceiptSchema({
    isKnownScope: input.isKnownScope,
    environment: input.environment,
  }).parse({
    specversion: '1.0',
    id: input.id,
    source: credentialIssuanceSource(input.environment),
    type: CREDENTIAL_ISSUANCE_TYPE,
    time: input.time,
    datacontenttype: 'application/json',
    data: {
      classUid: 6003,
      activityId: credentialIssuanceActivityId(labels.change),
      outcome: 'success',
      actor: { kind: 'system', id: 'uts' },
      attributes: labels,
    },
  });
  const attributes: Record<string, string> = Object.fromEntries(
    Object.entries(receipt.data.attributes).filter(
      (entry): entry is [string, string] => entry[1] !== undefined
    )
  );
  return {
    ...receipt,
    data: {
      ...receipt.data,
      attributes,
    },
  };
}
