import { z } from 'zod';

export const WORKSPACE_PARENT_SCOPE = 'cloud-agent-next:workspaces.parent.register';
export const SIDEBAR_GRANT_PATH = '/internal/workspace-sidebar-grants';
export const SIDEBAR_PARENT_ADMISSION_HEADER = 'x-kilo-workspace-parent-admission';
export const SIDEBAR_OPERATION_SCOPES = {
  list: 'cloud-agent-next:sidebar.folders.list',
  move: 'cloud-agent-next:sidebar.worktree.move',
} as const;

const workspace = z.templateLiteral(['workspace_', z.uuid()]);
const worktree = z.templateLiteral(['worktree_', z.uuid()]);

export const WorkspaceParentBindingSchema = z.strictObject({
  grantId: z.uuid(),
  authorizationId: z.uuid(),
  workspaceSessionId: workspace,
  worktreeId: worktree,
  ownerId: z.string().min(1).max(255),
  organizationId: z.uuid().nullable(),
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
]);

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
