import { z } from 'zod';

export type AttentionSignalKind = 'completed' | 'needs_input' | 'agent_notification';

export type AttentionSignal =
  | {
      signalId: string;
      kind: 'completed' | 'needs_input';
      /** Push-ready excerpt: whitespace-collapsed and capped to fit a notification body. */
      messageExcerpt: string;
      /**
       * Which answer the waiting agent wants — `question` for free text, `permission` for an
       * approval. Drives the notification's action buttons. Absent on `completed` signals and
       * on `needs_input` signals whose status did not name the kind; the app then falls back to
       * its `unknown` action set.
       */
      attentionKind?: 'question' | 'permission';
    }
  | {
      kind: 'agent_notification';
      /** Stable id from the ingested `agent_notification` item's `data.id`. */
      notificationId: string;
      /** Full message body (1–500 chars) — not the 100-char `messageExcerpt` cap. */
      message: string;
    };

/** Statuses that mean the session is waiting for the user to answer a question or approve a permission. */
export const NEEDS_INPUT_STATUSES = ['question', 'permission'] as const;

const NEEDS_INPUT_STATUS_SET = new Set<string>(NEEDS_INPUT_STATUSES);

/** True when the status means the session is waiting for the user to answer a question or approve a permission. */
export function isNeedsInputStatus(status: string | null | undefined): boolean {
  return status !== null && status !== undefined && NEEDS_INPUT_STATUS_SET.has(status);
}

/**
 * The raise kind a needs-input status carries to the push: a `question` status asks for a typed
 * answer, a `permission` status asks for an approval. Any other status falls back to
 * `permission` so the push still validates against the kind enum.
 */
export function attentionKindForNeedsInputStatus(
  status: string | null | undefined
): 'question' | 'permission' {
  return status === 'question' ? 'question' : 'permission';
}

/**
 * The root session went idle — the assistant finished its turn and is awaiting the next user message.
 * Child-session statuses never reach this point: the kilo global feed drops any event whose
 * `sessionID` is not the root session's, so only root idle transitions are ingested.
 */
export function isCompletedStatus(status: string | null | undefined): boolean {
  return status === 'idle';
}

const CompletedAssistantMessageSchema = z.object({
  id: z.string().min(1),
  role: z.literal('assistant'),
  time: z.object({ completed: z.number() }),
});

/**
 * Returns the message id when a message item's stored `item_data` JSON is a completed assistant
 * message (role `assistant` with `time.completed`). Used to pair an idle transition with the
 * assistant turn that just finished, so the `completed` signal can carry that turn's excerpt.
 */
export function completedAssistantMessageIdFromItemData(itemDataJson: string): string | undefined {
  try {
    const parsed = CompletedAssistantMessageSchema.safeParse(JSON.parse(itemDataJson));
    return parsed.success ? parsed.data.id : undefined;
  } catch {
    return undefined;
  }
}

const TextPartSchema = z.object({ type: z.literal('text'), text: z.string() });

/** Extracts the text of a `part` item's stored `item_data` JSON, or undefined if it isn't a text part. */
export function extractTextFromPartItemData(itemDataJson: string): string | undefined {
  try {
    const parsed = TextPartSchema.safeParse(JSON.parse(itemDataJson));
    return parsed.success ? parsed.data.text : undefined;
  } catch {
    return undefined;
  }
}

// Expo/APNs reject oversized push payloads outright, so the excerpt must stay far below
// that limit. Matches the snippet length cloud-agent-next uses for the same notification.
const EXCERPT_MAX_LENGTH = 100;
const ELLIPSIS = '...';

function collapseExcerptText(text: string): string {
  return text.trim().replace(/\s+/g, ' ');
}

function truncateExcerpt(text: string): string {
  const singleLine = collapseExcerptText(text);
  if (singleLine.length <= EXCERPT_MAX_LENGTH) return singleLine;
  return singleLine.slice(0, EXCERPT_MAX_LENGTH - ELLIPSIS.length) + ELLIPSIS;
}

/**
 * True once `text` already runs past the excerpt length. The excerpt is the collapsed text, or its
 * first EXCERPT_MAX_LENGTH characters plus an ellipsis once it is longer, so from this point on
 * later text cannot change it and a reader can stop collecting parts.
 */
export function assistantExcerptIsComplete(text: string): boolean {
  return collapseExcerptText(text).length > EXCERPT_MAX_LENGTH;
}

/** Joins text pieces (already in emission order) into a single push-ready excerpt. */
export function buildAssistantExcerpt(texts: Iterable<string>): string {
  return truncateExcerpt(Array.from(texts).join(''));
}
