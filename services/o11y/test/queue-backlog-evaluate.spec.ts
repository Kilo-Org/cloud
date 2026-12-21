import { describe, expect, it } from 'vitest';
import { evaluateQueueBacklogAlert } from '../src/alerting/queue-backlog-evaluate';
import {
  MONITORED_QUEUE_ID,
  MONITORED_QUEUE_NAME,
  MONITORED_QUEUE_RUNBOOK,
  QUEUE_BACKLOG_THRESHOLDS,
  type QueueBacklogMetrics,
} from '../src/alerting/queue-backlog';
import type { AlertPayload } from '../src/alerting/notify';
import { stsBundle } from './sts-bundle-fixture';

const STATE_KEY = `o11y:queue_backlog:${MONITORED_QUEUE_ID}`;

function makeKv() {
  const store = new Map<string, string>();
  let putCount = 0;
  return {
    get: async (key: string) => store.get(key) ?? null,
    put: async (key: string, value: string) => {
      putCount += 1;
      store.set(key, value);
    },
    store,
    get putCount() {
      return putCount;
    },
  } as unknown as KVNamespace & { store: Map<string, string>; putCount: number };
}

function makeEnv(kv: KVNamespace) {
  return {
    STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
    O11Y_ALERT_STATE: kv,
    O11Y_CF_ACCOUNT_ID: 'test-account',
    STS: stsBundle({
      O11Y_CF_CONTAINERS_API_TOKEN: 'test-token',
      O11Y_SLACK_WEBHOOK_PAGE: 'https://hooks.slack.com/page',
      O11Y_SLACK_WEBHOOK_TICKET: 'https://hooks.slack.com/ticket',
    }),
  };
}

function makeMetrics(backlogCount: number): QueueBacklogMetrics {
  return {
    queueId: MONITORED_QUEUE_ID,
    backlogCount,
    backlogBytes: 12_345_678,
    oldestMessageTimestamp: new Date('2026-06-04T08:00:00.000Z'),
  };
}

async function evaluateAt(
  kv: KVNamespace,
  backlogCount: number,
  notify: (alert: AlertPayload) => Promise<void>
): Promise<void> {
  await evaluateQueueBacklogAlert(makeEnv(kv), async () => makeMetrics(backlogCount), notify);
}

describe('evaluateQueueBacklogAlert', () => {
  it('sends one ticket alert and persists queue-scoped state', async () => {
    const kv = makeKv();
    const sentAlerts: AlertPayload[] = [];
    const notify = async (alert: AlertPayload) => {
      sentAlerts.push(alert);
    };

    await evaluateAt(kv, QUEUE_BACKLOG_THRESHOLDS.ticket, notify);
    await evaluateAt(kv, QUEUE_BACKLOG_THRESHOLDS.ticket, notify);

    expect(sentAlerts).toEqual([
      {
        alertType: 'queue_backlog',
        severity: 'ticket',
        provider: 'cloudflare',
        model: MONITORED_QUEUE_ID,
        clientName: 'queues',
        backlogCount: QUEUE_BACKLOG_THRESHOLDS.ticket,
        backlogBytes: 12_345_678,
        thresholdCount: QUEUE_BACKLOG_THRESHOLDS.ticket,
        oldestMessageTimestamp: new Date('2026-06-04T08:00:00.000Z'),
      },
    ]);
    expect(kv.store.size).toBe(1);
    expect(JSON.parse(kv.store.get(STATE_KEY) ?? '')).toEqual({
      ticket: { active: true, consecutiveBelowCount: 0 },
      page: { active: false, consecutiveBelowCount: 0 },
    });
    expect(kv.putCount).toBe(1);
  });

  it('does not write state below the ticket threshold while inactive', async () => {
    const kv = makeKv();
    const sentAlerts: AlertPayload[] = [];

    await evaluateAt(kv, QUEUE_BACKLOG_THRESHOLDS.ticket - 1, async alert => {
      sentAlerts.push(alert);
    });

    expect(sentAlerts).toEqual([]);
    expect(kv.store.size).toBe(0);
    expect(kv.putCount).toBe(0);
  });

  it('pages once at 50k and stays silent as the backlog grows', async () => {
    const kv = makeKv();
    const sentAlerts: AlertPayload[] = [];
    const notify = async (alert: AlertPayload) => {
      sentAlerts.push(alert);
    };

    for (const backlogCount of [50_000, 100_000, 150_000, 250_000]) {
      await evaluateAt(kv, backlogCount, notify);
    }

    expect(sentAlerts).toHaveLength(1);
    expect(sentAlerts[0]).toMatchObject({
      severity: 'page',
      thresholdCount: QUEUE_BACKLOG_THRESHOLDS.page,
    });
    expect(JSON.parse(kv.store.get(STATE_KEY) ?? '')).toEqual({
      ticket: { active: true, consecutiveBelowCount: 0 },
      page: { active: true, consecutiveBelowCount: 0, nextThresholdCount: 150_000 },
    });
  });

  it('sends one page for a direct jump past the threshold', async () => {
    const kv = makeKv();
    const sentAlerts: AlertPayload[] = [];
    const notify = async (alert: AlertPayload) => {
      sentAlerts.push(alert);
    };
    const backlogCount = 260_000;

    await evaluateAt(kv, backlogCount, notify);
    await evaluateAt(kv, backlogCount, notify);

    expect(sentAlerts).toHaveLength(1);
    expect(sentAlerts[0]).toMatchObject({
      severity: 'page',
      thresholdCount: QUEUE_BACKLOG_THRESHOLDS.page,
    });
    expect(JSON.parse(kv.store.get(STATE_KEY) ?? '')).toEqual({
      ticket: { active: true, consecutiveBelowCount: 0 },
      page: { active: true, consecutiveBelowCount: 0, nextThresholdCount: 350_000 },
    });
  });

  it('retries the page when notification delivery fails', async () => {
    const kv = makeKv();
    const sentAlerts: AlertPayload[] = [];
    let failNext = true;
    const notify = async (alert: AlertPayload) => {
      if (failNext) {
        failNext = false;
        throw new Error('Slack unavailable');
      }
      sentAlerts.push(alert);
    };

    await expect(evaluateAt(kv, QUEUE_BACKLOG_THRESHOLDS.page, notify)).rejects.toThrow(
      'Slack unavailable'
    );
    expect(kv.putCount).toBe(0);

    await evaluateAt(kv, QUEUE_BACKLOG_THRESHOLDS.page, notify);
    expect(sentAlerts).toHaveLength(1);
    expect(sentAlerts[0]).toMatchObject({
      severity: 'page',
      thresholdCount: QUEUE_BACKLOG_THRESHOLDS.page,
    });
  });

  it('re-arms the initial page only after three consecutive checks below 50k', async () => {
    const kv = makeKv();
    const sentAlerts: AlertPayload[] = [];
    const notify = async (alert: AlertPayload) => {
      sentAlerts.push(alert);
    };

    await evaluateAt(kv, QUEUE_BACKLOG_THRESHOLDS.page, notify);
    await evaluateAt(kv, QUEUE_BACKLOG_THRESHOLDS.page - 1, notify);
    await evaluateAt(kv, QUEUE_BACKLOG_THRESHOLDS.page - 1, notify);
    await evaluateAt(kv, QUEUE_BACKLOG_THRESHOLDS.page, notify);
    expect(sentAlerts).toHaveLength(1);

    for (let check = 0; check < 3; check += 1) {
      await evaluateAt(kv, QUEUE_BACKLOG_THRESHOLDS.page - 1, notify);
    }

    await evaluateAt(kv, QUEUE_BACKLOG_THRESHOLDS.page, notify);
    expect(sentAlerts).toHaveLength(2);
    for (const alert of sentAlerts) {
      expect(alert).toMatchObject({
        severity: 'page',
        thresholdCount: QUEUE_BACKLOG_THRESHOLDS.page,
      });
    }
  });

  it('recovers from invalid persisted state', async () => {
    const kv = makeKv();
    kv.store.set(
      STATE_KEY,
      JSON.stringify({
        ticket: { active: true, consecutiveBelowCount: 0 },
        page: { active: true, consecutiveBelowCount: 9 },
      })
    );
    const sentAlerts: AlertPayload[] = [];

    await evaluateAt(kv, QUEUE_BACKLOG_THRESHOLDS.page, async alert => {
      sentAlerts.push(alert);
    });

    expect(sentAlerts.map(alert => alert.severity)).toEqual(['page']);
    expect(JSON.parse(kv.store.get(STATE_KEY) ?? '')).toMatchObject({
      page: { active: true, consecutiveBelowCount: 0 },
    });
  });

  it('keeps reading a page episode persisted before the episode rework', async () => {
    const kv = makeKv();
    kv.store.set(
      STATE_KEY,
      JSON.stringify({
        ticket: { active: true, consecutiveBelowCount: 0 },
        page: { active: true, consecutiveBelowCount: 0, nextThresholdCount: 150_000 },
      })
    );
    const sentAlerts: AlertPayload[] = [];

    await evaluateAt(kv, 250_000, async alert => {
      sentAlerts.push(alert);
    });

    expect(sentAlerts).toEqual([]);
    expect(kv.putCount).toBe(0);
  });

  it('adds the ingest queue metadata to the page payload only', async () => {
    const sentAlerts: AlertPayload[] = [];
    const notify = async (alert: AlertPayload) => {
      sentAlerts.push(alert);
    };
    const metadata = {
      queueName: MONITORED_QUEUE_NAME,
      runbookUrl: MONITORED_QUEUE_RUNBOOK,
    };
    const pageOnlyMetrics = { ...metadata, pageOnlyMetadata: true };

    await evaluateQueueBacklogAlert(
      makeEnv(makeKv()),
      async () => ({ ...makeMetrics(QUEUE_BACKLOG_THRESHOLDS.page), ...pageOnlyMetrics }),
      notify
    );
    await evaluateQueueBacklogAlert(
      makeEnv(makeKv()),
      async () => ({ ...makeMetrics(QUEUE_BACKLOG_THRESHOLDS.ticket), ...pageOnlyMetrics }),
      notify
    );

    expect(sentAlerts).toHaveLength(2);
    expect(sentAlerts[0]).toMatchObject({ severity: 'page', ...metadata });
    expect(sentAlerts[1]).toEqual({
      alertType: 'queue_backlog',
      severity: 'ticket',
      provider: 'cloudflare',
      model: MONITORED_QUEUE_ID,
      clientName: 'queues',
      backlogCount: QUEUE_BACKLOG_THRESHOLDS.ticket,
      backlogBytes: 12_345_678,
      thresholdCount: QUEUE_BACKLOG_THRESHOLDS.ticket,
      oldestMessageTimestamp: new Date('2026-06-04T08:00:00.000Z'),
    });
  });
});
