import { useMutation } from '@tanstack/react-query';
import type { useMutation as typeOnlyUseMutation } from '@tanstack/react-query';
import * as query from '@tanstack/react-query';
import { withOrganization } from '@/lib/hooks/agent-profile-mutation-helpers';
import { MUTATE_WHILE_OFFLINE } from '@/lib/query/settle-while-offline';

declare const mutationFn: () => Promise<unknown>;
declare const trpc: {
  item: { update: { mutationOptions: (options?: Record<string, unknown>) => object } };
};
declare const flag: boolean;
declare function unrelatedUseMutation(options: Record<string, unknown>): unknown;
declare const useMutationFromElsewhere: (options: Record<string, unknown>) => unknown;

const callbacks = {
  networkMode: 'always' as const,
  onError: () => {},
};
const derivedCallbacks = {
  ...callbacks,
  onSuccess: () => {},
};
const helperCallbacks = (tag: string) => ({
  ...callbacks,
  onSuccess: () => tag,
});
const blockHelper = () => {
  return { networkMode: 'always', mutationFn };
};
const networkMode = { networkMode: 'always' } as const;
const conditionalCallbacks = flag ? { networkMode: callbacks.networkMode } : callbacks;

export const always = useMutation({ networkMode: 'always', mutationFn });
export const online = useMutation({ networkMode: 'online', mutationFn });
export const offlineFirst = useMutation({ networkMode: 'offlineFirst', mutationFn });
export const settleSpread = useMutation({ ...MUTATE_WHILE_OFFLINE, mutationFn });
export const mutationOptionsCall = useMutation(
  trpc.item.update.mutationOptions({ networkMode: 'always' })
);
export const mutationOptionsVariable = useMutation(trpc.item.update.mutationOptions(callbacks));
export const localBinding = useMutation(callbacks);
export const derivedSpread = useMutation({ ...derivedCallbacks, mutationFn });
export const helperCall = useMutation(trpc.item.update.mutationOptions(helperCallbacks('x')));
export const blockHelperCall = useMutation(blockHelper());
export const localNetworkModeSpread = useMutation({ ...networkMode, mutationFn });
export const conditionalOption = useMutation({
  ...(flag ? { networkMode: 'always' } : { networkMode: 'online' }),
  mutationFn,
});
export const conditionalBinding = useMutation(conditionalCallbacks);
export const wrapped = useMutation(
  withOrganization(trpc.item.update.mutationOptions(callbacks), 'org')
);
export const namespaceValid = query.useMutation({ networkMode: 'always', mutationFn });
export const unrelated = unrelatedUseMutation({ mutationFn });
export const localUnrelated = useMutationFromElsewhere({ mutationFn });
export const typeOnly = typeOnlyUseMutation({ mutationFn });

export function shadowed() {
  const useMutation = (options: Record<string, unknown>) => options;
  return useMutation({ mutationFn });
}
