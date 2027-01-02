import { TRPCError } from '@trpc/server';
import * as z from 'zod';
import {
  cloudAgentWorktreeIdSchema,
  permissionResponseSchema,
  sessionIdSchema as kiloSessionIdSchema,
} from '@kilocode/session-ingest-contracts';
import { queryOrgPendingInteractionsTarget } from '@kilocode/worker-utils/cloud-agent-session-access';
import { getWorkerDb } from '@kilocode/db/client';
import { logger, withLogTags } from '../../logger.js';
import type { SessionId, Env } from '../../types.js';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import {
  cloudAgentManagedProcedure,
  cloudAgentPendingInteractionsReadProcedure,
  protectedProcedure,
} from '../auth.js';
import { sessionIdSchema } from '../schemas.js';
import { readPendingInteractions } from '../../sandbox-session/session-rpc.js';
import { requireCurrentSessionAccess } from '../../session-access.js';
import { expectedSessionOrganizationId } from '../../hosted-tenant.js';
import { canonicalOrganizationIdSchema, sameOrganizationId } from '../../shared/organization-id.js';
import { answerWithAdmission } from '../../session/answer-admission.js';
import type { ResolvedPayer } from '../../session/prompt-balance.js';
import {
  pendingQueueFullAdmissionFailure,
  throwAdmissionError,
} from '../../session/queue-message.js';
import { getSandboxSessionStub } from '../../sandbox-session/session-stub.js';
import {
  controlPlaneAnswersSchema,
  type ControlPlaneAnswerReply,
} from '../../shared/control-plane-protocol.js';
import type { TRPCContext } from '../../types.js';

const expectedOrgSession = z.object({
  expectedKiloSessionId: kiloSessionIdSchema,
  expectedWorktreeId: cloudAgentWorktreeIdSchema,
});

/**
 * Forwards one question/permission reply through the shared answer admission.
 * A live turn answers inside its own paid turn. An answer that would become a
 * new turn passes the balance and model preflight first, so a refusal reaches
 * the client as the same error the prompt mutation returns, and the pending
 * interaction stays answerable.
 */
async function answerControlPlane(
  env: Env,
  userId: string,
  credential: Pick<TRPCContext, 'authToken' | 'utsWriteBearer' | 'personalRuntimeControl'>,
  sessionId: SessionId,
  reply: ControlPlaneAnswerReply,
  /** The payer the mutation's own access gate already resolved. */
  resolvedPayer: ResolvedPayer,
  ctx?: SecretsExecutionContext
): Promise<{ success: boolean }> {
  const outcome = await answerWithAdmission({
    env,
    ctx,
    userId,
    authToken: credential.authToken,
    utsWriteBearer: credential.utsWriteBearer,
    personalRuntimeControl: credential.personalRuntimeControl,
    cloudAgentSessionId: sessionId,
    resolvedPayer,
    reply,
  });
  switch (outcome.outcome) {
    case 'sent':
      return { success: true };
    case 'not_found':
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Session not found' });
    case 'not_pending':
      return { success: false };
    case 'queue-full':
      // The same retryable capacity refusal a prompt reports.
      return throwAdmissionError(pendingQueueFullAdmissionFailure());
    case 'invalid':
      // The reply carries nothing to send. The interaction still waits, so this
      // is a malformed request, not a dead interaction.
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'The answer carries no text; reply again',
      });
    case 'retryable':
      // The interaction still waits; only the session moved on. `CONFLICT` is
      // not a terminal client code, and the cause marks the retry explicitly.
      throw new TRPCError({
        code: 'CONFLICT',
        message: 'The session moved on; send the answer again',
        cause: { error: 'ANSWER_RETRY_REQUIRED', retryable: true },
      });
    case 'unavailable':
      throw new TRPCError({
        code: 'SERVICE_UNAVAILABLE',
        message: 'Durable prompt admission is unavailable',
      });
    case 'balance':
      // Mirror the facade projection: a payer scope the caller cannot reach is a
      // hidden root, and a read failure is retryable.
      throw new TRPCError({
        code:
          outcome.status === 402
            ? 'PAYMENT_REQUIRED'
            : outcome.status === 404
              ? 'NOT_FOUND'
              : outcome.status === 503
                ? 'SERVICE_UNAVAILABLE'
                : 'INTERNAL_SERVER_ERROR',
        message: outcome.message,
      });
  }
}

type AnswerMutationOptions = {
  source: string;
  reply: ControlPlaneAnswerReply;
  logFields: Record<string, unknown>;
  successMessage: string;
  failureMessage: string;
};

/**
 * Shared access gate, control-plane forwarding, logging, and TRPC error
 * mapping for the question and permission answer mutations.
 */
async function forwardAnswerMutation(
  ctx: TRPCContext,
  sessionId: SessionId,
  { source, reply, logFields, successMessage, failureMessage }: AnswerMutationOptions
): Promise<{ success: boolean }> {
  const { userId, env } = ctx;
  return withLogTags({ source }, async () => {
    logger.setTags({ userId, sessionId });
    try {
      const access = await requireCurrentSessionAccess({
        env,
        kiloUserId: userId,
        cloudAgentSessionId: sessionId,
        expectedOrganizationId: expectedSessionOrganizationId(ctx),
        validatedSessionAccess: ctx.validatedSessionAccess,
      });
      const result = await answerControlPlane(
        env,
        userId,
        ctx,
        sessionId,
        reply,
        { organizationId: access.organizationId },
        ctx.executionCtx
      );
      logger.withFields({ ...logFields, success: result.success }).info(successMessage);
      return { success: result.success };
    } catch (error) {
      if (error instanceof TRPCError) throw error;
      const errorMsg = error instanceof Error ? error.message : String(error);
      logger.withFields({ error: errorMsg }).error(failureMessage);
      throw new TRPCError({
        code: 'INTERNAL_SERVER_ERROR',
        message: `${failureMessage}: ${errorMsg}`,
      });
    }
  });
}

export function createSessionQuestionHandlers() {
  return {
    answerQuestion: cloudAgentManagedProcedure
      .input(
        z.object({
          sessionId: sessionIdSchema,
          questionId: z.string().min(1),
          organizationId: canonicalOrganizationIdSchema.optional(),
          answers: controlPlaneAnswersSchema,
        })
      )
      .mutation(async ({ input, ctx }) => {
        return forwardAnswerMutation(ctx, input.sessionId as SessionId, {
          source: 'answerQuestion',
          reply: {
            action: 'answer',
            questionId: input.questionId,
            answers: input.answers,
          },
          logFields: { questionId: input.questionId },
          successMessage: 'Question answer forwarded to session',
          failureMessage: 'Failed to answer question',
        });
      }),

    rejectQuestion: cloudAgentManagedProcedure
      .input(
        z.object({
          sessionId: sessionIdSchema,
          questionId: z.string().min(1),
          organizationId: canonicalOrganizationIdSchema.optional(),
        })
      )
      .mutation(async ({ input, ctx }) => {
        return forwardAnswerMutation(ctx, input.sessionId as SessionId, {
          source: 'rejectQuestion',
          reply: {
            action: 'reject',
            questionId: input.questionId,
          },
          logFields: { questionId: input.questionId },
          successMessage: 'Question rejection forwarded to session',
          failureMessage: 'Failed to reject question',
        });
      }),

    answerPermission: protectedProcedure
      .input(
        z.object({
          sessionId: sessionIdSchema,
          permissionId: z.string().min(1),
          response: permissionResponseSchema,
        })
      )
      .output(z.object({ success: z.boolean() }))
      .mutation(async ({ input, ctx }) => {
        return forwardAnswerMutation(ctx, input.sessionId as SessionId, {
          source: 'answerPermission',
          reply: {
            action: 'permission',
            permissionId: input.permissionId,
            response: input.response,
          },
          logFields: { permissionId: input.permissionId },
          successMessage: 'Permission answer forwarded to session',
          failureMessage: 'Failed to answer permission',
        });
      }),

    /**
     * Read the interactions a session currently waits on. A caller must own the
     * session: an unauthorized read fails rather than reporting an empty pending
     * set.
     */
    getPendingInteractions: cloudAgentPendingInteractionsReadProcedure
      .input(
        z.object({
          cloudAgentSessionId: sessionIdSchema,
          organizationId: canonicalOrganizationIdSchema.optional(),
          expectedKiloSessionId: z.unknown().optional(),
          expectedWorktreeId: z.unknown().optional(),
        })
      )
      .output(
        z.object({
          questions: z.array(z.unknown()),
          permissions: z.array(z.unknown()),
        })
      )
      .query(async ({ input, ctx }) => {
        const {
          env,
          utsSessionReaderUserId,
          utsOrgPendingInteractionsOrganizationId: organizationId,
        } = ctx;
        const userId = utsSessionReaderUserId ?? ctx.userId;
        const sessionId = input.cloudAgentSessionId as SessionId;
        if (utsSessionReaderUserId !== undefined && organizationId !== undefined) {
          const expected = expectedOrgSession.safeParse(input);
          if (!expected.success || !sameOrganizationId(input.organizationId, organizationId)) {
            throw new TRPCError({ code: 'FORBIDDEN', message: 'Session access denied' });
          }
          const session = await queryOrgPendingInteractionsTarget(
            getWorkerDb(env.HYPERDRIVE.connectionString),
            { kiloUserId: userId, cloudAgentSessionId: sessionId, organizationId }
          ).catch(cause => {
            throw new TRPCError({
              code: 'SERVICE_UNAVAILABLE',
              message: 'Session access is temporarily unavailable',
              cause,
            });
          });
          if (
            session?.kiloSessionId !== expected.data.expectedKiloSessionId ||
            session.worktreeId !== expected.data.expectedWorktreeId
          ) {
            throw new TRPCError({ code: 'FORBIDDEN', message: 'Session access denied' });
          }
        } else {
          await requireCurrentSessionAccess({
            env,
            kiloUserId: userId,
            cloudAgentSessionId: sessionId,
            expectedOrganizationId:
              utsSessionReaderUserId === undefined ? expectedSessionOrganizationId(ctx) : null,
            validatedSessionAccess: ctx.validatedSessionAccess,
          });
        }
        const pending = await readPendingInteractions(
          getSandboxSessionStub(env, userId, sessionId)
        );
        return ctx.cloudAgentAuthority ? { ...pending, permissions: [] } : pending;
      }),
  };
}
