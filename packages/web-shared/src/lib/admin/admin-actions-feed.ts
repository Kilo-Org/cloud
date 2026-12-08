import 'server-only';
import { waitUntil } from '@vercel/functions';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import {
  sendAdminSlackNotification,
  type AdminSlackNotification,
} from '@kilocode/web-shared/lib/slack/admin-notifications';
import type { MrkdwnElement } from '@slack/types';
import type { AdminAccessTier } from '@kilocode/web-shared/lib/admin/admin-access-log';
import type { AdminStepUpState } from '@kilocode/web-shared/lib/admin/privileged-access';

/**
 * The `#kilo-admin-actions-feed` Slack channel.
 *
 * Every audited `/admin` mutation posts one structured message here, so a
 * second pair of eyes sees an admin write as it happens instead of finding it
 * in the audit table afterwards. The webhook is a deployment secret
 * (`ADMIN_ACTIONS_FEED_SLACK_WEBHOOK_URL`); when it is unset, or selected from
 * STS before the value is provisioned, every call is a silent no-op, so local,
 * preview and CI runs never need it.
 *
 * Safety:
 * - The post never blocks the mutation. It is queued with `waitUntil`, and
 *   every failure (secret read, network, Slack 5xx) is caught and logged as one
 *   structured line, so a Slack outage cannot fail or slow a `/admin` write.
 * - The payload carries only operational fields. It never carries the actor's
 *   email, the entry `message`, entry `metadata`, a cookie, a request body or a
 *   secret, or a raw source IP address. The network verdict is reported, never
 *   the address. Target ids are included only when they are a canonical UUID
 *   (never a free-form request value such as a model name), and the route is
 *   only a tRPC procedure path or a static REST template, never a concrete
 *   request pathname. The step-up entry names the proof's status, verification
 *   time and action class; the proof row id stays out of a shared channel,
 *   because a session-bound proof id is a correlation handle and the timestamp
 *   already ties the post to the audit row.
 */

export const ADMIN_ACTIONS_FEED_WEBHOOK_SECRET = 'ADMIN_ACTIONS_FEED_SLACK_WEBHOOK_URL';

/** How many target ids a bulk message lists; the count is always exact. */
const MAX_LISTED_TARGETS = 10;

/**
 * A target id reaches Slack only when it is one of the database's canonical
 * UUIDs. A declarative target read from request input (a model name, a slug,
 * free text) is therefore omitted, while the target type still names the kind.
 */
const CANONICAL_TARGET_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The route reaches Slack only when it is a static identifier: a tRPC procedure
 * path (`admin.users.resetAPIKey`) or a REST template with a parameter segment
 * (`/admin/api/users/[id]/reset`). A concrete pathname can carry a user id or a
 * free-form segment, so it is omitted instead.
 */
const TRPC_ROUTE = /^[a-z][a-zA-Z0-9]*(\.[a-zA-Z][a-zA-Z0-9]*)+$/;
const TEMPLATED_ROUTE = /^\/[A-Za-z0-9._~\-\/[\]]*\[[a-zA-Z][a-zA-Z0-9]*\][A-Za-z0-9._~\-\/[\]]*$/;

function safeTargetIds(ids: readonly (string | null)[]): string[] {
  return ids.filter((id): id is string => id !== null && CANONICAL_TARGET_ID.test(id));
}

function safeRoute(route: string | null): string | null {
  if (route === null) return null;
  return TRPC_ROUTE.test(route) || TEMPLATED_ROUTE.test(route) ? route : null;
}

export type AdminActionsFeedStepUp = {
  status: AdminStepUpState['status'];
  /** Present for `fresh`, `expired` and `revoked` states only. */
  verifiedAt: string | null;
  /** The action class the admitted step-up decision covered, when one was measured. */
  actionClass: string | null;
};

/** What the audit layer hands the feed; it never carries free text or metadata. */
export type AdminActionsFeedInput = {
  actor: {
    id: string;
    tier: AdminAccessTier;
    authVia: 'token' | 'session';
    tokenSource: string | null;
  };
  action: string;
  outcome: 'success' | 'failure';
  /** The stable failure code, never an error message. */
  errorCode: string | null;
  targetType: string | null;
  /** One id per recorded entry, in entry order; `null` where an entry named none. */
  targetIds: readonly (string | null)[];
  persisted: boolean;
  networkDecision: 'allowed' | 'denied' | null;
  stepUp: AdminActionsFeedStepUp | null;
  route: string | null;
  timestamp?: string;
};

/** The message body posted to the channel: every field is safe to read there. */
export type AdminActionsFeedPayload = {
  event: 'admin_action_feed';
  timestamp: string;
  actor: AdminActionsFeedInput['actor'];
  action: string;
  outcome: 'allowed' | 'denied';
  errorCode: string | null;
  target: {
    type: string | null;
    id: string | null;
    ids: string[] | null;
    count: number;
  };
  networkDecision: 'allowed' | 'denied' | null;
  stepUp: AdminActionsFeedStepUp | null;
  route: string | null;
  persisted: boolean;
};

/** One audit call's feed payload, with only the listed operational fields. */
export function adminActionsFeedPayload(input: AdminActionsFeedInput): AdminActionsFeedPayload {
  const ids = safeTargetIds(input.targetIds);
  const sharedId = ids.length === 1 && ids.length === input.targetIds.length ? ids[0] : null;
  const listed = ids.length > MAX_LISTED_TARGETS ? ids.slice(0, MAX_LISTED_TARGETS) : ids;
  return {
    event: 'admin_action_feed',
    timestamp: input.timestamp ?? new Date().toISOString(),
    actor: { ...input.actor },
    action: input.action,
    outcome: input.outcome === 'success' ? 'allowed' : 'denied',
    errorCode: input.errorCode,
    target: {
      type: input.targetType,
      id: sharedId,
      ids: sharedId === null && listed.length > 0 ? listed : null,
      count: input.targetIds.length,
    },
    networkDecision: input.networkDecision,
    stepUp: input.stepUp,
    route: safeRoute(input.route),
    persisted: input.persisted,
  };
}

function stepUpText(stepUp: AdminActionsFeedPayload['stepUp']): string {
  if (stepUp === null) return 'not applicable';
  return stepUp.verifiedAt === null
    ? stepUp.status
    : `${stepUp.status} (verified ${stepUp.verifiedAt})`;
}

function targetText(target: AdminActionsFeedPayload['target']): string {
  const type = target.type ?? 'resource';
  if (target.id !== null) return `${type} ${target.id}`;
  const count = target.count === 1 ? '1 target' : `${target.count} targets`;
  if (target.ids === null) return `${type} (${count})`;
  const omitted = target.count - target.ids.length;
  const listed = target.ids.join(', ');
  return `${type} ${listed}${omitted > 0 ? ` (+${omitted} more)` : ''}`;
}

/** The Slack fallback text and Block Kit fields, built from the payload alone. */
export function adminActionsFeedMessage(payload: AdminActionsFeedPayload): AdminSlackNotification {
  const outcome = payload.outcome === 'allowed' ? 'allowed' : 'DENIED';
  const summary = `Admin action ${outcome}: ${payload.action} by ${payload.actor.id}`;
  const failure = payload.errorCode === null ? '' : ` (${payload.errorCode})`;
  const text = [
    `${summary}${failure}`,
    `target: ${targetText(payload.target)}`,
    `network: ${payload.networkDecision ?? 'not measured'}`,
    `step-up: ${stepUpText(payload.stepUp)}`,
    `route: ${payload.route ?? 'unrecorded'}`,
    `persisted: ${payload.persisted ? 'yes' : 'no'}`,
    `time: ${payload.timestamp}`,
  ].join('\n');
  const stepUpVerifiedAt = payload.stepUp?.verifiedAt ?? null;
  const fields: MrkdwnElement[] = [
    { type: 'mrkdwn', text: `*Actor*\n${payload.actor.id} (${payload.actor.tier})` },
    { type: 'mrkdwn', text: `*Auth*\n${payload.actor.authVia}` },
    { type: 'mrkdwn', text: `*Target*\n${targetText(payload.target)}` },
    { type: 'mrkdwn', text: `*Network*\n${payload.networkDecision ?? 'not measured'}` },
    {
      type: 'mrkdwn',
      text: `*Step-up*\n${payload.stepUp === null ? 'not applicable' : payload.stepUp.status}`,
    },
    ...(stepUpVerifiedAt === null
      ? []
      : [{ type: 'mrkdwn' as const, text: `*Step-up verified*\n${stepUpVerifiedAt}` }]),
    { type: 'mrkdwn', text: `*Route*\n${payload.route ?? 'unrecorded'}` },
    { type: 'mrkdwn', text: `*Audit row*\n${payload.persisted ? 'stored' : 'not stored'}` },
  ];
  return {
    text,
    blocks: [
      {
        type: 'header',
        text: {
          type: 'plain_text',
          text: `Admin action ${outcome}: ${payload.action}`,
          emoji: false,
        },
      },
      { type: 'section', fields },
      { type: 'context', elements: [{ type: 'mrkdwn', text: payload.timestamp }] },
    ],
    unfurl_links: false,
    unfurl_media: false,
  };
}

export type AdminActionsFeedSink = (payload: AdminActionsFeedPayload) => void | Promise<void>;

/** A failure kind and upstream status only: the webhook URL never leaves the sender. */
function reportFeedFailure(error: unknown): void {
  const detail =
    error instanceof Error
      ? {
          kind: 'kind' in error ? String(error.kind) : error.name,
          status: 'status' in error ? (error.status ?? null) : null,
        }
      : { kind: typeof error, status: null };
  console.error(JSON.stringify({ event: 'admin_actions_feed_failed', ...detail }));
}

/**
 * Posts one payload, or does nothing when the webhook is unset. Never throws:
 * the caller is recording an action that already happened.
 */
export async function sendAdminActionsFeed(payload: AdminActionsFeedPayload): Promise<void> {
  let webhookUrl: string;
  try {
    webhookUrl = await readServerSecret(ADMIN_ACTIONS_FEED_WEBHOOK_SECRET);
  } catch {
    // Selected from STS but not provisioned yet: a deployment before the secret
    // exists is safe, and the channel simply stays empty.
    return;
  }
  if (!webhookUrl.trim()) return;
  try {
    await sendAdminSlackNotification(adminActionsFeedMessage(payload), {
      webhookName: ADMIN_ACTIONS_FEED_WEBHOOK_SECRET,
    });
  } catch (error) {
    reportFeedFailure(error);
  }
}

const defaultSink: AdminActionsFeedSink = sendAdminActionsFeed;

let currentSink: AdminActionsFeedSink = defaultSink;

/** Test-only seam; pass `null` to restore the production sink. */
export function setAdminActionsFeedSinkForTest(sink: AdminActionsFeedSink | null): void {
  currentSink = sink ?? defaultSink;
}

/**
 * Queues one feed post without blocking the mutation. The sink starts
 * synchronously, so a test sees the call; the request context holds the
 * returned promise to finish after the response, and any rejection is caught.
 */
export function queueAdminActionsFeed(payload: AdminActionsFeedPayload): void {
  let pending: Promise<void>;
  try {
    pending = Promise.resolve(currentSink(payload));
  } catch (error) {
    reportFeedFailure(error);
    return;
  }
  const caught = pending.catch((error: unknown) => {
    reportFeedFailure(error);
  });
  try {
    // Outside a Vercel request this returns undefined; the promise still runs.
    waitUntil(caught);
  } catch {
    // A non-promise was never passed; nothing else can fail here.
  }
}
