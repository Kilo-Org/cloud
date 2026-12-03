import type { ExportQueueMessage } from './contracts';
import type { DispatchCaller, StateDb } from './databases';
import { logExportEvent, safeError } from './observability';

export async function dispatchExport(
  message: ExportQueueMessage,
  caller: DispatchCaller,
  state: Pick<StateDb, 'claimOutboxGeneration' | 'completeOutboxClaim' | 'releaseOutboxClaim'>,
  queue: Pick<Queue<ExportQueueMessage>, 'send'>
): Promise<'accepted' | 'not_found' | 'unavailable'> {
  const { exportId, generation, operation } = message;
  try {
    const claim = await state.claimOutboxGeneration({ exportId, generation, operation, caller });
    if (claim === null) return 'not_found';
    try {
      await queue.send(message);
    } catch (error) {
      await state.releaseOutboxClaim(claim);
      throw error;
    }
    await state.completeOutboxClaim(claim);
    return 'accepted';
  } catch (error) {
    logExportEvent('warn', 'export_outbox_dispatch_failed', {
      exportId,
      generation,
      ...safeError(error),
    });
    return 'unavailable';
  }
}
