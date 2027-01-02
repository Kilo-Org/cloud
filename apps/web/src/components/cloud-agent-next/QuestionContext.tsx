'use client';

import { createContext, useCallback, useContext, useMemo, type ReactNode } from 'react';
import type { PermissionResponse } from '@kilocode/session-ingest-contracts';

export type { PermissionResponse };

type InteractionContextValue = {
  cloudAgentSessionId: string | null;
  organizationId: string | null;
  /** Supplied by the host to route card interactions through the session manager. */
  answerQuestion?: (requestId: string, answers: string[][]) => Promise<void>;
  rejectQuestion?: (requestId: string) => Promise<void>;
  respondToPermission?: (requestId: string, response: PermissionResponse) => Promise<void>;
};

const InteractionContext = createContext<InteractionContextValue>({
  cloudAgentSessionId: null,
  organizationId: null,
});

type InteractionContextProviderProps = InteractionContextValue & {
  children: ReactNode;
};

export function InteractionContextProvider({
  cloudAgentSessionId,
  organizationId,
  answerQuestion,
  rejectQuestion,
  respondToPermission,
  children,
}: InteractionContextProviderProps) {
  const value = useMemo(
    () => ({
      cloudAgentSessionId,
      organizationId,
      answerQuestion,
      rejectQuestion,
      respondToPermission,
    }),
    [cloudAgentSessionId, organizationId, answerQuestion, rejectQuestion, respondToPermission]
  );
  return <InteractionContext.Provider value={value}>{children}</InteractionContext.Provider>;
}

export function useCloudAgentInteraction() {
  const {
    answerQuestion: answerQuestionOverride,
    rejectQuestion: rejectQuestionOverride,
    respondToPermission: respondToPermissionOverride,
  } = useContext(InteractionContext);

  const answerQuestion = useCallback(
    async (requestId: string, answers: string[][]) => {
      if (answerQuestionOverride) return answerQuestionOverride(requestId, answers);
    },
    [answerQuestionOverride]
  );

  const rejectQuestion = useCallback(
    async (requestId: string) => {
      if (rejectQuestionOverride) return rejectQuestionOverride(requestId);
    },
    [rejectQuestionOverride]
  );

  const respondToPermission = useCallback(
    async (requestId: string, response: PermissionResponse) => {
      if (respondToPermissionOverride) return respondToPermissionOverride(requestId, response);
    },
    [respondToPermissionOverride]
  );

  return useMemo(
    () => ({ answerQuestion, rejectQuestion, respondToPermission }),
    [answerQuestion, rejectQuestion, respondToPermission]
  );
}
