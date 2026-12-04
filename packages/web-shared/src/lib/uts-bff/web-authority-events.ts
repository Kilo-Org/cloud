import {
  CredentialRemovalRequestSchema,
  EmailSyncRequestSchema,
  MembershipSyncRequestSchema,
  OperationActorSchema,
  SsoOrganizationSyncRequestSchema,
  SubjectOperationRequestSchema,
  UTS_SUBJECT_OPERATIONS,
  type SubjectOperation,
} from '@kilocode/uts-contracts';
import { z } from 'zod';
import { webAccountCopyEnabled } from './account-import-config';

const common = { operation_id: true, subject: true, source_version: true } as const;

const ssoAuthorityIntentShape = z.strictObject({
  actor: OperationActorSchema,
  domains: z.array(z.string()),
  released: z.boolean(),
  organizationDeleted: z.literal(true).optional(),
  workosOrganizationId: z.string().optional(),
});

const legacySsoAuthorityIntentShape = z.strictObject({
  actor: OperationActorSchema,
  domain: z.string().nullable(),
  released: z.boolean(),
  organizationDeleted: z.literal(true).optional(),
  workosOrganizationId: z.string().optional(),
});

export type SsoAuthorityIntent = z.infer<typeof ssoAuthorityIntentShape>;
export type SsoAuthorityIntentInput =
  | z.input<typeof ssoAuthorityIntentShape>
  | z.input<typeof legacySsoAuthorityIntentShape>;

/**
 * Reads the intent shape this deployment enqueues and the single-domain shape
 * the previous deployment left queued: `{ domain }` becomes `{ domains }`.
 */
function normalizeSsoAuthorityIntent(input: unknown): unknown {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return input;
  const record = input as Record<string, unknown>;
  if (!('domain' in record) || 'domains' in record) return input;
  const { domain, ...rest } = record;
  return { ...rest, domains: typeof domain === 'string' ? [domain] : [] };
}

export const ssoAuthorityIntentSchema = z.preprocess(
  normalizeSsoAuthorityIntent,
  ssoAuthorityIntentShape
);

export const webAuthorityPayloads = {
  revoke: SubjectOperationRequestSchema.omit(common).extend({
    reason: z.enum(UTS_SUBJECT_OPERATIONS.revoke.reasons),
  }),
  unblock: SubjectOperationRequestSchema.omit(common).extend({
    reason: z.enum(UTS_SUBJECT_OPERATIONS.unblock.reasons),
  }),
  'end-browser-sessions': SubjectOperationRequestSchema.omit(common).extend({
    reason: z.enum(UTS_SUBJECT_OPERATIONS['end-browser-sessions'].reasons),
  }),
  'end-device-sessions': SubjectOperationRequestSchema.omit(common).extend({
    reason: z.enum(UTS_SUBJECT_OPERATIONS['end-device-sessions'].reasons),
  }),
  'revoke-api-credentials': SubjectOperationRequestSchema.omit(common).extend({
    reason: z.enum(UTS_SUBJECT_OPERATIONS['revoke-api-credentials'].reasons),
  }),
  email: EmailSyncRequestSchema.omit(common),
  membership: MembershipSyncRequestSchema.omit(common),
  'credential-removal': CredentialRemovalRequestSchema.omit(common),
  'sso-organization': z.union([
    SsoOrganizationSyncRequestSchema.omit({
      operation_id: true,
      source_version: true,
      app_organization_id: true,
    }),
    ssoAuthorityIntentShape,
    legacySsoAuthorityIntentShape,
  ]),
};

type WebAuthorityKind = keyof typeof webAuthorityPayloads;
export type WebAuthorityEvent = {
  [Kind in WebAuthorityKind]: { kind: Kind; body: z.input<(typeof webAuthorityPayloads)[Kind]> };
}[WebAuthorityKind];

export function legacyWebAuthorityEnabled(): boolean {
  return (
    process.env.UTS_WEB_AUTHORITY_SCRUB === 'on' && process.env.UTS_WEB_AUTHORITY_OUTBOX === 'on'
  );
}

export function webAuthorityEnabled(): boolean {
  return webAccountCopyEnabled() || legacyWebAuthorityEnabled();
}

export function isSubjectOperation(kind: WebAuthorityKind): kind is SubjectOperation {
  return Object.hasOwn(UTS_SUBJECT_OPERATIONS, kind);
}

export function invalidatesWebAccountCopy(
  event: WebAuthorityEvent & { invalidates?: boolean }
): boolean {
  if (event.invalidates) return true;
  switch (event.kind) {
    case 'revoke':
    case 'end-browser-sessions':
    case 'end-device-sessions':
    case 'revoke-api-credentials':
    case 'credential-removal':
      return true;
    case 'email':
      return event.body.move?.kind === 'unconfirmed';
    case 'membership':
      return event.body.role === null;
    default:
      return false;
  }
}
