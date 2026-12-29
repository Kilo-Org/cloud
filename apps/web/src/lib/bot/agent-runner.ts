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
import {
  assertLinearBotLinkAuthorized,
  LinearBotLinkReconnectRequired,
} from '@/lib/bot/linear-link-authorization';
import { unlinkKiloUser, type PlatformIdentity } from '@/lib/bot-identity';
import { getBotState } from '@/lib/bot/state';
import { isBotUserAccountAvailable } from '@/lib/bot/platform-helpers';
import spawnCloudAgentSession, {
  spawnCloudAgentInputSchema,
  type SpawnCloudAgentInput,
} from '@/lib/bot/tools/spawn-cloud-agent-session';
import { buildSessionUrl } from '@/lib/cloud-agent-next/session-url';
import { prepareCloudAgentWorkflowUser } from '@/lib/auth/cloud-agent-workflow-user';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import { FEATURE_HEADER, type FeatureValue } from '@kilocode/web-shared/lib/feature-detection';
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

const SUMMARY_CLAUSE_PATTERN =
  /^(?:(?:give|provide|show)\s+(?:me\s+)?(?:a\s+|an\s+|the\s+)?)?(?:summary|recap|tl;?dr)\b|^(?:summari[sz]e|recap)\b|^(?:explain|describe|review|analy[sz]e)\s+(?:this|the)\s+(?:thread|conversation|discussion|comments?|messages?|chat)\b|^(?:what(?:'s| is| was)\s+(?:the\s+)?(?:summary|recap|tl;?dr)|what\s+happened\b|what(?:'s| is)\s+going\s+on\b)/;

const CODE_VERB_PATTERN =
  /^(?:fix|implement|add|update|change|modify|refactor|create|make|write|edit|patch|remove|delete|rename|move|replace|rewrite|introduce|build|generate|convert|migrate|upgrade|improve|optimi[sz]e|correct|repair|resolve|address|complete|finish|apply|configure|adjust|revert|merge|rebase|scaffold|bump|pin|extract|split|enable|disable|document|open)\b/;

const ASK_VERB_PATTERN =
  /^(?:review|audit|analy[sz]e|investigate|inspect|examine|debug|diagnose|trace|evaluate|assess|explain|understand|explore|check|test|read|describe|look\s+(?:into|at|over)|find\s+out|go\s+through|walk\s+through|read\s+through)\b/;

const READ_ONLY_CODE_PATTERN =
  /^(?:review|audit|analy[sz]e|investigate|inspect|examine|debug|diagnose|trace|evaluate|assess|explain|understand|explore|check|test|read|describe|look\s+(?:into|at|over)|find\s+out|go\s+through|walk\s+through|read\s+through)\b/;

const QUESTION_OR_GREETING_PATTERN =
  /^(?:what|how|why|who|whom|whose|when|where|which|is|are|was|were|do|does|did|can|could|should|would|will|may|might|have|has|had|hi|hello|hey|thanks|thank\s+you|ok|okay|sure|great|nice|awesome|sounds\s+good|looks\s+good|got\s+it|no\s+problem)\b/;

const NEGATED_CLAUSE_PATTERN =
  /\b(?:do\s+not|don['’]?t|cannot|can['’]?t|never|no|avoid|skip|not|cancel|stop|refuse|disallow|prevent)\b/;

const EXPLICIT_CODE_MODE_PATTERN = /\b(?:code|coding)[- ](?:mode|session|agent|task|run)\b/;

const SESSION_REQUEST_PATTERN =
  /^(?:spawn|start|launch|open|begin|run|use|create)\s+(?:(?:a|an|the|new)\s+)?(?:cloud[\s-]agent(?:\s+(?:session|task|run|job))?|agent\s+session|session)\b/;

function stripTriggerDecorations(text: string): string {
  let result = text.replace(/\r\n?/g, '\n');
  result = result
    .split('\n')
    .filter(line => !/^\s*>/.test(line))
    .join('\n');
  result = result.replace(/```[\s\S]*?```/g, ' ');
  result = result.replace(/`[^`\n]*`/g, ' ');
  result = result.replace(/"[^"\n]*"/g, ' ');
  result = result.replace(/(?<![A-Za-z0-9])'[^'\n]*'(?![A-Za-z0-9])/g, ' ');
  result = result.replace(/^(?:\s*(?:<@[A-Z0-9]+(?:[^>]*)>|@[A-Za-z0-9_.-]+))+/i, ' ');
  result = result.replace(/^(?:\s*(?:hey|hi|hello)\b[\s,:!-]*)/i, ' ');
  result = result.replace(/^(?:kilo\s*bot|kilocode|kilo)\b[\s,:!-]*/i, ' ');
  result = result.replace(/^(?:\s*(?:<@[A-Z0-9]+(?:[^>]*)>|@[A-Za-z0-9_.-]+))+/i, ' ');
  result = result.replace(/[ \t]+/g, ' ').trim();
  return result;
}

function normalizeTriggerClause(rawClause: string): string {
  let clause = rawClause.trim().toLowerCase();
  for (let pass = 0; pass < 4; pass++) {
    const next = clause
      .replace(/^[^a-z0-9]+/, '')
      .replace(
        /^(?:but|however|instead|still|also|now|just|then|quickly|simply|kindly|please|pls|plz)\b[\s,:-]*/,
        ''
      )
      .replace(/^(?:can|could|would|will)\s+you(?:\s+please)?\b[\s,:-]*/, '')
      .replace(
        /^(?:go\s+ahead\s+and|help\s+me(?:\s+to)?|i\s+(?:want|need|would\s+like|'d\s+like)\s+you\s+to)\b[\s,:-]*/,
        ''
      )
      .replace(/^[^a-z0-9]+/, '')
      .trim();
    if (next === clause) break;
    clause = next;
  }
  return clause.replace(/\bwithout\b.*$/, '').trim();
}

function isSummaryClause(clause: string): boolean {
  return SUMMARY_CLAUSE_PATTERN.test(clause);
}

type TriggerIntent = {
  allowCode: boolean;
  allowAsk: boolean;
};

function evaluateTriggerClause(clause: string, intent: TriggerIntent): void {
  if (!clause || NEGATED_CLAUSE_PATTERN.test(clause)) return;
  if (isSummaryClause(clause)) return;

  if (EXPLICIT_CODE_MODE_PATTERN.test(clause)) {
    const requestsCodeMode =
      /^(?:spawn|start|launch|open|begin|run|use|create|switch|do|work|execute)\b/.test(clause) &&
      /\b(?:cloud[\s-]agent|session|agent|mode|run|task)\b/.test(clause);
    if (requestsCodeMode) {
      intent.allowCode = true;
      intent.allowAsk = true;
      return;
    }
  }

  const sessionRequest = clause.match(SESSION_REQUEST_PATTERN);
  if (sessionRequest) {
    if (
      /\b(?:cloud[\s-]agent|agent)\b/.test(clause) &&
      /\band\s+(?:fix|implement|add|update|change|modify)\b/.test(clause)
    ) {
      intent.allowCode = true;
      intent.allowAsk = true;
      return;
    }
    const remainder = clause.slice(sessionRequest[0].length).trim();
    if (/^(?:to|for)\s+/.test(remainder)) {
      const task = remainder.replace(/^(?:to|for)\s+/, '').trim();
      if (isSummaryClause(task)) return;
      if (CODE_VERB_PATTERN.test(task) && !/^update\s+me\b/.test(task)) {
        intent.allowCode = true;
        intent.allowAsk = true;
        return;
      }
    }
    if (/\b(?:summar(?:y|i[sz]e)|recap|tl;?dr)\b/.test(remainder)) return;
    intent.allowAsk = true;
    return;
  }

  if (QUESTION_OR_GREETING_PATTERN.test(clause)) return;

  if (CODE_VERB_PATTERN.test(clause)) {
    if (
      /^(?:write|create|make|generate|give|provide|add|update|draft|produce)\s+(?:me\s+)?(?:a\s+|an\s+|the\s+)?(?:summary|recap|overview|list|description|explanation|answer|response|tl;?dr)\b/.test(
        clause
      )
    ) {
      return;
    }
    if (/^update\s+me\b/.test(clause)) return;
    if (
      /^(?:open)\s+(?!.*\b(?:pr|pull\s+request|mr|merge\s+request|issue|branch|file)\b).*/.test(
        clause
      )
    ) {
      return;
    }
    intent.allowCode = true;
    intent.allowAsk = true;
    return;
  }

  if (ASK_VERB_PATTERN.test(clause)) {
    const referencesConversation =
      /^(?:review|analy[sz]e|audit|explain|describe|check|read|test)\b/.test(clause);
    if (
      referencesConversation &&
      /\b(?:this|the)\s+(?:thread|conversation|discussion|comments?|messages?|chat)\b/.test(clause)
    ) {
      return;
    }
    if (/^run\b/.test(clause) && !/\b(?:tests?|checks?|lint|suite)\b/.test(clause)) return;
    if (
      READ_ONLY_CODE_PATTERN.test(clause) &&
      /\b(?:this|the)\s+(?:thread|conversation|discussion|comments?|messages?|chat)\b/.test(clause)
    ) {
      return;
    }
    intent.allowAsk = true;
  }
}

function evaluateTriggerIntent(triggerText: string): TriggerIntent {
  const normalized = stripTriggerDecorations(triggerText);
  const intent: TriggerIntent = { allowCode: false, allowAsk: false };
  if (!normalized) return intent;

  const primaryClauses = normalized.split(/[,;.!?:\n]+/);
  for (const primaryClause of primaryClauses) {
    const clause = normalizeTriggerClause(primaryClause);
    if (!clause) continue;
    if (NEGATED_CLAUSE_PATTERN.test(clause)) continue;
    // A summary request owns its whole sentence: trailing qualifiers such as
    // "and make it brief" or "and add more detail" describe the summary, not
    // a separate request to start a session.
    if (isSummaryClause(clause)) continue;
    const subclauses = clause.split(/\b(?:and|then)\b/);
    for (const subclause of subclauses) {
      evaluateTriggerClause(normalizeTriggerClause(subclause), intent);
    }
  }
  return intent;
}

function isSummaryTriggerMessage(triggerText: string): boolean {
  const normalized = stripTriggerDecorations(triggerText).toLowerCase();
  if (!normalized) return true;
  const firstClause = normalizeTriggerClause(normalized.split(/[,;.!?:\n]+/)[0] ?? '');
  return isSummaryClause(firstClause);
}

function isQuestionTriggerMessage(triggerText: string): boolean {
  if (/\?/.test(triggerText)) return true;
  const normalized = stripTriggerDecorations(triggerText).toLowerCase();
  return /^(?:what|how|why|who|whom|whose|when|where|which|is|are|was|were|do|does|did|can|could|should|would|will|may|might|have|has|had)\b/.test(
    normalized
  );
}

function triggerNamesRepository(triggerText: string, fullName: string): boolean {
  const escaped = fullName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![A-Za-z0-9_.-])${escaped}(?![A-Za-z0-9_-])`, 'i').test(triggerText);
}

function classifyTriggerRepositoryText(triggerText: string): {
  includedText: string;
  excludedText: string;
} {
  const normalized = stripTriggerDecorations(triggerText).toLowerCase();
  const included: string[] = [];
  const excluded: string[] = [];
  for (const primaryClause of normalized.split(/[,;.!?:\n]+/)) {
    for (const andClause of primaryClause.split(/\b(?:and|then)\b/)) {
      const [main = '', ...withoutParts] = andClause.split(/\bwithout\b/);
      const trimmedMain = main.trim();
      if (trimmedMain) {
        const negation = NEGATED_CLAUSE_PATTERN.exec(trimmedMain);
        if (!negation) {
          included.push(trimmedMain);
        } else if (negation.index === 0) {
          excluded.push(trimmedMain);
        } else {
          const beforeNegation = trimmedMain
            .slice(0, negation.index)
            .replace(/\b(?:but|and|or)\s*$/, '')
            .trim();
          if (beforeNegation) included.push(beforeNegation);
          excluded.push(trimmedMain.slice(negation.index));
        }
      }
      for (const withoutPart of withoutParts) {
        const trimmed = withoutPart.trim();
        if (trimmed) excluded.push(trimmed);
      }
    }
  }
  return { includedText: included.join('\n'), excludedText: excluded.join('\n') };
}

function authorizeBotCloudAgentSpawn(params: {
  triggerText: string | null;
  mode: SpawnCloudAgentInput['mode'];
  githubRepo?: string;
  gitlabProject?: string;
  chatPlatform: string;
  hasAttachments: boolean;
  knownRepositoryNames: string[];
}): string | null {
  const triggerText = params.triggerText;
  if (triggerText === null) {
    return 'I could not verify the triggering message for this request, so I did not start a Cloud Agent session.';
  }

  const intent = evaluateTriggerIntent(triggerText);
  if (
    params.hasAttachments &&
    !isSummaryTriggerMessage(triggerText) &&
    isQuestionTriggerMessage(triggerText)
  ) {
    intent.allowAsk = true;
  }

  if (params.mode === 'code') {
    if (!intent.allowCode) {
      return 'The triggering message does not request code changes, so I did not start a Cloud Agent session in code mode.';
    }
  } else if (!intent.allowAsk) {
    return 'The triggering message does not request a Cloud Agent session, so I did not start one.';
  }

  if (params.chatPlatform !== 'github') {
    const { includedText, excludedText } = classifyTriggerRepositoryText(triggerText);
    const namedRepositories = params.knownRepositoryNames.filter(name =>
      triggerNamesRepository(includedText, name)
    );
    const excludedRepositories = params.knownRepositoryNames.filter(name =>
      triggerNamesRepository(excludedText, name)
    );
    const target = params.githubRepo ?? params.gitlabProject;
    if (target && excludedRepositories.some(name => name.toLowerCase() === target.toLowerCase())) {
      return 'That repository was excluded by the triggering message, so I did not start a Cloud Agent session for it.';
    }
    if (namedRepositories.length > 0) {
      const allowed = namedRepositories.some(name => name.toLowerCase() === target?.toLowerCase());
      if (!target || !allowed) {
        return 'That repository was not named in the triggering message, so I did not start a Cloud Agent session for it.';
      }
    }
  }

  return null;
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

  const knownRepositoryNames = [
    ...(githubContext?.repositories ?? []).map(repository => repository.full_name),
    ...(gitlabContext?.repositories ?? []).map(repository => repository.full_name),
  ].filter(name => typeof name === 'string' && name.length > 0);

  return {
    instructions: composeBotSystemPrompt({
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
    }),
    knownRepositoryNames,
  };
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
  const linearTeamId = params.platformIntegration.platform_installation_id;
  const linearUserId = sourceMessage?.author.userId;
  const linearLinkIdentity: PlatformIdentity | null =
    linearTeamId && linearUserId
      ? { platform: 'linear', teamId: linearTeamId, userId: linearUserId }
      : null;
  const isLinearLinkReconnectRequired = (error: unknown): error is Error =>
    typeof LinearBotLinkReconnectRequired === 'function' &&
    error instanceof LinearBotLinkReconnectRequired;
  const assertLinearLinkAuthorized = async (): Promise<void> => {
    if (params.platformIntegration.platform !== 'linear') return;
    const state = getBotState();
    try {
      await assertLinearBotLinkAuthorized({
        state,
        ...(linearLinkIdentity ? { identity: linearLinkIdentity } : {}),
        kiloUserId: params.user.id,
        platformIntegration: params.platformIntegration,
      });
    } catch (error) {
      if (
        isLinearLinkReconnectRequired(error) &&
        !(error as { linkUnlinked?: boolean }).linkUnlinked &&
        linearLinkIdentity &&
        state &&
        typeof (state as { delete?: unknown }).delete === 'function'
      ) {
        await unlinkKiloUser(state, linearLinkIdentity);
      }
      throw error;
    }
  };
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
    [FEATURE_HEADER]: 'bot' satisfies FeatureValue,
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
  if (!authorization && params.platformIntegration.platform === 'linear') {
    try {
      await assertLinearLinkAuthorized();
    } catch (error) {
      if (!isLinearLinkReconnectRequired(error)) throw error;
      const postedToThread = await promptReconnect();
      return {
        finalText: reconnectReply(error, postedToThread),
        replyAlreadyPosted: postedToThread,
        startedCloudAgentSession: false,
        collectedSteps: params.initialSteps ?? [],
        responseTimeMs: Date.now() - startedAt,
      };
    }
  }
  const provider = createOpenAICompatible({
    name: 'kilo-gateway',
    ...(authorization ?? {
      baseURL: `${APP_URL}/api/openrouter`,
      apiKey: await generateApiToken(
        params.user,
        { internalApiUse: true },
        { expiresIn: TOKEN_EXPIRY.oneHour }
      ),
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
  const { instructions: systemInstructions, knownRepositoryNames } = systemPromptResult.value;
  const trustedTriggerText =
    completedStepCount > 0
      ? (params.callbackSourceMessage?.text ?? null)
      : params.rawMessage
        ? params.rawMessage.text
        : (params.callbackSourceMessage?.text ?? params.message.text);

  const agent = new ToolLoopAgent({
    model: provider.chatModel(modelSlug),
    instructions: systemInstructions,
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
          const refusal = authorizeBotCloudAgentSpawn({
            triggerText: trustedTriggerText,
            mode: spawnArgs.mode,
            githubRepo: spawnArgs.githubRepo,
            gitlabProject: spawnArgs.gitlabProject,
            chatPlatform,
            hasAttachments: (params.attachments?.files.length ?? 0) > 0,
            knownRepositoryNames,
          });
          if (refusal) {
            return { response: refusal };
          }
          let resolvedCloudAgentSessionId: string | undefined;
          let resolvedKiloSessionId: string | undefined;

          await params.thread.startTyping('Spawning Cloud Agent session...');

          const currentStep = getNextBotCallbackStep({
            completedStepCount,
            completedStepsInCurrentRun: collectedSteps.length,
          });

          let cloudAgentToken: string;
          try {
            const utsCloudAgentToken = await botCloudAgentToken({
              platform: params.platformIntegration.platform,
              integrationId: params.platformIntegration.id,
              providerAccountId: sourceMessage?.author.userId,
              subject: params.user.id,
              organizationId: params.platformIntegration.owned_by_organization_id,
              operation: 'launch',
            });
            if (!utsCloudAgentToken && params.platformIntegration.platform === 'linear') {
              await assertLinearLinkAuthorized();
            }
            cloudAgentToken =
              utsCloudAgentToken ??
              (await generateCloudAgentWorkflowToken(
                await prepareCloudAgentWorkflowUser(params.user),
                {
                  organizationId: owner.type === 'org' ? owner.id : undefined,
                  tokenSource: 'kilo-bot',
                  createdOnPlatform: chatPlatform,
                  expiresIn: TOKEN_EXPIRY.oneHour,
                }
              ));
          } catch (error) {
            if (
              error instanceof BotCloudAgentReconnectRequired ||
              isLinearLinkReconnectRequired(error)
            ) {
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
