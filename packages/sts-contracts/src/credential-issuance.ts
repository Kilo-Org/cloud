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

export type CredentialIssuanceProducer = 'web' | 'uts';
/** Looks up a UTS scope in the caller's registry (deployed or development). */
export type CredentialIssuanceScopeLookup = (scope: string) => boolean;

/**
 * UTS credential labels. Access credentials name the issued scope (looked up through the injected
 * predicate so this package never imports `@kilocode/uts-contracts`), refresh credentials do not.
 */
export function utsCredentialIssuanceLabelsSchema(isValidUtsScope: CredentialIssuanceScopeLookup) {
  const base = {
    producer: z.literal('uts'),
    route: z.enum(['oauth_token', 'device_token']),
    version: z.uuid(),
    family: z.literal('uts'),
    flow: z.enum(['authorization_code', 'refresh_token', 'device_code']),
    retry: z.enum(['initial', 'code_retry']).optional(),
  };
  return z
    .discriminatedUnion('kind', [
      z.strictObject({
        ...base,
        kind: z.literal('access'),
        change: Change,
        scope: z.string().refine(isValidUtsScope),
      }),
      z.strictObject({
        ...base,
        kind: z.literal('refresh'),
        change: z.literal('created'),
      }),
    ])
    .refine(
      labels =>
        (labels.route === 'device_token') === (labels.flow === 'device_code') &&
        (labels.retry !== undefined) === (labels.flow === 'authorization_code') &&
        labels.change ===
          (labels.flow === 'refresh_token' && labels.kind === 'access'
            ? 'validity_extended'
            : 'created'),
      { message: 'UTS credential labels must agree with their route, flow, and change' }
    );
}
export type UtsCredentialIssuanceLabels = z.infer<
  ReturnType<typeof utsCredentialIssuanceLabelsSchema>
>;

/**
 * The canonical credential-issuance receipt schema for both producers. The actor must match the
 * label producer and the activity must name creation (1) or validity extension (3).
 */
export function credentialIssuanceReceiptSchema(isValidUtsScope: CredentialIssuanceScopeLookup) {
  return AuditEventSchema.extend({
    type: z.literal(CREDENTIAL_ISSUANCE_TYPE),
    data: z.strictObject({
      classUid: z.literal(6003),
      activityId: z.union([z.literal(1), z.literal(3)]),
      outcome: z.literal('success'),
      actor: z.strictObject({ kind: z.literal('system'), id: z.enum(['web', 'uts']) }),
      attributes: z.union([
        WebCredentialIssuanceLabelsSchema,
        utsCredentialIssuanceLabelsSchema(isValidUtsScope),
      ]),
    }),
  }).refine(({ data }) => {
    const { actor, attributes: labels, activityId } = data;
    return actor.id === labels.producer && activityId === (labels.change === 'created' ? 1 : 3);
  });
}

export function isCredentialIssuanceReceipt(
  event: unknown,
  producer: CredentialIssuanceProducer,
  isValidUtsScope: CredentialIssuanceScopeLookup
): boolean {
  const receipt = credentialIssuanceReceiptSchema(isValidUtsScope).safeParse(event);
  return receipt.success && receipt.data.data.attributes.producer === producer;
}

const WebCredentialIssuanceReceiptSchema = AuditEventSchema.extend({
  type: z.literal(CREDENTIAL_ISSUANCE_TYPE),
  data: z.strictObject({
    classUid: z.literal(6003),
    activityId: z.union([z.literal(1), z.literal(3)]),
    outcome: z.literal('success'),
    actor: z.strictObject({ kind: z.literal('system'), id: z.literal('web') }),
    attributes: WebCredentialIssuanceLabelsSchema,
  }),
}).refine(
  receipt => receipt.data.activityId === (receipt.data.attributes.change === 'created' ? 1 : 3),
  {
    message: 'a creation is activity 1 and a validity extension is activity 3',
  }
);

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
    source: `${CREDENTIAL_ISSUANCE_SOURCE}${input.environment}`,
    type: CREDENTIAL_ISSUANCE_TYPE,
    time: input.time,
    datacontenttype: 'application/json',
    data: {
      classUid: 6003,
      activityId: labels.change === 'created' ? 1 : 3,
      outcome: 'success',
      actor: { kind: 'system', id: 'web' },
      attributes: labels,
    },
  });
}

/**
 * Builds one validated UTS receipt, using the caller's scope lookup. The receipt `id` is
 * independent of the credential, so a delivery retry reuses it.
 */
export function utsCredentialIssuanceReceipt(input: {
  environment: CredentialIssuanceEnvironment;
  labels: unknown;
  time: string;
  id: string;
  isValidUtsScope: CredentialIssuanceScopeLookup;
}): AuditEvent {
  const labels = utsCredentialIssuanceLabelsSchema(input.isValidUtsScope).parse(input.labels);
  // Accept an explicitly undefined `retry` as absent, but never carry that undefined value into
  // the audit event attributes, whose values must be defined.
  const { retry, ...attributes } = labels;
  const receipt: AuditEvent = {
    specversion: '1.0',
    id: input.id,
    source: `${CREDENTIAL_ISSUANCE_SOURCE}${input.environment}`,
    type: CREDENTIAL_ISSUANCE_TYPE,
    time: input.time,
    datacontenttype: 'application/json',
    data: {
      classUid: 6003,
      activityId: labels.change === 'created' ? 1 : 3,
      outcome: 'success',
      actor: { kind: 'system', id: 'uts' },
      attributes: retry === undefined ? attributes : { ...attributes, retry },
    },
  };
  credentialIssuanceReceiptSchema(input.isValidUtsScope).parse(receipt);
  return receipt;
}
