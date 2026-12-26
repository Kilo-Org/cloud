import { useMutation } from '@tanstack/react-query';
import * as query from '@tanstack/react-query';
import { withOrganization } from '@/lib/hooks/agent-profile-mutation-helpers';

declare const mutationFn: () => Promise<unknown>;
declare const trpc: {
  item: { update: { mutationOptions: (options?: Record<string, unknown>) => object } };
};
declare const otherOptions: Record<string, unknown>;

export const omitted = useMutation({ mutationFn }); // reported
export const undefinedMode = useMutation({ networkMode: undefined, mutationFn }); // reported
export const nullMode = useMutation({ networkMode: null, mutationFn }); // reported
export const emptyMutationOptions = useMutation(trpc.item.update.mutationOptions()); // reported
export const emptyWithOrganization = useMutation(withOrganization()); // reported
export const spreadWithoutMode = useMutation({ ...otherOptions, mutationFn }); // reported
export const typedGeneric = useMutation<unknown, Error>({ mutationFn }); // reported
export const namespaceCall = query.useMutation({ mutationFn }); // reported
export const noOptions = useMutation(); // reported
