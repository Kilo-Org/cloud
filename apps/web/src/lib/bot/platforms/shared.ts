import type { Platform } from '@/lib/integrations/core/constants';
import type { Logger, Message } from 'chat';

// SDK log metadata can contain authenticated requests and provider response bodies.
export function createProviderLogger(provider: 'Linear' | 'Slack'): Logger {
  const logger: Logger = {
    child: () => logger,
    debug: () => {},
    info: () => console.info(`[${provider} SDK] Event`),
    warn: () => console.warn(`[${provider} SDK] Warning`),
    error: () => console.error(`[${provider} SDK] Error`),
  };
  return logger;
}

export const MAX_MESSAGE_TEXT_LENGTH = 400;

/**
 * Canonical XML tag names for untrusted prompt-context blocks. Emitters and the
 * bot system prompt both derive their tag names from this map so the untrusted
 * boundary cannot drift when tags are added or renamed.
 */
export const PROMPT_CONTEXT_TAGS = {
  platformConversationContext: 'platform_conversation_context',
  githubDescription: 'github_description',
  githubComment: 'github_comment',
  githubReviewComment: 'github_review_comment',
  githubDiffHunk: 'github_diff_hunk',
  linearIssueDescription: 'linear_issue_description',
  linearComment: 'linear_comment',
  userMessage: 'user_message',
  cloudAgentResult: 'cloud_agent_result',
  gitlabRepositoryContext: 'gitlab_repository_context',
} as const;

/**
 * Ordered tags that may appear inside a platform conversation context block.
 * The system prompt declares this exact list as untrusted.
 */
export const UNTRUSTED_CONVERSATION_CONTEXT_TAGS = [
  PROMPT_CONTEXT_TAGS.githubDescription,
  PROMPT_CONTEXT_TAGS.githubComment,
  PROMPT_CONTEXT_TAGS.githubReviewComment,
  PROMPT_CONTEXT_TAGS.githubDiffHunk,
  PROMPT_CONTEXT_TAGS.linearIssueDescription,
  PROMPT_CONTEXT_TAGS.linearComment,
  PROMPT_CONTEXT_TAGS.userMessage,
] as const;

/**
 * Whether a platform conversation context contains third-party or
 * provider-authored content that must not be treated as user instructions.
 */
export function hasUntrustedConversationContext(conversationContext: string): boolean {
  if (!conversationContext) return false;
  const tags = UNTRUSTED_CONVERSATION_CONTEXT_TAGS.join('|');
  if (new RegExp(`</?(?:${tags})(?=[\\s>/])`, 'i').test(conversationContext)) return true;
  return /^- Channel (?:topic|purpose):/im.test(conversationContext);
}

/** Escape every closing sequence for `tag` in `text`. Case-insensitive. */
export function escapeClosingTag(tag: string, text: string): string {
  const replacement = `<\\/${tag}`;
  return text.replace(new RegExp(`</${tag}`, 'gi'), () => replacement);
}

/**
 * Wrap provider-supplied context in a named untrusted block. The body is data,
 * closing-tag sequences are escaped, and an empty body produces no block at all.
 */
export function formatUntrustedContextBlock(tag: string, body: string): string {
  const trimmed = body.trim();
  if (!trimmed) return '';
  return `<${tag}>\n${escapeClosingTag(tag, trimmed)}\n</${tag}>`;
}

/**
 * Wrap platform conversation context in a named block. The block body is data,
 * and an empty body produces no block at all.
 */
export function formatPlatformConversationContext(platform: Platform, body: string): string {
  const trimmed = body.trim();
  if (!trimmed) return '';
  const tag = PROMPT_CONTEXT_TAGS.platformConversationContext;
  return `<${tag} platform="${platform}">\n${escapeClosingTag(tag, trimmed)}\n</${tag}>`;
}

export type ContextTriggerMessage = Pick<Message, 'author' | 'id' | 'text'> & {
  metadata?: Pick<Message['metadata'], 'dateSent'>;
};

export type FormattedMessage = {
  authorName: string;
  text: string;
  time: string;
};

export function truncate(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  return text.slice(0, maxLen - 1) + '…';
}

export function sanitizeForDelimiters(text: string): string {
  return text.replace(/[<>"]/g, '').replace(/\r\n|\r/g, '\n');
}

export function formatMessage(
  msg: Message,
  maxLength: number = MAX_MESSAGE_TEXT_LENGTH
): FormattedMessage {
  const collapsed = msg.text.replace(/\s+/g, ' ').trim();
  return {
    authorName: sanitizeForDelimiters(
      msg.author.fullName || msg.author.userName || msg.author.userId
    ),
    text: sanitizeForDelimiters(truncate(collapsed, maxLength)),
    time: msg.metadata.dateSent.toISOString(),
  };
}

export function formatTriggerMessage(
  msg: ContextTriggerMessage,
  maxLength: number = MAX_MESSAGE_TEXT_LENGTH
): FormattedMessage {
  const collapsed = msg.text.replace(/\s+/g, ' ').trim();
  return {
    authorName: sanitizeForDelimiters(
      msg.author.fullName || msg.author.userName || msg.author.userId
    ),
    text: sanitizeForDelimiters(truncate(collapsed, maxLength)),
    time: msg.metadata?.dateSent.toISOString() ?? 'unknown',
  };
}

export async function collectMessages(
  iterable: AsyncIterable<Message>,
  limit: number
): Promise<Message[]> {
  const collected: Message[] = [];
  for await (const msg of iterable) {
    if (collected.length >= limit) break;
    collected.push(msg);
  }
  return collected;
}

export function formatUserMessage(msg: FormattedMessage): string {
  const tag = PROMPT_CONTEXT_TAGS.userMessage;
  return `<${tag} author="${msg.authorName}" time="${msg.time}">${msg.text}</${tag}>`;
}
