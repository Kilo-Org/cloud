import { createContext, useContext } from 'react';
import { useWindowDimensions } from 'react-native';

import { isNarrowLayout } from '@/lib/narrow-layout';

/**
 * Whether the window is currently below the narrow-layout threshold, shared
 * from the root provider so rows do not each subscribe to window dimensions.
 *
 * `null` outside the provider, which falls back to React Native's own window
 * dimensions exactly as the rows did before the shared provider existed.
 */
export const NarrowLayoutContext = createContext<boolean | null>(null);

/**
 * Whether a fixed side-by-side row should stack for the current window width.
 *
 * Reads the boolean the root provider resolved from its single window
 * subscription. Outside the provider, falls back to React Native's own
 * dimensions so rows rendered standalone still react to width changes.
 */
export function useIsNarrowLayout(): boolean {
  const provided = useContext(NarrowLayoutContext);
  // Providers are fixed ancestors, so a consumer never gains or loses one.
  // oxlint-disable-next-line react/rules-of-hooks -- provider presence is fixed per consumer
  return provided ?? isNarrowLayout(useWindowDimensions().width);
}
