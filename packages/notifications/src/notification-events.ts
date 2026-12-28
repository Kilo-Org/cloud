import { securityLifecycleEventSchema } from '@kilocode/app-shared/security-agent';

import { nonEmptyStringSchema } from './non-empty-string';

export {
  SECURITY_LIFECYCLE_EVENTS,
  securityLifecycleEventSchema,
  type SecurityLifecycleEvent,
  SECURITY_FINDING_NOTIFICATION_KINDS,
  SecurityFindingNotificationKind,
  securityFindingNotificationKindSchema,
} from '@kilocode/app-shared/security-agent';

// The fields a security-finding event carries on every path: the visible push in
// `push-data.ts` and the internal dispatch request in `rpc-schemas.ts` both carry
// them. The dispatch request deliberately adds finding content the push must not
// carry (`notificationKind`, `severity`, `repoFullName`, `title`, `ghsaId`), so
// only this identity pair belongs here. Declared once so a rename or a changed
// bound cannot reach one path and miss the other.
export const securityFindingPayloadShape = {
  findingId: nonEmptyStringSchema,
  scope: nonEmptyStringSchema,
};

// The payload one security-lifecycle event carries, whatever envelope transports
// it: the visible push in `push-data.ts` and the internal dispatch request in
// `rpc-schemas.ts` differ only by their envelope (`type` vs `kind` plus
// `recipientUserIds`). Declared once so a field cannot be added to one path and
// silently dropped by the other. The lifecycle kinds identify the same finding
// as the security-finding push, so they spread its identity pair rather than
// restating it.
export const securityLifecyclePayloadShape = {
  event: securityLifecycleEventSchema,
  ...securityFindingPayloadShape,
  remediationId: nonEmptyStringSchema.optional(),
  prUrl: nonEmptyStringSchema.optional(),
};
