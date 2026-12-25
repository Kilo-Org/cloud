import {
  UserDeletionRequestStatus,
  UserDeletionStepKey,
  UserDeletionStepStatus,
} from '@kilocode/db/schema-types';
import { humanizeToken } from '@/lib/admin/queue-format';
import { UserDeletionPhase } from '@/lib/user/deletion-queue/deletion-catalog';
import {
  DELETION_QUEUE_TAB_VALUES,
  type DeletionQueueTab,
} from '@/lib/user/deletion-queue/deletion-types';

export { formatTimestamp, formatAge, humanizeToken } from '@/lib/admin/queue-format';
export { DELETION_QUEUE_TAB_VALUES };
export type { DeletionQueueTab };

export const STEP_LABELS: Record<UserDeletionStepKey, { label: string; description: string }> = {
  kiloclaw_destroy: {
    label: 'KiloClaw',
    description: 'Destroy instances owned by this user',
  },
  customerio: {
    label: 'Customer.io',
    description: 'Remove the person from messaging',
  },
  cli_v1_blobs: {
    label: 'CLI v1',
    description: 'Delete leftover CLI v1 session blobs',
  },
  cli_v2_sessions: {
    label: 'CLI sessions',
    description: 'Delete CLI v2 sessions via ingest',
  },
  usage_prompt_prefixes: {
    label: 'Usage prompts',
    description: 'Scrub user and system prompt prefixes from usage metadata',
  },
  posthog: {
    label: 'PostHog',
    description: 'Delete the person and related events',
  },
  substack: {
    label: 'Substack',
    description: 'Remove the exact-match subscriber',
  },
  iterable: {
    label: 'Iterable',
    description: 'Submit GDPR forget request (delete and suppress)',
  },
  kfactory: {
    label: 'Factory',
    description: 'Delete user-owned Factory records and private blobs',
  },
  api_request_logs: {
    label: 'API request logs',
    description: 'Delete API request log rows and stored request and response bodies',
  },
  anonymize: {
    label: 'Cloud user',
    description: 'Anonymize the Cloud account',
  },
  pylon_reply: {
    label: 'Pylon reply',
    description: 'Ticket reply. Not sent when there is no Pylon ticket.',
  },
  pylon_finalize: {
    label: 'Pylon finalize',
    description: 'Tag delete-complete and close the ticket. Not used without a Pylon ticket.',
  },
  completion_email: {
    label: 'Completion email',
    description: 'Direct email. Not sent when a Pylon ticket exists.',
  },
  pylon_contact: {
    label: 'Pylon delete',
    description: 'Delete the Pylon contact',
  },
  csa_support_db: {
    label: 'CSA support DB (retired)',
    description: 'Retired integration. This legacy task does not block deletion completion.',
  },
};

function lookupStepLabels(stepKey: string) {
  return Object.hasOwn(STEP_LABELS, stepKey)
    ? STEP_LABELS[stepKey as UserDeletionStepKey]
    : undefined;
}

export function deletionStepLabel(stepKey: string): string {
  return lookupStepLabels(stepKey)?.label ?? humanizeToken(stepKey);
}

export type DeletionProgressKind = 'finished' | 'stuck' | 'current' | 'idle';

export function deletionPreflightProgress(request: {
  status: string;
  preflightAttentionCode: string | null;
}): DeletionProgressKind {
  if (request.status === UserDeletionRequestStatus.Pending) {
    return request.preflightAttentionCode ? 'stuck' : 'current';
  }
  if (request.status === UserDeletionRequestStatus.Cancelled) return 'idle';
  return 'finished';
}

export function deletionStepDescription(stepKey: string): string {
  return lookupStepLabels(stepKey)?.description ?? '';
}

export type DeletionNotifyChannel = 'pylon' | 'email' | 'none';

const USED_NOTIFY_STATUSES: ReadonlySet<string> = new Set([
  UserDeletionStepStatus.Succeeded,
  UserDeletionStepStatus.ManuallyVerified,
  UserDeletionStepStatus.Running,
  UserDeletionStepStatus.NeedsAttention,
  UserDeletionStepStatus.ManualActionRequired,
  UserDeletionStepStatus.RetryWait,
]);

export function deletionNotifyChannel(input: {
  pylonTicket: string | null;
  tasks: readonly { stepKey: string; status: string }[];
}): DeletionNotifyChannel {
  const reply = input.tasks.find(task => task.stepKey === UserDeletionStepKey.PylonReply);
  const email = input.tasks.find(task => task.stepKey === UserDeletionStepKey.CompletionEmail);
  if (!reply && !email) return 'none';
  if (input.pylonTicket) return 'pylon';
  if (email?.status === UserDeletionStepStatus.NotApplicable && reply) return 'pylon';
  if (reply?.status === UserDeletionStepStatus.NotApplicable && email) return 'email';
  if (reply && USED_NOTIFY_STATUSES.has(reply.status)) return 'pylon';
  if (email && USED_NOTIFY_STATUSES.has(email.status)) return 'email';
  return 'email';
}

const NOTIFICATION_STEP_KEYS: ReadonlySet<string> = new Set([
  UserDeletionStepKey.PylonReply,
  UserDeletionStepKey.PylonFinalize,
  UserDeletionStepKey.CompletionEmail,
]);

export function deletionNotifyStepSkipped(
  stepKey: string,
  channel: DeletionNotifyChannel
): boolean {
  if (channel === 'none') return NOTIFICATION_STEP_KEYS.has(stepKey);
  if (channel === 'pylon') return stepKey === UserDeletionStepKey.CompletionEmail;
  return (
    stepKey === UserDeletionStepKey.PylonReply || stepKey === UserDeletionStepKey.PylonFinalize
  );
}

export type DeletionProgressTask = {
  stepKey: string;
  phase: UserDeletionPhase;
  status: string;
  unlocked: boolean;
};

export type DeletionProgressGroup<T extends DeletionProgressTask = DeletionProgressTask> = {
  phase: UserDeletionPhase;
  label: string;
  hint: string;
  tasks: T[];
};

const PROGRESS_PHASE_META: Record<UserDeletionPhase, { label: string; hint: string }> = {
  [UserDeletionPhase.Teardown]: { label: 'Cleanup', hint: 'Can run together' },
  [UserDeletionPhase.Anonymize]: { label: 'Cloud user', hint: 'After cleanup finishes' },
  [UserDeletionPhase.Finalize]: {
    label: 'Finalize',
    hint: 'After cleanup and Cloud user',
  },
};

export function buildDeletionProgressGroups<T extends DeletionProgressTask>(
  tasks: readonly T[],
  notifyChannel: DeletionNotifyChannel
): DeletionProgressGroup<T>[] {
  const byPhase = new Map<UserDeletionPhase, T[]>();
  for (const task of tasks) {
    if (deletionNotifyStepSkipped(task.stepKey, notifyChannel)) continue;
    const existing = byPhase.get(task.phase) ?? [];
    existing.push(task);
    byPhase.set(task.phase, existing);
  }
  return (Object.values(UserDeletionPhase) as UserDeletionPhase[]).flatMap(phase => {
    const phaseTasks = byPhase.get(phase);
    if (!phaseTasks?.length) return [];
    return [{ phase, ...PROGRESS_PHASE_META[phase], tasks: phaseTasks }];
  });
}

export function deletionStepCountLabel(stepKey: string, count: number): string {
  switch (stepKey) {
    case UserDeletionStepKey.UsagePromptPrefixes:
      return `${count} scrubbed`;
    case UserDeletionStepKey.KiloclawDestroy:
      return `${count} destroyed`;
    case UserDeletionStepKey.Customerio:
    case UserDeletionStepKey.Substack:
      return `${count} removed`;
    default:
      return `${count} deleted`;
  }
}

export function deletionStepProgressLabel(
  stepKey: string,
  processedCount: number,
  scannedCount = 0
): string | null {
  const parts: string[] = [];
  if (processedCount > 0) parts.push(deletionStepCountLabel(stepKey, processedCount));
  if (scannedCount > 0) parts.push(`${scannedCount} scanned`);
  return parts.length > 0 ? parts.join(' · ') : null;
}

export function formatActivityDetail(item: {
  stepKey: string | null;
  details: {
    processedCount: number | null;
    scannedCount?: number | null;
    errorCode: string | null;
    httpStatusClass?: string | null;
  };
}): string {
  const count =
    item.stepKey && item.details.processedCount != null
      ? deletionStepCountLabel(item.stepKey, item.details.processedCount)
      : null;
  const scanned = item.details.scannedCount != null ? `${item.details.scannedCount} scanned` : null;
  return (
    [
      item.stepKey ? deletionStepLabel(item.stepKey) : null,
      count,
      scanned,
      item.details.errorCode,
      item.details.httpStatusClass,
    ]
      .filter(Boolean)
      .join(' · ') || '—'
  );
}

export function shortId(id: string): string {
  return id.length > 8 ? `${id.slice(0, 8)}…` : id;
}

const DEFAULT_STATUS_BADGE_CLASS = 'border-border bg-secondary text-secondary-foreground';

export const STATUS_BADGE_CLASSES: Record<
  UserDeletionRequestStatus | UserDeletionStepStatus,
  string
> = {
  pending: DEFAULT_STATUS_BADGE_CLASS,
  [UserDeletionRequestStatus.InProgress]:
    'border-status-info-border bg-status-info-surface text-status-info',
  [UserDeletionRequestStatus.Finalizing]:
    'border-status-info-border bg-status-info-surface text-status-info',
  [UserDeletionRequestStatus.Completed]:
    'border-status-success-border bg-status-success-surface text-status-success',
  [UserDeletionRequestStatus.Cancelled]:
    'border-status-destructive-border bg-status-destructive-surface text-status-destructive',
  [UserDeletionStepStatus.Running]:
    'border-status-info-border bg-status-info-surface text-status-info',
  [UserDeletionStepStatus.RetryWait]:
    'border-status-warning-border bg-status-warning-surface text-status-warning',
  [UserDeletionStepStatus.NeedsAttention]:
    'border-status-destructive-border bg-status-destructive-surface text-status-destructive',
  [UserDeletionStepStatus.ManualActionRequired]:
    'border-status-warning-border bg-status-warning-surface text-status-warning',
  [UserDeletionStepStatus.Succeeded]:
    'border-status-success-border bg-status-success-surface text-status-success',
  [UserDeletionStepStatus.NotApplicable]:
    'border-status-success-border bg-status-success-surface text-status-success',
  [UserDeletionStepStatus.ManuallyVerified]:
    'border-status-success-border bg-status-success-surface text-status-success',
};

export function statusBadgeClass(status: string): string {
  return Object.hasOwn(STATUS_BADGE_CLASSES, status)
    ? STATUS_BADGE_CLASSES[status as keyof typeof STATUS_BADGE_CLASSES]
    : DEFAULT_STATUS_BADGE_CLASS;
}

export const DELETION_QUEUE_TAB_LABELS: Record<DeletionQueueTab, string> = {
  open: 'Open',
  needs_attention: 'Needs attention',
  rate_limited: 'Rate limited',
  in_progress: 'In progress',
  completed: 'Completed',
  cancelled: 'Cancelled',
};

export const DELETION_QUEUE_TABS: Array<{ value: DeletionQueueTab; label: string }> =
  DELETION_QUEUE_TAB_VALUES.map(value => ({
    value,
    label: DELETION_QUEUE_TAB_LABELS[value],
  }));

export function parseDeletionQueueTab(value: string | null): DeletionQueueTab {
  if (value === 'manual_action') return 'needs_attention';
  return value !== null && (DELETION_QUEUE_TAB_VALUES as readonly string[]).includes(value)
    ? (value as DeletionQueueTab)
    : 'open';
}

const EMAIL_EXTRACT = /[^\s@,;()<>"[\]{}]+@[^\s@,;()<>"[\]{}]+\.[A-Za-z]{2,}/g;
const PYLON_URL =
  /(?:https?:\/\/app\.usepylon\.com[^\s]*\/issues\/|issues\/)(iss_[a-zA-Z0-9]+|\d+)/i;
const PYLON_TICKET = /(?:^|[\s#(,])(\d{1,8}|iss_[a-zA-Z0-9]+)(?:[\s),;]|$)/i;

export function parseHistoricalDeletionUserIds(text: string): string[] {
  return [
    ...new Set(
      text
        .split(/\r?\n/)
        .map(line => line.trim())
        .filter(Boolean)
    ),
  ];
}

export function parseDeletionEntries(text: string): Array<{ email: string; pylonTicket?: string }> {
  const segments = text
    .split(/\r?\n/)
    .flatMap(line => line.split(/[,;]+/))
    .map(segment => segment.trim())
    .filter(Boolean);

  const entries: Array<{ email: string; pylonTicket?: string }> = [];
  for (const segment of segments) {
    const emailMatches = segment.match(EMAIL_EXTRACT) ?? [];
    const urlMatch = segment.match(PYLON_URL);
    const ticket = urlMatch?.[1]?.trim() || segment.match(PYLON_TICKET)?.[1]?.trim();
    if (emailMatches.length > 1) continue;
    const email = emailMatches[0]?.trim() ?? '';
    const leftover = leftoverAfterExtract(segment, email, ticket, urlMatch?.[0]);
    if (!email && leftover) {
      entries.push(ticket ? { email: leftover, pylonTicket: ticket } : { email: leftover });
      continue;
    }
    if (!email && !ticket) continue;
    if (!email) {
      entries.push({ email: '', pylonTicket: ticket });
      continue;
    }
    entries.push(ticket ? { email, pylonTicket: ticket } : { email });
  }
  return entries;
}

function leftoverAfterExtract(
  segment: string,
  email: string,
  ticket: string | undefined,
  urlMatch: string | undefined
): string {
  let rest = segment;
  if (email) rest = rest.split(email).join(' ');
  if (urlMatch) rest = rest.split(urlMatch).join(' ');
  if (ticket) {
    rest = rest.split(`#${ticket}`).join(' ');
    rest = rest.split(ticket).join(' ');
  }
  return rest.replace(/[\s,;()]+/g, ' ').trim();
}
