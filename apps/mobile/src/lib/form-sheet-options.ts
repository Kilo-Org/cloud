import { useMemo } from 'react';

/**
 * Keeps a route's screen options referentially stable across unrelated
 * re-renders (identity or connectivity flips) while still refreshing them when
 * an option value actually changes. `useFormSheetScreenOptions` returns fresh
 * objects and arrays on every call, and the router treats a new options
 * object as a screen configuration change. Routes spread the hook result into
 * this helper so they never need to name its private fields to memoize them.
 */
export function useStableFormSheetScreenOptions<Options extends object>(options: Options): Options {
  const key = JSON.stringify(options);
  return useMemo(
    () => options,
    // eslint-disable-next-line react-hooks/exhaustive-deps -- key serializes every option value; depending on the fresh object would defeat the memo
    [key]
  );
}
