import { createFakeHookDispatcher } from '@/test/fake-hook-dispatcher';

import { useInteractionHandlers } from './use-interaction-handlers';

export type InteractionHandlersArgs = Parameters<typeof useInteractionHandlers>[0];
type InteractionHandlersResult = ReturnType<typeof useInteractionHandlers>;

export function renderInteractionHandlers(
  args: Omit<InteractionHandlersArgs, 'readObservedRaise'> &
    Partial<Pick<InteractionHandlersArgs, 'readObservedRaise'>>
) {
  const runWithFakeHooks = createFakeHookDispatcher();

  function render(): InteractionHandlersResult {
    // Read per render: the scoping cases mutate `args` between renders.
    const readObservedRaise = args.readObservedRaise ?? (() => null);
    return runWithFakeHooks(() => {
      // Alias avoids rules-of-hooks lexical false positives under the fake dispatcher.
      const mountHandlers = useInteractionHandlers;
      return mountHandlers({ ...args, readObservedRaise });
    });
  }

  return { render };
}
