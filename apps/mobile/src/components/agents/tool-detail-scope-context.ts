import { createContext, createElement, type ReactNode, useContext, useMemo } from 'react';

import { type ToolDetailScope } from './tool-part-detail-state';

const ToolDetailScopeContext = createContext<ToolDetailScope | null>(null);

/**
 * Authorizes nothing: it only names the account and workspace session a detail
 * read asks for, so a child session sheet inherits the active scope without
 * prop-drilling.
 */
export function ToolDetailScopeProvider({
  userId,
  cloudAgentSessionId,
  organizationId,
  children,
}: Readonly<{
  userId?: string;
  cloudAgentSessionId: string | null;
  organizationId?: string;
  children: ReactNode;
}>) {
  const scope = useMemo<ToolDetailScope | null>(
    () =>
      userId !== undefined && cloudAgentSessionId !== null
        ? {
            userId,
            organizationId: organizationId ?? null,
            cloudAgentSessionId,
          }
        : null,
    [userId, cloudAgentSessionId, organizationId]
  );
  return createElement(ToolDetailScopeContext.Provider, { value: scope }, children);
}

export function useToolDetailScope(): ToolDetailScope | null {
  return useContext(ToolDetailScopeContext);
}
