import { atom } from 'jotai';

export type StackedWorkspaceTarget = {
  worktreeId: string;
  organizationId: string | null;
};

/** Set by the sidebar or chat header before opening the new-session composer. */
export const stackedWorkspaceTargetAtom = atom<StackedWorkspaceTarget | null>(null);
