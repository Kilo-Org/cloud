import { useCallback, useSyncExternalStore } from 'react';
import React from 'react';

type Subscribe = (listener: () => void) => () => void;

declare const subscribeStable: Subscribe;
declare const subscribeA: Subscribe;
declare const subscribeB: Subscribe;
declare const getSnapshot: () => boolean;
declare const flag: boolean;
declare const store: { readonly subscribe: Subscribe; readonly get: () => boolean };
declare const useOtherHook: (callback: Subscribe) => void;
declare const useSyncExternalStoreSomething: (callback: Subscribe) => void;

export const identifier = useSyncExternalStore(subscribeStable, getSnapshot);

export const member = useSyncExternalStore(store.subscribe, store.get);

export const computedMember = React['useSyncExternalStore'](store.subscribe, store.get);

export const conditionalReference = useSyncExternalStore(
  flag ? subscribeA : subscribeB,
  getSnapshot
);

export const inlineSnapshot = useSyncExternalStore(subscribeStable, () => flag);

export const useCallbackResult = () => {
  const subscribe = useCallback((listener: () => void) => subscribeStable(listener), []);
  return useSyncExternalStore(subscribe, getSnapshot);
};

export const inlineUseCallback = () =>
  useSyncExternalStore(
    useCallback((listener: () => void) => subscribeStable(listener), []),
    getSnapshot
  );

export const unrelatedHooks = () => {
  useOtherHook(listener => subscribeStable(listener));
  useSyncExternalStoreSomething(listener => subscribeStable(listener));
  return React.useSyncExternalStore(subscribeStable, getSnapshot);
};
