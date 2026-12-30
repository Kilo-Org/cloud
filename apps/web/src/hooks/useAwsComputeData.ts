'use client';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRawTRPCClient, useTRPC } from '@/lib/trpc/utils';
import { clearCachedAwsLaunchInstructions } from '@/components/cloud-agent-next/settings/aws-launch-instructions-cache';
import { useInvalidateCloudAgentSettings } from './useCloudAgentSettings';

export function useAwsComputeData(organizationId?: string) {
  const trpc = useTRPC();
  const client = useRawTRPCClient();
  const cache = useQueryClient();
  const statusOptions =
    organizationId !== undefined
      ? trpc.organizations.awsCompute.getStatus.queryOptions({ organizationId })
      : trpc.awsCompute.getStatus.queryOptions();
  const status = useQuery(statusOptions);
  const enrollment = useQuery(
    organizationId !== undefined
      ? trpc.organizations.awsCompute.getEnrollment.queryOptions({ organizationId })
      : trpc.awsCompute.getEnrollment.queryOptions()
  );
  const invalidateSettings = useInvalidateCloudAgentSettings(organizationId);
  const invalidate = () => cache.invalidateQueries({ queryKey: statusOptions.queryKey });
  const invalidateSandboxAvailability = () => Promise.all([invalidate(), invalidateSettings()]);
  const prepare = useMutation({
    mutationKey: [...statusOptions.queryKey, 'prepare'],
    gcTime: 0,
    mutationFn: (accountId: string) =>
      organizationId !== undefined
        ? client.organizations.awsCompute.prepare.mutate({ organizationId, accountId })
        : client.awsCompute.prepare.mutate({ accountId }),
    onSuccess: async () => {
      clearCachedAwsLaunchInstructions(cache, organizationId);
      await invalidate();
    },
  });
  const instructions = useMutation({
    mutationKey: [...statusOptions.queryKey, 'instructions'],
    gcTime: 0,
    mutationFn: () =>
      organizationId !== undefined
        ? client.organizations.awsCompute.instructions.mutate({ organizationId })
        : client.awsCompute.instructions.mutate(),
  });
  const updateInstructions = useMutation({
    mutationKey: [...statusOptions.queryKey, 'updateInstructions'],
    gcTime: 0,
    mutationFn: () =>
      organizationId !== undefined
        ? client.organizations.awsCompute.updateInstructions.mutate({ organizationId })
        : client.awsCompute.updateInstructions.mutate(),
    onSuccess: invalidate,
  });
  const validate = useMutation({
    mutationKey: [...statusOptions.queryKey, 'validate'],
    gcTime: 0,
    mutationFn: () =>
      organizationId !== undefined
        ? client.organizations.awsCompute.validate.mutate({ organizationId })
        : client.awsCompute.validate.mutate(),
    // A draft poll returns `waiting` until its stack completes; only a connection changes data.
    onSuccess: async result => {
      if (result.state === 'waiting') return;
      // The check may follow a stack update, so the old panel's release and command are stale.
      updateInstructions.reset();
      await invalidateSandboxAvailability();
    },
  });
  const discard = useMutation({
    mutationKey: [...statusOptions.queryKey, 'discard'],
    gcTime: 0,
    mutationFn: (generation: string) =>
      organizationId !== undefined
        ? client.organizations.awsCompute.discardDraft.mutate({
            organizationId,
            generation,
          })
        : client.awsCompute.discardDraft.mutate({ generation }),
    onSuccess: async () => {
      clearCachedAwsLaunchInstructions(cache, organizationId);
      instructions.reset();
      prepare.reset();
      validate.reset();
      await invalidate();
    },
  });
  const disconnect = useMutation({
    mutationKey: [...statusOptions.queryKey, 'disconnect'],
    gcTime: 0,
    mutationFn: () =>
      organizationId !== undefined
        ? client.organizations.awsCompute.disconnect.mutate({ organizationId })
        : client.awsCompute.disconnect.mutate(),
    onSuccess: async () => {
      clearCachedAwsLaunchInstructions(cache, organizationId);
      instructions.reset();
      prepare.reset();
      validate.reset();
      updateInstructions.reset();
      await invalidateSandboxAvailability();
    },
  });
  return {
    status,
    enrollment,
    prepare,
    instructions,
    validate,
    discard,
    updateInstructions,
    disconnect,
  };
}
