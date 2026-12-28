import {
  STS_UTS_PREVIEW_SESSION_ISSUE,
  STS_UTS_PREVIEW_SESSION_VERIFY,
} from '@kilocode/sts-contracts/service-names';
import { z } from 'zod';
import { SubjectSchema } from './subjects';

export const UTS_PREVIEW_TICKET_AUDIENCE = 'cloud-agent-preview';
export const UTS_PREVIEW_TICKET_SCOPE = 'cloud-agent-next:preview';

/** Worker-host path that turns a preview entry ticket into a redirect to the preview host. */
export const UTS_PREVIEW_OPEN_PATH = '/preview/open';

/**
 * Endpoint path that multiplexes preview-session inspect and issue requests.
 *
 * Requests are distinguished by their strict body shape: a `target` field
 * selects {@link PreviewSessionInspectSchema} and a `binding` field selects
 * {@link PreviewSessionIssueSchema}. Both use the issue scope
 * ({@link UTS_PREVIEW_SESSION_ISSUE_SCOPE}) and, because the schemas are strict
 * objects, `target` and `binding` cannot be mixed. Inspect returns
 * {@link PreviewSessionOwnerSchema} without consuming the ticket; issue redeems
 * the ticket once and returns {@link PreviewSessionIssueResultSchema}.
 */
export const UTS_PREVIEW_SESSION_PATH = '/internal/preview-sessions';

/**
 * Endpoint path that verifies a preview-session credential.
 *
 * Accepts {@link PreviewSessionVerifySchema} and returns
 * {@link PreviewSessionClaimsSchema}. Parent browser-session metadata is not
 * part of the JSON body; it travels in the response headers
 * {@link UTS_PREVIEW_PARENT_SID_HEADER} and
 * {@link UTS_PREVIEW_PARENT_ISSUED_AT_HEADER}.
 */
export const UTS_PREVIEW_SESSION_VERIFY_PATH = '/internal/preview-sessions/verify';
export const UTS_PREVIEW_SESSION_ISSUE_SCOPE = STS_UTS_PREVIEW_SESSION_ISSUE.scope;
export const UTS_PREVIEW_SESSION_VERIFY_SCOPE = STS_UTS_PREVIEW_SESSION_VERIFY.scope;
export const UTS_PREVIEW_SESSION_PREFIX = 'kilo_pvs_';

/** Response header carrying the verified preview's parent browser-session sid. */
export const UTS_PREVIEW_PARENT_SID_HEADER = 'x-kilo-preview-parent-sid';

/**
 * Response header carrying the verified preview's parent browser-session
 * issuance time as positive integer Unix epoch seconds.
 */
export const UTS_PREVIEW_PARENT_ISSUED_AT_HEADER = 'x-kilo-preview-parent-issued-at';

export const PreviewParentSessionSchema = z.object({
  sub: SubjectSchema,
  sid: z.uuid(),
  /** Positive integer Unix epoch seconds, never milliseconds or fractional. */
  issuedAt: z.number().int().positive(),
  /** Organization the preview acts for; absent on personal previews and older records. */
  org: z.string().min(1).max(255).optional(),
});

const Id = z.string().min(1).max(256);
const Host = z
  .string()
  .regex(/^[a-z0-9-]+(?:\.[a-z0-9-]+)+(?::[0-9]{1,5})?$/)
  .max(253);
const Credential = z.string().regex(/^kilo_pvs_[A-Za-z0-9_-]{43}$/);

const UUID_PATTERN = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const WORKSPACE_TARGET_ID_PATTERN = new RegExp(`^workspace_${UUID_PATTERN}$`);
const WORKTREE_TARGET_ID_PATTERN = new RegExp(`^worktree_${UUID_PATTERN}$`);
const PREVIEW_TARGET_ID_PATTERN = new RegExp(`^(workspace|worktree)_(${UUID_PATTERN})$`);

/** Canonical lowercase workspace target id (`workspace_<uuid>`). */
export const PreviewWorkspaceTargetIdSchema = z.string().regex(WORKSPACE_TARGET_ID_PATTERN);
/** Canonical lowercase worktree target id (`worktree_<uuid>`). */
export const PreviewWorktreeTargetIdSchema = z.string().regex(WORKTREE_TARGET_ID_PATTERN);

/** Canonical lowercase preview target id for either a workspace or a worktree. */
export const PreviewTargetIdSchema = z.string().regex(PREVIEW_TARGET_ID_PATTERN);

export type ParsedPreviewTargetId = {
  kind: 'workspace' | 'worktree';
  uuid: string;
};

/**
 * Parses a canonical lowercase preview target id, returning its kind and bare
 * UUID. Non-canonical (for example uppercase) ids return null.
 */
export function parsePreviewTargetId(value: string): ParsedPreviewTargetId | null {
  const match = PREVIEW_TARGET_ID_PATTERN.exec(value);
  if (match === null) return null;
  const [, kind, uuid] = match;
  if ((kind !== 'workspace' && kind !== 'worktree') || uuid === undefined) return null;
  return { kind, uuid };
}

/** Canonical 43-character base64url opaque preview ticket. */
export const PreviewTicketSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

export const PreviewTicketTargetSchema = z.strictObject({
  targetId: PreviewTargetIdSchema,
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
  ticket: PreviewTicketSchema,
  target: PreviewTicketTargetSchema,
});

export const PreviewSessionOwnerSchema = z.strictObject({
  userId: SubjectSchema,
  organizationId: z.uuid().optional(),
});

export const PreviewSessionIssueSchema = z.strictObject({
  ticket: PreviewTicketSchema,
  binding: PreviewSessionBindingSchema,
});

export const PreviewSessionIssueResultSchema = z.strictObject({
  credential: Credential,
  /** Positive integer Unix epoch seconds, never milliseconds or fractional. */
  expiresAt: z.number().int().positive(),
});

export const PreviewSessionVerifySchema = z.strictObject({
  credential: Credential,
  host: Host,
});

/**
 * Claims returned in the verify JSON body.
 *
 * Parent browser-session metadata is delivered separately in the
 * {@link UTS_PREVIEW_PARENT_SID_HEADER} and
 * {@link UTS_PREVIEW_PARENT_ISSUED_AT_HEADER} response headers, which are
 * omitted together when no parent browser session is present.
 */
export const PreviewSessionClaimsSchema = PreviewSessionBindingSchema.extend({
  userId: SubjectSchema,
  organizationId: z.uuid().optional(),
  /** Positive integer Unix epoch seconds, never milliseconds or fractional. */
  expiresAt: z.number().int().positive(),
});
