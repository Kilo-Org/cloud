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

const CONVERSATION_QUALIFIER_SOURCE =
  'this|that|these|those|the|a|an|all|both|previous|earlier|prior|above|preceding|aforementioned|our|your|current|existing|recent|whole|entire|full|following|other|any|every|last|past|few|several|some|two|three';

const CONVERSATION_NOUN_SOURCE = 'threads?|conversations?|discussions?|comments?|messages?|chats?';

const CONVERSATION_QUALIFIER_WORDS = new Set(CONVERSATION_QUALIFIER_SOURCE.split('|'));
const CONVERSATION_NOUN_WORDS = new Set([
  'thread',
  'threads',
  'conversation',
  'conversations',
  'discussion',
  'discussions',
  'comment',
  'comments',
  'message',
  'messages',
  'chat',
  'chats',
]);
const CONVERSATION_TRAILING_WORDS = new Set([
  'please',
  'pls',
  'now',
  'then',
  'too',
  'as',
  'well',
  'first',
  'briefly',
  'quickly',
  'concisely',
  'thoroughly',
  'carefully',
  'fully',
  'here',
  'for',
  'about',
  'on',
  'in',
  'from',
  'to',
  'with',
  'and',
  'or',
  'regarding',
  'covering',
  'including',
  'but',
  'so',
  'before',
  'after',
  'above',
  'below',
  'only',
  'again',
  'instead',
  'today',
  'later',
]);

function tokenizeConversationText(text: string): string[] {
  return text.toLowerCase().match(/[a-z0-9_]+(?:[-'][a-z0-9_]+)*|[^\s\w]+/g) ?? [];
}

function isConversationPhraseEnd(tokens: string[], index: number): boolean {
  const next = tokens[index];
  return next === undefined || !/^[a-z0-9_]/i.test(next) || CONVERSATION_TRAILING_WORDS.has(next);
}

function hasConversationReference(text: string): boolean {
  const tokens = tokenizeConversationText(text);
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (!token || !CONVERSATION_NOUN_WORDS.has(token)) continue;
    const previous = tokens[index - 1];
    if (!previous || !CONVERSATION_QUALIFIER_WORDS.has(previous)) continue;
    if (isConversationPhraseEnd(tokens, index + 1)) return true;
  }
  return false;
}

function startsWithConversationReview(text: string): boolean {
  const tokens = tokenizeConversationText(text);
  const first = tokens[0];
  if (
    !first ||
    !/^(?:explain|describe|review|analy[sz]e|audit|check|read|summari[sz]e)$/.test(first)
  ) {
    return false;
  }
  let index = 1;
  const firstQualifier = tokens[index];
  if (!firstQualifier || !CONVERSATION_QUALIFIER_WORDS.has(firstQualifier)) return false;
  while (index < tokens.length) {
    const qualifier = tokens[index];
    if (!qualifier || !CONVERSATION_QUALIFIER_WORDS.has(qualifier)) break;
    index++;
  }
  const noun = tokens[index];
  if (!noun || !CONVERSATION_NOUN_WORDS.has(noun)) return false;
  return isConversationPhraseEnd(tokens, index + 1);
}

const SUMMARY_STRONG_NOUN_SOURCE = 'summary|recap|tldr';

const SUMMARY_WEAK_NOUN_SOURCE = 'overview|description|explanation|answer|response|list';

const SUMMARY_CODE_OBJECT_SUFFIX_SOURCE =
  'queue|queues|handler|handlers|component|components|service|services|model|models|type|types|schema|schemas|store|stores|controller|controllers|helper|helpers|util|utils|function|functions|class|classes|interface|interfaces|object|objects|map|maps|array|arrays|table|tables|column|columns|field|fields|header|headers|body|payload|endpoint|endpoints|route|routes|view|views|page|pages|layout|layouts|style|styles|props|file|files|module|modules|method|methods|api|apis|request|requests|response|responses|query|queries|migration|migrations|test|tests|build|parser|parsers|renderer|renderers|builder|builders|factory|factories|implementation|implementations|bug|bugs|error|errors|issue|issues|pr|pull\\s+requests?|logic|widget|widgets|panel|panels|dialog|dialogs|modal|modals|toolbar|toolbars|form|forms|input|inputs|output|outputs|label|labels|button|buttons|icon|icons|section|sections|card|cards|menu|menus|tab|tabs|sidebar|footer|tooltip|tooltips|pool|pools';

const SUMMARY_OBJECT_PATTERN = new RegExp(
  `^((?:(?:[a-z0-9][a-z0-9-]*)[\\s,]+){0,8}?)((?:${SUMMARY_STRONG_NOUN_SOURCE}|${SUMMARY_WEAK_NOUN_SOURCE}))\\b(.*)$`
);

const SUMMARY_CONVERSATION_SUFFIX_PATTERN = new RegExp(
  `^\\s*(?:of|for|about|on|in|from|covering|summari[sz]ing|describing|showing|explaining)\\s+(?:(?:the|this|that|these|those|our|your|all|recent|previous|earlier|current|whole|entire)\\s+)*(?:${CONVERSATION_NOUN_SOURCE}|changes?|updates?|modifications?|diffs?|differences?|commits?|pull\\s+requests?|pr|issues?|tickets?|what\\s+changed|what\\s+happened|work|codebase)\\b`
);

const SUMMARY_LIST_SUFFIX_PATTERN =
  /^\s*of\s+(?:the\s+)?(?:changes|updates|modifications|diffs?|differences|commits|what\s+changed)\b/;

const SUMMARY_PRODUCTION_VERB_PATTERN =
  /^(?:give|provide|write|create|make|generate|draft|produce|send|post|prepare|do|deliver|compose|share|email|compile)\b(?:\s+(?:me|us))?\s+/;

const SUMMARY_MODIFICATION_VERB_PATTERN = /^(?:show|add|update|return)\b(?:\s+(?:me|us))?\s+/;

const CODE_VERB_PATTERN =
  /^(?:fix|implement|add|update|change|modify|refactor|create|make|write|edit|patch|remove|delete|rename|move|replace|rewrite|introduce|build|generate|convert|migrate|upgrade|improve|optimi[sz]e|correct|repair|resolve|address|complete|finish|apply|configure|adjust|revert|merge|rebase|scaffold|bump|pin|extract|split|enable|disable|document|expose)\b/;

const CONDITIONAL_CODE_VERB_PATTERN =
  /^(?:open|handle|ensure|allow|validate|clean|simplify|switch|hide|prevent|avoid|support|use|log|return|verify|confirm)\b/;

const CODE_CONTEXT_PATTERN =
  /\b(?:api|apis|endpoint|endpoints|route|routes|handler|handlers|component|components|module|modules|function|functions|method|methods|class|classes|interface|interfaces|type|types|schema|schemas|query|queries|request|requests|response|responses|header|headers|body|payload|test|tests|build|parser|parsers|bug|bugs|error|errors|exception|exceptions|null|import|imports|export|exports|config|configuration|auth|login|password|passwords|token|tokens|session|sessions|database|db|table|tables|column|columns|migration|migrations|cache|queue|queues|worker|workers|hook|hooks|webhook|webhooks|middleware|validator|validation|form|forms|input|inputs|field|fields|props|state|store|reducer|service|services|client|clients|server|servers|model|models|controller|controllers|view|views|page|pages|layout|layouts|style|styles|css|html|json|yaml|typescript|javascript|code|behavior|behaviour|feature|features|array|arrays|repo|repositories?|pull\s+request|pr|issue|branch|commit|diff|dependency|dependencies|package|packages|file|files|log|logs|id|ids|status(?:\s+code)?|pool|pools|delivery|guarantee|widget|widgets|logic|[1-5]\d\d)\b/;

const ASK_VERB_PATTERN =
  /^(?:review|audit|analy[sz]e|investigate|inspect|examine|debug|diagnose|trace|evaluate|assess|explain|understand|explore|check|test|read|describe|run|execute|list|show\s+me|show|take\s+a\s+look(?:\s+(?:at|into|over))?|have\s+a\s+look(?:\s+(?:at|into|over))?|look\s+(?:into|at|over)|find\s+out|go\s+through|walk\s+through|read\s+through)\b/;

const READ_ONLY_CODE_PATTERN = ASK_VERB_PATTERN;

const QUESTION_OR_GREETING_PATTERN =
  /^(?:what|how|why|who|whom|whose|when|where|which|is|are|was|were|can|could|should|would|will|may|might|hi|hello|hey|thanks|thank\s+you|ok|okay|sure|great|nice|awesome|sounds\s+good|looks\s+good|got\s+it|no\s+problem)\b/;

const AUXILIARY_QUESTION_PATTERN = /^(?:does|did|has|had)\s+/;

const IMPERATIVE_AFTER_DO_OR_HAVE_PATTERN =
  /^(?:do\s+(?:this|that|these|those|the|a|an)\s+.*|do\s+(?:start|spawn|launch|open|begin|run|use|create|fix|implement|add|update|change|modify|refactor|handle|ensure|allow|support|validate|clean|review|check|debug|investigate)\b|have\s+(?:a|an)\s+look\b|have\s+(?:someone|somebody|them|him|her|us|someone['’]s|the\s+team)\b)/;

const DO_QUESTION_PATTERN =
  /^do\s+(?:the|these|those|my|our|any)\s+\S+(?:\s+\S+)*?\s+(?:show|pass|fail|indicate|contain|have|include|need|support|work|return|throw|produce|give|look|seem|mean|require|use|run|detect|break|cover|exist|match|differ|help|change)\b/;

const LEADING_NEGATION_PATTERN =
  /^(?:not|do\s+not|don['’]?t|cannot|can['’]?t|never|refuse\s+to|decline\s+to)(?![-_\w])/;

const NO_CHANGE_PATTERN =
  /^(?:(?:ensure|make\s+sure|confirm|verify)\s+(?:that\s+)?(?:(?:(?:we|i|you|they|it)|there\s+(?:are|is|be|will\s+be|should\s+be|must\s+be|can\s+be|may\s+be|might\s+be))\s+)?(?:(?:make|apply|do|perform|propose)\s+)?(?:(?:no|zero)\s+(?:(?:[a-z][a-z0-9-]*)\s+){0,4}?(?:changes?|edits?|modifications?)\b|nothing\s+(?:changes?|(?:is|gets|will\s+(?:be\s+)?)(?:changed|modified|edited|deleted|removed|touched))\b|no\s+edits?\b)|change\s+(?:nothing|zero)\b|(?:make|do|apply|perform|propose)\s+(?:no|zero)\s+(?:(?:[a-z][a-z0-9-]*)\s+){0,4}?(?:changes?|edits?|modifications?)\b|(?:no|zero)\s+(?:(?:[a-z][a-z0-9-]*)\s+){0,4}?(?:changes?|edits?|modifications?)\b|no\s+edits?\b)/;

const NEGATED_REQUEST_PATTERN =
  /^(?:(?:make|be)\s+sure\s+(?:that\s+)?(?:(?:we|i|you|they|it)\s+)?(?:not\s+to|do\s+not|don['’]?t|never|to\s+not)(?![-_\w])|(?:ensure|make\s+sure|confirm|verify)\s+(?:that\s+)?(?:(?:we|i|you|they|it)\s+)?(?:do\s+not|don['’]?t|never|not)(?![-_\w])|(?:make|be)\s+sure\s+(?:that\s+)?nothing\s+(?:is|gets|will\s+be)\s+(?:changed|modified|edited|deleted|removed|touched)\b|(?:ensure|confirm|verify)\s+(?:that\s+)?nothing\s+(?:is|gets|will\s+be)\s+(?:changed|modified|edited|deleted|removed|touched)\b|(?:should|shall|must|would|could|can|will|do|does|did)\s+(?:(?:we|i|you|they|it|he|she)\s+)?(?:not|never|avoid|skip|refuse)(?![-_\w])|not\s+to\s+(?:change|modify|fix|edit|write|create|add|update|delete|remove|use|start|spawn|launch|run|touch|make|apply|implement|do)(?![-_\w]))/;

const META_CHANGE_NEGATION_PATTERN =
  /^(?:avoid|avoiding|prevent|preventing|skip|skipping|stop|stopping|cancel|canceling|cancelling|refuse|refusing)\s+(?:to\s+)?(?:(?:any|the|a|an|all|further|unnecessary)\s+)*((?:making|using|starting|spawning|launching|changing|modifying|editing|fixing|creating|opening|running|executing|applying|touching|deleting|removing|altering|affecting|updating|refactoring|migrating|rewriting|renaming|moving|changes?|updates?|edits?|modifications?|refactors?|migrations?|renames?|rewrites?|deletions?|removals?|additions?|creations?|fixes?))(?![-_\w])\b/;

const META_CHANGE_STRUCTURAL_VERB_PATTERN =
  /^(?:making|changing|modifying|editing|updating|refactoring|migrating|rewriting|renaming|moving|altering|affecting|applying|touching|changes?|updates?|edits?|modifications?|refactors?|migrations?|renames?|rewrites?)$/;

const META_CHANGE_HEDGE_PATTERN =
  /\b(?:if|when|whenever|where)\s+(?:(?:it|this|that|they|we|you|he|she)\s+)?(?:(?:is|are|was|were|has|have|had|does|do|did|can|cannot|could|will|would|should|shall|may|might|must)\s+)?(?:(?:not\s+)?be\s+)?(?:not\s+)?(?:possible|needed|necessary|appropriate|convenient|applicable|you\s+can|we\s+can)\b/;

const CONDITIONAL_CODE_TASK_PATTERN =
  /\b(?:when|whenever|while|after|before|if)\s+(?:(?:the|a|an|this|that|these|those|our|your|its|their|my|we|you|they|it|he|she)\s+)?[a-z][a-z0-9_-]*\s+(?:fails?|failed|throws?|threw|errors?|errored|crashes?|crashed|breaks?|broke|exists?|returns?|returned|succeeds?|succeeded|loads?|runs?|completes?|starts?|stops?|is|are|was|were|has|have|had|does|do|did|can|cannot|could|will|would|gets?|got|receives?|sends?|happens?|occurs?|changes?|appears?|shows?|renders?)\b/;

const SESSION_LAUNCH_TARGET_SOURCE =
  '(?:cloud[\\s-]agent(?:\\s+(?:session|task|run|job))?|agent\\s+session|agent|session|code[\\s-]*mode)';

const SESSION_LAUNCH_TARGET_END_SOURCE =
  '(?=\\s*(?:$|[;,:.!?)]|\\s+(?:for|to|in|on|with|when|after|before|and|or|then|from|by|please|now|at|of)\\b))';

const SESSION_LAUNCH_VERB_SOURCE =
  '(?:start(?:ing)?|spawn(?:ing)?|launch(?:ing)?|open(?:ing)?|run(?:ning)?|creat(?:e|ing)|us(?:e|ing)|invok(?:e|ing)|begin(?:ning)?)';

const SESSION_PROHIBITION_PREFIX_SOURCE =
  "(?:(?:do\\s+not|don['’]?t|never|avoid(?:ing)?|skip(?:ping)?|stop(?:ping)?|cancel(?:ing|ling)?|refuse(?:ing)?)\\s+(?:to\\s+)?|(?:should|shall|must|would|could|can|will|do|does|did)\\s+(?:(?:we|i|you|they|it|he|she)\\s+)?(?:not|never)\\s+)";

const NEGATED_SESSION_LAUNCH_PATTERN = new RegExp(
  `\\bwithout\\s+${SESSION_LAUNCH_VERB_SOURCE}\\s+(?:(?:a|an|the|any|new)\\s+)*${SESSION_LAUNCH_TARGET_SOURCE}${SESSION_LAUNCH_TARGET_END_SOURCE}|(?:^|[,;:.!?\\n]|(?:--+|[-–—]+)|\\b(?:and|then|but|yet|however)\\b)\\s*${SESSION_PROHIBITION_PREFIX_SOURCE}${SESSION_LAUNCH_VERB_SOURCE}\\s+(?:(?:a|an|the|any|new)\\s+)*${SESSION_LAUNCH_TARGET_SOURCE}${SESSION_LAUNCH_TARGET_END_SOURCE}`
);

const REPOSITORY_EXCLUSION_KEYWORD_PATTERN =
  /(?<![-_\w])(?:do\s+not|don['’]?t|cannot|can['’]?t|instead\s+of|rather\s+than|other\s+than|apart\s+from|without|never|ignoring|ignore|ignored|excepting|except|excluding|excluded|excludes|exclude|disallow|avoiding|avoid|skipping|skip|stopping|stop|canceling|cancelling|cancel|refusing|refuse|preventing|prevent|omitting|omit|besides|not|no)(?![-_\w])\s+/gi;

const REPOSITORY_POSTFIX_EXCLUSION_PATTERN =
  /^(?:(?:(?:is|are|was|were|should|must|shall|can|could|will|would|may|might)\s+)?(?:be\s+)?(?:excluded|disallowed|forbidden|off[- ]limits|out\s+of\s+scope|skipped|ignored|avoided)\b|(?:is|are|was|were|should|must|shall|can|could|will|would|may|might)\s+(?:not\s+|never\s+)(?:be\s+)?(?:allowed|included|permitted|used|touched|modified|changed|selected|targeted|in\s+scope)\b|(?:isn['’]?t|aren['’]?t|wasn['’]?t|weren['’]?t|shouldn['’]?t|mustn['’]?t|can['’]?t|couldn['’]?t|won['’]?t|wouldn['’]?t)\s+(?:be\s+)?(?:allowed|included|permitted|used|touched|modified|changed|selected|targeted|in\s+scope)\b|not\s+(?:allowed|included|permitted|used|touched|modified|changed|selected|targeted|in\s+scope)\b)/i;

const REPOSITORY_EXCLUSION_BRIDGE_WORDS = new Set([
  'the',
  'a',
  'an',
  'any',
  'all',
  'repo',
  'repository',
  'repositories',
  'use',
  'using',
  'touch',
  'touching',
  'edit',
  'editing',
  'modify',
  'modifying',
  'change',
  'changing',
  'work',
  'working',
  'handle',
  'handling',
  'select',
  'selecting',
  'choose',
  'choosing',
  'update',
  'updating',
  'fix',
  'fixing',
  'review',
  'reviewing',
  'make',
  'making',
  'on',
  'to',
  'changes',
  'anything',
  'everything',
  'only',
  'just',
  'specifically',
  'directly',
  'target',
  'targeting',
  'include',
  'including',
  'spawn',
  'spawning',
  'delete',
  'deletes',
  'deleting',
  'deleted',
  'remove',
  'removes',
  'removing',
  'removed',
  'rename',
  'renames',
  'renaming',
  'renamed',
  'move',
  'moves',
  'moving',
  'moved',
  'create',
  'creates',
  'creating',
  'created',
  'add',
  'adds',
  'adding',
  'added',
  'merge',
  'merging',
  'push',
  'pushing',
  'write',
  'writing',
  'apply',
  'applying',
  'alter',
  'altering',
  'affect',
  'affecting',
  'refactor',
  'refactoring',
  'in',
  'for',
  'and',
  'or',
  'as',
  'well',
  'also',
]);

const REPOSITORY_WEAK_EXCLUSION_BRIDGE_WORDS = new Set(['work', 'working', 'only', 'just']);

const REPOSITORY_ALWAYS_WEAK_EXCLUSION_BRIDGE_WORDS = new Set(['only', 'just']);

const REPOSITORY_WEAK_EXCLUSION_KEYWORD_PATTERN =
  /^(?:not|do\s+not|don['’]?t|cannot|can['’]?t|never)$/;

const REPOSITORY_PROHIBITION_LEAD_WORD_PATTERN =
  /^(?:and|or|but|then|so|please|also|just|simply|kindly|now|yet|however|instead|still)$/;

const REPOSITORY_SUBJECT_SHARING_COORDINATOR_PATTERN =
  /(?:\s+(?:and|or|but|yet)(?:\s+(?:also|still))?)+\s*$/i;

const SENTENCE_BOUNDARY_PATTERN = /[,;:!?\n]+|\.(?=\s|$)/;
const REPOSITORY_CLAUSE_BOUNDARY_PATTERN = /[;:!?\n]+|\.(?=\s|$)/;

const EXPLICIT_CODE_MODE_PATTERN = /\b(?:code|coding)[- ](?:mode|session|agent|task|run)\b/;

const DECLARATIVE_CODE_MODE_PATTERN = new RegExp(
  `${EXPLICIT_CODE_MODE_PATTERN.source}\\s+(?:is|are|was|were|has|have|had|does|did|broke|breaks?|failed|fails?|crash(?:es|ed)?|caused?|causes?|returns?|throws?|made|makes?)\\b`,
  'g'
);

const SUBORDINATE_CODE_MODE_PREFIX_PATTERN =
  /\b(?:as\s+soon\s+as|as\s+long\s+as|so\s+long\s+as|in\s+the\s+event(?:\s+that)?|in\s+case|by\s+the\s+time|the\s+moment|every\s+time|each\s+time|now\s+that|given\s+that|provided(?:\s+that)?|providing|assuming(?:\s+that)?|even\s+though|even\s+if|whenever|wherever|whilst|once|when|where|if|while|after|before|until|unless|because|since|though|although|whether|that|as|lest|(?<=\S\s)so)\b[^,;]*$/;

const SESSION_REQUEST_PATTERN =
  /^(?:spawn|start|launch|open|begin|run|use|create)\s+(?:(?:a|an|the|new)\s+)?(?:cloud[\s-]agent(?:\s+(?:session|task|run|job))?|agent\s+session|session)\b/;

function stripTriggerDecorations(text: string, options: { preserveQuoted?: boolean } = {}): string {
  let result = text.replace(/\r\n?/g, '\n');
  result = result
    .split('\n')
    .filter(line => !/^\s*>/.test(line))
    .join('\n');
  result = result.replace(/```[\s\S]*?```/g, ' ');
  if (options.preserveQuoted) {
    result = result.replace(/`/g, ' ');
  } else {
    result = result.replace(/`[^`\n]*`/g, ' ');
    result = result.replace(/"[^"\n]*"/g, ' ');
    result = result.replace(/(?<![A-Za-z0-9])'[^'\n]*'(?![A-Za-z0-9])/g, ' ');
  }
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
      .replace(/^do\s+the\s+/, '')
      .replace(/^do\s+(?:this|that|these|those)\s+/, '')
      .replace(
        /^have\s+(?:someone|somebody|them|him|her|us)\s+(?=(?:fix|implement|add|update|change|modify|refactor|create|make|write|edit|patch|remove|delete|rename|move|replace|rewrite|introduce|build|generate|convert|migrate|upgrade|improve|optimi[sz]e|correct|repair|resolve|address|complete|finish|apply|configure|adjust|revert|merge|rebase|scaffold|bump|pin|extract|split|enable|disable|document|expose|open|handle|ensure|allow|validate|clean|simplify|switch|hide|prevent|avoid|support|use|log|return|verify|confirm|review|audit|analy[sz]e|investigate|inspect|examine|debug|diagnose|trace|evaluate|assess|explain|understand|explore|check|test|read|describe|run|execute|list|show|look|find|go|walk|take)\b)/,
        ''
      )
      .replace(
        /^do\s+(?=(?:the|a|an|start|spawn|launch|open|begin|run|use|create|fix|implement|add|update|change|modify|refactor|handle|ensure|allow|support|validate|clean|review|check|debug|investigate)\b)/,
        ''
      )
      .replace(/^[^a-z0-9]+/, '')
      .trim();
    if (next === clause) break;
    clause = next;
  }
  return clause.trim();
}

function splitTriggerSentences(text: string): string[] {
  return text.split(SENTENCE_BOUNDARY_PATTERN);
}

function normalizeTaskText(task: string): string {
  const withoutConjunction = task.replace(/^(?:and|then)\b[\s,:-]*/i, '').trim();
  return normalizeTriggerClause(withoutConjunction);
}

function isDeclarativeCodeModeStatement(clause: string): boolean {
  DECLARATIVE_CODE_MODE_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = DECLARATIVE_CODE_MODE_PATTERN.exec(clause))) {
    const prefix = clause.slice(0, match.index);
    if (SUBORDINATE_CODE_MODE_PREFIX_PATTERN.test(prefix)) continue;
    return true;
  }
  return false;
}

function isCodeVerbClause(clause: string): boolean {
  if (hasNegatedRequest(clause)) return false;
  if (isDeclarativeCodeModeStatement(clause)) return false;
  if (/^update\s+me\b/.test(clause)) return false;
  if (/^return\s+values?\b/.test(clause)) return false;
  if (
    /^use\b/.test(clause) &&
    /\bto\s+(?:answer|respond\s+to|reply\s+to|explain|describe)\s+(?:(?:the|this|that|my|our|a|an|the\s+user['’]?s?)\s+)?(?:question|thread|message|comment|conversation|screenshot|image|attachment|user|them|it|what\s+happened)\b/.test(
      clause
    )
  ) {
    return false;
  }
  if (
    /^(?:open)\s+(?!.*\b(?:pr|pull\s+request|mr|merge\s+request|issue|branch|file)\b).*/.test(
      clause
    )
  ) {
    return false;
  }
  if (CODE_VERB_PATTERN.test(clause)) return true;
  return CONDITIONAL_CODE_VERB_PATTERN.test(clause) && CODE_CONTEXT_PATTERN.test(clause);
}

function matchesCodeVerb(task: string): boolean {
  const normalized = task
    .replace(/^(?:(?:quickly|briefly|simply|just|also|first|then|please)\b[\s,:-]*)+/i, '')
    .trim();
  if (isCodeVerbClause(normalized)) return true;
  const firstWord = normalized.match(/^([a-z]+)(?:\s|$)/)?.[1];
  if (!firstWord || firstWord.length <= 4 || !firstWord.endsWith('ing')) return false;
  const stem = firstWord.slice(0, -3);
  const candidates = [stem, `${stem}e`];
  if (stem.length > 2 && stem.at(-1) === stem.at(-2)) {
    candidates.push(stem.slice(0, -1));
  }
  return candidates.some(candidate => {
    const replaced = normalized.replace(/^[a-z]+/, candidate);
    return isCodeVerbClause(replaced);
  });
}

const SUMMARY_CODE_OBJECT_HEAD_PATTERN = new RegExp(
  `^(?:${SUMMARY_CODE_OBJECT_SUFFIX_SOURCE}|parameters?|args?|options?|flags?|values?)\\b`
);

function isSummaryObjectTail(rest: string): boolean {
  const trimmed = rest.trim();
  if (!trimmed) return true;
  if (/^[,.;:!?]/.test(trimmed)) return true;
  if (SUMMARY_CONVERSATION_SUFFIX_PATTERN.test(rest)) return true;
  if (SUMMARY_LIST_SUFFIX_PATTERN.test(rest)) return true;
  if (SUMMARY_CODE_OBJECT_HEAD_PATTERN.test(trimmed)) return false;
  if (
    /^to\s+(?:change|work|include|return|handle|use|support|accept|allow|prevent|avoid|update|add|remove|delete|set|send|receive|create|make|fix|resolve|respond|render|display|show|pass|take|run|apply|process|store|read|write|load|parse|validate|check)\b/i.test(
      trimmed
    )
  ) {
    return false;
  }
  if (
    /^(?:that|which)\b/i.test(trimmed) &&
    /\b(?:returns?|throws?|sends?|receives?|handles?|accepts?|allows?|includes?|adds?|sets?|reads?|writes?|renders?|displays?|responds?|status|json|body|payload|\d{3})\b/i.test(
      trimmed
    )
  ) {
    return false;
  }
  if (/^with\b/i.test(trimmed) && CODE_CONTEXT_PATTERN.test(trimmed)) return false;
  return /^(?:of|for|about|on|in|from|to|covering|summari[sz]ing|describing|showing|explaining|containing|including|as|with|that|which|please|pls|now|briefly|here|again|too)\b/i.test(
    trimmed
  );
}

function isSummaryClause(clause: string): boolean {
  const trimmed = clause.trim();
  if (!trimmed) return false;
  if (/^(?:summari[sz]e|summari[sz]ing|recap|recapping)\b/.test(trimmed)) return true;
  if (startsWithConversationReview(trimmed)) return true;
  if (
    /^(?:what(?:'s| is| was)\s+(?:the\s+)?(?:summary|recap|overview|tldr)\b|what\s+happened\b|what(?:'s| is)\s+going\s+on\b)/.test(
      trimmed
    )
  ) {
    return true;
  }
  if (
    /^(?:make|keep)\s+(?:it|this|that)\s+(?:brief|short|concise|detailed|simple|quick)\b/.test(
      trimmed
    )
  ) {
    return true;
  }

  const nounFirstMatch = trimmed.match(/^(?:summary|recap|tldr)\b(.*)$/);
  if (nounFirstMatch) {
    const rest = nounFirstMatch[1]?.trim() ?? '';
    if (!rest || /^[,.;:!?]/.test(rest)) return true;
    if (SUMMARY_CODE_OBJECT_HEAD_PATTERN.test(rest)) return false;
    return isSummaryObjectTail(rest) || !/^(?:is|are|was|were|has|have)\b/.test(rest);
  }

  const productionMatch = trimmed.match(SUMMARY_PRODUCTION_VERB_PATTERN);
  const modificationMatch = trimmed.match(SUMMARY_MODIFICATION_VERB_PATTERN);
  const verbMatch = productionMatch ?? modificationMatch;
  if (!verbMatch) return false;
  const isProductionVerb = Boolean(productionMatch);

  let remainder = trimmed.slice(verbMatch[0].length).trim();
  remainder = remainder.replace(/^(?:a|an|the)\s+/i, '');
  const objectMatch = remainder.match(SUMMARY_OBJECT_PATTERN);
  if (!objectMatch) return false;
  const prefix = objectMatch[1]?.trim() ?? '';
  const noun = objectMatch[2] ?? '';
  const rest = objectMatch[3] ?? '';

  const prefixWords = prefix
    .split(/[\s,]+/)
    .map(word => word.trim())
    .filter(Boolean);
  const hasModifier = prefixWords.length > 0;
  const isStrongNoun = SUMMARY_STRONG_NOUN_SOURCE.split('|').includes(noun);

  if (noun === 'list') {
    return SUMMARY_LIST_SUFFIX_PATTERN.test(rest);
  }
  if (isStrongNoun) {
    const trimmedRest = rest.trim();
    if (trimmedRest && SUMMARY_CODE_OBJECT_HEAD_PATTERN.test(trimmedRest)) return false;
    return true;
  }
  if (hasModifier && CODE_CONTEXT_PATTERN.test(prefix)) return false;
  if (!isSummaryObjectTail(rest)) return false;
  if (!isProductionVerb && hasModifier && CODE_CONTEXT_PATTERN.test(remainder)) return false;
  return true;
}

function normalizeLeadingGerund(task: string): string[] {
  const match = task.match(/^([a-z]+)(?:\s|$)/);
  const firstWord = match?.[1];
  if (!firstWord || firstWord.length <= 4 || !firstWord.endsWith('ing')) return [];
  const stem = firstWord.slice(0, -3);
  const candidates = [stem, `${stem}e`];
  if (stem.length > 2 && stem.at(-1) === stem.at(-2)) {
    candidates.push(stem.slice(0, -1));
  }
  return candidates.map(candidate => task.replace(/^[a-z]+/, candidate));
}

function hasSummaryTaskObject(task: string): boolean {
  const normalized = normalizeTriggerClause(task);
  if (!normalized) return false;
  const unqualified = normalized.replace(
    /^(?:(?:in|using|with)\s+)?(?:code|coding)[- ](?:mode|session|agent|task|run)\b(?:\s+(?:to|for)\b)?\s*/,
    ''
  );
  for (const candidate of [normalized, unqualified]) {
    if (candidate && isSummaryClause(candidate)) return true;
    if (candidate && normalizeLeadingGerund(candidate).some(gerund => isSummaryClause(gerund))) {
      return true;
    }
  }
  if (/\b(?:to\s+)?(?:summari[sz]e|summari[sz]ing|recap|recapping)\b/.test(unqualified))
    return true;
  const strongObjectPattern = new RegExp(
    `\\b(?:${SUMMARY_STRONG_NOUN_SOURCE})\\b(?!\\s+(?:${SUMMARY_CODE_OBJECT_SUFFIX_SOURCE})\\b)`
  );
  if (strongObjectPattern.test(unqualified)) return true;
  const listObjectPattern = new RegExp(
    `\\b(?:list)\\b\\s*of\\s+(?:the\\s+)?(?:changes|updates|modifications|diffs?|differences|commits|what\\s+changed)\\b`
  );
  if (listObjectPattern.test(unqualified)) return true;
  const weakObjectPattern = new RegExp(
    `\\b(?:overview|description|explanation|answer|response)\\b(?:\\s+(?:of|for|about|on|in|from)\\s+(?:(?:the|this|that|these|those|our|your|all|recent|previous|earlier|current|whole|entire)\\s+)*(?:${CONVERSATION_NOUN_SOURCE}|changes?|updates?|modifications?|diffs?|differences?|commits?|pull\\s+requests?|pr|issues?|tickets?|what\\s+changed|what\\s+happened|work|codebase)\\b(?!\\s+(?:${SUMMARY_CODE_OBJECT_SUFFIX_SOURCE})\\b))`
  );
  return weakObjectPattern.test(normalized);
}

function collectNormalizedTriggerUnits(normalizedText: string): string[] {
  const units: string[] = [];
  const sentences = normalizedText.split(/[;!?\n]+|\.(?=\s|$)/);
  for (const sentence of sentences) {
    const normalizedSentence = normalizeTriggerClause(sentence);
    if (!normalizedSentence) continue;
    const clauses = splitTriggerSentences(normalizedSentence)
      .map(clause => normalizeTriggerClause(clause))
      .filter(Boolean);
    for (const clause of clauses) {
      for (const subclause of clause.split(/\b(?:and|then)\b/)) {
        const normalizedSubclause = normalizeTriggerClause(subclause);
        if (normalizedSubclause) units.push(normalizedSubclause);
      }
    }
  }
  return units;
}

function triggerHasSummaryRequest(normalizedText: string): boolean {
  if (!normalizedText) return false;
  const flattened = normalizeTriggerClause(normalizedText.replace(/\s+/g, ' '));
  if (flattened && isSummaryClause(flattened)) return true;
  const sentences = normalizedText.split(/[;!?\n]+|\.(?=\s|$)/);
  for (const sentence of sentences) {
    const normalizedSentence = normalizeTriggerClause(sentence);
    if (!normalizedSentence) continue;
    if (isSummaryClause(normalizedSentence)) return true;
    const commaSegments = normalizedSentence
      .split(',')
      .map(segment => segment.trim())
      .filter(Boolean);
    for (let i = 0; i < commaSegments.length; i++) {
      for (let length = 1; length <= 4 && i + length <= commaSegments.length; length++) {
        const candidate = normalizeTriggerClause(commaSegments.slice(i, i + length).join(', '));
        if (candidate && isSummaryClause(candidate)) return true;
      }
    }
  }
  return collectNormalizedTriggerUnits(normalizedText).some(unit => isSummaryClause(unit));
}

function hasMetaChangeProhibition(clause: string): boolean {
  const match = clause.match(META_CHANGE_NEGATION_PATTERN);
  if (!match) return false;
  if (META_CHANGE_STRUCTURAL_VERB_PATTERN.test(match[1] ?? '')) return true;
  const remainder = clause.slice(match[0].length);
  if (!/\b(?:when|whenever|if|while|after|before)\b/.test(remainder)) return true;
  if (META_CHANGE_HEDGE_PATTERN.test(remainder)) return true;
  return !CONDITIONAL_CODE_TASK_PATTERN.test(remainder);
}

function hasSessionLaunchProhibition(text: string): boolean {
  return NEGATED_SESSION_LAUNCH_PATTERN.test(text);
}

function hasNegatedRequest(clause: string): boolean {
  return (
    LEADING_NEGATION_PATTERN.test(clause) ||
    NO_CHANGE_PATTERN.test(clause) ||
    NEGATED_REQUEST_PATTERN.test(clause) ||
    hasMetaChangeProhibition(clause)
  );
}

function isQuestionClause(clause: string): boolean {
  if (QUESTION_OR_GREETING_PATTERN.test(clause) || AUXILIARY_QUESTION_PATTERN.test(clause)) {
    return true;
  }
  if (DO_QUESTION_PATTERN.test(clause)) return true;
  if (/^do\s+/.test(clause)) return !IMPERATIVE_AFTER_DO_OR_HAVE_PATTERN.test(clause);
  if (/^have\s+/.test(clause)) return !IMPERATIVE_AFTER_DO_OR_HAVE_PATTERN.test(clause);
  return false;
}

function isExplicitCodeModeRequest(clause: string): boolean {
  if (!EXPLICIT_CODE_MODE_PATTERN.test(clause)) return false;
  if (isDeclarativeCodeModeStatement(clause)) return false;
  if (
    /^(?:spawn|start|launch|open|begin|run|use|create|switch|work|execute|continue|proceed)\b/.test(
      clause
    ) ||
    CODE_VERB_PATTERN.test(clause)
  ) {
    return true;
  }
  return /^(?!(?:the|a|an|this|that|these|those)\b)(?:[a-z0-9-]+\s+){0,3}(?:fix|implementation|change|update|refactor|task|work|session|job)\s+(?:in|using|with)\s+(?:code|coding)[- ](?:mode|session|agent|task|run)\b\s*[.!?]*\s*$/.test(
    clause
  );
}

type TriggerIntent = {
  allowCode: boolean;
  allowAsk: boolean;
};

function evaluateTriggerClause(clause: string, intent: TriggerIntent): void {
  if (!clause) return;
  if (hasNegatedRequest(clause)) return;
  if (isSummaryClause(clause)) return;
  if (isQuestionClause(clause)) return;

  const sessionRequest = clause.match(SESSION_REQUEST_PATTERN);
  if (sessionRequest) {
    const sessionRemainder = clause.slice(sessionRequest[0].length).trim();
    const sessionTask = normalizeTaskText(sessionRemainder.replace(/^(?:to|for)\s+/i, ''));
    if (sessionTask && hasSummaryTaskObject(sessionTask)) return;
  }

  if (isExplicitCodeModeRequest(clause)) {
    intent.allowCode = true;
    intent.allowAsk = true;
    return;
  }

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
    if (task && hasSummaryTaskObject(task)) return;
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

  if (isCodeVerbClause(clause)) {
    intent.allowCode = true;
    intent.allowAsk = true;
    return;
  }

  if (ASK_VERB_PATTERN.test(clause)) {
    if (
      EXPLICIT_CODE_MODE_PATTERN.test(clause) &&
      /^(?:explain|describe|review|analy[sz]e|check|read|summari[sz]e)\s+(?:how|what|whether|if|why)\b/.test(
        clause
      )
    ) {
      return;
    }
    const referencesConversation =
      /^(?:review|analy[sz]e|audit|explain|describe|check|read|test)\b/.test(clause);
    if (referencesConversation && hasConversationReference(clause)) {
      return;
    }
    if (/^(?:run|execute)\b/.test(clause) && !/\b(?:tests?|checks?|lint|suite)\b/.test(clause)) {
      return;
    }
    if (READ_ONLY_CODE_PATTERN.test(clause) && hasConversationReference(clause)) {
      return;
    }
    intent.allowAsk = true;
  }
}

function evaluateTriggerIntent(triggerText: string): TriggerIntent {
  const normalized = stripTriggerDecorations(triggerText).toLowerCase();
  const intent: TriggerIntent = { allowCode: false, allowAsk: false };
  if (!normalized) return intent;
  if (NEGATED_SESSION_LAUNCH_PATTERN.test(normalized)) return intent;
  if (triggerHasSummaryRequest(normalized)) return intent;

  for (const clause of collectNormalizedTriggerUnits(normalized)) {
    if (hasNegatedRequest(clause)) continue;
    evaluateTriggerClause(clause, intent);
  }
  return intent;
}

function isSummaryTriggerMessage(triggerText: string): boolean {
  const normalized = stripTriggerDecorations(triggerText).toLowerCase();
  if (!normalized) return true;
  return triggerHasSummaryRequest(normalized);
}

function isNegatedTriggerMessage(triggerText: string): boolean {
  const normalized = stripTriggerDecorations(triggerText).toLowerCase();
  if (!normalized) return false;
  return hasSessionLaunchProhibition(normalized);
}

function isQuestionTriggerMessage(triggerText: string): boolean {
  const normalized = stripTriggerDecorations(triggerText).toLowerCase();
  if (!normalized) return false;
  if (/\?/.test(normalized)) return true;
  const clauses = splitTriggerSentences(normalized).filter(Boolean);
  return clauses.some(rawClause => {
    const stripped = rawClause.replace(/^[^a-z0-9]+/, '').trim();
    return isQuestionClause(stripped) || isQuestionClause(normalizeTriggerClause(rawClause));
  });
}

function triggerNamesRepository(triggerText: string, fullName: string): boolean {
  const escaped = fullName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(
    `(?<![A-Za-z0-9_./-])${escaped}(?![A-Za-z0-9_-]|\\.(?!(?:git)(?![A-Za-z0-9_-]))[A-Za-z0-9])`,
    'i'
  ).test(triggerText);
}

const REPOSITORY_BRIDGE_TRIM_CHARS = new Set([
  ' ',
  '\t',
  '\n',
  ',',
  ';',
  '`',
  '"',
  "'",
  '(',
  ')',
  '[',
  ']',
  '<',
  '>',
  '|',
  '-',
  ':',
]);

function stripRepositoryBridgeChars(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end) {
    const char = value[start];
    if (!char || !REPOSITORY_BRIDGE_TRIM_CHARS.has(char)) break;
    start++;
  }
  while (end > start) {
    const char = value[end - 1];
    if (!char || !REPOSITORY_BRIDGE_TRIM_CHARS.has(char)) break;
    end--;
  }
  return value.slice(start, end);
}

function hasDeclarativeSubjectBeforeNegation(prefix: string): boolean {
  const trimmed = prefix.trim();
  if (!trimmed) return false;
  if (/[,;:!?\n]$/.test(trimmed)) return false;
  const lastWord = trimmed.match(/([A-Za-z0-9_'’-]+)$/)?.[1]?.toLowerCase();
  if (!lastWord) return false;
  if (!REPOSITORY_PROHIBITION_LEAD_WORD_PATTERN.test(lastWord)) return true;
  const clauseBeforeConjunction = trimmed
    .replace(REPOSITORY_SUBJECT_SHARING_COORDINATOR_PATTERN, '')
    .trim();
  if (!clauseBeforeConjunction || clauseBeforeConjunction === trimmed) return false;
  if (/[,;:!?\n]$/.test(clauseBeforeConjunction)) return false;
  const normalizedClause = normalizeTriggerClause(clauseBeforeConjunction);
  if (
    CODE_VERB_PATTERN.test(normalizedClause) ||
    CONDITIONAL_CODE_VERB_PATTERN.test(normalizedClause) ||
    ASK_VERB_PATTERN.test(normalizedClause)
  ) {
    return false;
  }
  return /\b(?:is|are|was|were|has|have|had|does|do|did|can|cannot|could|will|would|broke|breaks?|failed|fails?|crash(?:es|ed)?|throws?|threw|errors?|errored|returns?|returned|works?|worked|needs?|needed)\b/.test(
    clauseBeforeConjunction
  );
}

function isRepositoryExclusionBridge(
  bridge: string,
  keywordText: string,
  precedingText: string
): boolean {
  const normalizedKeyword = keywordText.toLowerCase().trim();
  const isBareNot = normalizedKeyword === 'not';
  const isWeakKeyword = REPOSITORY_WEAK_EXCLUSION_KEYWORD_PATTERN.test(normalizedKeyword);
  const appliesWeakRestriction =
    isBareNot || (isWeakKeyword && hasDeclarativeSubjectBeforeNegation(precedingText));
  const parts = bridge.toLowerCase().split(/\s+/).filter(Boolean);
  for (const part of parts) {
    const word = stripRepositoryBridgeChars(part);
    if (!word) continue;
    if (!REPOSITORY_EXCLUSION_BRIDGE_WORDS.has(word)) return false;
    if (isWeakKeyword && REPOSITORY_ALWAYS_WEAK_EXCLUSION_BRIDGE_WORDS.has(word)) return false;
    if (appliesWeakRestriction && REPOSITORY_WEAK_EXCLUSION_BRIDGE_WORDS.has(word)) {
      return false;
    }
  }
  return true;
}

function isRepositoryListSeparator(segment: string): boolean {
  let rest = stripRepositoryBridgeChars(segment.toLowerCase());
  let previous = '';
  while (rest !== previous) {
    previous = rest;
    const next = rest
      .replace(/^(?:and|or|plus|nor)\b(?:\s+also\b)?/, '')
      .replace(/^&/, '')
      .replace(/^as\s+well\s+as\b/, '')
      .replace(/^along\s+with\b/, '')
      .replace(/^also\b/, '');
    rest = stripRepositoryBridgeChars(next);
    if (next === rest && rest === previous) break;
  }
  return rest.length === 0;
}

function isRepositoryPostfixListPrefix(prefix: string): boolean {
  const remaining = stripRepositoryBridgeChars(prefix.toLowerCase())
    .replace(
      /^(?:(?:(?:all|both)\s+of\b|(?:the|a|an|all|both|these|those|our|your|any|some|only|just)\b)[\s,:-]*)+/,
      ''
    )
    .trim();
  return remaining.length === 0;
}

function isRepositoryNoBridge(bridge: string): boolean {
  const parts = bridge
    .toLowerCase()
    .split(/[\s,]+/)
    .filter(Boolean);
  return parts.every(part => {
    const word = stripRepositoryBridgeChars(part);
    if (!word) return true;
    return (
      word === 'the' ||
      word === 'a' ||
      word === 'an' ||
      word === 'any' ||
      word === 'repo' ||
      word === 'repository' ||
      word === 'repositories'
    );
  });
}

function classifyTriggerRepositoryText(
  triggerText: string,
  knownRepositoryNames: string[]
): {
  includedText: string;
  excludedText: string;
} {
  const normalized = stripTriggerDecorations(triggerText, { preserveQuoted: true })
    .toLowerCase()
    .replace(/\b(?:https?|ssh|git):\/\/[^\s/]+(?:\/|:)/gi, '')
    .replace(/\bgit@[^\s/:]+[:/]/gi, '')
    .replace(/\b(?:www\.)?(?:github\.com|gitlab\.com)[:/]/gi, '');
  const uniqueNames = [...new Set(knownRepositoryNames.filter(name => name.length > 0))].sort(
    (a, b) => b.length - a.length
  );
  if (uniqueNames.length === 0 || !normalized) {
    return { includedText: '', excludedText: '' };
  }
  const canonicalByName = new Map(uniqueNames.map(name => [name.toLowerCase(), name]));

  const alternatives = uniqueNames
    .map(name => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('|');
  const mentionPattern = new RegExp(
    `(?<![A-Za-z0-9_./-])(${alternatives})(?![A-Za-z0-9_-]|\\.(?!(?:git)(?![A-Za-z0-9_-]))[A-Za-z0-9])`,
    'gi'
  );
  const clauseBoundaryPattern = new RegExp(REPOSITORY_CLAUSE_BOUNDARY_PATTERN.source, 'g');
  const included: string[] = [];
  const excluded: string[] = [];

  let clauseStart = 0;
  const clauses: string[] = [];
  let boundary: RegExpExecArray | null;
  while ((boundary = clauseBoundaryPattern.exec(normalized))) {
    clauses.push(normalized.slice(clauseStart, boundary.index));
    clauseStart = boundary.index + boundary[0].length;
  }
  clauses.push(normalized.slice(clauseStart));

  for (const clauseText of clauses) {
    if (!clauseText.trim()) continue;
    const mentions = Array.from(clauseText.matchAll(mentionPattern)).map(match => {
      const index = match.index ?? 0;
      const matched = match[1] ?? '';
      const rawEnd = index + matched.length;
      const gitSuffix = clauseText.slice(rawEnd).match(/^\.git(?![A-Za-z0-9_-])/i);
      return {
        value: canonicalByName.get(matched.toLowerCase()) ?? matched,
        index,
        end: rawEnd + (gitSuffix?.[0].length ?? 0),
      };
    });
    if (mentions.length === 0) continue;

    const prefixExcluded = mentions.map(() => false);
    const postfixExcluded = mentions.map(() => false);
    const keywordPattern = new RegExp(REPOSITORY_EXCLUSION_KEYWORD_PATTERN.source, 'gi');
    let keyword: RegExpExecArray | null;
    while ((keyword = keywordPattern.exec(clauseText))) {
      const keywordEnd = keyword.index + keyword[0].length;
      const nextMentionIndex = mentions.findIndex(mention => mention.index >= keywordEnd);
      if (nextMentionIndex < 0) continue;
      const nextMention = mentions[nextMentionIndex];
      if (!nextMention) continue;
      const bridge = clauseText.slice(keywordEnd, nextMention.index);
      const keywordText = keyword[0].trim().toLowerCase();
      if (keywordText === 'no' && !isRepositoryNoBridge(bridge)) continue;
      if (isRepositoryExclusionBridge(bridge, keywordText, clauseText.slice(0, keyword.index))) {
        prefixExcluded[nextMentionIndex] = true;
      }
    }

    for (let i = 0; i < mentions.length; i++) {
      const mention = mentions[i];
      if (!mention) continue;
      const nextMentionStart = mentions[i + 1]?.index ?? clauseText.length;
      const afterMention = clauseText
        .slice(mention.end, nextMentionStart)
        .replace(/^[\s,"'`*_~()[\]<>–—-]+/, '');
      if (REPOSITORY_POSTFIX_EXCLUSION_PATTERN.test(afterMention)) {
        postfixExcluded[i] = true;
      }
    }

    const excludedFlags = mentions.map(
      (_mention, index) => prefixExcluded[index] || postfixExcluded[index]
    );
    for (let i = 0; i < mentions.length - 1; i++) {
      const current = mentions[i];
      const next = mentions[i + 1];
      if (!current || !next) continue;
      if (
        excludedFlags[i] &&
        prefixExcluded[i] &&
        isRepositoryListSeparator(clauseText.slice(current.end, next.index))
      ) {
        excludedFlags[i + 1] = true;
        prefixExcluded[i + 1] = true;
      }
    }
    for (let i = mentions.length - 1; i > 0; i--) {
      const current = mentions[i];
      if (!current || !postfixExcluded[i]) continue;
      let listStart = i;
      while (listStart > 0) {
        const previousMention = mentions[listStart - 1];
        const firstInList = mentions[listStart];
        if (!previousMention || !firstInList) break;
        if (!isRepositoryListSeparator(clauseText.slice(previousMention.end, firstInList.index))) {
          break;
        }
        listStart--;
      }
      if (listStart === i) continue;
      const firstInList = mentions[listStart];
      if (!firstInList) continue;
      if (!isRepositoryPostfixListPrefix(clauseText.slice(0, firstInList.index))) continue;
      for (let j = listStart; j < i; j++) {
        excludedFlags[j] = true;
        postfixExcluded[j] = true;
      }
    }

    for (let i = 0; i < mentions.length; i++) {
      const mention = mentions[i];
      if (!mention) continue;
      if (excludedFlags[i]) {
        excluded.push(mention.value);
      } else {
        included.push(mention.value);
      }
    }
  }

  return {
    includedText: [...new Set(included)].join('\n'),
    excludedText: [...new Set(excluded)].join('\n'),
  };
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
    const { includedText, excludedText } = classifyTriggerRepositoryText(
      triggerText,
      params.knownRepositoryNames
    );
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
