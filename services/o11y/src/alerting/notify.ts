/**
 * Slack notification delivery for SLO, container allocation and queue alerts.
 */

import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import type { AlertSeverity } from './slo-config';
import type { ContainerAllocations } from './container-allocations';
import { readO11ySecret, type O11ySecretsEnv } from '../secrets';

// ── Discriminated union payload types ───────────────────────────────────────

export type SloAlertPayload = {
  alertType: 'error_rate' | 'ttfb';
  severity: AlertSeverity;
  provider: string;
  model: string;
  clientName: string;
  burnRate: number;
  burnRateThreshold: number;
  windowMinutes: number;
  totalRequests: number;
  slo: number;
  // Error rate specific
  currentRate?: number;
  // TTFB specific
  currentTtfbFraction?: number;
  ttfbThresholdMs?: number;
};

export type ContainerAllocationAlertPayload = {
  alertType: 'container_capacity';
  severity: AlertSeverity;
  provider: string;
  model: string;
  clientName: string;
  allocatedInstances: number;
  thresholdCount: number;
  counts: ContainerAllocations;
};

export type QueueBacklogAlertPayload = {
  alertType: 'queue_backlog';
  queueName?: string;
  runbookUrl?: string;
  severity: AlertSeverity;
  provider: string;
  model: string;
  clientName: string;
  backlogCount: number;
  backlogBytes: number;
  thresholdCount: number;
  oldestMessageTimestamp?: Date;
};

export type DeadLetterQueueAlertPayload = {
  alertType: 'dead_letter_queue';
  severity: AlertSeverity;
  provider: string;
  model: string;
  clientName: string;
  queueId: string;
  backlogCount: number;
  newMessages: number;
  backlogBytes: number;
  oldestMessageTimestamp?: Date;
};

export type PagesHealthAlertPayload = {
  alertType: 'pages_health';
  state: 'down' | 'recovered';
  severity: AlertSeverity;
  name: string;
  url: string;
  status?: number;
  code?: string;
  consecutiveFailures?: number;
  durationSeconds?: number;
  latencyMs?: number;
};

export type AlertPayload =
  | SloAlertPayload
  | ContainerAllocationAlertPayload
  | QueueBacklogAlertPayload
  | DeadLetterQueueAlertPayload
  | PagesHealthAlertPayload;

// ── Page next steps and runbooks ─────────────────────────────────────────────

const ON_CALL_RUNBOOK_BASE = 'https://github.com/Kilo-Org/on-call/blob/main/runbooks';

/** Every automation post says so, in the visible header and in the fallback. */
const BOT_PREFIX = 'bot: ';

export const ERROR_RATE_PAGE_RUNBOOK_URL = `${ON_CALL_RUNBOOK_BASE}/vercel-gateway-error-rate-slo-breach.md`;
export const TTFB_PAGE_RUNBOOK_URL = `${ON_CALL_RUNBOOK_BASE}/o11y-ttfb-latency-slo-breach.md`;
export const CONTAINER_CAPACITY_PAGE_RUNBOOK_URL = `${ON_CALL_RUNBOOK_BASE}/cloud-agent-container-capacity-alert.md`;

const CONTAINER_CAPACITY_NEXT_STEP =
  'corroborate this allocation growth against the live container metrics and the app configuration, then send the evidence to the capacity owner; the owner authorizes any mitigation. Do not drain or delete containers from this alert';
const QUEUE_BACKLOG_NEXT_STEP =
  'read backlog age, consumer concurrency and DeleteMessage outcomes on the queue metrics page; if backlog grows while concurrency is flat, check the consumer Worker. Do not purge or pause the queue';

function buildPageGuidance(alertType: 'error_rate' | 'ttfb'): string {
  if (alertType === 'ttfb') {
    return `Next step: compare this model's first-byte latency with its recent baseline and the provider status page; if the regression persists, send the affected route to the gateway owner.\nRunbook: ${TTFB_PAGE_RUNBOOK_URL}`;
  }
  return `Next step: query this model's errors in the alert window and inspect the evidence to classify upstream versus client-caused; if the upstream is failing, send the affected route to the gateway owner.\nRunbook: ${ERROR_RATE_PAGE_RUNBOOK_URL}`;
}

function headerBlock(severity: AlertSeverity, text: string): object {
  return {
    type: 'header',
    text: { type: 'plain_text', text: severity === 'page' ? `${BOT_PREFIX}${text}` : text },
  };
}

/** Values come from telemetry, so escape Slack's control characters. */
function escapeSlackText(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

/**
 * Page messages carry a fallback that names the automation, the affected
 * entity, the first read-only action and the runbook, which is what Slack
 * shows in notifications. Ticket messages keep their previous body.
 */
function slackBody(
  severity: AlertSeverity,
  headerText: string,
  blocks: object[],
  pageBody?: string
): object {
  if (severity !== 'page') return { blocks };
  const fallback = pageBody ? `${headerText}\n${pageBody}` : headerText;
  return { text: `${BOT_PREFIX}${fallback}`, blocks };
}

// ── Formatting helpers ───────────────────────────────────────────────────────

function formatPercent(value: number): string {
  return `${(value * 100).toFixed(2)}%`;
}

/**
 * A Slack block field for a value that comes from telemetry or configuration
 * rather than this Worker's source. Plain text renders the value exactly as it
 * is given.
 */
function plainTextField(label: string, value: string): object {
  return { type: 'plain_text', text: `${label}:\n${value}` };
}

function formatSeverityLabel(severity: AlertSeverity): string {
  switch (severity) {
    case 'page':
      return ':rotating_light: PAGE';
    case 'ticket':
      return ':ticket: TICKET';
    case 'info':
      return ':information_source: INFO';
  }
}

function formatAlertTypeLabel(alertType: AlertPayload['alertType']): string {
  switch (alertType) {
    case 'error_rate':
      return 'Error Rate';
    case 'ttfb':
      return 'TTFB Latency';
    case 'container_capacity':
      return 'Container Capacity';
    case 'queue_backlog':
      return 'Queue Backlog';
    case 'dead_letter_queue':
      return 'Dead-Letter Queue';
    case 'pages_health':
      return 'Pages Health';
  }
}

function buildSloMetricLine(alert: SloAlertPayload): string {
  if (alert.alertType === 'ttfb') {
    const fraction = formatPercent(alert.currentTtfbFraction ?? 0);
    const budget = formatPercent(1 - alert.slo);
    return `${fraction} of requests exceeded ${alert.ttfbThresholdMs ?? 0}ms TTFB (budget: ${budget})`;
  }
  return `Error rate: ${formatPercent(alert.currentRate ?? 0)} (SLO: ${formatPercent(alert.slo)})`;
}

function buildSloSlackMessage(alert: SloAlertPayload): object {
  const headerText = `${formatSeverityLabel(alert.severity)} — LLM ${formatAlertTypeLabel(alert.alertType)} SLO Breach`;
  const pageBody =
    alert.severity === 'page'
      ? `Affected: ${escapeSlackText(alert.provider)}/${escapeSlackText(alert.model)} (client ${escapeSlackText(alert.clientName)}).\n${buildPageGuidance(alert.alertType)}`
      : undefined;

  const blocks = [
    headerBlock(alert.severity, headerText),
    {
      type: 'section',
      fields: [
        plainTextField('Provider', alert.provider),
        plainTextField('Model', alert.model),
        {
          type: 'mrkdwn',
          text: `*Burn rate:*\n${alert.burnRate.toFixed(1)}x (threshold: ${alert.burnRateThreshold}x)`,
        },
        { type: 'mrkdwn', text: `*Window:*\n${alert.windowMinutes} min` },
      ],
    },
    {
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: `${buildSloMetricLine(alert)}\nRequests in window: ${alert.totalRequests.toLocaleString()}\nClient: ${alert.clientName}`,
      },
    },
    ...(alert.severity === 'page'
      ? [
          {
            type: 'section',
            text: { type: 'mrkdwn', text: buildPageGuidance(alert.alertType) },
          },
        ]
      : []),
  ];

  return slackBody(alert.severity, headerText, blocks, pageBody);
}

function buildContainerAllocationSlackMessage(alert: ContainerAllocationAlertPayload): object {
  const headerText = `${formatSeverityLabel(alert.severity)} - Container Allocation Alert`;
  const pageBody =
    alert.severity === 'page'
      ? `Affected: ${escapeSlackText(alert.model)}.\nNext step: ${CONTAINER_CAPACITY_NEXT_STEP}.\nRunbook: ${CONTAINER_CAPACITY_PAGE_RUNBOOK_URL}`
      : undefined;

  const blocks = [
    headerBlock(alert.severity, headerText),
    {
      type: 'section',
      fields: [
        plainTextField('Application', alert.model),
        { type: 'mrkdwn', text: `*Allocated containers:*\n${alert.allocatedInstances}` },
        { type: 'mrkdwn', text: `*Alert threshold:*\n${alert.thresholdCount} containers` },
        { type: 'mrkdwn', text: `*Running:*\n${alert.counts.running}` },
      ],
    },
    {
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: `Provisioning: ${alert.counts.provisioning}\nStopping: ${alert.counts.stopping}\nAllocation count includes running, provisioning, and stopping containers. Threshold is operational, not a Cloudflare limit.`,
      },
    },
    ...(alert.severity === 'page'
      ? [
          {
            type: 'section',
            text: {
              type: 'mrkdwn',
              text: `Next step: ${CONTAINER_CAPACITY_NEXT_STEP}.\nRunbook: ${CONTAINER_CAPACITY_PAGE_RUNBOOK_URL}`,
            },
          },
        ]
      : []),
  ];

  return slackBody(alert.severity, headerText, blocks, pageBody);
}

function buildQueueBacklogSlackMessage(alert: QueueBacklogAlertPayload): object {
  const headerText = `${formatSeverityLabel(alert.severity)} — Queue Backlog Alert`;
  const oldestMessageTimestamp = alert.oldestMessageTimestamp?.toISOString() ?? 'Unknown';
  // The ingest caller only puts its new name/runbook on the page payload, so a
  // ticket renders exactly the fields it did before that sender.
  const pageGuidance = alert.severity === 'page' ? `\nNext step: ${QUEUE_BACKLOG_NEXT_STEP}.` : '';
  const pageBody =
    alert.severity === 'page'
      ? `Affected: ${escapeSlackText(alert.queueName ?? alert.model)}.\nNext step: ${QUEUE_BACKLOG_NEXT_STEP}.${alert.runbookUrl ? `\nRunbook: ${alert.runbookUrl}` : ''}`
      : undefined;

  const blocks = [
    headerBlock(alert.severity, headerText),
    {
      type: 'section',
      fields: [
        ...(alert.queueName ? [plainTextField('Queue', alert.queueName)] : []),
        plainTextField('Queue ID', alert.model),
        {
          type: 'mrkdwn',
          text: `*Backlog:*\n${alert.backlogCount.toLocaleString('en-US')} messages`,
        },
        {
          type: 'mrkdwn',
          text: `*Threshold:*\n${alert.thresholdCount.toLocaleString('en-US')} messages`,
        },
        { type: 'mrkdwn', text: `*Backlog bytes:*\n${alert.backlogBytes.toLocaleString('en-US')}` },
      ],
    },
    {
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: `Oldest message: ${oldestMessageTimestamp}${pageGuidance}${alert.runbookUrl ? `\nRunbook: ${alert.runbookUrl}` : ''}`,
      },
    },
  ];

  return slackBody(alert.severity, headerText, blocks, pageBody);
}

function buildDeadLetterQueueSlackMessage(alert: DeadLetterQueueAlertPayload): object {
  const headerText = `${formatSeverityLabel(alert.severity)} — Dead-Letter Queue Alert`;
  const oldestMessageTimestamp = alert.oldestMessageTimestamp?.toISOString() ?? 'Unknown';
  const runbook = alert.model.startsWith('usage-ingest-')
    ? '\nRunbook: services/usage-ingest/README.md#dead-letter-alert'
    : '';

  const blocks = [
    headerBlock(alert.severity, headerText),
    {
      type: 'section',
      fields: [
        { type: 'mrkdwn', text: `*Queue:*\n${alert.model}` },
        {
          type: 'mrkdwn',
          text: `*Backlog:*\n${alert.backlogCount.toLocaleString('en-US')} messages (${alert.newMessages.toLocaleString('en-US')} since last alert)`,
        },
        { type: 'mrkdwn', text: `*Queue ID:*\n${alert.queueId}` },
        { type: 'mrkdwn', text: `*Backlog bytes:*\n${alert.backlogBytes.toLocaleString('en-US')}` },
      ],
    },
    {
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: `Each message exhausted every retry and was dead-lettered. Oldest message: ${oldestMessageTimestamp}${runbook}`,
      },
    },
  ];

  return slackBody(alert.severity, headerText, blocks);
}

function formatDurationSeconds(seconds: number): string {
  const clamped = Math.max(0, Math.round(seconds));
  if (clamped < 60) return `${clamped}s`;
  const minutes = Math.floor(clamped / 60);
  const remSeconds = clamped % 60;
  return remSeconds === 0 ? `${minutes}m` : `${minutes}m ${remSeconds}s`;
}

const PAGES_RUNBOOK_URL = 'https://github.com/Kilo-Org/cloud/blob/main/services/pages/README.md';

function buildPagesHealthSlackMessage(alert: PagesHealthAlertPayload): object {
  const statusLabel = alert.status !== undefined ? `HTTP ${alert.status}` : 'No response';

  if (alert.state === 'recovered') {
    const headerText = ':white_check_mark: RECOVERED — Pages Health Probe Healthy';
    const fields = [
      plainTextField('Target', alert.name),
      plainTextField('Status', statusLabel),
      ...(alert.durationSeconds !== undefined
        ? [{ type: 'mrkdwn', text: `*Downtime:*\n${formatDurationSeconds(alert.durationSeconds)}` }]
        : []),
    ];
    const blocks = [
      headerBlock(alert.severity, headerText),
      { type: 'section', fields },
      {
        type: 'section',
        text: { type: 'mrkdwn', text: `URL: ${escapeSlackText(alert.url)} is healthy again.` },
      },
      ...(alert.severity === 'page'
        ? [
            {
              type: 'section',
              text: {
                type: 'mrkdwn',
                text: `Next step: verify recent STS broker/deploy changes and close any open incident. Runbook: ${PAGES_RUNBOOK_URL}`,
              },
            },
          ]
        : []),
    ];
    const pageBody =
      alert.severity === 'page'
        ? `Affected: ${escapeSlackText(alert.name)} (${escapeSlackText(alert.url)}). Recovered with ${statusLabel}. Next step: verify recent STS broker/deploy changes and close any open incident. Runbook: ${PAGES_RUNBOOK_URL}`
        : undefined;
    return slackBody(alert.severity, headerText, blocks, pageBody);
  }

  const headerText = `${formatSeverityLabel(alert.severity)} — Pages Health Probe Failed`;
  const reason = alert.code ?? 'unhealthy';
  const nextStep = `Next step: curl ${escapeSlackText(alert.url)}, inspect recent deploys and STS SecretsBroker auth logs, and notify the Pages owner. Runbook: ${PAGES_RUNBOOK_URL}`;
  const fields = [
    plainTextField('Target', alert.name),
    plainTextField('Status', statusLabel),
    plainTextField('Reason', reason),
    ...(alert.consecutiveFailures !== undefined
      ? [{ type: 'mrkdwn', text: `*Consecutive failures:*\n${alert.consecutiveFailures}` }]
      : []),
  ];
  const blocks = [
    headerBlock(alert.severity, headerText),
    { type: 'section', fields },
    {
      type: 'section',
      text: { type: 'mrkdwn', text: `URL: ${escapeSlackText(alert.url)}` },
    },
    ...(alert.severity === 'page'
      ? [{ type: 'section', text: { type: 'mrkdwn', text: nextStep } }]
      : []),
  ];
  const pageBody =
    alert.severity === 'page'
      ? `Affected: ${escapeSlackText(alert.name)} (${escapeSlackText(alert.url)}). Status: ${statusLabel}, reason: ${escapeSlackText(reason)}. ${nextStep}`
      : undefined;
  return slackBody(alert.severity, headerText, blocks, pageBody);
}

/**
 * Builds a Slack Block Kit message body for the given alert.
 * Exported for testing.
 */
export function buildSlackMessage(alert: AlertPayload): object {
  switch (alert.alertType) {
    case 'container_capacity':
      return buildContainerAllocationSlackMessage(alert);
    case 'queue_backlog':
      return buildQueueBacklogSlackMessage(alert);
    case 'dead_letter_queue':
      return buildDeadLetterQueueSlackMessage(alert);
    case 'pages_health':
      return buildPagesHealthSlackMessage(alert);
    default:
      return buildSloSlackMessage(alert);
  }
}

// ── Notification delivery ───────────────────────────────────────────────────

export async function sendAlertNotification(
  alert: AlertPayload,
  env: O11ySecretsEnv,
  ctx?: SecretsExecutionContext
): Promise<void> {
  const webhookUrl = await readO11ySecret(
    env,
    alert.severity === 'page' ? 'O11Y_SLACK_WEBHOOK_PAGE' : 'O11Y_SLACK_WEBHOOK_TICKET',
    ctx
  );

  const body = buildSlackMessage(alert);

  const response = await fetch(webhookUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(5_000),
  });

  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`Slack webhook failed (${response.status})`);
  }
}
