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

const TRUSTED_TRIGGER_CONTEXT_TAGS = new Set<string>([PROMPT_CONTEXT_TAGS.githubDescription]);

function hasConversationContextTag(text: string, tagsPattern: string): boolean {
  return new RegExp(`</?(?:${tagsPattern})(?=[\\s>/])`, 'i').test(text);
}

/**
 * Whether a platform conversation context contains third-party or
 * provider-authored content that must not be treated as user instructions.
 * Blocks authored by the triggering participant (including the triggering
 * message itself) are part of the user's own request and do not block tools.
 */
export function hasUntrustedConversationContext(
  conversationContext: string,
  triggerAuthors: readonly string[] = [],
  triggerText = ''
): boolean {
  if (!conversationContext) return false;
  const tags = UNTRUSTED_CONVERSATION_CONTEXT_TAGS.join('|');
  const trustedAuthors = new Set(
    triggerAuthors.map(normalizeAuthor).filter((author): author is string => author.length > 0)
  );
  const triggerBody = normalizeText(triggerText);
  let remaining = conversationContext;
  if (trustedAuthors.size > 0) {
    const blockPattern = new RegExp(`<((?:${tags}))(?=[\\s>/])([^>]*)>([\\s\\S]*?)</\\1>`, 'gi');
    remaining = remaining.replace(
      blockPattern,
      (block, tag: string, attributes: string, body: string) => {
        const normalizedTag = tag.toLowerCase();
        const isTriggerMessage = normalizedTag === PROMPT_CONTEXT_TAGS.userMessage;
        if (!isTriggerMessage && !TRUSTED_TRIGGER_CONTEXT_TAGS.has(normalizedTag)) return block;
        const author = /(?:^|\s)author="([^"]*)"/i.exec(attributes)?.[1];
        if (author === undefined || !trustedAuthors.has(normalizeAuthor(author))) return block;
        if (hasConversationContextTag(body, tags)) return block;
        if (isTriggerMessage && !matchesTriggerBody(body, triggerBody)) return block;
        return '';
      }
    );
  }
  if (hasConversationContextTag(remaining, tags)) return true;
  return /^- Channel (?:topic|purpose):/im.test(remaining);
}

function normalizeAuthor(author: string): string {
  return author.replace(/[<>"]/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
}

function normalizeText(text: string): string {
  return text.replace(/[<>"]/g, '').replace(/\s+/g, ' ').trim();
}

function matchesTriggerBody(body: string, triggerBody: string): boolean {
  if (!triggerBody) return false;
  const normalizedBody = normalizeText(body);
  if (!normalizedBody) return false;
  if (normalizedBody === triggerBody) return true;
  if (!normalizedBody.endsWith('…')) return false;
  const prefix = normalizedBody.slice(0, -1);
  return prefix.length > 0 && triggerBody.length > prefix.length && triggerBody.startsWith(prefix);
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

export function formatPromptContextComment(params: {
  tag: string;
  id: string | number;
  author: string;
  time: string;
  body?: string | null;
  maxBodyLength: number;
}): string {
  const author = sanitizeForDelimiters(params.author);
  const body = sanitizeForDelimiters(
    truncate(params.body?.trim() || '(empty comment)', params.maxBodyLength)
  );
  return `<${params.tag} id="${params.id}" author="${author}" time="${params.time}">${body}</${params.tag}>`;
}

export function formatUserMessage(msg: FormattedMessage): string {
  const tag = PROMPT_CONTEXT_TAGS.userMessage;
  return `<${tag} author="${msg.authorName}" time="${msg.time}">${msg.text}</${tag}>`;
}
