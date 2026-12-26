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
const onlineLiteral = 'online' as const;
export const onlineIdentifier = useMutation({ networkMode: onlineLiteral, mutationFn }); // reported
const networkMode = 'online' as const;
export const onlineShorthand = useMutation({ networkMode, mutationFn }); // reported
export const onlineTemplate = useMutation({ networkMode: `online`, mutationFn }); // reported
export const onlineLogical = useMutation({ networkMode: flag && 'online', mutationFn }); // reported
const dynamicKey = 'networkMode';
const dyn = { [dynamicKey]: 'online' };
export const computedMode = useMutation({ networkMode: 'always', ...dyn, mutationFn }); // reported
declare const unknownKey: string;
const props = { [unknownKey]: 'online' };
export const unknownMode = useMutation({ networkMode: 'always', ...props, mutationFn }); // reported
const labelHelper = (shouldBreak: boolean) => {
  outer: {
    if (shouldBreak) break outer;
    return { networkMode: 'always' };
  }
};
export const labelHelperCall = useMutation(labelHelper(flag)); // reported
const noModeHelper = (tag: string) => ({ onError: () => tag });
export const callSpreadWithoutMode = useMutation({ ...noModeHelper('x'), mutationFn }); // reported
export function shadowedUndefinedTemplate() {
  const undefined = 'online' as const;
  return useMutation({ networkMode: `${undefined}`, mutationFn }); // reported
}
export function shadowedUndefinedComputedKey() {
  const undefined = 'networkMode' as const;
  return useMutation({ networkMode: 'always', [undefined]: 'online', mutationFn }); // reported
}
const hangsBeforeFinallyHelper = () => {
  try {
    while (true) {}
  } finally {
    return { networkMode: 'always', mutationFn };
  }
};
export const hangsBeforeFinallyHelperCall = useMutation(hangsBeforeFinallyHelper()); // reported
const conditionalBreakLoopHelper = (shouldBreak: boolean) => {
  while (true) {
    if (shouldBreak) break;
  }
  return { networkMode: 'always', mutationFn };
};
export const conditionalBreakLoopHelperCall = useMutation(conditionalBreakLoopHelper(flag)); // reported
const asyncOptions = async () => ({ networkMode: 'always' as const });
export const asyncOptionsCall = useMutation({ ...asyncOptions(), mutationFn }); // reported
function* generatorOptions() {
  return { networkMode: 'always' as const };
}
export const generatorOptionsCall = useMutation({ ...generatorOptions(), mutationFn }); // reported
export function shadowedUndefinedMutationOptions() {
  const undefined = { networkMode: 'online' as const };
  const options = {
    networkMode: 'always',
    ...trpc.item.update.mutationOptions(undefined),
    mutationFn,
  };
  return useMutation(options); // reported
}
