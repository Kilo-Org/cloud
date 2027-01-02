import { afterEach, describe, it, expect, vi } from 'vitest';
import {
  buildSlackMessage,
  sendAlertNotification,
  type AlertPayload,
  type SloAlertPayload,
  type QueueBacklogAlertPayload,
} from '../src/alerting/notify';
import type { O11ySecretsEnv } from '../src/secrets';
import { stsBundle } from './sts-bundle-fixture';

describe('buildSlackMessage — SLO error_rate alert', () => {
  const alert: SloAlertPayload = {
    alertType: 'error_rate',
    severity: 'page',
    provider: 'openai',
    model: 'gpt-4',
    clientName: 'kilo-gateway',
    burnRate: 14.5,
    burnRateThreshold: 14.4,
    windowMinutes: 5,
    totalRequests: 10000,
    slo: 0.999,
    currentRate: 0.0145,
  };

  it('includes PAGE severity label in header', () => {
    const msg = buildSlackMessage(alert) as { blocks: Array<{ text?: { text: string } }> };
    expect(msg.blocks[0].text?.text).toContain('PAGE');
  });

  it('includes Error Rate in header', () => {
    const msg = buildSlackMessage(alert) as { blocks: Array<{ text?: { text: string } }> };
    expect(msg.blocks[0].text?.text).toContain('Error Rate');
  });

  it('includes provider and model fields', () => {
    const msg = buildSlackMessage(alert) as { blocks: Array<{ fields?: Array<{ text: string }> }> };
    const sectionBlock = msg.blocks[1];
    const fieldTexts = sectionBlock.fields?.map(f => f.text) ?? [];
    expect(fieldTexts.some(t => t.includes('openai'))).toBe(true);
    expect(fieldTexts.some(t => t.includes('gpt-4'))).toBe(true);
  });

  it('renders provider and model as plain text', () => {
    const msg = buildSlackMessage({
      ...alert,
      provider: 'custom-public',
      model: 'vendor/family-latest',
    }) as {
      blocks: Array<{ fields?: Array<{ type: string; text: string }> }>;
    };
    const [providerField, modelField] = msg.blocks[1].fields ?? [];
    expect(providerField).toEqual({ type: 'plain_text', text: 'Provider:\ncustom-public' });
    expect(modelField).toEqual({ type: 'plain_text', text: 'Model:\nvendor/family-latest' });
  });

  it('links the verified error-rate runbook on page alerts', () => {
    const text = JSON.stringify(buildSlackMessage(alert));
    expect(text).toContain('Next step:');
    expect(text).toContain(
      'Runbook: https://github.com/Kilo-Org/on-call/blob/main/runbooks/vercel-gateway-error-rate-slo-breach.md'
    );
  });

  it('hands route mitigation to the gateway owner instead of failing over', () => {
    const text = JSON.stringify(buildSlackMessage(alert));
    expect(text).toContain('send the affected route to the gateway owner');
    expect(text).not.toMatch(/fail over/i);
  });
});

describe('buildSlackMessage — SLO ttfb alert', () => {
  const alert: SloAlertPayload = {
    alertType: 'ttfb',
    severity: 'ticket',
    provider: 'anthropic',
    model: 'claude-3',
    clientName: 'kilo-gateway',
    burnRate: 1.2,
    burnRateThreshold: 1.0,
    windowMinutes: 360,
    totalRequests: 5000,
    slo: 0.95,
    currentTtfbFraction: 0.08,
    ttfbThresholdMs: 2000,
  };

  it('includes TTFB Latency in header', () => {
    const msg = buildSlackMessage(alert) as { blocks: Array<{ text?: { text: string } }> };
    expect(msg.blocks[0].text?.text).toContain('TTFB Latency');
  });

  it('includes TICKET severity label in header', () => {
    const msg = buildSlackMessage(alert) as { blocks: Array<{ text?: { text: string } }> };
    expect(msg.blocks[0].text?.text).toContain('TICKET');
  });

  it('keeps ticket guidance out of the message', () => {
    const text = JSON.stringify(buildSlackMessage(alert));
    expect(text).not.toContain('Next step:');
    expect(text).not.toContain('Runbook:');
  });

  it('links the TTFB runbook and never the error-rate runbook on page alerts', () => {
    const text = JSON.stringify(buildSlackMessage({ ...alert, severity: 'page' }));
    expect(text).toContain('Next step:');
    expect(text).toContain(
      'Runbook: https://github.com/Kilo-Org/on-call/blob/main/runbooks/o11y-ttfb-latency-slo-breach.md'
    );
    expect(text).not.toContain('vercel-gateway-error-rate-slo-breach.md');
  });

  it('keeps the TTFB next step read-only', () => {
    const text = JSON.stringify(buildSlackMessage({ ...alert, severity: 'page' }));
    expect(text).toContain('send the affected route to the gateway owner');
    expect(text).not.toMatch(/fail over/i);
  });
});

describe('buildSlackMessage — queue_backlog alert', () => {
  const alert: QueueBacklogAlertPayload = {
    alertType: 'queue_backlog',
    severity: 'page',
    provider: 'cloudflare',
    model: '965459cfc1a349c190bb813855a65b02',
    clientName: 'queues',
    backlogCount: 50_000,
    backlogBytes: 12_345_678,
    thresholdCount: 50_000,
    oldestMessageTimestamp: new Date('2026-06-04T08:00:00.000Z'),
  };

  it('includes queue backlog details and oldest-message timestamp', () => {
    const msg = buildSlackMessage(alert) as {
      blocks: Array<{ fields?: Array<{ text: string }>; text?: { text: string } }>;
    };
    const allText = msg.blocks.flatMap(block => [
      block.text?.text ?? '',
      ...(block.fields?.map(field => field.text) ?? []),
    ]);

    expect(allText.some(text => text.includes('Queue Backlog'))).toBe(true);
    expect(allText.some(text => text.includes('50,000'))).toBe(true);
    expect(allText.some(text => text.includes('12,345,678'))).toBe(true);
    expect(allText.some(text => text.includes('2026-06-04T08:00:00.000Z'))).toBe(true);
    const queueIdField = msg.blocks[1].fields?.[0] as { type?: string; text?: string };
    expect(queueIdField.type).toBe('plain_text');
    expect(queueIdField.text).toBe('Queue ID:\n965459cfc1a349c190bb813855a65b02');
    expect(JSON.stringify(msg)).toContain('Next step:');
  });

  it('keeps ticket backlog messages free of page guidance', () => {
    const text = JSON.stringify(buildSlackMessage({ ...alert, severity: 'ticket' }));
    expect(text).not.toContain('Next step:');
  });

  it('renders the runbook in the page blocks and the notification fallback', () => {
    const runbookUrl =
      'https://github.com/Kilo-Org/on-call/blob/main/runbooks/session-ingest-health-and-rollout.md';
    const text = JSON.stringify(buildSlackMessage({ ...alert, runbookUrl }));
    // One link in the message blocks, one in the `text` fallback.
    expect(text.split(runbookUrl)).toHaveLength(3);
    expect(text).toContain(`Runbook: ${runbookUrl}`);
  });

  it('keeps the usage queue metadata on ticket messages', () => {
    const text = JSON.stringify(
      buildSlackMessage({
        ...alert,
        severity: 'ticket',
        queueName: 'usage-ingest-processing-eu',
        runbookUrl: 'https://example.test/usage-runbook',
      })
    );
    expect(text).toContain('usage-ingest-processing-eu');
    expect(text).toContain('Runbook: https://example.test/usage-runbook');
    expect(text).not.toContain('Next step:');
  });
});

describe('buildSlackMessage — automation framing', () => {
  const pageAlerts: AlertPayload[] = [
    {
      alertType: 'error_rate',
      severity: 'page',
      provider: 'openai',
      model: 'gpt-4',
      clientName: 'kilo-gateway',
      burnRate: 15.1,
      burnRateThreshold: 14.4,
      windowMinutes: 5,
      totalRequests: 10_000,
      slo: 0.999,
      currentRate: 0.02,
    },
    {
      alertType: 'ttfb',
      severity: 'page',
      provider: 'anthropic',
      model: 'claude-3',
      clientName: 'kilo-gateway',
      burnRate: 1.2,
      burnRateThreshold: 1.0,
      windowMinutes: 360,
      totalRequests: 5_000,
      slo: 0.95,
      currentTtfbFraction: 0.08,
      ttfbThresholdMs: 2000,
    },
    {
      alertType: 'container_capacity',
      severity: 'page',
      provider: 'cloudflare',
      model: 'cloud-agent-next-sandbox',
      clientName: 'containers',
      allocatedInstances: 5_001,
      thresholdCount: 5_000,
      counts: { running: 5_001, provisioning: 0, stopping: 0 },
    },
    {
      alertType: 'queue_backlog',
      severity: 'page',
      provider: 'cloudflare',
      model: '965459cfc1a349c190bb813855a65b02',
      clientName: 'queues',
      backlogCount: 50_000,
      backlogBytes: 1,
      thresholdCount: 50_000,
    },
    {
      alertType: 'pages_health',
      severity: 'page',
      state: 'down',
      name: 'pages',
      url: 'https://pages.kiloapps.io/health',
      status: 500,
      code: 'server_misconfigured',
      consecutiveFailures: 2,
    },
  ];

  it('starts every page payload with bot: and carries entity, action and runbook', () => {
    for (const page of pageAlerts) {
      const body = buildSlackMessage(page) as {
        text?: string;
        blocks: Array<{ text?: { text: string } }>;
      };
      expect(body.text?.startsWith('bot: ')).toBe(true);
      expect(body.text).toContain('Affected: ');
      expect(body.text).toContain('Next step: ');
      expect(body.blocks[0].text?.text.startsWith('bot: ')).toBe(true);
    }
  });

  it('escapes the affected entity in the page fallback', () => {
    const body = buildSlackMessage({
      alertType: 'error_rate',
      severity: 'page',
      provider: 'evil<&>corp',
      model: 'gpt-4',
      clientName: 'kilo-gateway',
      burnRate: 15.1,
      burnRateThreshold: 14.4,
      windowMinutes: 5,
      totalRequests: 10_000,
      slo: 0.999,
      currentRate: 0.02,
    }) as { text?: string };
    expect(body.text).toContain('Affected: evil&lt;&amp;&gt;corp/gpt-4');
    expect(body.text).not.toContain('evil<&>corp');
  });

  it('leaves ticket payloads as blocks only, without the bot: prefix', () => {
    for (const page of pageAlerts) {
      const body = buildSlackMessage({ ...page, severity: 'ticket' }) as Record<string, unknown>;
      expect(Object.keys(body)).toEqual(['blocks']);
      expect(JSON.stringify(body)).not.toContain('bot: ');
    }
  });
});

describe('sendAlertNotification', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('reports only the HTTP status and cancels the body on a non-OK webhook response', async () => {
    const canary = 'CANARY_WEBHOOK_RESPONSE_MARKER_4c1e';
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(canary));
      },
      cancel() {
        cancelled = true;
      },
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(body, { status: 500 }))
    );
    const env = {
      STS: stsBundle({ O11Y_SLACK_WEBHOOK_PAGE: 'https://hooks.slack.com/page' }),
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
    } as unknown as O11ySecretsEnv;
    const alert: SloAlertPayload = {
      alertType: 'error_rate',
      severity: 'page',
      provider: 'openai',
      model: 'gpt-4',
      clientName: 'kilo-gateway',
      burnRate: 15.1,
      burnRateThreshold: 14.4,
      windowMinutes: 5,
      totalRequests: 10_000,
      slo: 0.999,
      currentRate: 0.02,
    };

    const failure = await sendAlertNotification(alert, env).then(
      () => expect.fail('expected a failure'),
      (caught: unknown) => caught
    );
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toBe('Slack webhook failed (500)');
    expect((failure as Error).message).not.toContain(canary);
    expect(cancelled).toBe(true);
  });
});
