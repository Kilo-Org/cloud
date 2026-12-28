/**
 * New primary public surface for creating a cloud-agent session.
 *
 * After its external ownership-row prerequisite is created, `start` sends a
 * grouped command to the session Durable Object to persist registration metadata
 * and durably admit the canonical initial user turn. The alarm-driven flusher
 * delivers that queued message once preparation completes.
 *
 * Auth: user-token only (`protectedProcedure`). Personal sessions are user-scoped;
 * organization context is membership-checked before profile resolution or any
 * session ownership state is created.
 */
import { protectedProcedure } from '../auth.js';
import { logger, withLogTags } from '../../logger.js';
import type * as z from 'zod';
import { StartSessionInput, StartSessionOutput } from '../schemas.js';
import type { ProfileInput, RepositoryInput } from '../schemas.js';
import { createSessionWithLedger, startNewSession } from '../../session/session-registration.js';
import type { SessionCreateRequest } from '../../session/session-requests.js';
import { preflightSessionCreation } from './session-creation-preflight.js';

type SessionStartHandlers = {
  start: typeof startSessionHandler;
};

export function createSessionStartHandlers(): SessionStartHandlers {
  return { start: startSessionHandler };
}

export function repositoryInputToSessionRepository(
  repo: RepositoryInput
): SessionCreateRequest['repository'] {
  switch (repo.type) {
    case 'github':
      return {
        type: 'github',
        repo: repo.repo,
        githubAccessPurpose: 'workflow',
        ...(repo.githubIntegrationId ? { githubIntegrationId: repo.githubIntegrationId } : {}),
        branch: repo.branch,
      };
    case 'gitlab':
      return { type: 'gitlab', url: repo.url, branch: repo.branch };
    case 'bitbucket':
      return {
        type: 'bitbucket',
        url: repo.url,
        workspaceUuid: repo.workspaceUuid,
        repositoryUuid: repo.repositoryUuid,
        bitbucketIntegrationId: repo.bitbucketIntegrationId,
        branch: repo.branch,
      };
    case 'git':
      return { type: 'git', url: repo.url, token: repo.token, branch: repo.branch };
  }
}

export function profileInputToSessionProfile(
  profile: ProfileInput
): SessionCreateRequest['profile'] {
  return profile ? { id: profile.id, overrides: profile.overrides } : undefined;
}

// Public callers may only describe a recognized client origin. Internal and
// automation origins (for example code-review or security-remediation) select
// sandbox allocation capability, credential resolution, and model-validation
// feature headers downstream, so they are never accepted from this surface.
const PUBLIC_START_CREATED_ON_PLATFORMS: ReadonlySet<string> = new Set([
  'cloud-agent',
  'cloud-agent-web',
  'desktop',
  'cli',
  'vscode',
]);

function publicStartCreatedOnPlatform(value: string | undefined): string | undefined {
  return value !== undefined && PUBLIC_START_CREATED_ON_PLATFORMS.has(value) ? value : undefined;
}

function startInputToSessionCreateRequest(
  input: z.infer<typeof StartSessionInput>
): SessionCreateRequest {
  const profile = input.profile;
  const repository = {
    ...repositoryInputToSessionRepository(input.repository),
    ...(input.baseBranch === undefined ? {} : { baseBranch: input.baseBranch }),
    ...(input.baseSha === undefined ? {} : { baseSha: input.baseSha }),
  };

  return {
    initialTurn: {
      type: 'prompt',
      id: input.message.id,
      prompt: input.message.prompt,
      attachments: input.message.attachments,
    },
    agent: input.agent,
    repository,
    ...(input.parentWorktreeId === undefined ? {} : { parentWorktreeId: input.parentWorktreeId }),
    ...(input.runtime ? { runtime: input.runtime } : {}),
    profile: profileInputToSessionProfile(profile),
    finalization: input.finalization,
    options: input.options
      ? {
          kilocodeOrganizationId: input.options.kilocodeOrganizationId,
          createdOnPlatform: publicStartCreatedOnPlatform(input.options.createdOnPlatform),
        }
      : undefined,
  };
}

const startSessionHandler = protectedProcedure
  .input(StartSessionInput)
  .output(StartSessionOutput)
  .mutation(async ({ input, ctx }) => {
    return withLogTags({ source: 'start' }, async () => {
      const request = await preflightSessionCreation(
        startInputToSessionCreateRequest(input),
        ctx,
        'start'
      );

      if (input.operationKey !== undefined) {
        const registration = await createSessionWithLedger(
          request,
          {
            env: ctx.env,
            executionCtx: ctx.executionCtx,
            signal: ctx.request.signal,
            userId: ctx.userId,
            authToken: ctx.authToken,
            botId: ctx.botId,
            hostedTenant: ctx.hostedTenant,
            legacyTokenOrganizationId: ctx.legacyTokenOrganizationId,
            utsSessionReaderOrganizationId: ctx.utsSessionReaderOrganizationId,
          },
          {
            billingOrigin: 'cloud-agent',
            operationKey: input.operationKey,
            includeInitialMessage: true,
            resolveSavedAllocationBeforeAdmission: true,
            startedAt: Date.now(),
          }
        );
        if (!registration.messageId) {
          throw new Error('Session create completed without an initial message ID');
        }
        return {
          cloudAgentSessionId: registration.cloudAgentSessionId,
          kiloSessionId: registration.kiloSessionId,
          messageId: registration.messageId,
          replayed: registration.replayed === true,
          delivery: registration.delivery ?? 'queued',
        };
      }

      const registration = await startNewSession(
        request,
        {
          env: ctx.env,
          executionCtx: ctx.executionCtx,
          signal: ctx.request.signal,
          userId: ctx.userId,
          authToken: ctx.authToken,
          botId: ctx.botId,
          hostedTenant: ctx.hostedTenant,
          legacyTokenOrganizationId: ctx.legacyTokenOrganizationId,
          utsSessionReaderOrganizationId: ctx.utsSessionReaderOrganizationId,
        },
        { billingOrigin: 'cloud-agent' }
      );
      const ack = registration.admission;

      logger
        .withFields({
          cloudAgentSessionId: registration.cloudAgentSessionId,
          kiloSessionId: registration.kiloSessionId,
          messageId: ack.messageId,
          delivery: 'queued',
        })
        .info('Session started, initial message queued');

      return {
        cloudAgentSessionId: registration.cloudAgentSessionId,
        kiloSessionId: registration.kiloSessionId,
        messageId: ack.messageId,
        delivery: 'queued',
      };
    });
  });
