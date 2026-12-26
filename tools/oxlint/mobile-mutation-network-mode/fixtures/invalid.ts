import { useMutation } from '@tanstack/react-query';
import * as query from '@tanstack/react-query';
import { withOrganization } from '@/lib/hooks/agent-profile-mutation-helpers';

declare const mutationFn: () => Promise<unknown>;
declare const trpc: {
  item: { update: { mutationOptions: (options?: Record<string, unknown>) => object } };
};
declare const extra: Record<string, unknown>;
declare const flag: boolean;

export const omitted = useMutation({ mutationFn }); // reported
export const onlineMode = useMutation({ networkMode: 'online', mutationFn }); // reported
export const undefinedMode = useMutation({ networkMode: undefined, mutationFn }); // reported
export const nullMode = useMutation({ networkMode: null, mutationFn }); // reported
export const emptyMutationOptions = useMutation(trpc.item.update.mutationOptions()); // reported
export const emptyWithOrganization = useMutation(withOrganization()); // reported
export const spreadWithoutMode = useMutation({ ...extra, mutationFn }); // reported
export const overridden = useMutation({ networkMode: 'always', ...extra, mutationFn }); // reported
const o = { networkMode: 'online' as const };
export const onlineOverride = useMutation({ networkMode: 'always', ...o, mutationFn }); // reported
const fallthroughHelper = (shouldReturn: boolean) => {
  if (shouldReturn) {
    return { networkMode: 'always' };
  }
};
export const fallthroughHelperCall = useMutation(fallthroughHelper(flag)); // reported
export const typedGeneric = useMutation<unknown, Error>({ mutationFn }); // reported
export const namespaceCall = query.useMutation({ mutationFn }); // reported
export const noOptions = useMutation(); // reported
