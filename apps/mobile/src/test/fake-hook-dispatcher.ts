import * as React from 'react';

type ReactInternals = {
  __CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE: {
    H: unknown;
  };
};

type HookDispatcher = {
  useCallback: <T>(callback: T, _deps?: unknown) => T;
  useEffect: (effect: React.EffectCallback, _deps?: unknown) => void;
  useMemo: <T>(factory: () => T, _deps?: unknown) => T;
  useRef: <T>(initial: T) => { current: T };
  useState: <T>(initialValue: T) => [T, (value: T | ((previous: T) => T)) => void];
};

/**
 * Runs a hook under a minimal fake React dispatcher so suites can exercise
 * hooks without mounting React Native. Hook state and refs persist across
 * repeated calls to the returned runner; the hook cursor resets per render.
 */
export function createFakeHookDispatcher() {
  const hookState: unknown[] = [];
  const refs: { current: unknown }[] = [];

  return function runWithFakeHooks<T>(render: () => T): T {
    let hookIndex = 0;
    let refIndex = 0;

    const dispatcher: HookDispatcher = {
      useCallback: hookCallback => {
        hookIndex += 1;
        return hookCallback;
      },
      useEffect: effect => {
        hookIndex += 1;
        effect();
      },
      useMemo: factory => {
        hookIndex += 1;
        return factory();
      },
      useRef: initial => {
        const index = refIndex;
        refIndex += 1;
        refs[index] ??= { current: initial };
        return refs[index] as { current: typeof initial };
      },
      useState: initialValue => {
        const stateIndex = hookIndex;
        hookIndex += 1;
        hookState[stateIndex] ??= initialValue;
        const setState = (
          value: typeof initialValue | ((previous: typeof initialValue) => typeof initialValue)
        ) => {
          hookState[stateIndex] =
            typeof value === 'function'
              ? (value as (previous: typeof initialValue) => typeof initialValue)(
                  hookState[stateIndex] as typeof initialValue
                )
              : value;
        };
        return [hookState[stateIndex] as typeof initialValue, setState];
      },
    };

    const reactInternals = React as typeof React & ReactInternals;
    const internals =
      reactInternals.__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
    const previousDispatcher = internals.H;
    internals.H = dispatcher;
    try {
      return render();
    } finally {
      internals.H = previousDispatcher;
    }
  };
}
