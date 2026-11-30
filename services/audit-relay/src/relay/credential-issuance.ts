import { AuditEventSchema } from '@kilocode/sts-contracts';
import { utsScopeEntry } from '@kilocode/uts-contracts';
import { z } from 'zod';

export const CREDENTIAL_ISSUANCE_TYPE = 'ai.kilo.user_credential.issued';
export const CREDENTIAL_ISSUANCE_SOURCE = 'kilo:credential-issuance:';
export const CREDENTIAL_ISSUANCE_STREAM = 'credential-issuance:';

const change = z.enum(['created', 'validity_extended']);
const UtsLabels = z.strictObject({
  producer: z.literal('uts'),
  route: z.enum(['oauth_token', 'device_token']),
  version: z.uuid(),
  family: z.literal('uts'),
  kind: z.enum(['access', 'refresh']),
  flow: z.enum(['authorization_code', 'refresh_token', 'device_code']),
  change,
  scope: z
    .string()
    .refine(scope => utsScopeEntry(scope) !== null)
    .optional(),
  retry: z.enum(['initial', 'code_retry']).optional(),
});

const WebLabels = z.strictObject({
  producer: z.literal('web'),
  route: z.enum(['nextauth_session', 'uts_bff_browser']),
  version: z.string().regex(/^dpl_[a-zA-Z0-9]{16,48}$/),
  family: z.enum(['legacy', 'uts']),
  kind: z.literal('browser_session'),
  flow: z.enum(['sign_in', 'renewal']),
  change,
});

const ReceiptSchema = AuditEventSchema.extend({
  type: z.literal(CREDENTIAL_ISSUANCE_TYPE),
  data: z.strictObject({
    classUid: z.literal(6003),
    activityId: z.union([z.literal(1), z.literal(3)]),
    outcome: z.literal('success'),
    actor: z.strictObject({ kind: z.literal('system'), id: z.enum(['web', 'uts']) }),
    attributes: z.discriminatedUnion('producer', [WebLabels, UtsLabels]),
  }),
}).refine(({ data }) => {
  const { actor, attributes: labels, activityId } = data;
  if (actor.id !== labels.producer || activityId !== (labels.change === 'created' ? 1 : 3)) {
    return false;
  }
  if (labels.producer === 'web') {
    return (
      labels.family === (labels.route === 'nextauth_session' ? 'legacy' : 'uts') &&
      labels.change === (labels.flow === 'sign_in' ? 'created' : 'validity_extended')
    );
  }
  return (
    (labels.scope !== undefined) === (labels.kind === 'access') &&
    (labels.route === 'device_token') === (labels.flow === 'device_code') &&
    (labels.retry !== undefined) === (labels.flow === 'authorization_code') &&
    labels.change ===
      (labels.flow === 'refresh_token' && labels.kind === 'access'
        ? 'validity_extended'
        : 'created')
  );
});

export function isCredentialIssuanceReceipt(event: unknown, producer: 'web' | 'uts'): boolean {
  const receipt = ReceiptSchema.safeParse(event);
  return receipt.success && receipt.data.data.attributes.producer === producer;
}
