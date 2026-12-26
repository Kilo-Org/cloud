import {
  createCloudAgentNextClient,
  createCloudAgentNextClientForModel,
  InsufficientCreditsError,
  type CloudAgentNextClient,
  type AgentMode,
  type PrepareSessionInput,
} from '@/lib/cloud-agent-next/cloud-agent-client';
import { computeCloudAgentNextBalanceCheckEligibility } from '@/lib/cloud-agent-next/balance-check-eligibility';
import {
  refusedBeforeAdmission,
  workerRefusalStatus,
} from '@/lib/cloud-agent-next/release-refused-send';
import { db } from '@kilocode/web-shared/lib/drizzle';
import type { RunSessionInput } from '@/lib/cloud-agent-next/run-session';
import { INSUFFICIENT_CREDITS_RESPONSE } from '@/lib/cloud-agent-next/run-session';
import {
  gitLabInstanceUrlFromIntegration,
  resolveGitLabToken,
  buildGitLabCloneUrl,
  validateGitLabRepoAccessForIntegration,
} from '@/lib/cloud-agent/gitlab-integration-helpers';
import { GitLabRepositoriesFetchError } from '@/lib/cloud-agent/gitlab-repositories-failure';
import type { GitLabCredentialActor } from '@/lib/integrations/platforms/gitlab/credential-broker-client';
import {
  GitLabInstanceUrlError,
  normalizeGitLabInstanceUrl,
} from '@/lib/integrations/platforms/gitlab/instance-url';
import type { CloudAgentAttachments } from '@/lib/cloud-agent/constants';
import { linkUploadedAttachments, releaseRefusedAttachments } from '@/lib/bot/attachments';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import { deriveBotCallbackProof, deriveBotCallbackToken } from '@/lib/bot/callback-token';
import { parseBotCallbackStep } from '@/lib/bot/step-budget';
import { ownerFromIntegration } from '@/lib/integrations/core/owner';
import type { Owner } from '@/lib/integrations/core/types';
import { captureException } from '@sentry/nextjs';
import type { PlatformIntegration } from '@kilocode/db';
import z from 'zod';
import { getBotUserId } from '@/lib/bot-users/bot-user-service';
import { resolveGitHubRepositoryForOwner } from '@/lib/slack-bot/github-repository-context';
import {
  getGitHubIntegrationById,
  getIntegrationForOrganization,
} from '@/lib/integrations/db/platform-integrations';
import { getGitLabIntegration } from '@/lib/integrations/gitlab-service';
import { PLATFORM } from '@/lib/integrations/core/constants';
import { authorizeGitHubRepository } from '@/lib/bot/github-repository-permission';
import { authorizeGitLabProject } from '@/lib/bot/gitlab-project-permission';

function isInvalidGitLabInstanceUrlError(error: unknown): boolean {
  if (error instanceof GitLabInstanceUrlError) {
    return !error.transient;
  }
  return (
    error instanceof GitLabRepositoriesFetchError &&
    error.failure.kind === 'other' &&
    error.failure.reason === 'invalid_instance_url'
  );
}

function buildBotCallbackUrl(botRequestId: string, currentStep: number | undefined): string {
  const url = new URL(`/api/internal/bot-session-callback/${botRequestId}`, APP_URL);
  url.searchParams.set('currentStep', String(parseBotCallbackStep(String(currentStep ?? 0))));
  return url.toString();
}

/**
 * Result from spawning a Cloud Agent session
 */
type SpawnCloudAgentResult = {
  response: string;
  cloudAgentSessionId?: string;
  kiloSessionId?: string;
};

// Structured as a single object (not z.union) so the JSON schema has a top-level
// "type": "object", which Anthropic's tool API requires.
export const spawnCloudAgentInputSchema = z.object({
  githubRepo: z
    .string()
    .regex(/^[-a-zA-Z0-9_.]+\/[-a-zA-Z0-9_.]+$/)
    .describe('The GitHub repository in owner/repo format (e.g., "facebook/react")')
    .optional(),
  gitlabProject: z
    .string()
    .regex(/^[-a-zA-Z0-9_.]+(?:\/[-a-zA-Z0-9_.]+)+$/)
    .describe(
      'The GitLab project path in group/project format (e.g., "mygroup/myproject"). May include nested groups (e.g., "group/subgroup/project").'
    )
    .optional(),
  prompt: z
    .string()
    .describe(
      'The task description for the Cloud Agent. Be specific about what changes or analysis you want.'
    ),
  mode: z
    .enum(['code', 'ask'])
    .describe(
      'The agent mode: "code" for making changes, "ask" for questions and explanations about existing code. When using "code", decide based on the conversation context whether the agent should create a new PR/MR or push to an existing one, and include that instruction in the prompt.'
    ),
});

export type SpawnCloudAgentInput = z.infer<typeof spawnCloudAgentInputSchema>;

/**
 * Spawn a Cloud Agent session and collect the results.
 * Supports both GitHub (githubRepo) and GitLab (gitlabProject) repositories.
 * Delegates to the shared runSessionToCompletion helper.
 */
export default async function spawnCloudAgentSession(
  args: SpawnCloudAgentInput,
  model: string,
  platformIntegration: PlatformIntegration,
  authToken: string,
  botRequestId: string,
  onSessionReady?: RunSessionInput['onSessionReady'],
  options?: {
    prSignature?: string;
    chatPlatform?: string;
    currentStep?: number;
    attachments?: CloudAgentAttachments;
    /** Linked Kilo user the caller authenticates as; selects the balance-check client for org payers. */
    payerUserId?: string;
    /** Linked Kilo user who triggered this run; authorizes their GitLab project access. */
    requesterUserId?: string;
    /** GitHub login of the account that triggered this bot run. */
    actorLogin?: string;
    /** Repository of the conversation the bot was mentioned in. */
    threadRepository?: string | null;
  }
): Promise<SpawnCloudAgentResult> {
  console.log('[KiloBot] spawnCloudAgentSession called:', {
    botRequestId,
    mode: args.mode,
    repository: args.githubRepo ?? args.gitlabProject ?? null,
  });

  // Build platform-specific prepare input
  let prepareInput: PrepareSessionInput;
  const mode: AgentMode = args.mode;
  const chatPlatform = options?.chatPlatform ?? 'slack';
  const payerUserId = options?.payerUserId;
  if (!args.githubRepo && !args.gitlabProject) {
    return { response: 'Error: You must specify either a githubRepo or a gitlabProject.' };
  }

  const githubAccessPurpose =
    options?.chatPlatform === 'slack' && platformIntegration.platform === 'slack'
      ? 'agent'
      : 'workflow';

  if (args.githubRepo) {
    const targetAuthorization = await authorizeGitHubRepository({
      platformIntegration,
      repository: args.githubRepo,
      threadRepository: options?.threadRepository,
      actorLogin: options?.actorLogin,
    });
    if (!targetAuthorization.allowed) {
      return { response: targetAuthorization.markdown };
    }
  }

  let prompt = args.prompt;

  // Append PR/MR signature to the prompt if available
  if (options?.prSignature) {
    prompt += options.prSignature;
  }

  const owner: Owner = ownerFromIntegration(platformIntegration);
  const kilocodeOrganizationId = owner.type === 'org' ? owner.id : undefined;

  if (args.gitlabProject) {
    const gitLabProjectErrorResponse = (error: unknown) => {
      if (isInvalidGitLabInstanceUrlError(error)) {
        return {
          response:
            "Error: The GitLab connection for this integration has an invalid instance URL. Update the integration's GitLab connection in Kilo Code settings.",
        };
      }
      captureException(error, {
        tags: { component: 'kilo-bot', op: 'spawn-cloud-agent-session-gitlab-project' },
        extra: { botRequestId, ownerType: owner.type },
      });
      return {
        response: 'Error: Could not verify access to that GitLab project. Please try again.',
      };
    };

    // Start the owner's GitLab integration lookup before awaiting the bot user
    // so the two independent reads overlap; the loaded row is reused for the
    // instance URL, project access validation, and token resolution.
    const integrationResultPromise = (
      owner.type === 'org'
        ? getIntegrationForOrganization(owner.id, PLATFORM.GITLAB)
        : getGitLabIntegration(owner)
    ).then(
      integration => ({ ok: true as const, integration }),
      error => ({ ok: false as const, error })
    );

    let gitLabActorUserId: string;
    if (owner.type === 'org') {
      const actorResult = await getBotUserId(owner.id, 'code-review').then(
        value => ({ ok: true as const, value }),
        error => ({ ok: false as const, error })
      );
      if (!actorResult.ok) {
        throw actorResult.error;
      }
      if (!actorResult.value) {
        return { response: 'Error: No acting user is configured for this GitLab organization.' };
      }
      gitLabActorUserId = actorResult.value;
    } else {
      gitLabActorUserId = owner.id;
    }

    const integrationResult = await integrationResultPromise;
    if (!integrationResult.ok) {
      return gitLabProjectErrorResponse(integrationResult.error);
    }
    const integration = integrationResult.integration;
    if (!integration) {
      return {
        response:
          "Error: That GitLab project is not available through this account's GitLab integration.",
      };
    }

    let instanceUrl: string;
    try {
      instanceUrl = gitLabInstanceUrlFromIntegration(integration);
      if (owner.type === 'org') {
        normalizeGitLabInstanceUrl(instanceUrl);
      }
    } catch (error) {
      return gitLabProjectErrorResponse(error);
    }

    const actor: GitLabCredentialActor =
      owner.type === 'org'
        ? { userId: gitLabActorUserId, organizationId: owner.id }
        : { userId: owner.id };

    const validationResultPromise = validateGitLabRepoAccessForIntegration(
      integration,
      actor,
      args.gitlabProject
    ).then(
      value => ({ ok: true as const, value }),
      error => ({ ok: false as const, error })
    );
    const tokenResultPromise = resolveGitLabToken(integration, actor).then(
      value => ({ ok: true as const, value }),
      error => ({ ok: false as const, error })
    );

    const [validationResult, tokenResult] = await Promise.all([
      validationResultPromise,
      tokenResultPromise,
    ]);

    if (!validationResult.ok) {
      return gitLabProjectErrorResponse(validationResult.error);
    }
    if (!validationResult.value) {
      return {
        response:
          "Error: That GitLab project is not available through this account's GitLab integration.",
      };
    }

    let projectAuthorization;
    try {
      projectAuthorization = await authorizeGitLabProject({
        project: args.gitlabProject,
        projectInstanceUrl: instanceUrl,
        organizationOwned: owner.type === 'org',
        requesterUserId: options?.requesterUserId ?? (owner.type === 'user' ? owner.id : undefined),
      });
    } catch (error) {
      return gitLabProjectErrorResponse(error);
    }
    if (!projectAuthorization.allowed) {
      return { response: projectAuthorization.markdown };
    }

    // GitLab path: use the token lookup started alongside access validation
    if (!tokenResult.ok) {
      throw tokenResult.error;
    }
    const gitlabToken = tokenResult.value;

    if (!gitlabToken) {
      return {
        response:
          'Error: No GitLab token available. Please ensure a GitLab integration is connected in your Kilo Code settings.',
      };
    }

    const gitUrl = buildGitLabCloneUrl(args.gitlabProject, instanceUrl);

    const isSelfHosted = !/^https?:\/\/(www\.)?gitlab\.com(\/|$)/i.test(instanceUrl);
    console.log(
      '[KiloBot] GitLab session - project:',
      args.gitlabProject,
      'instance:',
      isSelfHosted ? 'self-hosted' : 'gitlab.com'
    );

    prepareInput = {
      prompt,
      mode,
      model,
      gitUrl,
      gitToken: gitlabToken,
      platform: 'gitlab',
      kilocodeOrganizationId,
      createdOnPlatform: chatPlatform,
      attachments: options?.attachments,
    };
  } else {
    if (!args.githubRepo) {
      // Unreachable given the guard above (one of githubRepo/gitlabProject
      // is always set here), but keeps the repository lookup below type-safe.
      return { response: 'Error: You must specify either a githubRepo or a gitlabProject.' };
    }

    const repository = await resolveGitHubRepositoryForOwner(
      owner,
      args.githubRepo,
      githubAccessPurpose
    );
    if (!repository) {
      return {
        response:
          "Error: That GitHub repository is not uniquely available through this organization's approved GitHub connections.",
      };
    }

    const githubIntegration = await getGitHubIntegrationById(owner, repository.githubIntegrationId);
    if (!githubIntegration) {
      return {
        response: 'Error: That GitHub connection is no longer available to this Kilo organization.',
      };
    }

    prepareInput = {
      githubRepo: args.githubRepo,
      prompt,
      mode,
      model,
      githubIntegrationId: repository.githubIntegrationId,
      githubAccessPurpose,
      kilocodeOrganizationId,
      createdOnPlatform: chatPlatform,
      attachments: options?.attachments,
    };
  }

  const [callbackToken, callbackProof] = await Promise.all([
    deriveBotCallbackToken(botRequestId),
    deriveBotCallbackProof(botRequestId, parseBotCallbackStep(String(options?.currentStep ?? 0))),
  ]).catch(error => {
    captureException(error, {
      tags: { component: 'kilo-bot', op: 'spawn-cloud-agent-session' },
      extra: { botRequestId },
    });
    throw error;
  });
  prepareInput.callbackTarget = {
    url: buildBotCallbackUrl(botRequestId, options?.currentStep),
    headers: {
      'X-Bot-Callback-Token': callbackToken,
      'X-Bot-Callback-Proof': callbackProof,
    },
  };

  // Mirror the web router: free and BYOK-billable models skip the worker-side
  // $1 balance minimum (they cost the payer nothing); paid models use the
  // default client so the balance middleware gates initiate.
  let client: CloudAgentNextClient;
  try {
    const eligibility = await computeCloudAgentNextBalanceCheckEligibility({
      fromDb: db,
      user: { id: payerUserId ?? owner.id },
      modelId: model,
      organizationId: kilocodeOrganizationId,
    });
    client = createCloudAgentNextClientForModel(authToken, eligibility);
  } catch (error) {
    console.error('[KiloBot] Failed to resolve balance-check eligibility:', error);
    captureException(error, {
      tags: { component: 'kilo-bot', op: 'spawn-cloud-agent-session' },
      extra: { botRequestId, model },
    });
    // Fail closed: the default client keeps the balance check enabled.
    client = createCloudAgentNextClient(authToken);
  }

  let cloudAgentSessionId: string;
  let kiloSessionId: string;

  // Link this message's attachment rows before the worker can accept the
  // session, so the reaper keeps their objects while a session references them.
  // A row that is already gone fails the dispatch instead of starting a session
  // with a missing attachment.
  const attachmentUserId = payerUserId ?? owner.id;
  let linkedAttachmentKeys: string[] = [];
  try {
    linkedAttachmentKeys = await linkUploadedAttachments(attachmentUserId, options?.attachments);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { response: `Error: ${message}` };
  }

  try {
    const prepared = await client.prepareSession(prepareInput);
    cloudAgentSessionId = prepared.cloudAgentSessionId;
    kiloSessionId = prepared.kiloSessionId;
  } catch (error) {
    // The worker registers or starts the session before it answers, so only an
    // answer that proves it refused this prepare leaves no session behind. A
    // timeout, a request the caller closed, or a 5xx proves nothing: the session
    // may exist and still reference these rows, so those keep them linked.
    if (refusedBeforeAdmission(workerRefusalStatus(error))) {
      await releaseRefusedAttachments(attachmentUserId, options?.attachments, linkedAttachmentKeys);
    }
    if (error instanceof InsufficientCreditsError) {
      return { response: INSUFFICIENT_CREDITS_RESPONSE };
    }
    const message = error instanceof Error ? error.message : String(error);
    return { response: `Error preparing Cloud Agent: ${message}` };
  }

  try {
    await client.initiateFromPreparedSession({
      cloudAgentSessionId,
    });
  } catch (error) {
    // An answer that proves the worker refused this initiate before it admitted
    // the turn means no session consumes these uploads, so the rows go back to
    // 'pending' for a retried tool call and the run-level cleanup. A transport
    // failure, a timeout or a 5xx proves nothing, because the worker may have
    // accepted the turn, so those keep the rows linked and their objects intact.
    if (refusedBeforeAdmission(workerRefusalStatus(error))) {
      await releaseRefusedAttachments(attachmentUserId, options?.attachments, linkedAttachmentKeys);
    }
    if (error instanceof InsufficientCreditsError) {
      // The session record exists at this point; release it promptly with a
      // best-effort cleanup so it does not linger until periodic expiry.
      void Promise.resolve(client.cleanupSession?.(cloudAgentSessionId)).catch(() => {});
      return { response: INSUFFICIENT_CREDITS_RESPONSE };
    }
    const message = error instanceof Error ? error.message : String(error);
    return {
      response: `Error initiating Cloud Agent: ${message}`,
      cloudAgentSessionId,
      kiloSessionId,
    };
  }

  try {
    onSessionReady?.({ cloudAgentSessionId, kiloSessionId });
  } catch (error) {
    console.error('[KiloBot] onSessionReady callback error:', error);
    captureException(error, {
      tags: { component: 'kilo-bot', op: 'onSessionReady' },
      extra: { cloudAgentSessionId, kiloSessionId },
    });
  }

  const response =
    mode === 'code'
      ? 'Cloud Agent session started. I will post the final result back in this thread when it completes.'
      : 'Cloud Agent session started. I will post the final response back in this thread when it completes.';

  return { response, cloudAgentSessionId, kiloSessionId };
}
