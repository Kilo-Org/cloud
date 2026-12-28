import {
  classifierPromptPrefix,
  SYSTEM_PROMPT_PREFIX_MAX_LENGTH,
  USER_PROMPT_PREFIX_MAX_LENGTH,
  type NormalizedClassifierInput,
} from '@kilocode/auto-routing-contracts';

// Identity scheme for the decision cache: which conversation a mirrored
// request belongs to, and which exact classifier input it carries. Owning
// both here keeps the cache-key contract in one module.

const textEncoder = new TextEncoder();

export type ContentHashes = {
  // Includes the bucketed message count, so it only matches requests at a
  // similar conversation depth.
  exact: string;
  // Ignores message count and the latest-turn prompt; matches any request
  // sharing the same stable conversation prefix.
  loose: string;
};

export type ConversationIdentity = {
  userId: string;
  sessionId: string | null;
  machineId: string | null;
};

// Conversation identity, always scoped by the authenticated user so
// distinct callers never share a cache object even when they send equal
// session ids or prompts. Within a user, the session id wins; without one
// the machine id gives a stable per-device identity, and as a last resort
// the prompt-prefix fingerprint groups requests of the same conversation.
export function deriveConversationKey(
  identity: ConversationIdentity,
  hashes: ContentHashes
): string {
  const conversationScope = identity.sessionId
    ? `task:${identity.sessionId}`
    : identity.machineId
      ? `machine:${identity.machineId}`
      : `content:${hashes.loose}`;
  return `user:${identity.userId}:${conversationScope}`;
}

// One-way hash for identifiers that appear in telemetry (logs, analytics):
// preserves correlation across events without persisting the raw id, which
// for anonymous users embeds the client IP. Raw identity stays confined to
// cache scoping.
export function hashIdentifierForTelemetry(value: string): Promise<string> {
  return sha256Hex16(value);
}

export async function computeContentHashes(
  input: NormalizedClassifierInput
): Promise<ContentHashes> {
  // Canonical JSON encoding rather than a delimiter join: prompt fields can
  // contain any character (including a delimiter), so joining on one would
  // let distinct inputs collide onto the same hash.
  const stableFields = [
    input.apiKind,
    input.hasTools,
    classifierPromptPrefix(input.systemPromptPrefix, SYSTEM_PROMPT_PREFIX_MAX_LENGTH) ?? '',
    classifierPromptPrefix(input.userPromptPrefix, USER_PROMPT_PREFIX_MAX_LENGTH) ?? '',
  ];
  const exactFields = [
    ...stableFields,
    classifierPromptPrefix(input.latestUserPromptPrefix, USER_PROMPT_PREFIX_MAX_LENGTH) ?? '',
  ];
  const [loose, exact] = await Promise.all([
    sha256Hex16(JSON.stringify(stableFields)),
    sha256Hex16(JSON.stringify([...exactFields, messageCountBucket(input.messageCount)])),
  ]);
  return { exact, loose };
}

function messageCountBucket(messageCount: number | null): number {
  if (messageCount === null || messageCount < 1) return -1;
  return Math.floor(Math.log2(messageCount));
}

async function sha256Hex16(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', textEncoder.encode(value));
  return [...new Uint8Array(digest).slice(0, 8)]
    .map(byte => byte.toString(16).padStart(2, '0'))
    .join('');
}
