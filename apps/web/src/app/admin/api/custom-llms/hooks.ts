'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTRPC } from '@/lib/trpc/utils';

export function useCustomLlms() {
  const trpc = useTRPC();
  return useQuery(trpc.admin.customLlm.list.queryOptions());
}

export function useProviderSlugs() {
  const trpc = useTRPC();
  return useQuery(
    trpc.admin.customLlm.listProviderSlugs.queryOptions(undefined, {
      staleTime: 5 * 60_000,
    })
  );
}

export function useUpsertCustomLlm() {
  const trpc = useTRPC();
  const queryClient = useQueryClient();

  return useMutation(
    trpc.admin.customLlm.upsert.mutationOptions({
      onSuccess: () => {
        void queryClient.invalidateQueries({
          queryKey: trpc.admin.customLlm.list.queryKey(),
        });
      },
    })
  );
}

export function useCopyCustomLlm() {
  const trpc = useTRPC();
  const queryClient = useQueryClient();

  return useMutation(
    trpc.admin.customLlm.copy.mutationOptions({
      onSuccess: () => {
        void queryClient.invalidateQueries({
          queryKey: trpc.admin.customLlm.list.queryKey(),
        });
      },
    })
  );
}

export function useSetCustomLlmEnabled() {
  const trpc = useTRPC();
  const queryClient = useQueryClient();

  return useMutation(
    trpc.admin.customLlm.setEnabled.mutationOptions({
      onSuccess: () => {
        void queryClient.invalidateQueries({
          queryKey: trpc.admin.customLlm.list.queryKey(),
        });
      },
    })
  );
}

export function useDeleteCustomLlm() {
  const trpc = useTRPC();
  const queryClient = useQueryClient();

  return useMutation(
    trpc.admin.customLlm.delete.mutationOptions({
      onSuccess: () => {
        void queryClient.invalidateQueries({
          queryKey: trpc.admin.customLlm.list.queryKey(),
        });
      },
    })
  );
}
