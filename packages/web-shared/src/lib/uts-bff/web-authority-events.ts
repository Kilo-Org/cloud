import {
  CredentialRemovalRequestSchema,
  EmailSyncRequestSchema,
  MembershipSyncRequestSchema,
  SubjectOperationRequestSchema,
  UTS_SUBJECT_OPERATIONS,
  type SubjectOperation,
} from '@kilocode/uts-contracts';
import { z } from 'zod';
import { webAccountCopyEnabled } from './account-import-config';

const common = { operation_id: true, subject: true, source_version: true } as const;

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
  'credential-removal': CredentialRemovalRequestSchema.omit(common),
};

type WebAuthorityKind = keyof typeof webAuthorityPayloads;

/**
 * Effects this deployment stopped enqueueing but must still deliver once: an intent the previous
 * release committed under a durable hold keeps its membership effect, and the hold transport
 * replays it to `/internal/authority/membership`. Ordinary outbox delivery never reaches these
 * kinds, because the claim discards retired rows before delivering them.
 */
export const heldEffectPayloads = {
  membership: MembershipSyncRequestSchema.omit(common),
};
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

export function isSubjectOperation(kind: string): kind is SubjectOperation {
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
    default:
      return false;
  }
}
