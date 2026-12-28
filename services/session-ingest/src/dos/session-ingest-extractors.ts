import {
  prHeadRefSchema,
  prHeadShaSchema,
  prNumberSchema,
  prPlatformSchema,
  prUrlSchema,
} from '@kilocode/session-ingest-contracts';
import { isValidGitUrl, sanitizeGitUrl } from '@kilocode/worker-utils/git-url';
import type { IngestBatch } from '../types/session-sync';

function normalizeOptionalString(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== 'string') return undefined;

  const trimmed = value.trim();
  return trimmed.length ? trimmed : null;
}

export function extractNormalizedTitleFromItem(
  item: IngestBatch[number]
): string | null | undefined {
  if (item.type !== 'session') return undefined;
  return normalizeOptionalString((item.data as { title?: unknown } | null | undefined)?.title);
}

export function extractNormalizedParentIdFromItem(
  item: IngestBatch[number]
): string | null | undefined {
  if (item.type !== 'session') return undefined;
  return normalizeOptionalString(
    (item.data as { parentID?: unknown } | null | undefined)?.parentID
  );
}

export function extractNormalizedPlatformFromItem(
  item: IngestBatch[number]
): string | null | undefined {
  if (item.type !== 'kilo_meta') return undefined;
  return normalizeOptionalString(
    (item.data as { platform?: unknown } | null | undefined)?.platform
  );
}

export function extractNormalizedOrgIdFromItem(
  item: IngestBatch[number]
): string | null | undefined {
  if (item.type !== 'kilo_meta') return undefined;
  return normalizeOptionalString((item.data as { orgId?: unknown } | null | undefined)?.orgId);
}

export function extractNormalizedGitUrlFromItem(
  item: IngestBatch[number]
): string | null | undefined {
  if (item.type !== 'kilo_meta') return undefined;
  const raw = normalizeOptionalString(
    (item.data as { gitUrl?: unknown } | null | undefined)?.gitUrl
  );
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  return isValidGitUrl(raw) ? sanitizeGitUrl(raw) : null;
}

export function extractNormalizedGitBranchFromItem(
  item: IngestBatch[number]
): string | null | undefined {
  if (item.type !== 'kilo_meta') return undefined;
  return normalizeOptionalString(
    (item.data as { gitBranch?: unknown } | null | undefined)?.gitBranch
  );
}

export function extractStatusFromItem(item: IngestBatch[number]): string | null | undefined {
  if (item.type !== 'session_status') return undefined;
  return normalizeOptionalString((item.data as { status?: unknown } | null | undefined)?.status);
}
export function extractStatusOccurredAtFromItem(
  item: IngestBatch[number]
): string | null | undefined {
  return item.type === 'session_status' ? (item.data.occurredAt ?? null) : undefined;
}
export function extractStatusTransitionIdFromItem(
  item: IngestBatch[number]
): string | null | undefined {
  return item.type === 'session_status' ? (item.data.transitionId ?? null) : undefined;
}

/**
 * The PR-link tuple, emitted atomically. `prNumber` is serialized to a string so it
 * flows through the same `string | null` change-map channel as every other extractable
 * key; `computeSessionMetadataUpdates` converts it back with `Number`. `prHeadRef` and
 * `prHeadSha` are the session's own per-link evidence, null when the CLI omitted them.
 */
export type SessionPrLinkExtract =
  | {
      prPlatform: string;
      prUrl: string;
      prNumber: string;
      prHeadRef: string | null;
      prHeadSha: string | null;
    }
  | {
      prPlatform: null;
      prUrl: null;
      prNumber: null;
      prHeadRef: null;
      prHeadSha: null;
    };

/**
 * The canonical PR-link change-map keys. Metadata invalidation, the repo-match
 * evidence gate, and Durable Object extraction all derive from this tuple so a
 * new PR-link field cannot be added to one path and skipped by another.
 */
export const PR_LINK_CHANGE_KEYS = [
  'prPlatform',
  'prUrl',
  'prNumber',
  'prHeadRef',
  'prHeadSha',
] as const;

export type PrLinkChangeKey = (typeof PR_LINK_CHANGE_KEYS)[number];

/** Whether any PR-link key is present in a metadata change map. */
export function hasPrLinkChange(changes: ReadonlyMap<string, string | null>): boolean {
  return PR_LINK_CHANGE_KEYS.some(key => changes.has(key));
}

/** An incoming metadata map with every PR-link key left unset. */
export function emptyPrLinkIncoming(): Record<PrLinkChangeKey, string | null | undefined> {
  const incoming = {} as Record<PrLinkChangeKey, string | null | undefined>;
  for (const key of PR_LINK_CHANGE_KEYS) incoming[key] = undefined;
  return incoming;
}

/** Copy an extracted PR link into an incoming metadata map. */
export function assignExtractedPrLink(
  target: Record<PrLinkChangeKey, string | null | undefined>,
  prLink: SessionPrLinkExtract
): void {
  for (const key of PR_LINK_CHANGE_KEYS) target[key] = prLink[key];
}

export function extractSessionPrLink(item: IngestBatch[number]): SessionPrLinkExtract | undefined {
  if (item.type !== 'session_pr_link') return undefined;

  const { platform, prUrl, prNumber, headRef, headSha } = item.data;

  // Any null field clears the whole link: persist null for all five keys.
  if (platform === null || prUrl === null || prNumber === null) {
    return { prPlatform: null, prUrl: null, prNumber: null, prHeadRef: null, prHeadSha: null };
  }

  // A non-null set must satisfy the shared field schemas; otherwise drop all
  // five keys (metadata no-op).
  const parsedPlatform = prPlatformSchema.safeParse(platform);
  const parsedUrl = prUrlSchema.safeParse(prUrl);
  const parsedNumber = prNumberSchema.safeParse(prNumber);
  if (!parsedPlatform.success || !parsedUrl.success || !parsedNumber.success) {
    return undefined;
  }

  // Head evidence is optional: a malformed value reads as absent (null) rather
  // than dropping an otherwise well-formed link, so the repo/head-ref fallback
  // still applies.
  const normalizeHead = (value: unknown, schema: typeof prHeadRefSchema): string | null => {
    if (typeof value !== 'string') return null;
    const parsed = schema.safeParse(value.trim());
    return parsed.success ? parsed.data : null;
  };
  const normalizedHeadRef = normalizeHead(headRef, prHeadRefSchema);
  const normalizedHeadSha = normalizeHead(headSha, prHeadShaSchema);

  return {
    prPlatform: parsedPlatform.data,
    prUrl: parsedUrl.data,
    prNumber: String(parsedNumber.data),
    prHeadRef: normalizedHeadRef,
    prHeadSha: normalizedHeadSha,
  };
}
