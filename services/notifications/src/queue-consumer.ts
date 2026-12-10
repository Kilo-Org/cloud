import { getWorkerDb } from '@kilocode/db/client';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';

import {
  expoReceiptErrorLabel,
  toDiagnosticError,
  withDiagnosticStage,
} from './lib/diagnostic-error';
import type { TicketTokenPair } from './lib/expo-push';
import { checkPushReceipts } from './lib/expo-push';
import { deleteStalePushRegistrations } from './lib/stale-push-tokens';
import { skipProviderPush } from './lib/push-gate';
import { readNotificationsSecret } from './secrets';

type ReceiptCheckMessage = {
  ticketTokenPairs: TicketTokenPair[];
};

export async function queue(
  batch: MessageBatch<ReceiptCheckMessage>,
  env: Env,
  ctx: SecretsExecutionContext
): Promise<void> {
  // Receipt work published before the staging push gate closed is
  // acknowledged, not retried: checking it would read the Expo credential and
  // call Expo.
  if (skipProviderPush(env, 'expo_receipts')) {
    for (const msg of batch.messages) msg.ack();
    return;
  }
  for (const msg of batch.messages) {
    try {
      await processReceiptCheck(env, msg.body, ctx);
      msg.ack();
    } catch (err) {
      console.error('Receipt check failed, will retry', {
        ticketCount: msg.body.ticketTokenPairs.length,
        error: toDiagnosticError('receipt_check', err).message,
      });
      msg.retry();
    }
  }
}

async function processReceiptCheck(
  env: Env,
  message: ReceiptCheckMessage,
  ctx: SecretsExecutionContext
): Promise<void> {
  const accessToken = await readNotificationsSecret(env, 'NOTIFICATIONS_EXPO_ACCESS_TOKEN', ctx);
  const { staleRegistrations = [], receiptErrors } = await checkPushReceipts(
    message.ticketTokenPairs,
    accessToken
  );

  if (staleRegistrations.length > 0) {
    const db = getWorkerDb(env.HYPERDRIVE.connectionString);
    const cleanup = await withDiagnosticStage('stale_push_token_cleanup', () =>
      deleteStalePushRegistrations(db, staleRegistrations)
    );
    console.log(
      `Receipt check: cleaned up ${cleanup.deleted} stale push token(s), skipped ${cleanup.skippedUnversioned} unversioned`
    );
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
}
