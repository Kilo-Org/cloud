import { type GlanceableSessionRow } from '@kilocode/app-shared/glanceable-agents-snapshot';

import { whenGlanceableAckHydrationSettled } from './ack-hydration';
import { subscribeAskBound, whenAskBindingSettled } from './ask-binding';
import { resolveAnsweredRaises } from './attention-rows';
import { createGlanceablePublisher } from './create-publisher';
import { type GlanceablePublisherContext } from './publisher';

/** One tray row: the snapshot fields plus the id ack resolution reads. */
export type PublishSnapshotRow = GlanceableSessionRow & { id: string };

export type GlanceableSnapshotPublisher = {
  handleSessions(rows: readonly PublishSnapshotRow[], ctx: GlanceablePublisherContext): void;
  /** Write the last frame again, for a fact the sinks read at draw time. */
  redraw?: () => void;
};

export type OneShotPublishOptions = {
  context: GlanceablePublisherContext;
  skipWaitingAskSessionId?: string;
  createPublisher?: () => GlanceableSnapshotPublisher;
};

/**
 * Run a headless one-shot publish: the bounded ack-hydration wait overlaps the
 * tray read, an ask-bound listener is armed before the derive, and one explicit
 * redraw runs when a binding landed. The listener is always released.
 */
export async function runOneShotPublish<T>(
  options: OneShotPublishOptions,
  body: (publishRows: (rows: readonly PublishSnapshotRow[]) => Promise<void>) => Promise<T>
): Promise<T> {
  const publisher = options.createPublisher
    ? options.createPublisher()
    : createGlanceablePublisher({
        context: options.context,
        skipWaitingAskSessionId: options.skipWaitingAskSessionId,
        redrawOnAskBound: false,
        replayOnSignOutCleared: false,
      });
  // Overlap the ack store's KV open with the tray fetch; bounded by
  // `ACK_HYDRATION_SETTLE_MS`, so a store that never settles still derives.
  const hydrationSettled = whenGlanceableAckHydrationSettled();
  let bindingLanded = false;
  const didBindingLand = () => bindingLanded;
  // Subscribe before the derive starts its bind, so an in-flight bind is caught.
  const unsubscribe = subscribeAskBound(() => {
    bindingLanded = true;
  });
  try {
    const result = await body(async rows => {
      await hydrationSettled;
      publisher.handleSessions(resolveAnsweredRaises(rows), options.context);
    });
    // Wait for the bind the derive started, then redraw once if one landed.
    await whenAskBindingSettled();
    if (didBindingLand()) {
      publisher.redraw?.();
    }
    return result;
  } finally {
    unsubscribe();
  }
}
