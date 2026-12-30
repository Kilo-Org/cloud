'use client';

import { createContext, useCallback, useContext, useMemo, type ReactNode } from 'react';
import { useRawTRPCClient } from '@/lib/trpc/utils';

export type PermissionResponse = 'once' | 'always' | 'reject';

type InteractionContextValue = {
  cloudAgentSessionId: string | null;
  organizationId: string | null;
  /** When set, cards route through the session manager instead of tRPC. */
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

type RawTRPCClient = ReturnType<typeof useRawTRPCClient>;

function invokeSessionMutation(
  trpcClient: RawTRPCClient,
  organizationId: string | null,
  mutation: {
    organization: (organizationId: string) => Promise<unknown>;
    personal: () => Promise<unknown>;
  }
): Promise<unknown> {
  if (organizationId) return mutation.organization(organizationId);
  return mutation.personal();
}

export function useCloudAgentInteraction() {
  const {
    cloudAgentSessionId: sessionId,
    organizationId,
    answerQuestion: answerQuestionOverride,
    rejectQuestion: rejectQuestionOverride,
    respondToPermission: respondToPermissionOverride,
  } = useContext(InteractionContext);
  const trpcClient = useRawTRPCClient();

  const answerQuestion = useCallback(
    async (requestId: string, answers: string[][]) => {
      if (answerQuestionOverride) return answerQuestionOverride(requestId, answers);
      if (!sessionId) return;
      await invokeSessionMutation(trpcClient, organizationId, {
        organization: orgId =>
          trpcClient.organizations.cloudAgentNext.answerQuestion.mutate(
            { sessionId, questionId: requestId, answers, organizationId: orgId },
            { context: { skipBatch: true } }
          ),
        personal: () =>
          trpcClient.cloudAgentNext.answerQuestion.mutate(
            { sessionId, questionId: requestId, answers },
            { context: { skipBatch: true } }
          ),
      });
    },
    [answerQuestionOverride, sessionId, organizationId, trpcClient]
  );

  const rejectQuestion = useCallback(
    async (requestId: string) => {
      if (rejectQuestionOverride) return rejectQuestionOverride(requestId);
      if (!sessionId) return;
      await invokeSessionMutation(trpcClient, organizationId, {
        organization: orgId =>
          trpcClient.organizations.cloudAgentNext.rejectQuestion.mutate(
            { sessionId, questionId: requestId, organizationId: orgId },
            { context: { skipBatch: true } }
          ),
        personal: () =>
          trpcClient.cloudAgentNext.rejectQuestion.mutate(
            { sessionId, questionId: requestId },
            { context: { skipBatch: true } }
          ),
      });
    },
    [rejectQuestionOverride, sessionId, organizationId, trpcClient]
  );

  const respondToPermission = useCallback(
    async (requestId: string, response: PermissionResponse) => {
      if (respondToPermissionOverride) return respondToPermissionOverride(requestId, response);
      if (!sessionId) return;
      await invokeSessionMutation(trpcClient, organizationId, {
        organization: orgId =>
          trpcClient.organizations.cloudAgentNext.answerPermission.mutate(
            { organizationId: orgId, sessionId, permissionId: requestId, response },
            { context: { skipBatch: true } }
          ),
        personal: () =>
          trpcClient.cloudAgentNext.answerPermission.mutate(
            { sessionId, permissionId: requestId, response },
            { context: { skipBatch: true } }
          ),
      });
    },
    [respondToPermissionOverride, sessionId, organizationId, trpcClient]
  );

  return useMemo(
    () => ({ answerQuestion, rejectQuestion, respondToPermission }),
    [answerQuestion, rejectQuestion, respondToPermission]
  );
}
