import { BOT_USER_AGENT, BOT_VERSION, MAX_ITERATIONS, SUMMARY_MODEL } from '@/lib/bot/constants';
import { getGitHubRepositoryFullNameFromThread } from '@/lib/bot/github-thread';
import { getBotPlatform, type BotPlatform } from '@/lib/bot/platforms';
import { composeBotAttachmentPromptContext, composeBotSystemPrompt } from '@/lib/bot/prompt';
import { getGitHubRepositoryReference } from '@/lib/bot/platforms/github';
import { buildPrSignature } from '@/lib/bot/pr-signature';
import { recordBotRequestCloudAgentSession, updateBotRequest } from '@/lib/bot/request-logging';
import { getNextBotCallbackStep, getRemainingBotIterations } from '@/lib/bot/step-budget';
import { resolveBotRunModel } from '@/lib/bot/model';
import {
  botInferenceAuthorization,
  BotInferenceReconnectRequired,
} from '@/lib/bot/inference-authorization';
import {
  botCloudAgentToken,
  BotCloudAgentReconnectRequired,
} from '@/lib/bot/cloud-agent-authorization';
import { getBotState } from '@/lib/bot/state';
import { verifyKiloUserLink } from '@/lib/bot-identity';
import { isBotUserAccountAvailable } from '@/lib/bot/platform-helpers';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { findEffectiveOrganizationSsoStatus } from '@kilocode/worker-utils/organization-sso';
import { PLATFORM } from '@/lib/integrations/core/constants';
import spawnCloudAgentSession, {
  spawnCloudAgentInputSchema,
  type SpawnCloudAgentInput,
} from '@/lib/bot/tools/spawn-cloud-agent-session';
import { buildSessionUrl } from '@/lib/cloud-agent-next/session-url';
import { prepareCloudAgentWorkflowUser } from '@/lib/auth/cloud-agent-workflow-user';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import { FEATURE_HEADER } from '@kilocode/web-shared/lib/feature-detection';
import { ownerFromIntegration } from '@/lib/integrations/core/owner';
import type { CloudAgentAttachments } from '@/lib/cloud-agent/constants';
import {
  formatGitHubRepositoriesForPrompt,
  getGitHubRepositoryContext,
} from '@/lib/slack-bot/github-repository-context';
import {
  formatGitLabRepositoriesForPrompt,
  getGitLabRepositoryContext,
} from '@/lib/slack-bot/gitlab-repository-context';
import { isFreeModel } from '@kilocode/web-shared/lib/ai-gateway/is-free-model';
import {
  generateApiToken,
  generateCloudAgentWorkflowToken,
  TOKEN_EXPIRY,
} from '@/lib/auth/kilo-token-signing';
import { captureException } from '@sentry/nextjs';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import type { PlatformIntegration, User } from '@kilocode/db';
import type { BotRequestStep } from '@kilocode/db/schema';
import { ToolLoopAgent, generateText, isStepCount, tool } from 'ai';
import type { StepResult, ToolSet } from 'ai';
import { Actions, Card, CardText, LinkButton, Section } from 'chat';
import type { Author, Message, Thread } from 'chat';
import { randomUUID } from 'crypto';

export type BotAgentContinuation = {
  finalText: string;
  /**
   * True when `runBotAgent` already posted a visible message directly into the
   * thread (for example, a public reconnect link prompt on GitHub or Linear) so
   * callers should not post a duplicate follow-up message.
   */
  replyAlreadyPosted?: boolean;
  startedCloudAgentSession: boolean;
  collectedSteps: BotRequestStep[];
  responseTimeMs: number;
};

type RunBotAgentParams = {
  thread: Thread;
  message: BotAgentMessageLike;
  /** Full chat Message for PR signature (has `raw` for platform-specific fields). */
  rawMessage?: Message;
  /** A callback's synthetic author is not a provider identity. */
  callbackSourceMessage?: Message;
  platformIntegration: PlatformIntegration;
  user: User;
  botRequestId: string;
  prompt: string;
  /** Pre-uploaded supported attachments from the user's message (already in R2). */
  attachments?: CloudAgentAttachments;
  /** Names of referenced files this message did not forward, so the run can say they are missing. */
  declinedAttachmentFilenames?: string[];
  completedStepCount?: number;
  initialSteps?: BotRequestStep[];
  /**
   * GitHub login of the account that triggered this run. Absent for
   * continuations that carry no verified account identity.
   */
  actorLogin?: string;
  onSessionReady?: (params: {
    kiloSessionId: string;
    cloudAgentSessionId: string;
    prompt: string;
  }) => void;
};

export type BotAgentMessageLike = {
  author: Pick<Author, 'fullName' | 'isBot' | 'isMe' | 'userId' | 'userName'>;
  id: string;
  text: string;
};

function serializeStep(step: StepResult<ToolSet>, stepNumberOffset: number): BotRequestStep {
  return {
    stepNumber: step.stepNumber + stepNumberOffset,
    finishReason: step.finishReason,
    toolCalls: step.staticToolCalls.map(tc => ({ name: tc.toolName, args: tc.input })),
    toolResults: step.staticToolResults.map(tr => ({ name: tr.toolName, result: tr.output })),
    usage: {
      inputTokens: step.usage.inputTokens ?? undefined,
      outputTokens: step.usage.outputTokens ?? undefined,
      totalTokens: step.usage.totalTokens ?? undefined,
    },
  };
}

async function buildSystemPrompt(
  botPlatform: BotPlatform,
  platformIntegration: PlatformIntegration,
  thread: Thread,
  triggerMessage: BotAgentMessageLike,
  githubRepo: string | null
) {
  const owner = ownerFromIntegration(platformIntegration);

  const [githubContext, gitlabContext, conversationContext] = await Promise.all([
    githubRepo
      ? null
      : getGitHubRepositoryContext(
          owner,
          thread.adapter.name === 'slack' && platformIntegration.platform === 'slack'
            ? 'agent'
            : 'workflow'
        ),
    githubRepo ? null : getGitLabRepositoryContext(owner),
    botPlatform.getConversationContext({ thread, triggerMessage, platformIntegration }),
  ]);

  return composeBotSystemPrompt({
    platform: botPlatform.platform,
    documentationUrl: botPlatform.documentationUrl,
    hasGitHubRepositories: Boolean(githubContext?.repositories),
    hasGitLabProjects: Boolean(gitlabContext?.repositories),
    githubRepositoryContext: githubRepo
      ? `Cloud Agent sessions are bound to this thread's GitHub repository: ${githubRepo}.`
      : githubContext
        ? formatGitHubRepositoriesForPrompt(githubContext)
        : '',
    gitlabProjectContext: gitlabContext ? formatGitLabRepositoriesForPrompt(gitlabContext) : '',
    conversationContext,
  });
}

async function pickSummaryModel(modelSlug: string): Promise<string> {
  return (await isFreeModel(modelSlug)) ? modelSlug : SUMMARY_MODEL;
}

async function summarizePrompt(
  provider: ReturnType<typeof createOpenAICompatible>,
  modelSlug: string,
  prompt: string
): Promise<string> {
  const result = await generateText({
    model: provider.chatModel(await pickSummaryModel(modelSlug)),
    prompt: `Summarize the following task in at most 10 words. Output only the summary, nothing else.\n\n${prompt}`,
  });
  return result.text.trim();
}

async function postSessionLinkEphemeral(params: {
  thread: Thread;
  message: BotAgentMessageLike;
  sessionUrl: string;
  prompt: string;
  provider: ReturnType<typeof createOpenAICompatible>;
  modelSlug: string;
}): Promise<void> {
  let description = 'A Cloud Agent session has been started for this task.';
  try {
    const summary = await summarizePrompt(params.provider, params.modelSlug, params.prompt);
    if (summary) description = `Cloud Agent session started: ${summary}`;
  } catch (error) {
    captureException(error, { tags: { component: 'kilo-bot', op: 'summarize-prompt' } });
  }

  params.thread
    .postEphemeral(
      params.message.author,
      Card({
        children: [
          Section([CardText(description)]),
          Actions([
            LinkButton({ label: 'View Session', url: params.sessionUrl, style: 'primary' }),
          ]),
        ],
      }),
      { fallbackToDM: true }
    )
    .catch(error => {
      console.error('[KiloBot] Failed to post session link ephemeral:', error);
      captureException(error, {
        tags: { component: 'kilo-bot', op: 'post-session-link-ephemeral' },
        extra: { sessionUrl: params.sessionUrl },
      });
    });
}

export async function runBotAgent(params: RunBotAgentParams): Promise<BotAgentContinuation> {
  const startedAt = Date.now();
  if (!isBotUserAccountAvailable(params.user)) {
    return {
      finalText: 'Your Kilo account is unavailable. Mention Kilo again to reconnect your account.',
      startedCloudAgentSession: false,
      collectedSteps: params.initialSteps ?? [],
      responseTimeMs: Date.now() - startedAt,
    };
  }
  const sourceMessage = params.rawMessage ?? params.callbackSourceMessage;
  const chatPlatform = params.thread.adapter.name;
  const botPlatform = await getBotPlatform(params.thread.adapter);
  let reconnectPromptPromise: Promise<boolean> | undefined;
  const promptReconnect = (): Promise<boolean> => {
    if (!sourceMessage) return Promise.resolve(false);
    if (!reconnectPromptPromise) {
      const pending = (async () => {
        await botPlatform.withAuthContext({
          platformIntegration: params.platformIntegration,
          fn: async () =>
            botPlatform.promptLinkAccount({
              thread: params.thread,
              message: sourceMessage,
              identity: await botPlatform.getIdentity({
                thread: params.thread,
                message: sourceMessage,
              }),
              platformIntegration: params.platformIntegration,
              state: getBotState(),
            }),
        });
        return botPlatform.postsLinkPromptToThread === true;
      })();
      reconnectPromptPromise = pending.catch(error => {
        reconnectPromptPromise = undefined;
        throw error;
      });
    }
    return reconnectPromptPromise;
  };
  const reconnectReply = (error: Error, postedToThread: boolean): string => {
    if (postedToThread) return '';
    return sourceMessage
      ? error.message
      : 'Mention Kilo again to get a link to reconnect your Kilo account.';
  };
  const headers: Record<string, string> = {
    'X-KiloCode-Version': BOT_VERSION,
    'User-Agent': BOT_USER_AGENT,
    [FEATURE_HEADER]: 'bot',
  };

  if (params.platformIntegration.owned_by_organization_id) {
    headers['X-KiloCode-OrganizationId'] = params.platformIntegration.owned_by_organization_id;
  }

  const initialSteps = params.initialSteps ?? [];
  const completedStepCount = Math.max(params.completedStepCount ?? 0, initialSteps.length);
  const remainingIterations = getRemainingBotIterations(completedStepCount);
  const githubRepo =
    chatPlatform === 'github'
      ? getGitHubRepositoryReference(params.thread, params.rawMessage).fullName
      : null;
  const owner = ownerFromIntegration(params.platformIntegration);

  const legacyFallbackSsoRefusal =
    'Kilo Bot cannot use legacy credentials for this organization while SSO is required or its configuration cannot be verified. Use Kilo in a browser instead or contact your organization owner.';
  const checkLegacyFallback = async (): Promise<
    { allowed: true } | { allowed: false; reason: 'link' | 'sso' }
  > => {
    if (params.platformIntegration.platform === PLATFORM.LINEAR) {
      const teamId = params.platformIntegration.platform_installation_id;
      const providerAccountId = sourceMessage?.author.userId;
      if (typeof teamId !== 'string' || teamId.length === 0 || !providerAccountId) {
        return { allowed: false, reason: 'link' };
      }
      let currentUser: User | undefined;
      try {
        currentUser = await findUserById(params.user.id);
      } catch (error) {
        captureException(error, {
          tags: { component: 'kilo-bot', op: 'legacy-fallback-user-lookup' },
          extra: { userId: params.user.id },
        });
        return { allowed: false, reason: 'link' };
      }
      if (
        !currentUser ||
        !(await verifyKiloUserLink(
          getBotState(),
          { platform: PLATFORM.LINEAR, teamId, userId: providerAccountId },
          currentUser.id,
          currentUser.web_session_pepper ?? null
        ))
      ) {
        return { allowed: false, reason: 'link' };
      }
    }
    const organizationId = params.platformIntegration.owned_by_organization_id;
    if (organizationId) {
      try {
        const status = await findEffectiveOrganizationSsoStatus(db, organizationId);
        if (status !== 'not_required') {
          return { allowed: false, reason: 'sso' };
        }
      } catch (error) {
        captureException(error, {
          tags: { component: 'kilo-bot', op: 'legacy-fallback-sso-check' },
          extra: { organizationId },
        });
        return { allowed: false, reason: 'sso' };
      }
    }
    return { allowed: true };
  };
  const reconnectForStaleLink = async (): Promise<BotAgentContinuation> => {
    const postedToThread = await promptReconnect();
    return {
      finalText: reconnectReply(
        new Error('Reconnect your Kilo account for this installation, then mention Kilo again.'),
        postedToThread
      ),
      replyAlreadyPosted: postedToThread,
      startedCloudAgentSession: false,
      collectedSteps: params.initialSteps ?? [],
      responseTimeMs: Date.now() - startedAt,
    };
  };

  // Start all independent setup reads together; each result captures its own
  // failure so early returns and higher-precedence errors never leave a
  // rejected promise unhandled.
  const authorizationResultPromise = botInferenceAuthorization({
    platform: params.platformIntegration.platform,
    adapter: chatPlatform,
    integrationId: params.platformIntegration.id,
    providerAccountId: sourceMessage?.author.userId,
    subject: params.user.id,
    organizationId: params.platformIntegration.owned_by_organization_id,
  }).then(
    value => ({ ok: true as const, value }),
    error => ({ ok: false as const, error })
  );
  const modelSlugResultPromise = resolveBotRunModel(params.platformIntegration).then(
    value => ({ ok: true as const, value }),
    error => ({ ok: false as const, error })
  );
  let prSignaturePromise: Promise<string | undefined> | undefined;
  const resolvePrSignature = () => {
    if (!prSignaturePromise) {
      prSignaturePromise = (async () => {
        if (!params.rawMessage) return undefined;
        const rawMessage = params.rawMessage;
        const displayName =
          rawMessage.author.fullName || rawMessage.author.userName || rawMessage.author.userId;
        try {
          const requesterInfo = await botPlatform.getRequesterInfo({
            message: rawMessage,
            platformIntegration: params.platformIntegration,
            displayName,
          });
          return buildPrSignature(requesterInfo);
        } catch (error) {
          console.warn('[KiloBot] Failed to build PR signature, continuing without it:', error);
          return undefined;
        }
      })();
    }
    return prSignaturePromise;
  };
  const systemPromptResultPromise =
    remainingIterations > 0 && !(chatPlatform === 'github' && !githubRepo)
      ? buildSystemPrompt(
          botPlatform,
          params.platformIntegration,
          params.thread,
          params.message,
          githubRepo
        ).then(
          value => ({ ok: true as const, value }),
          error => ({ ok: false as const, error })
        )
      : null;

  const authorizationResult = await authorizationResultPromise;
  if (!authorizationResult.ok) {
    const error = authorizationResult.error;
    if (!(error instanceof BotInferenceReconnectRequired)) throw error;
    const postedToThread = await promptReconnect();
    return {
      finalText: reconnectReply(error, postedToThread),
      replyAlreadyPosted: postedToThread,
      startedCloudAgentSession: false,
      collectedSteps: params.initialSteps ?? [],
      responseTimeMs: Date.now() - startedAt,
    };
  }
  const authorization = authorizationResult.value;
  let legacyInferenceApiKey: string | undefined;
  if (!authorization) {
    const fallback = await checkLegacyFallback();
    if (!fallback.allowed) {
      if (fallback.reason === 'link') return await reconnectForStaleLink();
      return {
        finalText: legacyFallbackSsoRefusal,
        startedCloudAgentSession: false,
        collectedSteps: params.initialSteps ?? [],
        responseTimeMs: Date.now() - startedAt,
      };
    }
    legacyInferenceApiKey = await generateApiToken(
      params.user,
      { internalApiUse: true },
      { expiresIn: TOKEN_EXPIRY.oneHour }
    );
  }
  const provider = createOpenAICompatible({
    name: 'kilo-gateway',
    ...(authorization ?? {
      baseURL: `${APP_URL}/api/openrouter`,
      apiKey: legacyInferenceApiKey,
    }),
    headers,
  });

  const modelSlugResult = await modelSlugResultPromise;
  if (!modelSlugResult.ok) {
    throw modelSlugResult.error;
  }
  const modelSlug = modelSlugResult.value;

  const spawnGroupId = randomUUID();
  const collectedSteps: BotRequestStep[] = [];
  let startedCloudAgentSession = false;
  let postedReconnectPromptToThread = false;

  updateBotRequest(params.botRequestId, { modelUsed: modelSlug });

  if (remainingIterations <= 0) {
    return {
      finalText: `Cloud Agent session completed, but I stopped here because Kilo Bot reached its ${MAX_ITERATIONS}-step limit for this request. Send a new message if more work is needed.`,
      startedCloudAgentSession: false,
      collectedSteps,
      responseTimeMs: Date.now() - startedAt,
    };
  }

  if (chatPlatform === 'github' && !githubRepo) {
    return {
      finalText:
        'Could not resolve the GitHub repository for this thread. No Cloud Agent session was started.',
      startedCloudAgentSession: false,
      collectedSteps,
      responseTimeMs: Date.now() - startedAt,
    };
  }

  // The step-budget and missing-repository guards above guarantee the prompt
  // setup was started.
  // eslint-disable-next-line @typescript-eslint/no-non-null-assertion -- both early-return guards above guarantee setup started
  const systemPromptResult = await systemPromptResultPromise!;
  if (!systemPromptResult.ok) {
    throw systemPromptResult.error;
  }

  const agent = new ToolLoopAgent({
    model: provider.chatModel(modelSlug),
    instructions: systemPromptResult.value,
    stopWhen: isStepCount(remainingIterations),
    tools: {
      spawnCloudAgentSession: tool({
        description: `Spawn a Cloud Agent session to perform coding tasks on ${githubRepo ? `this thread's GitHub repository (${githubRepo})` : 'a GitHub repository or GitLab project'}. The agent can make code changes, fix bugs, implement features, review/analyze code, run tests, or open PRs/MRs. Do NOT use it for questions you can answer directly.

If the user attached images or files (PDF, Markdown, text, CSV) to their message, those attachments are automatically forwarded to the Cloud Agent session — you do not need to describe or re-upload them. Reference them in the prompt if relevant (e.g. "implement the design shown in the attached screenshot" or "use the requirements in the attached document").

This tool returns an acknowledgement immediately. The final Cloud Agent result will be posted later in the same thread after the async session completes.`,
        inputSchema: githubRepo
          ? spawnCloudAgentInputSchema.omit({ githubRepo: true, gitlabProject: true })
          : spawnCloudAgentInputSchema,
        execute: async args => {
          const spawnArgs: SpawnCloudAgentInput = githubRepo
            ? { githubRepo, prompt: args.prompt, mode: args.mode }
            : args;
          let resolvedCloudAgentSessionId: string | undefined;
          let resolvedKiloSessionId: string | undefined;

          await params.thread.startTyping('Spawning Cloud Agent session...');

          const currentStep = getNextBotCallbackStep({
            completedStepCount,
            completedStepsInCurrentRun: collectedSteps.length,
          });

          let cloudAgentToken: string;
          try {
            const grantToken = await botCloudAgentToken({
              platform: params.platformIntegration.platform,
              integrationId: params.platformIntegration.id,
              providerAccountId: sourceMessage?.author.userId,
              subject: params.user.id,
              organizationId: params.platformIntegration.owned_by_organization_id,
              operation: 'launch',
            });
            if (grantToken) {
              cloudAgentToken = grantToken;
            } else {
              const workflowUser = await prepareCloudAgentWorkflowUser(params.user);
              const fallback = await checkLegacyFallback();
              if (!fallback.allowed) {
                if (fallback.reason === 'link') {
                  postedReconnectPromptToThread =
                    (await promptReconnect()) || postedReconnectPromptToThread;
                  return {
                    response:
                      'Reconnect your Kilo account for this installation, then mention Kilo again.',
                  };
                }
                return { response: legacyFallbackSsoRefusal };
              }
              cloudAgentToken = await generateCloudAgentWorkflowToken(workflowUser, {
                organizationId: owner.type === 'org' ? owner.id : undefined,
                tokenSource: 'kilo-bot',
                createdOnPlatform: chatPlatform,
                expiresIn: TOKEN_EXPIRY.oneHour,
              });
            }
          } catch (error) {
            if (error instanceof BotCloudAgentReconnectRequired) {
              postedReconnectPromptToThread =
                (await promptReconnect()) || postedReconnectPromptToThread;
              return { response: error.message };
            }
            throw error;
          }

          const prSignature = await resolvePrSignature();
          const result = await spawnCloudAgentSession(
            spawnArgs,
            modelSlug,
            params.platformIntegration,
            cloudAgentToken,
            params.botRequestId,
            ({ kiloSessionId, cloudAgentSessionId }) => {
              startedCloudAgentSession = true;
              resolvedCloudAgentSessionId = cloudAgentSessionId;
              resolvedKiloSessionId = kiloSessionId;
              params.onSessionReady?.({
                kiloSessionId,
                cloudAgentSessionId,
                prompt: spawnArgs.prompt,
              });
              const sessionUrl = buildSessionUrl(kiloSessionId, owner);
              void postSessionLinkEphemeral({
                thread: params.thread,
                message: params.message,
                sessionUrl,
                prompt: spawnArgs.prompt,
                provider,
                modelSlug,
              });
            },
            {
              prSignature,
              chatPlatform,
              currentStep,
              attachments: params.attachments,
              payerUserId: params.user.id,
              requesterUserId: params.user.id,
              actorLogin: params.actorLogin,
              threadRepository: getGitHubRepositoryFullNameFromThread(params.thread.id),
            }
          );

          // Persist the session link synchronously so callbacks can
          // correlate immediately — must complete before we return. A failure
          // propagates instead of leaving callbacks uncorrelated.
          if (resolvedCloudAgentSessionId) {
            await recordBotRequestCloudAgentSession({
              botRequestId: params.botRequestId,
              spawnGroupId,
              cloudAgentSessionId: resolvedCloudAgentSessionId,
              kiloSessionId: resolvedKiloSessionId,
              mode: spawnArgs.mode,
              githubRepo: spawnArgs.githubRepo,
              gitlabProject: spawnArgs.gitlabProject,
              callbackStep: currentStep,
            });
          }

          return result;
        },
      }),
    },
    onStepEnd: step => {
      collectedSteps.push(serializeStep(step, completedStepCount));
      updateBotRequest(params.botRequestId, { steps: [...initialSteps, ...collectedSteps] });
    },
  });

  const attachmentContext = composeBotAttachmentPromptContext({
    forwardedCount: params.attachments?.files.length ?? 0,
    declinedFilenames: params.declinedAttachmentFilenames ?? [],
  });
  const promptWithAttachmentContext = attachmentContext
    ? `${params.prompt}\n\n${attachmentContext}`
    : params.prompt;

  let finalText: string;
  let replyAlreadyPosted = false;
  try {
    finalText = (await agent.generate({ prompt: promptWithAttachmentContext })).text;
  } catch (error) {
    if (!(error instanceof BotInferenceReconnectRequired)) throw error;
    const postedToThread = await promptReconnect();
    replyAlreadyPosted = postedToThread;
    finalText = reconnectReply(error, postedToThread);
  }
  if (postedReconnectPromptToThread && !startedCloudAgentSession) {
    replyAlreadyPosted = true;
    finalText = '';
  }

  return {
    finalText,
    ...(replyAlreadyPosted ? { replyAlreadyPosted: true } : {}),
    startedCloudAgentSession,
    collectedSteps,
    responseTimeMs: Date.now() - startedAt,
  };
}
