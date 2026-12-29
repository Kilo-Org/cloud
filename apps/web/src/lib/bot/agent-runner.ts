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

const CONVERSATION_REFERENCE_PATTERN =
  /\b(?:this|the)\s+(?:(?:whole|entire|full|current|above|following|existing|recent)\s+)?(?:thread|conversation|discussion|comments?|messages?|chat)\b/;

const SUMMARY_MODIFIER_SOURCE =
  'short|brief|quick|concise|detailed|long|high[- ]level|full|complete|simple|easy|nice|small';

const SUMMARY_NOUN_SOURCE =
  'summary|recap|overview|list|description|explanation|answer|response|tldr';

const SUMMARY_CLAUSE_PATTERN = new RegExp(
  '^(?:' +
    `(?:give|provide|show|write|create|make|generate|draft|produce|send|post|prepare|do|add|update)\\b(?:\\s+(?:me|us))?\\s+(?:(?:a|an|the)\\s+)?(?:(?:${SUMMARY_MODIFIER_SOURCE})\\s+)?(?:${SUMMARY_NOUN_SOURCE})\\b` +
    `|(?:(?:a|an|the)\\s+)?(?:(?:${SUMMARY_MODIFIER_SOURCE})\\s+)?(?:summary|recap|overview|tldr)\\b` +
    '|(?:summari[sz]e|recap)\\b' +
    '|(?:explain|describe|review|analy[sz]e)\\s+(?:this|the)\\s+(?:(?:whole|entire|full|current|above|following|existing|recent)\\s+)?(?:thread|conversation|discussion|comments?|messages?|chat)\\b' +
    "|(?:what(?:'s| is| was)\\s+(?:the\\s+)?(?:summary|recap|overview|tldr)|what\\s+happened\\b|what(?:'s| is)\\s+going\\s+on\\b)" +
    '|(?:make|keep)\\s+(?:it|this|that)\\s+(?:brief|short|concise|detailed|simple|quick)\\b' +
    ')'
);

const CODE_VERB_PATTERN =
  /^(?:fix|implement|add|update|change|modify|refactor|create|make|write|edit|patch|remove|delete|rename|move|replace|rewrite|introduce|build|generate|convert|migrate|upgrade|improve|optimi[sz]e|correct|repair|resolve|address|complete|finish|apply|configure|adjust|revert|merge|rebase|scaffold|bump|pin|extract|split|enable|disable|document|open|handle|ensure|allow|support|validate|clean|simplify|switch|hide|use|log|return|expose|prevent|avoid)\b/;

const ASK_VERB_PATTERN =
  /^(?:review|audit|analy[sz]e|investigate|inspect|examine|debug|diagnose|trace|evaluate|assess|explain|understand|explore|check|test|read|describe|run|execute|list|show\s+me|show|take\s+a\s+look(?:\s+(?:at|into|over))?|have\s+a\s+look(?:\s+(?:at|into|over))?|look\s+(?:into|at|over)|find\s+out|go\s+through|walk\s+through|read\s+through)\b/;

const READ_ONLY_CODE_PATTERN = ASK_VERB_PATTERN;

const QUESTION_OR_GREETING_PATTERN =
  /^(?:what|how|why|who|whom|whose|when|where|which|is|are|was|were|do|does|did|can|could|should|would|will|may|might|have|has|had|hi|hello|hey|thanks|thank\s+you|ok|okay|sure|great|nice|awesome|sounds\s+good|looks\s+good|got\s+it|no\s+problem)\b/;

const LEADING_NEGATION_PATTERN =
  /^(?:do\s+not|don['’]?t|cannot|can['’]?t|never|not|no|refuse\s+to|decline\s+to)(?![-_\w])/;

const NO_CHANGE_PATTERN =
  /\b(?:change\s+(?:nothing|zero)|(?:make|do|apply|perform|propose)\s+(?:no|zero)\s+(?:changes?|edits?|modifications?)|(?:no|zero)\s+(?:code\s+)?changes?\b|no\s+edits?\b)/;

const REPOSITORY_EXCLUSION_PATTERN =
  /(?<![-_\w])(?:without|not|never|ignore|ignoring|except|excluding|exclude|excluded|instead\s+of|rather\s+than|do\s+not|don['’]?t|cannot|can['’]?t|disallow)(?![-_\w])|\bno(?=\s+[-a-z0-9_.]+\/[-a-z0-9_.]+)/;

const SENTENCE_BOUNDARY_PATTERN = /[,;:!?\n]+|\.(?=\s|$)/;
const REPOSITORY_CLAUSE_BOUNDARY_PATTERN = /[;:!?\n]+|\.(?=\s|$)/;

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
  result = result.replace(/\btl[;\s]*dr\b/gi, 'tldr');
  result = result.replace(/^(?:\s*(?:<@[A-Z0-9]+(?:[^>]*)>|@[A-Za-z0-9_.-]+))+/i, ' ');
  result = result.replace(/^(?:\s*(?:hey|hi|hello)\b[\s,:!-]*)/i, ' ');
  result = result.replace(/^\s*(?:kilo\s*bot|kilocode|kilo)\b[\s,:!-]*/i, ' ');
  result = result.replace(/^(?:\s*(?:<@[A-Z0-9]+(?:[^>]*)>|@[A-Za-z0-9_.-]+))+/i, ' ');
  result = result.replace(/[ \t]+/g, ' ').trim();
  return result;
}

function normalizeTriggerClause(rawClause: string): string {
  let clause = rawClause.trim().toLowerCase();
  for (let pass = 0; pass < 5; pass++) {
    const next = clause
      .replace(/^[^a-z0-9]+/, '')
      .replace(
        /^(?:but|however|instead|still|also|now|just|then|quickly|simply|kindly|please|pls|plz)\b[\s,:-]*/,
        ''
      )
      .replace(/^(?:can|could|would|will)\s+(?:you|we)(?:\s+please)?\b[\s,:-]*/, '')
      .replace(/^(?:let['’]?s|we\s+(?:should|need\s+to|must|have\s+to|can|will))\b[\s,:-]*/, '')
      .replace(/^(?:go\s+ahead\s+and|help\s+me(?:\s+to)?)\b[\s,:-]*/, '')
      .replace(/^(?:i\s+(?:want|need|would\s+like)|i['’]d\s+like)(?:\s+you)?\s+to\b[\s,:-]*/, '')
      .replace(/^i\s+(?:will|should|must|have\s+to)\b[\s,:-]*/, '')
      .replace(/^[^a-z0-9]+/, '')
      .trim();
    if (next === clause) break;
    clause = next;
  }
  return clause.replace(/\bwithout\b.*$/, '').trim();
}

function splitTriggerSentences(text: string): string[] {
  return text.split(SENTENCE_BOUNDARY_PATTERN);
}

function normalizeTaskText(task: string): string {
  const withoutConjunction = task.replace(/^(?:and|then)\b[\s,:-]*/i, '').trim();
  return normalizeTriggerClause(withoutConjunction);
}

function matchesCodeVerb(task: string): boolean {
  const normalized = task
    .replace(/^(?:(?:quickly|briefly|simply|just|also|first|then|please)\b[\s,:-]*)+/i, '')
    .trim();
  if (CODE_VERB_PATTERN.test(normalized)) return true;
  const firstWord = normalized.match(/^([a-z]+)(?:\s|$)/)?.[1];
  if (!firstWord || firstWord.length <= 4 || !firstWord.endsWith('ing')) return false;
  const stem = firstWord.slice(0, -3);
  const candidates = [stem, `${stem}e`];
  if (stem.length > 2 && stem.at(-1) === stem.at(-2)) {
    candidates.push(stem.slice(0, -1));
  }
  return candidates.some(candidate => CODE_VERB_PATTERN.test(candidate));
}

function isSummaryClause(clause: string): boolean {
  return SUMMARY_CLAUSE_PATTERN.test(clause);
}

type TriggerIntent = {
  allowCode: boolean;
  allowAsk: boolean;
};

function evaluateTriggerClause(clause: string, intent: TriggerIntent): void {
  if (!clause) return;
  if (LEADING_NEGATION_PATTERN.test(clause) || NO_CHANGE_PATTERN.test(clause)) return;
  if (isSummaryClause(clause)) return;
  if (QUESTION_OR_GREETING_PATTERN.test(clause)) return;

  if (EXPLICIT_CODE_MODE_PATTERN.test(clause)) {
    const requestsCodeMode =
      /^(?:spawn|start|launch|open|begin|run|use|create|switch|work|execute)\b/.test(clause) &&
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
    const task = normalizeTaskText(remainder.replace(/^(?:to|for)\s+/i, ''));
    if (task && isSummaryClause(task)) return;
    if (
      /^(?:to|for)\s+/i.test(remainder) &&
      matchesCodeVerb(task) &&
      !/^update\s+me\b/.test(task)
    ) {
      intent.allowCode = true;
      intent.allowAsk = true;
      return;
    }
    intent.allowAsk = true;
    return;
  }

  if (CODE_VERB_PATTERN.test(clause)) {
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
    if (referencesConversation && CONVERSATION_REFERENCE_PATTERN.test(clause)) {
      return;
    }
    if (/^(?:run|execute)\b/.test(clause) && !/\b(?:tests?|checks?|lint|suite)\b/.test(clause)) {
      return;
    }
    if (READ_ONLY_CODE_PATTERN.test(clause) && CONVERSATION_REFERENCE_PATTERN.test(clause)) {
      return;
    }
    intent.allowAsk = true;
  }
}

function evaluateTriggerIntent(triggerText: string): TriggerIntent {
  const normalized = stripTriggerDecorations(triggerText);
  const intent: TriggerIntent = { allowCode: false, allowAsk: false };
  if (!normalized) return intent;

  const clauses = splitTriggerSentences(normalized)
    .map(clause => normalizeTriggerClause(clause))
    .filter(Boolean);
  if (clauses.length === 0) return intent;
  // A summary request owns the whole message: trailing qualifiers such as
  // "make it brief" or "add more detail" describe the summary, not a separate
  // request to start a session, even when they follow punctuation.
  if (isSummaryClause(clauses[0] ?? '')) return intent;

  for (const clause of clauses) {
    if (LEADING_NEGATION_PATTERN.test(clause) || NO_CHANGE_PATTERN.test(clause)) continue;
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
  const firstClause = normalizeTriggerClause(splitTriggerSentences(normalized)[0] ?? '');
  return isSummaryClause(firstClause);
}

function isNegatedTriggerMessage(triggerText: string): boolean {
  const normalized = stripTriggerDecorations(triggerText).toLowerCase();
  const firstClause = normalizeTriggerClause(splitTriggerSentences(normalized)[0] ?? '');
  if (!firstClause) return false;
  return LEADING_NEGATION_PATTERN.test(firstClause) || NO_CHANGE_PATTERN.test(firstClause);
}

function isQuestionTriggerMessage(triggerText: string): boolean {
  const normalized = stripTriggerDecorations(triggerText).toLowerCase();
  if (!normalized) return false;
  if (/\?/.test(normalized)) return true;
  return /^(?:what|how|why|who|whom|whose|when|where|which|is|are|was|were|do|does|did|can|could|should|would|will|may|might|have|has|had)\b/.test(
    normalizeTriggerClause(normalized)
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
  for (const clause of normalized.split(REPOSITORY_CLAUSE_BOUNDARY_PATTERN)) {
    const trimmed = clause.trim();
    if (!trimmed) continue;
    const exclusion = REPOSITORY_EXCLUSION_PATTERN.exec(trimmed);
    if (!exclusion) {
      included.push(trimmed);
      continue;
    }
    if (exclusion.index > 0) {
      const beforeExclusion = trimmed
        .slice(0, exclusion.index)
        .replace(/(?:[\s,]+\b(?:but|and|or|also|then)\b)?[\s,]*$/, '')
        .trim();
      if (beforeExclusion) included.push(beforeExclusion);
    }
    excluded.push(trimmed.slice(exclusion.index).trim());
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
    !isNegatedTriggerMessage(triggerText) &&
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

  if (params.githubRepo && params.gitlabProject) {
    return 'A Cloud Agent session can only target one repository at a time, so I did not start one.';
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
