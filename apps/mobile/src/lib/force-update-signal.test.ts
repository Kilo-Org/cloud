import { describe, expect, it, vi } from 'vitest';

import { reportTrpcError, subscribeToForceUpdateRecheck } from './force-update-signal';

function makeListener() {
  const listener = vi.fn<() => void>();
  const unsubscribe = subscribeToForceUpdateRecheck(listener);
  return { listener, unsubscribe };
}

async function settleNotifications(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe('force-update-signal', () => {
  it('reportTrpcError notifies a recheck listener on app_update_required via data', async () => {
    const { listener, unsubscribe } = makeListener();
    try {
      reportTrpcError({ data: { upstreamCode: 'app_update_required' } });
      await settleNotifications();
      expect(listener).toHaveBeenCalledTimes(1);
    } finally {
      unsubscribe();
    }
  });

  it('reportTrpcError notifies via shape.data', async () => {
    const { listener, unsubscribe } = makeListener();
    try {
      reportTrpcError({ shape: { data: { upstreamCode: 'app_update_required' } } });
      await settleNotifications();
      expect(listener).toHaveBeenCalledTimes(1);
    } finally {
      unsubscribe();
    }
  });

  it('reportTrpcError ignores other errors', async () => {
    const { listener, unsubscribe } = makeListener();
    try {
      reportTrpcError({ data: { upstreamCode: 'etag_mismatch' } });
      reportTrpcError({ data: { code: 'UNAUTHORIZED' } });
      reportTrpcError({ shape: { data: { code: 'FORBIDDEN' } } });
      reportTrpcError(new Error('network'));
      reportTrpcError(null);
      await settleNotifications();
      expect(listener).not.toHaveBeenCalled();
    } finally {
      unsubscribe();
    }
  });

  it('reportTrpcError ignores a retryable app-version read failure', async () => {
    const { listener, unsubscribe } = makeListener();
    try {
      // The server answers a failed minimum-version read with this retryable code
      // and no `app_update_required` cause; it must not force the update screen.
      reportTrpcError({
        data: { code: 'SERVICE_UNAVAILABLE', httpStatus: 503 },
        message: 'App version check temporarily unavailable',
      });
      await settleNotifications();
      expect(listener).not.toHaveBeenCalled();
    } finally {
      unsubscribe();
    }
  });

  it('falls through to shape.data when data is not an object', async () => {
    const { listener, unsubscribe } = makeListener();
    try {
      reportTrpcError({ data: 'nope', shape: { data: { upstreamCode: 'app_update_required' } } });
      await settleNotifications();
      expect(listener).toHaveBeenCalledTimes(1);
    } finally {
      unsubscribe();
    }
  });

  it('reads data before a malformed shape', async () => {
    const { listener, unsubscribe } = makeListener();
    try {
      reportTrpcError({ shape: null, data: { upstreamCode: 'app_update_required' } });
      await settleNotifications();
      expect(listener).toHaveBeenCalledTimes(1);
    } finally {
      unsubscribe();
    }
  });

  it('coalesces a burst of refusal reports into one notification per listener', async () => {
    const first = makeListener();
    const second = makeListener();
    try {
      for (let i = 0; i < 50; i += 1) {
        reportTrpcError({ data: { upstreamCode: 'app_update_required' } });
      }
      await settleNotifications();

      expect(first.listener).toHaveBeenCalledTimes(1);
      expect(second.listener).toHaveBeenCalledTimes(1);
    } finally {
      first.unsubscribe();
      second.unsubscribe();
    }
  });

  it('notifies again for a refusal reported after the previous flush', async () => {
    const { listener, unsubscribe } = makeListener();
    try {
      reportTrpcError({ data: { upstreamCode: 'app_update_required' } });
      await settleNotifications();
      reportTrpcError({ data: { upstreamCode: 'app_update_required' } });
      await settleNotifications();

      expect(listener).toHaveBeenCalledTimes(2);
    } finally {
      unsubscribe();
    }
  });

  it('does not notify a listener unsubscribed before the scheduled flush', async () => {
    const { listener, unsubscribe } = makeListener();
    reportTrpcError({ data: { upstreamCode: 'app_update_required' } });
    unsubscribe();
    await settleNotifications();

    expect(listener).not.toHaveBeenCalled();
  });

  it('schedules a fresh flush for a re-entrant report during notification', async () => {
    let calls = 0;
    const unsubscribe = subscribeToForceUpdateRecheck(() => {
      calls += 1;
      if (calls === 1) {
        reportTrpcError({ data: { upstreamCode: 'app_update_required' } });
      }
    });
    try {
      reportTrpcError({ data: { upstreamCode: 'app_update_required' } });
      await settleNotifications();

      expect(calls).toBe(2);
    } finally {
      unsubscribe();
    }
  });

  it('subscribeToForceUpdateRecheck notifies and unsubscribes', async () => {
    const { listener, unsubscribe } = makeListener();

    reportTrpcError({ data: { upstreamCode: 'app_update_required' } });
    await settleNotifications();
    expect(listener).toHaveBeenCalledTimes(1);

    unsubscribe();
    reportTrpcError({ data: { upstreamCode: 'app_update_required' } });
    await settleNotifications();
    expect(listener).toHaveBeenCalledTimes(1);
  });
});
