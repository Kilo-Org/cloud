'use client';

import { useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { useTRPC } from '@/lib/trpc/utils';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';

const UNASSIGNED = '__unassigned__';

type ReviewRepositoryAssignmentsProps = {
  organizationId: string;
  integrationId: string;
  reviewAssignmentOrganizations: ReadonlyArray<{
    id: string;
    name: string;
    isInstallationOwner: boolean;
  }>;
  repositories: ReadonlyArray<{
    id: number;
    name: string;
    full_name: string;
    private: boolean;
  }>;
  reviewRepositoryAssignments: ReadonlyArray<{
    repositoryId: number;
    organizationId: string;
  }>;
};

/**
 * Which organization in the installation's family reviews each repository.
 * Repositories without an assignment keep the installation holder's review
 * behavior.
 */
export function ReviewRepositoryAssignments({
  organizationId,
  integrationId,
  reviewAssignmentOrganizations,
  repositories,
  reviewRepositoryAssignments,
}: ReviewRepositoryAssignmentsProps) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const input = { organizationId, integrationId };

  const invalidate = async () => {
    await Promise.all([
      queryClient.invalidateQueries({
        queryKey: trpc.githubApps.listReviewRepositoryAssignments.queryKey(input),
      }),
      queryClient.invalidateQueries({
        queryKey: trpc.githubApps.listOrganizationInstallations.queryKey({ organizationId }),
      }),
    ]);
  };
  const assign = useMutation(
    trpc.githubApps.assignReviewRepository.mutationOptions({
      onSuccess: async () => {
        toast.success('Code review repository assigned');
        await invalidate();
      },
      onError: error => toast.error('Could not assign repository', { description: error.message }),
    })
  );
  const unassign = useMutation(
    trpc.githubApps.unassignReviewRepository.mutationOptions({
      onSuccess: async () => {
        toast.success('Code review repository assignment removed');
        await invalidate();
      },
      onError: error =>
        toast.error('Could not remove repository assignment', { description: error.message }),
    })
  );

  if (repositories.length === 0) return null;

  const installationOwner = reviewAssignmentOrganizations.find(
    organization => organization.isInstallationOwner
  );
  const assignmentByRepository = new Map(
    reviewRepositoryAssignments.map(assignment => [
      assignment.repositoryId,
      assignment.organizationId,
    ])
  );
  const pending = assign.isPending || unassign.isPending;

  return (
    <div className="space-y-3 rounded-lg border p-4">
      <div>
        <p className="text-sm font-medium">Code review repository assignment</p>
        <p className="mt-1 text-sm text-muted-foreground">
          Reviews run for the organization that owns each repository. Unassigned repositories are
          reviewed for {installationOwner?.name ?? 'the installation organization'}.
        </p>
      </div>
      <ul className="divide-border divide-y">
        {repositories.map(repository => {
          const assignedOrganizationId = assignmentByRepository.get(repository.id) ?? UNASSIGNED;
          return (
            <li
              key={repository.id}
              className="flex flex-col gap-2 py-2 sm:flex-row sm:items-center sm:justify-between"
            >
              <span className="truncate font-mono text-xs">{repository.full_name}</span>
              <Select
                value={assignedOrganizationId}
                disabled={pending}
                onValueChange={value => {
                  if (value === UNASSIGNED) {
                    unassign.mutate({
                      organizationId,
                      integrationId,
                      repositoryId: repository.id,
                    });
                    return;
                  }
                  assign.mutate({
                    organizationId,
                    integrationId,
                    repositoryId: repository.id,
                    targetOrganizationId: value,
                  });
                }}
              >
                <SelectTrigger
                  className="w-full sm:w-64"
                  aria-label={`Code review organization for ${repository.full_name}`}
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={UNASSIGNED}>Installation organization (default)</SelectItem>
                  {reviewAssignmentOrganizations.map(organization => (
                    <SelectItem key={organization.id} value={organization.id}>
                      {organization.name}
                      {organization.isInstallationOwner ? ' (installation organization)' : ''}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
