import { USER_DELETION_KILOCODE_APP_EMAIL } from '@kilocode/web-shared/lib/user/deletion-queue/deletion-constants';
import {
  isBlockedDeletionTargetEmail,
  isInternalOrRelayEmail,
  normalizeDeletionEmail,
} from '@/lib/user/deletion-queue/deletion-intake';
import {
  fetchPylonIssueForPreflight,
  fetchPylonIssueMessagesForPreflight,
  type PylonMessageForPreflight,
} from '@/lib/user/deletion-queue/handlers/pylon-client';

export type TicketEmailResolution =
  | { kind: 'resolved'; email: string }
  | { kind: 'attention'; code: string }
  | { kind: 'retryable' };

export async function resolveTicketEmail(ticket: string): Promise<TicketEmailResolution> {
  const issueResult = await fetchPylonIssueForPreflight(ticket);
  if (issueResult.kind !== 'ok') {
    return issueResult.kind === 'retryable'
      ? { kind: 'retryable' }
      : { kind: 'attention', code: issueResult.code };
  }

  const issue = issueResult.value;
  const hasDeleteReady = issue.tags.some(tag => tag.trim().toLowerCase() === 'delete-ready');
  if (!hasDeleteReady) {
    return { kind: 'attention', code: 'delete_ready_missing' };
  }

  const messagesResult = await fetchPylonIssueMessagesForPreflight(issue.id);
  if (messagesResult.kind !== 'ok') {
    return messagesResult.kind === 'retryable'
      ? { kind: 'retryable' }
      : { kind: 'attention', code: messagesResult.code };
  }

  const resolved = customerEmailFromPylonIssue(issue.requesterEmail, messagesResult.value);
  if (resolved.kind !== 'resolved') return resolved;
  if (isBlockedDeletionTargetEmail(resolved.email)) {
    return { kind: 'attention', code: 'relay_or_internal_email' };
  }
  return resolved;
}

export function customerEmailFromPylonIssue(
  requesterEmail: string | null,
  messages: PylonMessageForPreflight[]
): TicketEmailResolution {
  if (requesterEmail && !isBareEmailAddress(requesterEmail)) {
    return { kind: 'attention', code: 'ticket_unresolved' };
  }
  const requester = requesterEmail ? normalizeDeletionEmail(requesterEmail) : '';

  const appRelay = firstMessageAppRelayReplyToEmail(requester, messages);
  if (appRelay.kind !== 'absent') return appRelay;

  const messageEmail: ExternalEmailResult =
    requester && !isInternalOrRelayEmail(requester)
      ? { kind: 'resolved', email: requester }
      : requesterEmailFromMessages(messages);
  if (messageEmail.kind !== 'resolved') {
    return { kind: 'attention', code: 'ticket_unresolved' };
  }
  return { kind: 'resolved', email: normalizeDeletionEmail(messageEmail.email) };
}

function firstMessageAppRelayReplyToEmail(
  requester: string,
  messages: PylonMessageForPreflight[]
): TicketEmailResolution | { kind: 'absent' } {
  if (requester !== USER_DELETION_KILOCODE_APP_EMAIL) return { kind: 'absent' };

  const firstMessage = messages[0];
  const emailInfo = firstMessage?.emailInfo;
  if (!emailInfo) return { kind: 'absent' };

  const fromEmail = bareEmailValue(emailInfo.from_email);
  if (fromEmail !== USER_DELETION_KILOCODE_APP_EMAIL) {
    return { kind: 'absent' };
  }

  const rawToEmails = emailInfo.to_emails;
  const toEntries = Array.isArray(rawToEmails)
    ? rawToEmails
    : typeof rawToEmails === 'string'
      ? [rawToEmails]
      : [];
  if (toEntries.length === 0) return { kind: 'absent' };
  for (const entry of toEntries) {
    if (bareEmailValue(entry) !== USER_DELETION_KILOCODE_APP_EMAIL) {
      return { kind: 'absent' };
    }
  }

  const replyToEmails = replyToEmailsFromMessage(firstMessage);
  if (replyToEmails.length === 1 && replyToEmails[0]) {
    return { kind: 'resolved', email: replyToEmails[0] };
  }
  if (replyToEmails.length > 1) {
    return { kind: 'attention', code: 'app_relay_reply_to_ambiguous' };
  }
  return { kind: 'attention', code: 'app_relay_reply_to_missing' };
}

function replyToEmailsFromMessage(message: PylonMessageForPreflight): string[] {
  const emailInfo = message.emailInfo;
  if (!emailInfo) return [];
  return [
    ...new Set(
      [
        ...emailCandidates(emailInfo.reply_to_email),
        ...emailCandidates(emailInfo.reply_to_emails),
        ...emailCandidates(emailInfo.reply_to),
        ...emailCandidates(emailInfo['reply-to']),
      ].filter(email => !isInternalOrRelayEmail(email))
    ),
  ];
}

type ExternalEmailResult =
  | { kind: 'resolved'; email: string }
  | { kind: 'absent' }
  | { kind: 'unresolved' };

function requesterEmailFromMessages(messages: PylonMessageForPreflight[]): ExternalEmailResult {
  for (const message of messages) {
    const result = externalEmailFromMessage(message);
    if (result.kind === 'resolved') return result;
    if (result.kind === 'unresolved') return result;
  }
  return { kind: 'absent' };
}

function externalEmailFromMessage(message: PylonMessageForPreflight): ExternalEmailResult {
  const fromEmail = bareEmailValue(message.emailInfo?.from_email);
  if (fromEmail && isInternalOrRelayEmail(fromEmail)) {
    const rawToEmails = message.emailInfo?.to_emails;
    if (Array.isArray(rawToEmails)) {
      const externalEmails = new Set<string>();
      for (const entry of rawToEmails) {
        const email = bareEmailValue(entry);
        if (!email) return { kind: 'unresolved' };
        if (!isInternalOrRelayEmail(email)) externalEmails.add(email);
      }
      if (externalEmails.size > 1) return { kind: 'unresolved' };
      if (externalEmails.size === 1) {
        return { kind: 'resolved', email: [...externalEmails][0] };
      }
    } else if (rawToEmails !== undefined && rawToEmails !== null) {
      return { kind: 'unresolved' };
    }
  }

  for (const value of [
    message.authorContactEmail,
    message.emailInfo?.from_email,
    message.authorUserEmail,
  ]) {
    const email = bareEmailValue(value);
    if (email && !isInternalOrRelayEmail(email)) return { kind: 'resolved', email };
  }
  return { kind: 'absent' };
}

function bareEmailValue(value: unknown): string | undefined {
  if (typeof value !== 'string' || !isBareEmailAddress(value)) return undefined;
  return value.toLowerCase();
}

function emailCandidates(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(emailCandidates);
  if (typeof value !== 'string') return [];
  return [
    ...value
      .trim()
      .toLowerCase()
      .matchAll(/[^\s<>,;]+@[^\s<>,;]+\.[^\s<>,;]+/g),
  ]
    .map(match => match[0])
    .filter(isEmailInput);
}

function isEmailInput(input: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(input.trim().toLowerCase());
}

function isBareEmailAddress(input: string): boolean {
  return (
    input.length > 0 &&
    !/\s/.test(input) &&
    /^[^\s@<>"',;()]+@[^\s@<>"',;()]+\.[^\s@<>"',;()]+$/.test(input)
  );
}
