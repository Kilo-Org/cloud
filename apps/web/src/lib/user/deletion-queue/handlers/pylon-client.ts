import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import {
  USER_DELETION_PROVIDER_TIMEOUT_MS,
  USER_DELETION_PYLON_API_BASE,
} from '@kilocode/web-shared/lib/user/deletion-queue/deletion-constants';
import type {
  DeletionHandlerContext,
  DeletionHandlerOutcome,
} from '@/lib/user/deletion-queue/deletion-types';
import { isInternalOrRelayEmail } from '@/lib/user/deletion-queue/deletion-intake';
import {
  classifyResponse,
  configurationMissing,
  deletionFetch,
  isRecord,
  readJsonUnknown,
} from '@/lib/user/deletion-queue/handlers/common';

export function pylonHost(): string {
  const configured = getEnvVariable('PYLON_HOST').trim().replace(/\/$/, '');
  return configured || USER_DELETION_PYLON_API_BASE;
}

export async function pylonConfig(): Promise<{ apiKey: string } | DeletionHandlerOutcome> {
  const apiKey = (await readServerSecret('PYLON_API_KEY').catch(() => '')).trim();
  if (!apiKey) return configurationMissing();
  return { apiKey };
}

export function pylonHeaders(apiKey: string): Record<string, string> {
  return {
    Authorization: `Bearer ${apiKey}`,
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };
}

export async function pylonRequest(
  context: DeletionHandlerContext,
  apiKey: string,
  path: string,
  init?: RequestInit
): Promise<{ response: Response } | { outcome: DeletionHandlerOutcome }> {
  return deletionFetch(context, `${pylonHost()}${path}`, {
    ...init,
    headers: { ...pylonHeaders(apiKey), ...init?.headers },
  });
}

export function pylonData(payload: unknown): unknown {
  return isRecord(payload) && 'data' in payload ? payload.data : payload;
}

export async function pylonJson(
  response: Response
): Promise<{ payload: unknown } | { outcome: DeletionHandlerOutcome }> {
  if (!response.ok) return { outcome: classifyResponse(response) };
  return { payload: await readJsonUnknown(response) };
}

export function normalizePylonTicket(ref: string): string {
  return ref.trim().replace(/^#/, '').trim();
}

export async function addPylonIssueTag(
  context: DeletionHandlerContext,
  apiKey: string,
  issueId: string,
  tag: string
): Promise<{ issue: Record<string, unknown> } | { outcome: DeletionHandlerOutcome }> {
  const normalizedTag = tag.trim();
  if (!normalizedTag) {
    return { outcome: { kind: 'needs_attention', errorCode: 'pylon_tag_invalid' } };
  }

  const issueResult = await pylonRequest(context, apiKey, `/issues/${encodeURIComponent(issueId)}`);
  if ('outcome' in issueResult) return issueResult;
  const issueJson = await pylonJson(issueResult.response);
  if ('outcome' in issueJson) return issueJson;
  const data = pylonData(issueJson.payload);
  if (!isRecord(data)) {
    return { outcome: { kind: 'needs_attention', errorCode: 'pylon_issue_unparsed' } };
  }

  const tags = Array.isArray(data.tags)
    ? data.tags.filter((value): value is string => typeof value === 'string')
    : [];
  if (tags.includes(normalizedTag)) return { issue: data };

  const patch = await pylonRequest(context, apiKey, `/issues/${encodeURIComponent(issueId)}`, {
    method: 'PATCH',
    body: JSON.stringify({ tags: [...tags, normalizedTag] }),
  });
  if ('outcome' in patch) return patch;
  if (!patch.response.ok) return { outcome: classifyResponse(patch.response) };
  const patchedJson = await pylonJson(patch.response);
  if ('outcome' in patchedJson) return patchedJson;
  const patched = pylonData(patchedJson.payload);
  if (!isRecord(patched) || !Array.isArray(patched.tags) || !patched.tags.includes(normalizedTag)) {
    return {
      outcome: { kind: 'retry', errorCode: 'pylon_tag_unconfirmed', httpStatusClass: 'error' },
    };
  }
  return { issue: patched };
}

function trimmedNonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed || null;
}

function pylonEmailList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const emails: string[] = [];
  for (const entry of value) {
    const email = trimmedNonEmptyString(entry);
    if (email) emails.push(email);
  }
  return emails;
}

export type PylonExternalEmailResult =
  | { kind: 'resolved'; email: string }
  | { kind: 'absent' }
  | { kind: 'unresolved' };

export type ExtractPylonExternalEmailOptions = {
  normalizeEmail: (value: unknown) => string | null | undefined;
  relayRecipients: 'first' | 'unique';
};

export type PylonExternalEmailMessage = {
  fromEmail: unknown;
  toEmails: unknown;
  contactEmail: unknown;
  authorUserEmail: unknown;
};

export function extractPylonExternalEmail(
  message: PylonExternalEmailMessage,
  options: ExtractPylonExternalEmailOptions
): PylonExternalEmailResult {
  const { normalizeEmail, relayRecipients } = options;
  const fromEmail = normalizeEmail(message.fromEmail);
  if (fromEmail && isInternalOrRelayEmail(fromEmail)) {
    const rawToEmails = message.toEmails;
    if (Array.isArray(rawToEmails)) {
      let uniqueExternal: string | undefined;
      for (const entry of rawToEmails) {
        const email = normalizeEmail(entry);
        if (!email) {
          if (relayRecipients === 'unique') return { kind: 'unresolved' };
          continue;
        }
        if (isInternalOrRelayEmail(email)) continue;
        if (relayRecipients === 'first') return { kind: 'resolved', email };
        if (uniqueExternal === undefined) uniqueExternal = email;
        else if (uniqueExternal !== email) return { kind: 'unresolved' };
      }
      if (uniqueExternal !== undefined) return { kind: 'resolved', email: uniqueExternal };
    } else if (relayRecipients === 'unique' && rawToEmails !== undefined && rawToEmails !== null) {
      return { kind: 'unresolved' };
    }
  }

  for (const value of [message.contactEmail, message.fromEmail, message.authorUserEmail]) {
    const email = normalizeEmail(value);
    if (email && !isInternalOrRelayEmail(email)) return { kind: 'resolved', email };
  }
  return { kind: 'absent' };
}

export type PylonIssue = {
  id: string;
  tags: string[];
  requesterEmail: string | null;
};

export type PylonMessage = {
  id: string;
  isPrivate: boolean;
  html: string | null;
  timestamp: string | null;
  threadId: string | null;
  authorUserId: string | null;
  authorUserEmail: string | null;
  toEmails: string[];
  ccEmails: string[];
  bccEmails: string[];
  contactEmail: string | null;
  fromEmail: string | null;
  emailInfo: Record<string, unknown> | null;
};

export type PylonIssueForPreflight = Pick<PylonIssue, 'id' | 'tags' | 'requesterEmail'>;

export type PylonMessageForPreflight = Pick<
  PylonMessage,
  'emailInfo' | 'authorUserEmail' | 'timestamp'
> & {
  authorContactEmail: string | null;
};

export type PylonPreflightFetchResult<T> =
  | { kind: 'ok'; value: T }
  | { kind: 'retryable'; status: number | null }
  | { kind: 'attention'; code: string };

export function parsePylonIssue(payload: unknown, requestedIssueId: string): PylonIssue | null {
  const data = pylonData(payload);
  if (!isRecord(data)) return null;
  const id = trimmedNonEmptyString(data.id) ?? trimmedNonEmptyString(requestedIssueId);
  if (!id) return null;
  const requester = isRecord(data.requester) ? data.requester : null;
  return {
    id,
    tags: Array.isArray(data.tags)
      ? data.tags.filter((tag): tag is string => typeof tag === 'string')
      : [],
    requesterEmail: requester ? trimmedNonEmptyString(requester.email) : null,
  };
}

export function parsePylonMessage(entry: unknown): PylonMessage | null {
  if (!isRecord(entry)) return null;
  const id = trimmedNonEmptyString(entry.id);
  if (!id) return null;
  const author = isRecord(entry.author) ? entry.author : null;
  const authorUser = author && isRecord(author.user) ? author.user : null;
  const authorContact = author && isRecord(author.contact) ? author.contact : null;
  const emailInfo = isRecord(entry.email_info) ? entry.email_info : null;
  return {
    id,
    isPrivate: entry.is_private === true,
    html: typeof entry.message_html === 'string' ? entry.message_html : null,
    timestamp: trimmedNonEmptyString(entry.timestamp),
    threadId: trimmedNonEmptyString(entry.thread_id),
    authorUserId: authorUser ? trimmedNonEmptyString(authorUser.id) : null,
    authorUserEmail: authorUser ? trimmedNonEmptyString(authorUser.email) : null,
    toEmails: emailInfo ? pylonEmailList(emailInfo.to_emails) : [],
    ccEmails: emailInfo ? pylonEmailList(emailInfo.cc_emails) : [],
    bccEmails: emailInfo ? pylonEmailList(emailInfo.bcc_emails) : [],
    contactEmail: authorContact ? trimmedNonEmptyString(authorContact.email) : null,
    fromEmail: emailInfo ? trimmedNonEmptyString(emailInfo.from_email) : null,
    emailInfo,
  };
}

export function parsePylonMessagesPage(
  payload: unknown
): { messages: PylonMessage[]; nextCursor: string | undefined } | null {
  const data = pylonData(payload);
  if (!Array.isArray(data)) return null;
  const messages: PylonMessage[] = [];
  for (const entry of data) {
    const message = parsePylonMessage(entry);
    if (!message) return null;
    messages.push(message);
  }
  const pagination = isRecord(payload) && isRecord(payload.pagination) ? payload.pagination : null;
  const nextCursor =
    pagination?.has_next_page === true
      ? (trimmedNonEmptyString(pagination.cursor) ?? undefined)
      : undefined;
  return { messages, nextCursor };
}

export async function fetchPylonIssueForPreflight(
  ticket: string
): Promise<PylonPreflightFetchResult<PylonIssueForPreflight>> {
  const issueId = normalizePylonTicket(ticket);
  if (!issueId) return { kind: 'attention', code: 'pylon_ticket_invalid' };
  const config = await pylonConfig();
  if (!('apiKey' in config)) return { kind: 'attention', code: 'configuration_missing' };
  const fetched = await pylonGetJson(`/issues/${encodeURIComponent(issueId)}`, config.apiKey);
  if (fetched.kind !== 'ok') return fetched;
  const issue = parsePylonIssue(fetched.value, issueId);
  if (!issue) {
    return { kind: 'attention', code: 'pylon_issue_unparsed' };
  }
  return { kind: 'ok', value: issue };
}

export async function fetchPylonIssueMessagesForPreflight(
  issueId: string
): Promise<PylonPreflightFetchResult<PylonMessageForPreflight[]>> {
  const config = await pylonConfig();
  if (!('apiKey' in config)) return { kind: 'attention', code: 'configuration_missing' };
  const messages: PylonMessageForPreflight[] = [];
  let cursor: string | undefined;
  do {
    const query = cursor ? `?cursor=${encodeURIComponent(cursor)}` : '';
    const fetched = await pylonGetJson(
      `/issues/${encodeURIComponent(issueId)}/messages${query}`,
      config.apiKey
    );
    if (fetched.kind !== 'ok') return fetched;
    const page = parsePylonMessagesPage(fetched.value);
    if (!page) {
      return { kind: 'attention', code: 'pylon_messages_unparsed' };
    }
    for (const message of page.messages) {
      messages.push({
        emailInfo: message.emailInfo,
        authorContactEmail: message.contactEmail,
        authorUserEmail: message.authorUserEmail,
        timestamp: message.timestamp,
      });
    }
    cursor = page.nextCursor;
  } while (cursor);
  messages.sort((a, b) => {
    const aTime = a.timestamp ? Date.parse(a.timestamp) : Number.NaN;
    const bTime = b.timestamp ? Date.parse(b.timestamp) : Number.NaN;
    if (Number.isNaN(aTime) && Number.isNaN(bTime)) return 0;
    if (Number.isNaN(aTime)) return 1;
    if (Number.isNaN(bTime)) return -1;
    return aTime - bTime;
  });
  return { kind: 'ok', value: messages };
}

async function pylonGetJson(
  path: string,
  apiKey: string
): Promise<PylonPreflightFetchResult<unknown>> {
  let response: Response;
  try {
    response = await fetch(`${pylonHost()}${path}`, {
      headers: pylonHeaders(apiKey),
      signal: AbortSignal.timeout(USER_DELETION_PROVIDER_TIMEOUT_MS),
    });
  } catch {
    return { kind: 'retryable', status: null };
  }
  if (response.status === 429 || response.status >= 500) {
    return { kind: 'retryable', status: response.status };
  }
  if (!response.ok) {
    return { kind: 'attention', code: `http_${response.status}` };
  }
  try {
    return { kind: 'ok', value: await response.json() };
  } catch {
    return { kind: 'attention', code: 'pylon_issue_unparsed' };
  }
}
