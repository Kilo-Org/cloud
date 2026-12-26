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
  ...(flag ? { networkMode: 'always' } : { networkMode: 'offlineFirst' }),
  mutationFn,
});
export const conditionalBinding = useMutation(conditionalCallbacks);

const callbacksWithoutMode = { onError: () => {} };
export const preservedAfterKnownSpread = useMutation({
  networkMode: 'always',
  ...callbacksWithoutMode,
  mutationFn,
});

const earlyReturnHelper = (shouldUse: boolean) => {
  if (shouldUse) {
    return { networkMode: 'always', mutationFn };
  }
  return { networkMode: 'always', mutationFn };
};
export const earlyReturnHelperCall = useMutation(earlyReturnHelper(flag));

const throwingBranchHelper = (shouldReturn: boolean) => {
  if (shouldReturn) {
    return { networkMode: 'always', mutationFn };
  }
  throw new Error('nothing to return');
};
export const throwingBranchHelperCall = useMutation(throwingBranchHelper(flag));

const stableAlwaysMode = 'always' as const;
export const stableConstMode = useMutation({ networkMode: stableAlwaysMode, mutationFn });
export const templateMode = useMutation({ networkMode: `always`, mutationFn });
export const callSpread = useMutation({ ...helperCallbacks('x'), mutationFn });
export const mutationOptionsSpread = useMutation({
  ...trpc.item.update.mutationOptions({ networkMode: 'always' }),
  mutationFn,
});
const plainCallbacks = () => ({ onError: () => {} });
export const callSpreadPreserves = useMutation({
  networkMode: 'always',
  ...plainCallbacks(),
  mutationFn,
});
export const computedOtherKey = useMutation({
  networkMode: 'always',
  ['onError']: () => {},
  mutationFn,
});
const otherKey = 'onError' as const;
export const computedConstOtherKey = useMutation({
  networkMode: 'always',
  [otherKey]: () => {},
  mutationFn,
});
const switchHelper = (mode: 'a' | 'b') => {
  switch (mode) {
    case 'a':
      return { networkMode: 'always', mutationFn };
    default:
      return { networkMode: 'always', mutationFn };
  }
};
export const switchHelperCall = useMutation(switchHelper(flag ? 'a' : 'b'));
const whileLoopHelper = () => {
  while (true) {
    return { networkMode: 'always', mutationFn };
  }
};
export const whileLoopHelperCall = useMutation(whileLoopHelper());
const forLoopHelper = () => {
  for (;;) {
    return { networkMode: 'always', mutationFn };
  }
};
export const forLoopHelperCall = useMutation(forLoopHelper());
const doWhileHelper = () => {
  do {
    return { networkMode: 'always', mutationFn };
  } while (flag);
};
export const doWhileHelperCall = useMutation(doWhileHelper());
export const wrapped = useMutation(
  withOrganization(trpc.item.update.mutationOptions(callbacks), 'org')
);
export const emptyMutationOptionsPreserves = useMutation({
  ...MUTATE_WHILE_OFFLINE,
  ...trpc.item.update.mutationOptions(),
  mutationFn,
});
export const undefinedMutationOptionsPreserves = useMutation({
  ...MUTATE_WHILE_OFFLINE,
  ...trpc.item.update.mutationOptions(undefined),
  mutationFn,
});
export const emptyWithOrganizationPreserves = useMutation({
  ...MUTATE_WHILE_OFFLINE,
  ...withOrganization(),
  mutationFn,
});
export function localUndefinedBinding() {
  const undefined = 'always' as const;
  return useMutation({ networkMode: undefined, mutationFn });
}
const unconditionalBreakHelper = () => {
  while (true) {
    break;
  }
  return { networkMode: 'always', mutationFn };
};
export const unconditionalBreakHelperCall = useMutation(unconditionalBreakHelper());
export const namespaceValid = query.useMutation({ networkMode: 'always', mutationFn });
export const unrelated = unrelatedUseMutation({ mutationFn });
export const localUnrelated = useMutationFromElsewhere({ mutationFn });
export const typeOnly = typeOnlyUseMutation({ mutationFn });

export function shadowed() {
  const useMutation = (options: Record<string, unknown>) => options;
  return useMutation({ mutationFn });
}

export function shadowedInCatch() {
  try {
    throw new Error('caught');
  } catch (useMutation) {
    return (useMutation as (options: Record<string, unknown>) => unknown)({ mutationFn });
  }
}

export function shadowedInForOf(handlers: Array<(options: Record<string, unknown>) => unknown>) {
  for (const useMutation of handlers) {
    useMutation({ mutationFn });
  }
}

export function shadowedInSwitchCase(
  value: number,
  handler: (options: Record<string, unknown>) => unknown
) {
  switch (value) {
    case 1:
      const useMutation = handler;
      return useMutation({ mutationFn });
    default:
      return null;
  }
}

export const shadowedNamedFunctionExpression = function useMutation(
  options: Record<string, unknown>
) {
  return useMutation(options);
};

export function shadowedHoistedVar(shouldAssign: boolean) {
  if (shouldAssign) {
    var useMutation = (options: Record<string, unknown>) => options;
  }
  return useMutation({ mutationFn });
}
