/* eslint-disable max-lines -- Memory schema, search token cache, and formatting share one module. */
import { z } from 'zod';
import { accountScopeGeneration } from './account-scope';
import { sanitizeTabContextText, sanitizeTabContextUrl } from './tab-context-sanitize';

export const MAX_MEMORY_TEXT_LENGTH = 8000;
export const MAX_MEMORY_NOTE_LENGTH = 200;
export const MAX_MEMORY_PAGE_TITLE_LENGTH = 200;
export const MAX_MEMORY_COUNT = 200;
export const MEMORY_INDEX_ENTRY_COUNT = 20;
export const MEMORY_SEARCH_RESULT_COUNT = 10;

const MEMORY_INDEX_PREVIEW_LENGTH = 80;
const MEMORY_SNIPPET_LENGTH = 200;

const collapseWhitespace = (value: string): string => value.trim().replaceAll(/\s+/g, ' ');

const URL_PREFIX_PATTERN = /^[a-z][a-z\d+.-]*:\/\//i;

const stripUrlDetailsFromTitle = (value: string): string => {
  if (!URL_PREFIX_PATTERN.test(value)) {
    return value;
  }

  try {
    const parsedUrl = new URL(value);
    parsedUrl.username = '';
    parsedUrl.password = '';
    parsedUrl.search = '';
    parsedUrl.hash = '';
    return parsedUrl.toString();
  } catch {
    return '';
  }
};

/**
 * Strips control/format characters, collapses whitespace, strips URL details from
 * URL-valued titles, and caps untrusted tab titles.
 */
export const sanitizeMemoryPageTitle = (value: string): string => {
  const collapsed = collapseWhitespace(value.replaceAll(/[\p{Cc}\p{Cf}]/gu, ' '));
  const normalized = stripUrlDetailsFromTitle(collapsed);
  if (normalized.length <= MAX_MEMORY_PAGE_TITLE_LENGTH) {
    return normalized;
  }

  return collapseWhitespace(normalized.slice(0, MAX_MEMORY_PAGE_TITLE_LENGTH));
};

export interface AgentMemory {
  id: string;
  text: string;
  note?: string | undefined;
  pageTitle: string;
  pageUrl: string;
  createdAt: number;
  truncated?: boolean | undefined;
}

export type AgentMemoryInput = Omit<AgentMemory, 'id'>;

export interface PendingAgentMemoryDraft {
  text: string;
  note?: string | undefined;
  pageTitle: string;
  pageUrl: string;
  createdAt: number;
  truncated?: boolean | undefined;
}

export const agentMemorySchema = z
  .object({
    createdAt: z.number(),
    id: z.string().min(1),
    note: z.string().max(MAX_MEMORY_NOTE_LENGTH).optional(),
    pageTitle: z.string().transform(sanitizeMemoryPageTitle),
    pageUrl: z.string(),
    text: z.string(),
    truncated: z.boolean().optional(),
  })
  .strip();

export const agentMemoryInputSchema = z
  .object({
    createdAt: z.number(),
    note: z.string().max(MAX_MEMORY_NOTE_LENGTH).optional(),
    pageTitle: z.string().transform(sanitizeMemoryPageTitle),
    pageUrl: z.string(),
    text: z.string(),
    truncated: z.boolean().optional(),
  })
  .strip();

export const storedAgentMemoriesSchema = z.array(z.unknown());

export const pendingAgentMemoryDraftSchema = z
  .object({
    createdAt: z.number(),
    note: z.string().max(MAX_MEMORY_NOTE_LENGTH).optional(),
    pageTitle: z.string().transform(sanitizeMemoryPageTitle),
    pageUrl: z.string(),
    text: z.string(),
    truncated: z.boolean().optional(),
  })
  .strip();

const singleLinePreview = (value: string, maxLength: number): string => {
  const collapsed = collapseWhitespace(value);
  if (collapsed.length <= maxLength) {
    return collapsed;
  }

  return collapsed.slice(0, maxLength);
};

const MEMORY_TOKEN_PATTERN = /[\p{L}\p{N}]+/gu;
const MIN_SHARED_PREFIX_LENGTH = 4;

const tokenizeMemoryText = (value: string): string[] =>
  value.toLowerCase().match(MEMORY_TOKEN_PATTERN) ?? [];

export const MEMORY_SEARCH_TOKENS_CACHE_TTL_MS = 30_000;
export const MEMORY_SEARCH_TOKENS_CACHE_MAX_SIZE = MAX_MEMORY_COUNT;

interface MemorySearchTokensCacheEntry {
  createdAt: number;
  expiresAt: number;
  note: string | undefined;
  pageUrl: string;
  text: string;
  tokens: string[];
}

const searchTokensCache = new Map<string, MemorySearchTokensCacheEntry>();
let searchTokensPrefixIndexes = new WeakMap<readonly string[], ReadonlySet<string>>();
let searchTokensCacheAccountGeneration = accountScopeGeneration();

const clearSearchTokensCache = (): void => {
  searchTokensCache.clear();
  searchTokensPrefixIndexes = new WeakMap<readonly string[], ReadonlySet<string>>();
};

const syncSearchTokensCacheAccountScope = (): void => {
  const current = accountScopeGeneration();
  if (current !== searchTokensCacheAccountGeneration) {
    searchTokensCacheAccountGeneration = current;
    clearSearchTokensCache();
  }
};

export const invalidateMemorySearchTokenCache = (memoryId?: string): void => {
  if (memoryId !== undefined) {
    const entry = searchTokensCache.get(memoryId);
    if (entry !== undefined) {
      searchTokensPrefixIndexes.delete(entry.tokens);
    }
    searchTokensCache.delete(memoryId);
    return;
  }
  clearSearchTokensCache();
};

const sharedPrefixLength = (left: string, right: string): number => {
  const limit = Math.min(left.length, right.length);
  let index = 0;

  while (index < limit && left[index] === right[index]) {
    index += 1;
  }

  return index;
};

const memoryTokenMatches = (queryToken: string, storedToken: string): boolean =>
  storedToken.startsWith(queryToken) ||
  (queryToken.length >= MIN_SHARED_PREFIX_LENGTH &&
    sharedPrefixLength(queryToken, storedToken) >= MIN_SHARED_PREFIX_LENGTH);

const buildSearchTokenPrefixIndex = (tokens: readonly string[]): ReadonlySet<string> => {
  const prefixes = new Set<string>();
  for (const token of tokens) {
    const limit = Math.min(token.length, MIN_SHARED_PREFIX_LENGTH);
    for (let length = 1; length <= limit; length += 1) {
      prefixes.add(token.slice(0, length));
    }
  }
  return prefixes;
};

const searchTokenLookupKey = (queryToken: string): string =>
  queryToken.length >= MIN_SHARED_PREFIX_LENGTH
    ? queryToken.slice(0, MIN_SHARED_PREFIX_LENGTH)
    : queryToken;

export const parseMemorySearchTokens = (query: string): string[] => tokenizeMemoryText(query);

export const extractMemorySearchTokens = (memory: AgentMemory): string[] => {
  syncSearchTokensCacheAccountScope();
  const now = Date.now();
  const cached = searchTokensCache.get(memory.id);
  if (
    cached !== undefined &&
    cached.expiresAt > now &&
    cached.text === memory.text &&
    cached.note === memory.note &&
    cached.pageUrl === memory.pageUrl &&
    cached.createdAt === memory.createdAt
  ) {
    // Refresh LRU ordering on cache hit.
    searchTokensCache.delete(memory.id);
    searchTokensCache.set(memory.id, cached);
    return cached.tokens;
  }

  const tokens = tokenizeMemoryText(`${memory.text} ${memory.note ?? ''} ${memory.pageUrl}`);
  if (cached !== undefined) {
    searchTokensPrefixIndexes.delete(cached.tokens);
  }
  searchTokensPrefixIndexes.set(tokens, buildSearchTokenPrefixIndex(tokens));
  searchTokensCache.delete(memory.id);
  searchTokensCache.set(memory.id, {
    createdAt: memory.createdAt,
    expiresAt: now + MEMORY_SEARCH_TOKENS_CACHE_TTL_MS,
    note: memory.note,
    pageUrl: memory.pageUrl,
    text: memory.text,
    tokens,
  });

  while (searchTokensCache.size > MEMORY_SEARCH_TOKENS_CACHE_MAX_SIZE) {
    const oldest = searchTokensCache.keys().next();
    if (oldest.done === true) {
      break;
    }
    const oldestEntry = searchTokensCache.get(oldest.value);
    if (oldestEntry !== undefined) {
      searchTokensPrefixIndexes.delete(oldestEntry.tokens);
    }
    searchTokensCache.delete(oldest.value);
  }

  return tokens;
};

export const memoryTokensMatchSearchTokens = (
  tokens: readonly string[],
  storedTokens: readonly string[]
): boolean => {
  if (tokens.length === 0) {
    return false;
  }

  const prefixIndex = searchTokensPrefixIndexes.get(storedTokens);
  if (prefixIndex !== undefined) {
    return tokens.every(token => prefixIndex.has(searchTokenLookupKey(token)));
  }

  return tokens.every(token =>
    storedTokens.some(storedToken => memoryTokenMatches(token, storedToken))
  );
};

/** Token matches, so "reply preferences" finds "replies" and "prefers". */
export const memoryMatchesSearchTokens = (
  tokens: readonly string[],
  memory: AgentMemory
): boolean => memoryTokensMatchSearchTokens(tokens, extractMemorySearchTokens(memory));

const sortByCreatedAtDesc = <TItem extends { createdAt: number }>(
  items: readonly TItem[]
): TItem[] => [...items].toSorted((left, right) => right.createdAt - left.createdAt);

const formatMemoryDomain = (pageUrl: string): string | undefined => {
  if (pageUrl === '') {
    return undefined;
  }

  try {
    const parsed = new URL(pageUrl);
    if (parsed.protocol === 'file:') {
      return undefined;
    }

    return parsed.hostname;
  } catch {
    return undefined;
  }
};

const formatUtcDate = (createdAt: number): string => new Date(createdAt).toISOString().slice(0, 10);

export const buildPendingMemoryDraft = ({
  selectionText,
  pageTitle,
  pageUrl,
  now,
}: {
  selectionText: string | undefined;
  pageTitle: string;
  pageUrl: string;
  now: number;
}): PendingAgentMemoryDraft | undefined => {
  const trimmed = (selectionText ?? '').trim();
  if (trimmed.length === 0) {
    return undefined;
  }

  const truncated = trimmed.length > MAX_MEMORY_TEXT_LENGTH;
  const text = truncated ? trimmed.slice(0, MAX_MEMORY_TEXT_LENGTH) : trimmed;

  return {
    createdAt: now,
    pageTitle: sanitizeMemoryPageTitle(pageTitle),
    pageUrl: pageUrl === '' ? '' : sanitizeTabContextUrl(pageUrl),
    text,
    ...(truncated ? { truncated: true } : {}),
  };
};

/**
 * Empty/whitespace queries produce no tokens and therefore no matches.
 * Callers that need "show all" must not call this with an empty query.
 */
export const searchAgentMemories = (
  memories: readonly AgentMemory[],
  query: string
): AgentMemory[] => {
  const tokens = parseMemorySearchTokens(query);

  if (tokens.length === 0) {
    return [];
  }

  const matches = memories.filter(memory => memoryMatchesSearchTokens(tokens, memory));

  return sortByCreatedAtDesc(matches).slice(0, MEMORY_SEARCH_RESULT_COUNT);
};

export const formatAgentMemoryIndex = (memories: readonly AgentMemory[]): string | undefined => {
  if (memories.length === 0) {
    return undefined;
  }

  const newest = sortByCreatedAtDesc(memories).slice(0, MEMORY_INDEX_ENTRY_COUNT);
  const lines = newest.map(memory => {
    const previewSource =
      memory.note !== undefined && memory.note.length > 0 ? memory.note : memory.text;
    const preview = sanitizeTabContextText(
      singleLinePreview(previewSource, MEMORY_INDEX_PREVIEW_LENGTH)
    );
    const domain = formatMemoryDomain(memory.pageUrl);
    const date = formatUtcDate(memory.createdAt);
    const suffix = domain === undefined ? `(${date})` : `(${domain}, ${date})`;

    return `- [${memory.id}] ${preview} ${suffix}`;
  });

  const remaining = memories.length - MEMORY_INDEX_ENTRY_COUNT;
  if (remaining > 0) {
    lines.push(`(${remaining} more memories — use search_memories to find them.)`);
  }

  return `<memories count="${memories.length}">\n${lines.join('\n')}\n</memories>`;
};

export const toAgentMemorySnippet = (memory: AgentMemory): string =>
  singleLinePreview(memory.text, MEMORY_SNIPPET_LENGTH);
