import {
  AuditEventSchema,
  CREDENTIAL_ISSUANCE_SOURCE,
  CREDENTIAL_ISSUANCE_STREAM,
  CREDENTIAL_ISSUANCE_TYPE,
  WebCredentialIssuanceLabelsSchema,
  webCredentialIssuanceReceipt,
} from '@kilocode/sts-contracts';
import { utsScopeEntry } from '@kilocode/uts-contracts';
import { z } from 'zod';

export {
  CREDENTIAL_ISSUANCE_SOURCE,
  CREDENTIAL_ISSUANCE_STREAM,
  CREDENTIAL_ISSUANCE_TYPE,
  webCredentialIssuanceReceipt,
};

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

const WebLabels = WebCredentialIssuanceLabelsSchema;

const ReceiptSchema = AuditEventSchema.extend({
  type: z.literal(CREDENTIAL_ISSUANCE_TYPE),
  data: z.strictObject({
    classUid: z.literal(6003),
    activityId: z.union([z.literal(1), z.literal(3)]),
    outcome: z.literal('success'),
    actor: z.strictObject({ kind: z.literal('system'), id: z.enum(['web', 'uts']) }),
    attributes: z.union([WebLabels, UtsLabels]),
  }),
}).refine(({ data }) => {
  const { actor, attributes: labels, activityId } = data;
  if (actor.id !== labels.producer || activityId !== (labels.change === 'created' ? 1 : 3)) {
    return false;
  }
  if (labels.producer === 'web') {
    return true;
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
