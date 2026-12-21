import { getWorkerDb } from '@kilocode/db/client';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';

import {
  expoReceiptErrorLabel,
  toDiagnosticError,
  withDiagnosticStage,
} from './lib/diagnostic-error';
import type { ReceiptCheckResult, TicketTokenPair } from './lib/expo-push';
import { checkPushReceipts } from './lib/expo-push';
import { deleteStalePushRegistrations } from './lib/stale-push-tokens';
import { readNotificationsSecret } from './secrets';

type ReceiptCheckMessage = {
  ticketTokenPairs: TicketTokenPair[];
};

export async function queue(
  batch: MessageBatch<ReceiptCheckMessage>,
  env: Env,
  ctx: SecretsExecutionContext
): Promise<void> {
  const nonEmptyMessages: Message<ReceiptCheckMessage>[] = [];
  for (const msg of batch.messages) {
    if (msg.body.ticketTokenPairs.length === 0) {
      msg.ack();
    } else {
      nonEmptyMessages.push(msg);
    }
  }
  if (nonEmptyMessages.length === 0) return;

  const combinedPairs = nonEmptyMessages.flatMap(msg => msg.body.ticketTokenPairs);
  const messageIndexByTicketId = new Map<string, number>();
  nonEmptyMessages.forEach((msg, index) => {
    for (const pair of msg.body.ticketTokenPairs) {
      messageIndexByTicketId.set(pair.ticketId, index);
    }
  });

  let receiptCheck: ReceiptCheckResult;
  try {
    const accessToken = await readNotificationsSecret(env, 'NOTIFICATIONS_EXPO_ACCESS_TOKEN', ctx);
    receiptCheck = await checkPushReceipts(combinedPairs, accessToken);
  } catch (err) {
    console.error('Receipt check failed, will retry', {
      ticketCount: combinedPairs.length,
      error: toDiagnosticError('receipt_check', err).message,
    });
    for (const msg of nonEmptyMessages) {
      msg.retry();
    }
    return;
  }

  const { staleRegistrations = [], receiptErrors } = receiptCheck;
  let staleCleanupFailure: Set<number> | 'all' | undefined;

  if (staleRegistrations.length > 0) {
    try {
      const db = getWorkerDb(env.HYPERDRIVE.connectionString);
      const cleanup = await withDiagnosticStage('stale_push_token_cleanup', () =>
        deleteStalePushRegistrations(db, staleRegistrations)
      );
      console.log(
        `Receipt check: cleaned up ${cleanup.deleted} stale push token(s), skipped ${cleanup.skippedUnversioned} unversioned`
      );
    } catch (err) {
      const affected = new Set<number>();
      let unattributed = false;
      for (const registration of staleRegistrations) {
        const index = messageIndexByTicketId.get(registration.ticketId);
        if (index === undefined) {
          unattributed = true;
          break;
        }
        affected.add(index);
      }
      staleCleanupFailure = unattributed ? 'all' : affected;
      const retryTicketCount =
        staleCleanupFailure === 'all'
          ? combinedPairs.length
          : [...staleCleanupFailure].reduce(
              (count, index) => count + nonEmptyMessages[index].body.ticketTokenPairs.length,
              0
            );
      console.error('Receipt check failed, will retry', {
        ticketCount: retryTicketCount,
        error: toDiagnosticError('receipt_check', err).message,
      });
    }
  }

  if (receiptErrors.length > 0) {
    // The documented Expo code only: the receipt's provider text is never logged.
    console.warn('Receipt check returned non-stale Expo receipt error(s)', {
      errorCount: receiptErrors.length,
      errors: receiptErrors.map(error => ({
        ticketId: error.ticketId,
        errorCode: expoReceiptErrorLabel(error.errorCode),
      })),
    });
  }

  for (let index = 0; index < nonEmptyMessages.length; index++) {
    const msg = nonEmptyMessages[index];
    if (staleCleanupFailure === 'all' || staleCleanupFailure?.has(index)) {
      msg.retry();
    } else {
      msg.ack();
    }
  }
}
