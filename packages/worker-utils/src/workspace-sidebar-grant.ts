import { z } from 'zod';

export const WORKSPACE_PARENT_SCOPE = 'cloud-agent-next:workspaces.parent.register';
export const SIDEBAR_GRANT_PATH = '/internal/workspace-sidebar-grants';
export const SIDEBAR_PARENT_ADMISSION_HEADER = 'x-kilo-workspace-parent-admission';
export const SIDEBAR_OPERATION_SCOPES = {
  list: 'cloud-agent-next:sidebar.folders.list',
  move: 'cloud-agent-next:sidebar.worktree.move',
} as const;

/**
 * Ids compared as text (JSONB fields, token `sid`s) must be one spelling: a `uuid` column matches
 * either case, so an uppercase id could find a row its revoke then misses.
 */
const lowercase = (value: string) => value === value.toLowerCase();
const uuid = z.uuid().refine(lowercase);
const workspace = z.templateLiteral(['workspace_', z.uuid()]).refine(lowercase);
const worktree = z.templateLiteral(['worktree_', z.uuid()]).refine(lowercase);

export const WorkspaceParentBindingSchema = z.strictObject({
  grantId: uuid,
  authorizationId: uuid,
  workspaceSessionId: workspace,
  worktreeId: worktree,
  ownerId: z.string().min(1).max(255),
  organizationId: uuid.nullable(),
  deadline: z.number().int().positive().max(253402300799),
});

export const SidebarOperationSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('list') }),
  z.strictObject({ type: z.literal('move'), childSessionId: workspace, worktreeId: worktree }),
]);

export const SidebarGrantRequestSchema = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('register'),
    parent: WorkspaceParentBindingSchema,
    admission: z.string().min(1).max(8192),
  }),
  z.strictObject({
    action: z.literal('verify'),
    parent: WorkspaceParentBindingSchema,
    operation: SidebarOperationSchema,
    proof: z.string().min(1).max(8192),
  }),
  z.strictObject({ action: z.literal('revoke'), parent: WorkspaceParentBindingSchema }),
  z.strictObject({
    action: z.literal('derive'),
    parent: WorkspaceParentBindingSchema,
    operation: SidebarOperationSchema,
  }),
  // A no-proof read of the same live predicate `derive` applies. It mints
  // nothing and writes no audit event, so a caller can ask whether a sidebar
  // operation would be allowed without spending one.
  z.strictObject({ action: z.literal('status'), parent: WorkspaceParentBindingSchema }),
]);

export const SidebarGrantStatusSchema = z.strictObject({ allowed: z.boolean() });

export const SidebarGrantProofSchema = z.strictObject({ token: z.string().min(1).max(8192) });

export type WorkspaceParentBinding = z.infer<typeof WorkspaceParentBindingSchema>;
export type SidebarOperation = z.infer<typeof SidebarOperationSchema>;

export function sidebarOperationTarget(
  parent: WorkspaceParentBinding,
  operation: SidebarOperation
) {
  const prefix = `${parent.workspaceSessionId}:${parent.authorizationId}`;
  return operation.type === 'list'
    ? prefix
    : `${prefix}:${operation.childSessionId}:${operation.worktreeId}`;
}
