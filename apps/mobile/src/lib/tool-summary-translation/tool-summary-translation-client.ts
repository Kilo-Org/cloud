import { z } from 'zod';

import { FEATURE_HEADER, type FeatureValue } from '@kilocode/app-shared/platforms';
import { isSupportedLanguage, LANGUAGE_ENDONYMS } from '@/i18n/languages';
import { readStoredValue } from '@/lib/auth/secure-store-value';
import { gatewayAccessToken, gatewayOrigin } from '@/lib/auth/uts-api';
import { organizationIdFromStoredSelection } from '@/lib/organization-selection-value';
import { ORGANIZATION_STORAGE_KEY } from '@/lib/storage-keys';

/**
 * The single Kilo gateway entry point for tool-summary translation, one request
 * per batch of summaries. Loaded only through the runtime's dynamic import, so
 * this module may carry the native and config imports the pure runtime must
 * avoid. Every failure resolves to one null per text: the caller keeps the
 * original summary rather than surfacing an error.
 *
 * The organization scope is read through the shared SecureStore helper, not a
 * direct `expo-secure-store` import: expo-secure-store exists on both iOS and
 * Android, so one entry point covers both platforms and there is no
 * per-platform storage branch to maintain.
 */

export const TOOL_SUMMARY_TRANSLATION_TIMEOUT_MS = 15_000;

/** Upper bound for the batch-scaled abort timeout. */
const MAX_BATCH_TIMEOUT_MS = 60_000;

/** Each extra text adds this much to the batch's abort deadline. */
const PER_TEXT_TIMEOUT_MS = 2000;

/** Longest single summary text accepted at the gateway boundary. */
export const TOOL_SUMMARY_TRANSLATION_MAX_TEXT_LENGTH = 500;
/** Total source characters one request may carry. */
const MAX_BATCH_CHARS = 4000;
/** Most distinct texts one request may carry. */
const MAX_BATCH_TEXTS = 20;
/** Longest single translated entry accepted from the model. */
export const TOOL_SUMMARY_TRANSLATION_MAX_TRANSLATION_LENGTH = 2000;
/** Bounds for the completion budget sent with each request. */
const MIN_MAX_TOKENS = 128;
const MAX_MAX_TOKENS = 8192;
/** Headroom per entry for JSON quoting, delimiters and translation expansion. */
const PER_TEXT_MAX_TOKENS = 32;
/** Output tokens budgeted per source character, above one token per character. */
const MAX_TOKENS_PER_SOURCE_CHAR = 2;

const GATEWAY_CHAT_COMPLETIONS_PATH = '/api/v1/chat/completions';
const FEATURE_VALUE: FeatureValue = 'tool-summary-translation';

/** Wire contract for the chat-completions response. Untrusted upstream at the entry boundary. */
const TranslationResponseSchema = z.object({
  choices: z.array(z.object({ message: z.object({ content: z.string() }) })),
});

/** The model's reply: a JSON array with one entry per text, in order. */
const TranslationArraySchema = z.array(z.unknown());

/** One entry of the reply: only a string is a translation. */
const TranslationEntrySchema = z.string();

/**
 * The authority a batch was queued under. The runtime captures it when it takes
 * a batch: `signal` aborts when the opt-in, the model or the authenticated
 * account changes, and `isCurrent` re-checks the same three. The request is
 * only sent while both still hold, so a batch is authenticated as, and
 * attributed to, the account that queued it.
 */
export type ToolSummaryTranslationScope = {
  /** Aborted when the batch's opt-in, model or account stops being current. */
  signal: AbortSignal;
  /** Re-checks the captured account epoch, generation and opt-in. */
  isCurrent: () => boolean;
};

export type RequestToolSummaryTranslationsInput = {
  texts: readonly string[];
  targetLanguage: string;
  model: string;
  /** The dispatch fence of the batch that carries these texts. */
  scope: ToolSummaryTranslationScope;
};

/** Wire headers for the translation request; the organization header is scoped. */
type TranslationRequestHeaders = {
  Authorization: string;
  'Content-Type': string;
  [FEATURE_HEADER]: string;
  'X-KiloCode-OrganizationId'?: string;
};

/** The fallback for an unusable batch: one null per text. */
function nullResults(count: number): null[] {
  return Array.from({ length: count }, () => null);
}

/** Strips one optional ```` ```json ```` fence around the model's JSON array. */
function stripCodeFence(content: string): string {
  const trimmed = content.trim();
  const match = /^```[a-zA-Z]*[ \t]*\r?\n?([\s\S]*?)\r?\n?```$/.exec(trimmed);
  return match?.[1] === undefined ? trimmed : match[1].trim();
}

/**
 * The model's content as one translation per text. Anything that is not a JSON
 * array of the same length is unusable, and a non-string or empty entry yields
 * null at that position only, so one bad entry never discards the batch.
 */
function parseTranslations(content: string, count: number): (string | null)[] {
  let raw: unknown = undefined;
  try {
    // The reply is untrusted: a parse failure is one null per text.
    raw = JSON.parse(stripCodeFence(content));
  } catch {
    return nullResults(count);
  }
  const parsed = TranslationArraySchema.safeParse(raw);
  if (!parsed.success || parsed.data.length !== count) {
    return nullResults(count);
  }
  return parsed.data.map(value => {
    const entry = TranslationEntrySchema.safeParse(value);
    if (!entry.success) {
      return null;
    }
    const translated = entry.data.trim();
    return translated === '' || translated.length > TOOL_SUMMARY_TRANSLATION_MAX_TRANSLATION_LENGTH
      ? null
      : translated;
  });
}

/**
 * Translate a batch of tool summaries through the Kilo gateway with ONE
 * request. Returns one entry per text in the same order — the trimmed
 * translation, or null at a position whose entry was unusable. Every whole-batch
 * failure (no token, non-2xx, malformed body, timeout/abort, throw) returns one
 * null per text, and so does a batch whose account or configuration stopped
 * being current before the send: it is fenced, never sent under new credentials.
 */
export async function requestToolSummaryTranslations({
  texts,
  targetLanguage,
  model,
  scope,
}: RequestToolSummaryTranslationsInput): Promise<(string | null)[]> {
  if (texts.length === 0) {
    return [];
  }
  // Fail closed on an oversized text or batch: never build a massive prompt
  // or read credentials for a request the runtime should have rejected.
  let totalChars = 0;
  for (const text of texts) {
    if (text.length > TOOL_SUMMARY_TRANSLATION_MAX_TEXT_LENGTH) {
      return nullResults(texts.length);
    }
    totalChars += text.length;
  }
  if (texts.length > MAX_BATCH_TEXTS || totalChars > MAX_BATCH_CHARS) {
    return nullResults(texts.length);
  }
  // The batch is already fenced: no credential read, nothing sent.
  if (!scope.isCurrent()) {
    return nullResults(texts.length);
  }
  const token = await gatewayAccessToken().catch(() => null);
  if (token === null) {
    return nullResults(texts.length);
  }
  // The organization scope the translation is attributed to; null is personal.
  const organizationId = organizationIdFromStoredSelection(
    await readStoredValue(ORGANIZATION_STORAGE_KEY)
  );
  // Both reads await a secure store, long enough for a sign-out, a profile
  // switch or an opt-out to land. The fence was captured when the batch was
  // taken, so a moved epoch or generation means the token and the organization
  // that were just read describe a different account than the one that queued
  // these texts. The runtime's fence re-reads its abort signal too. Nothing
  // awaits between this check and the send.
  if (!scope.isCurrent()) {
    return nullResults(texts.length);
  }

  const headers: TranslationRequestHeaders = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
    [FEATURE_HEADER]: FEATURE_VALUE,
  };
  if (organizationId !== null) {
    headers['X-KiloCode-OrganizationId'] = organizationId;
  }

  const targetName = isSupportedLanguage(targetLanguage)
    ? LANGUAGE_ENDONYMS[targetLanguage]
    : targetLanguage;
  const prompt = `Translate each string of the user's JSON array into ${targetName}. The array holds ${texts.length} strings; return a JSON array of the same length and order, each string translated. Keep file paths, commands, code, and identifiers unchanged. Return only the JSON array, with no prose and no code fences.`;

  const controller = new AbortController();
  // A reset that aborts the batch aborts its request too: a batch the account
  // changed under must not finish under the new account.
  const abortRequest = (): void => {
    controller.abort();
  };
  scope.signal.addEventListener('abort', abortRequest, { once: true });
  const timeoutMs = Math.min(
    TOOL_SUMMARY_TRANSLATION_TIMEOUT_MS + PER_TEXT_TIMEOUT_MS * (texts.length - 1),
    MAX_BATCH_TIMEOUT_MS
  );
  const timeoutId = setTimeout(() => {
    controller.abort();
  }, timeoutMs);
  const maxTokens = Math.min(
    MAX_MAX_TOKENS,
    Math.max(
      MIN_MAX_TOKENS,
      Math.ceil(totalChars * MAX_TOKENS_PER_SOURCE_CHAR) + texts.length * PER_TEXT_MAX_TOKENS
    )
  );

  try {
    const response = await fetch(`${gatewayOrigin()}${GATEWAY_CHAT_COMPLETIONS_PATH}`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model,
        stream: false,
        max_tokens: maxTokens,
        messages: [
          { role: 'system', content: prompt },
          { role: 'user', content: JSON.stringify(texts) },
        ],
      }),
      signal: controller.signal,
    });
    if (!response.ok) {
      return nullResults(texts.length);
    }
    const parsed = TranslationResponseSchema.safeParse(await response.json());
    if (!parsed.success) {
      return nullResults(texts.length);
    }
    const choice = parsed.data.choices[0];
    if (choice === undefined) {
      return nullResults(texts.length);
    }
    return parseTranslations(choice.message.content, texts.length);
  } catch {
    return nullResults(texts.length);
  } finally {
    scope.signal.removeEventListener('abort', abortRequest);
    clearTimeout(timeoutId);
  }
}
