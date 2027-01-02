import { z } from 'zod';

export const credentialContainmentSchema = z
  .object({
    kilocode: z.boolean(),
    github: z.boolean(),
    worktreeScoped: z.literal(true).optional(),
  })
  .strict();

export type CredentialContainmentRequirements = z.infer<typeof credentialContainmentSchema>;

export const WORKTREE_CREDENTIAL_CONTAINMENT = {
  kilocode: true,
  github: true,
  worktreeScoped: true,
} satisfies CredentialContainmentRequirements;

export function getWorktreeCredentialContainment(): CredentialContainmentRequirements {
  return WORKTREE_CREDENTIAL_CONTAINMENT;
}

export function hasAnyCredentialContainment(
  containment: CredentialContainmentRequirements | null | undefined
): boolean {
  return Boolean(containment?.kilocode || containment?.github);
}

export function hasFullCredentialContainment(
  containment: CredentialContainmentRequirements | null | undefined
): boolean {
  return containment?.kilocode === true && containment?.github === true;
}

export function hasIncompleteCredentialContainment(
  containment: CredentialContainmentRequirements | null | undefined
): boolean {
  return containment != null && !hasFullCredentialContainment(containment);
}
