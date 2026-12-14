import {
  STS_UTS_PREVIEW_SESSION_ISSUE,
  STS_UTS_PREVIEW_SESSION_VERIFY,
} from '@kilocode/sts-contracts/service-names';
import { z } from 'zod';
import { SubjectSchema } from './subjects';

export const UTS_PREVIEW_TICKET_AUDIENCE = 'cloud-agent-preview';
export const UTS_PREVIEW_TICKET_SCOPE = 'cloud-agent-next:preview';
export const UTS_PREVIEW_SESSION_PATH = '/internal/preview-sessions';
export const UTS_PREVIEW_SESSION_VERIFY_PATH = '/internal/preview-sessions/verify';
export const UTS_PREVIEW_SESSION_ISSUE_SCOPE = STS_UTS_PREVIEW_SESSION_ISSUE.scope;
export const UTS_PREVIEW_SESSION_VERIFY_SCOPE = STS_UTS_PREVIEW_SESSION_VERIFY.scope;
export const UTS_PREVIEW_SESSION_PREFIX = 'kilo_pvs_';
export const UTS_PREVIEW_PARENT_SID_HEADER = 'x-kilo-preview-parent-sid';
export const UTS_PREVIEW_PARENT_ISSUED_AT_HEADER = 'x-kilo-preview-parent-issued-at';

export const PreviewParentSessionSchema = z.object({
  sub: SubjectSchema,
  sid: z.uuid(),
  issuedAt: z.number().int().positive(),
});

const Id = z.string().min(1).max(256);
const Host = z
  .string()
  .regex(/^[a-z0-9-]+(?:\.[a-z0-9-]+)+(?::[0-9]{1,5})?$/)
  .max(253);
const Ticket = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const Credential = z.string().regex(/^kilo_pvs_[A-Za-z0-9_-]{43}$/);

export const PreviewTicketTargetSchema = z.strictObject({
  targetId: z
    .string()
    .regex(/^(?:workspace|worktree)_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/),
  port: z.number().int().min(1024).max(65535),
});

export type PreviewTicketTarget = z.infer<typeof PreviewTicketTargetSchema>;

export function previewTicketResource({ targetId, port }: PreviewTicketTarget): string {
  return `preview/${targetId}/${port}`;
}

export function parsePreviewTicketResource(value: string): PreviewTicketTarget | null {
  const [prefix, targetId, rawPort, excess] = value.split('/');
  if (prefix !== 'preview' || excess !== undefined || rawPort === undefined) return null;
  const parsed = PreviewTicketTargetSchema.safeParse({ targetId, port: Number(rawPort) });
  return parsed.success && previewTicketResource(parsed.data) === value ? parsed.data : null;
}

export const PreviewSessionBindingSchema = PreviewTicketTargetSchema.extend({
  host: Host,
  provider: Id,
  logicalSandboxId: Id,
  allocationRef: Id,
});

export const PreviewSessionInspectSchema = z.strictObject({
  ticket: Ticket,
  target: PreviewTicketTargetSchema,
});

export const PreviewSessionOwnerSchema = z.strictObject({
  userId: SubjectSchema,
  organizationId: z.uuid().optional(),
});

export const PreviewSessionIssueSchema = z.strictObject({
  ticket: Ticket,
  binding: PreviewSessionBindingSchema,
});

export const PreviewSessionIssueResultSchema = z.strictObject({
  credential: Credential,
  expiresAt: z.number().int().positive(),
});

export const PreviewSessionVerifySchema = z.strictObject({
  credential: Credential,
  host: Host,
});

export const PreviewSessionClaimsSchema = PreviewSessionBindingSchema.extend({
  userId: SubjectSchema,
  organizationId: z.uuid().optional(),
  expiresAt: z.number().int().positive(),
});
