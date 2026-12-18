import {
  CredentialRemovalRequestSchema,
  CredentialResetRequestSchema,
  EmailSyncRequestSchema,
  MembershipRemovedRequestSchema,
  SubjectOperationRequestSchema,
  UTS_SUBJECT_OPERATIONS,
  WorkosRelinkRequestSchema,
  type SubjectOperation,
} from '@kilocode/uts-contracts';
import { z } from 'zod';
import { webAccountCopyEnabled } from './account-import-config';

export class WebAuthorityHoldUnavailable extends Error {
  constructor(message = 'Could not confirm the authority change. Try again shortly.') {
    super(message);
    this.name = 'WebAuthorityHoldUnavailable';
  }
}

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
  'credential-reset': CredentialResetRequestSchema.omit(common),
  'workos-relink': WorkosRelinkRequestSchema.omit(common),
  'membership-removed': MembershipRemovedRequestSchema.omit(common),
};

type WebAuthorityKind = keyof typeof webAuthorityPayloads;

export type WebAuthorityEvent = {
  [Kind in WebAuthorityKind]: { kind: Kind; body: z.input<(typeof webAuthorityPayloads)[Kind]> };
}[WebAuthorityKind];

export function webAuthorityEnabled(): boolean {
  return webAccountCopyEnabled();
}

export function webAuthorityHoldEnabled(): boolean {
  return webAuthorityEnabled() && process.env.UTS_WEB_AUTHORITY_HOLD === 'on';
}

/**
 * Whether authority writers wait out the sender fence. Readiness arms that fence whenever a hold
 * may prepare, so a copy-mode writer must honor it then too, or it could land between the settled
 * read and the prepare it guards.
 */
export function fencedWebAuthorityWriters(): boolean {
  return webAuthorityHoldEnabled();
}

export function isSubjectOperation(kind: string): kind is SubjectOperation {
  return Object.hasOwn(UTS_SUBJECT_OPERATIONS, kind);
}

/**
 * The snapshot version before a version row exists: the authority version when one does, else
 * the user row's update time. Never seeds a version; an unrelated profile edit can move the
 * fallback input, and historical accounts keep this acceptance.
 */
export function authorityVersionOrUserUpdatedAt(
  authorityVersion: number | null | undefined,
  userUpdatedAt: string
): number {
  return authorityVersion ?? Date.parse(userUpdatedAt);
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
    case 'credential-reset':
    case 'workos-relink':
      return true;
    case 'email':
      return event.body.move?.kind === 'unconfirmed';
    default:
      return false;
  }
}
