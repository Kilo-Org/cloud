import { createContext, useContext } from 'react';

import { type ToolDetailScope } from './tool-part-detail-state';

/**
 * Authorizes nothing: it only names the account and workspace session a tool
 * detail read asks for. A null scope keeps the detail read off.
 */
export const ToolDetailScopeContext = createContext<ToolDetailScope | null>(null);

/** The account/session scope around the current part-detail sheet tree, or null. */
export function useToolDetailScope(): ToolDetailScope | null {
  return useContext(ToolDetailScopeContext);
}
