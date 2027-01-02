import Expo from 'expo-server-sdk';
import type { ExpoPushMessage as ExpoServerPushMessage, ExpoPushReceipt } from 'expo-server-sdk';

export type { ExpoPushReceipt } from 'expo-server-sdk';

/**
 * The Expo push message plus the iOS thread field the Push API accepts.
 *
 * `expo-server-sdk@6.1.0` omits `threadId` from its `ExpoPushMessage` type, but
 * `sendPushNotificationsAsync` posts the message array verbatim
 * (`JSON.stringify(options.body)`), so the documented iOS field reaches Expo
 * without an SDK upgrade. The Expo Push API documents `threadId` as
 * iOS-only: notifications that share it are stacked into one group and none is
 * replaced, and it maps to `aps.thread-id`. Android ignores it.
 */
export type ExpoPushMessage = ExpoServerPushMessage & { threadId?: string };

export type TicketTokenPair = {
  ticketId: string;
  token: string;
  /** The push-token row the send observed; absent on messages queued before versioning. */
  registrationId?: string;
  /** That row's `updated_at` as epoch text, so stale cleanup deletes only this version. */
  registrationUpdatedAt?: string;
};

/** Queue envelope for receipt checks; the single source of truth for producer and consumer. */
export type ReceiptCheckMessage = {
  ticketTokenPairs: TicketTokenPair[];
};

export type PushTicketError = {
  errorCode: string | undefined;
  message: string;
  retryable: boolean;
};

// No provider `message`: Expo's receipt text is not needed and must not reach a log.
export type PushReceiptError = {
  ticketId: string;
  errorCode: string | undefined;
};

export type SendResult = {
  ticketTokenPairs: TicketTokenPair[];
  staleTokens: string[];
  ticketErrors: PushTicketError[];
};

export type ReceiptCheckResult = {
  staleTokens: string[];
  /** The full pairs Expo reported stale, carrying their registration versions. */
  staleRegistrations: TicketTokenPair[];
  receiptErrors: PushReceiptError[];
};

type ExpoClient = InstanceType<typeof Expo>;
type ExpoPushTicket = Awaited<ReturnType<ExpoClient['sendPushNotificationsAsync']>>[number];

const TRANSIENT_SEND_RETRY_DELAYS_MS = [100, 500];
const RETRYABLE_TICKET_ERROR_CODES = new Set(['MessageRateExceeded']);
const TERMINAL_TICKET_ERROR_CODES = new Set([
  'InvalidCredentials',
  'MessageTooBig',
  'MismatchSenderId',
]);

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Narrows a chunk to the messages that may still be sent, right before every submission: each
 * chunk's first one and every retry.
 */
export type ExpoAdmission = (messages: ExpoPushMessage[]) => Promise<ExpoPushMessage[]>;

/** The final per-message result of a submission, opt-in beside the aggregate result. */
export type ExpoMessageOutcome =
  | { status: 'accepted'; ticketId: string }
  | { status: 'stale' }
  | { status: 'rejected'; errorCode: string | undefined; message: string; retryable: boolean }
  | { status: 'failed'; error: unknown };

export type SendPushOptions = {
  /** Reports the final ticket or transport result for each message actually submitted. */
  onMessageOutcome?: (message: ExpoPushMessage, outcome: ExpoMessageOutcome) => void;
  /** Continue independent chunks after one chunk's retries are exhausted. */
  continueOnChunkError?: boolean;
};

/** The tickets of one submission, index-aligned with the exact messages it submitted. */
type Submission = {
  tickets: ExpoPushTicket[];
  submitted: ExpoPushMessage[];
  failure?: { error: unknown };
};

async function sendChunkWithTransientRetry(
  expo: ExpoClient,
  chunk: ExpoPushMessage[],
  isCurrent: (() => Promise<boolean>) | undefined,
  admit: ExpoAdmission | undefined,
  continueOnChunkError: boolean
): Promise<Submission> {
  for (let attempt = 0; ; attempt++) {
    // A newer refresh can supersede this chunk during a retry delay.
    if (isCurrent && !(await isCurrent())) return { tickets: [], submitted: [] };
    const submitted = admit === undefined ? chunk : await admit(chunk);
    if (submitted.length === 0) return { tickets: [], submitted };
    try {
      return {
        tickets: await expo.sendPushNotificationsAsync(submitted),
        submitted,
      };
    } catch (err) {
      const delayMs = TRANSIENT_SEND_RETRY_DELAYS_MS[attempt];
      if (delayMs === undefined) {
        if (continueOnChunkError) return { tickets: [], submitted, failure: { error: err } };
        throw err;
      }
      await sleep(delayMs);
    }
  }
}

function isRetryableTicketError(errorCode: string | undefined): boolean {
  if (errorCode === undefined) return true;
  if (RETRYABLE_TICKET_ERROR_CODES.has(errorCode)) return true;
  if (TERMINAL_TICKET_ERROR_CODES.has(errorCode)) return false;
  return true;
}

export async function sendPushNotifications(
  messages: ExpoPushMessage[],
  accessToken: string,
  isCurrent?: () => Promise<boolean>,
  admit?: ExpoAdmission,
  options: SendPushOptions = {}
): Promise<SendResult> {
  if (messages.length === 0) return { ticketTokenPairs: [], staleTokens: [], ticketErrors: [] };

  const expo = new Expo({ accessToken });
  const chunks = expo.chunkPushNotifications(messages);

  const ticketTokenPairs: TicketTokenPair[] = [];
  const staleTokens: string[] = [];
  const ticketErrors: PushTicketError[] = [];
  const continueOnChunkError = options.continueOnChunkError === true;

  for (const chunk of chunks) {
    let pendingChunk: ExpoPushMessage[] = chunk;

    for (let attempt = 0; ; attempt++) {
      // Tickets are matched to the messages this submission actually sent, which its admission
      // may have narrowed.
      const { tickets, submitted, failure } = await sendChunkWithTransientRetry(
        expo,
        pendingChunk,
        isCurrent,
        admit,
        continueOnChunkError
      );
      if (failure !== undefined) {
        for (const message of submitted) {
          options.onMessageOutcome?.(message, { status: 'failed', error: failure.error });
        }
        break;
      }
      const retryChunk: ExpoPushMessage[] = [];

      for (let i = 0; i < tickets.length; i++) {
        const ticket = tickets[i];
        const message = submitted[i];
        const to = message.to;
        const token = typeof to === 'string' ? to : to[0];
        if (ticket.status === 'ok') {
          ticketTokenPairs.push({ ticketId: ticket.id, token });
          options.onMessageOutcome?.(message, { status: 'accepted', ticketId: ticket.id });
        } else if (ticket.details?.error === 'DeviceNotRegistered') {
          staleTokens.push(token);
          options.onMessageOutcome?.(message, { status: 'stale' });
        } else {
          const errorCode = ticket.details?.error;
          const retryable = isRetryableTicketError(errorCode);
          const retryDelayMs = TRANSIENT_SEND_RETRY_DELAYS_MS[attempt];
          if (retryable && retryDelayMs !== undefined) {
            retryChunk.push(message);
          } else {
            ticketErrors.push({
              errorCode,
              message: ticket.message,
              retryable,
            });
            options.onMessageOutcome?.(message, {
              status: 'rejected',
              errorCode,
              message: ticket.message,
              retryable,
            });
          }
        }
      }

      if (retryChunk.length === 0) {
        break;
      }
      const retryDelayMs = TRANSIENT_SEND_RETRY_DELAYS_MS[attempt];
      if (retryDelayMs === undefined) {
        break;
      }
      await sleep(retryDelayMs);
      pendingChunk = retryChunk;
    }
  }

  return { ticketTokenPairs, staleTokens, ticketErrors };
}

export async function checkPushReceipts(
  ticketTokenPairs: TicketTokenPair[],
  accessToken: string
): Promise<ReceiptCheckResult> {
  if (ticketTokenPairs.length === 0)
    return { staleTokens: [], staleRegistrations: [], receiptErrors: [] };

  const expo = new Expo({ accessToken });
  const ticketIds = ticketTokenPairs.map(p => p.ticketId);
  const chunks = expo.chunkPushNotificationReceiptIds(ticketIds);

  const ticketToPair = new Map(ticketTokenPairs.map(p => [p.ticketId, p]));
  const staleTokens: string[] = [];
  const staleRegistrations: TicketTokenPair[] = [];
  const receiptErrors: PushReceiptError[] = [];

  for (const chunk of chunks) {
    const receipts: { [id: string]: ExpoPushReceipt } =
      await expo.getPushNotificationReceiptsAsync(chunk);

    for (const [ticketId, receipt] of Object.entries(receipts)) {
      if (receipt.status === 'error' && receipt.details?.error === 'DeviceNotRegistered') {
        const pair = ticketToPair.get(ticketId);
        if (pair) {
          staleTokens.push(pair.token);
          staleRegistrations.push(pair);
        }
      } else if (receipt.status === 'error') {
        receiptErrors.push({ ticketId, errorCode: receipt.details?.error });
      }
    }
  }

  return { staleTokens, staleRegistrations, receiptErrors };
}
