#!/usr/bin/env tsx
/**
 * One-off backfill for `kilocode_users.google_user_name` from WorkOS Directory Sync.
 *
 * Upgrades accounts whose stored display name is empty, contains `@` / `＠`, or is an
 * email local-part fallback (for example `ddupeyron` for `ddupeyron@anaconda.com`) to the
 * person's full name from WorkOS (`first_name` + `last_name`). Existing real display names
 * are never overwritten.
 *
 * Dry-run by default: pass `--apply` to write updates.
 *
 * Usage:
 *   WORKOS_API_KEY=sk_live_... \
 *   DATABASE_URL=postgres://... \
 *   pnpm exec tsx scripts/backfill-workos-display-names.ts [--organization <uuid>] [--directory <id>] [--apply]
 *
 * Options:
 *   --organization <uuid>   Backfill only this organization's WorkOS directory (repeatable).
 *   --directory <id>        Backfill only this WorkOS directory id (repeatable).
 *   --limit <n>             Stop after planning/applying at most <n> updates.
 *   --apply                 Execute UPDATE statements (default is dry-run).
 *   --verbose               Print each planned user id and name change to stderr (no emails).
 */
import { pathToFileURL } from 'node:url';
import process from 'node:process';

export type WorkOsDirectoryUser = {
  id: string;
  directory_id?: string;
  first_name?: string | null;
  last_name?: string | null;
  username?: string | null;
  email?: string | null;
  emails?: readonly { primary?: boolean; value?: string | null }[];
  state?: string | null;
};

export type ExistingUserRow = {
  id: string;
  externalId: string | null;
  email: string;
  normalizedEmail: string | null;
  displayName: string;
};

export type PlannedDisplayNameUpdate = {
  userId: string;
  directoryUserId: string;
  previousName: string;
  nextName: string;
  matchedBy: 'external_id' | 'email';
};

export type BackfillPlanSummary = {
  scanned: number;
  skippedInactive: number;
  skippedNoCandidate: number;
  skippedUnmatched: number;
  skippedAmbiguous: number;
  skippedAlreadyNamed: number;
  updates: PlannedDisplayNameUpdate[];
};

export type CliOptions = {
  apply: boolean;
  verbose: boolean;
  organizationIds: string[];
  directoryIds: string[];
  limit: number | null;
};

const MAX_DISPLAY_NAME_LENGTH = 200;

export function isSearchableDisplayName(name: unknown): boolean {
  if (typeof name !== 'string') return false;
  const trimmed = name.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_DISPLAY_NAME_LENGTH) return false;
  return !trimmed.includes('@') && !trimmed.includes('＠');
}

function emailLocalParts(email?: string | null | readonly (string | null | undefined)[]): string[] {
  const list = Array.isArray(email) ? email : [email];
  const parts: string[] = [];
  for (const entry of list) {
    if (typeof entry !== 'string' || !entry.includes('@')) continue;
    const localPart = entry.trim().split('@')[0]?.toLowerCase();
    if (localPart) parts.push(localPart);
  }
  return parts;
}

export function isEmailLocalPartFallback(
  name: unknown,
  email?: string | null | readonly (string | null | undefined)[]
): boolean {
  if (typeof name !== 'string') return false;
  const trimmed = name.trim().toLowerCase();
  if (!trimmed) return false;
  return emailLocalParts(email).includes(trimmed);
}

/**
 * Mirrors `backfillSearchableDisplayName` in `apps/web/src/lib/user/profile-image-url.ts`.
 * Returns the replacement display name only when the existing name is unsearchable or an
 * email local-part fallback and the incoming name is a real searchable name.
 */
export function computeBackfillDisplayName(
  existingName: unknown,
  incomingName: unknown,
  email?: string | null | readonly (string | null | undefined)[],
  incomingHandle?: string | null
): string | null {
  const existingIsLocalPart = isEmailLocalPartFallback(existingName, email);
  if (isSearchableDisplayName(existingName) && !existingIsLocalPart) {
    return null;
  }
  if (typeof incomingName !== 'string' || !isSearchableDisplayName(incomingName)) return null;
  const trimmedIncoming = incomingName.trim();
  if (isEmailLocalPartFallback(trimmedIncoming, email)) {
    return null;
  }
  if (
    existingIsLocalPart &&
    typeof incomingHandle === 'string' &&
    incomingHandle.trim().length > 0 &&
    trimmedIncoming.toLowerCase() === incomingHandle.trim().toLowerCase()
  ) {
    return null;
  }
  return trimmedIncoming;
}

export function directoryUserFullName(user: WorkOsDirectoryUser): string {
  return [user.first_name, user.last_name]
    .map(part => (typeof part === 'string' ? part.trim() : ''))
    .filter(Boolean)
    .join(' ')
    .trim();
}

export function directoryUserEmails(user: WorkOsDirectoryUser): string[] {
  const seen = new Set<string>();
  const add = (value: unknown) => {
    if (typeof value !== 'string') return;
    const lower = value.trim().toLowerCase();
    if (lower.includes('@')) seen.add(lower);
  };
  add(user.email);
  if (Array.isArray(user.emails)) {
    for (const entry of user.emails) {
      add(entry?.value);
    }
  }
  return [...seen];
}

export function planDisplayNameBackfill(
  directoryUsers: readonly WorkOsDirectoryUser[],
  existingUsers: readonly ExistingUserRow[],
  limit: number | null = null
): BackfillPlanSummary {
  const byExternalId = new Map<string, ExistingUserRow>();
  const byEmail = new Map<string, ExistingUserRow[]>();

  for (const row of existingUsers) {
    if (row.externalId) {
      byExternalId.set(row.externalId, row);
    }
    const keys = new Set<string>();
    if (row.email) keys.add(row.email.trim().toLowerCase());
    if (row.normalizedEmail) keys.add(row.normalizedEmail.trim().toLowerCase());
    for (const key of keys) {
      const list = byEmail.get(key) ?? [];
      list.push(row);
      byEmail.set(key, list);
    }
  }

  const summary: BackfillPlanSummary = {
    scanned: 0,
    skippedInactive: 0,
    skippedNoCandidate: 0,
    skippedUnmatched: 0,
    skippedAmbiguous: 0,
    skippedAlreadyNamed: 0,
    updates: [],
  };
  const plannedUserIds = new Set<string>();

  for (const dirUser of directoryUsers) {
    summary.scanned++;
    if (dirUser.state && dirUser.state !== 'active') {
      summary.skippedInactive++;
      continue;
    }

    const candidateName = directoryUserFullName(dirUser);
    if (!isSearchableDisplayName(candidateName)) {
      summary.skippedNoCandidate++;
      continue;
    }

    const emails = directoryUserEmails(dirUser);
    let matched: ExistingUserRow | undefined;
    let matchedBy: 'external_id' | 'email' = 'external_id';

    const byExt = byExternalId.get(dirUser.id);
    if (byExt) {
      matched = byExt;
      matchedBy = 'external_id';
    } else {
      const emailCandidates = new Map<string, ExistingUserRow>();
      for (const addr of emails) {
        for (const row of byEmail.get(addr) ?? []) {
          emailCandidates.set(row.id, row);
        }
      }
      if (emailCandidates.size === 0) {
        summary.skippedUnmatched++;
        continue;
      }
      if (emailCandidates.size > 1) {
        summary.skippedAmbiguous++;
        continue;
      }
      matched = [...emailCandidates.values()][0];
      matchedBy = 'email';
    }

    if (!matched || plannedUserIds.has(matched.id)) continue;

    const nextName = computeBackfillDisplayName(
      matched.displayName,
      candidateName,
      [matched.email, matched.normalizedEmail, ...emails],
      dirUser.username ?? null
    );
    if (!nextName) {
      summary.skippedAlreadyNamed++;
      continue;
    }

    plannedUserIds.add(matched.id);
    summary.updates.push({
      userId: matched.id,
      directoryUserId: dirUser.id,
      previousName: matched.displayName,
      nextName,
      matchedBy,
    });

    if (limit !== null && summary.updates.length >= limit) {
      break;
    }
  }

  return summary;
}

export function parseCliArgs(argv: readonly string[]): CliOptions {
  const options: CliOptions = {
    apply: false,
    verbose: false,
    organizationIds: [],
    directoryIds: [],
    limit: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--apply') {
      options.apply = true;
    } else if (arg === '--dry-run') {
      options.apply = false;
    } else if (arg === '--verbose') {
      options.verbose = true;
    } else if (arg === '--organization') {
      const value = argv[++i];
      if (!value) throw new Error('--organization requires a UUID');
      options.organizationIds.push(value);
    } else if (arg === '--directory') {
      const value = argv[++i];
      if (!value) throw new Error('--directory requires a WorkOS directory id');
      options.directoryIds.push(value);
    } else if (arg === '--limit') {
      const raw = argv[++i];
      const parsed = Number(raw);
      if (!Number.isInteger(parsed) || parsed <= 0) {
        throw new Error('--limit requires a positive integer');
      }
      options.limit = parsed;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return options;
}

async function listWorkOsDirectoryUsers(
  apiKey: string,
  directoryId: string
): Promise<WorkOsDirectoryUser[]> {
  const users: WorkOsDirectoryUser[] = [];
  let after: string | null = null;

  for (;;) {
    const url = new URL('https://api.workos.com/directory_users');
    url.searchParams.set('directory', directoryId);
    url.searchParams.set('limit', '100');
    if (after) url.searchParams.set('after', after);

    const response = await fetch(url, {
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: 'application/json',
      },
    });
    if (!response.ok) {
      throw new Error(`WorkOS directory_users failed for ${directoryId}: HTTP ${response.status}`);
    }
    const page = (await response.json()) as {
      data?: WorkOsDirectoryUser[];
      list_metadata?: { after?: string | null };
    };
    if (Array.isArray(page.data)) {
      users.push(...page.data);
    }
    const nextCursor = page.list_metadata?.after ?? null;
    if (!nextCursor || nextCursor === after) break;
    after = nextCursor;
  }

  return users;
}

async function main(): Promise<void> {
  const options = parseCliArgs(process.argv.slice(2));
  const apiKey = process.env.WORKOS_API_KEY?.trim();
  if (!apiKey) {
    throw new Error('WORKOS_API_KEY is required');
  }

  const [{ computeDatabaseUrl, createDrizzleClient }, schema, drizzle] = await Promise.all([
    import('@kilocode/db'),
    import('@kilocode/db/schema'),
    import('drizzle-orm'),
  ]);
  const { kilocode_users, organization_memberships, organizations } = schema;
  const { and, eq, inArray, isNotNull, isNull } = drizzle;

  const dbUrl = computeDatabaseUrl();
  const db = createDrizzleClient(dbUrl);

  const orgRows = await db
    .select({
      id: organizations.id,
      name: organizations.name,
      directoryId: organizations.directory_id,
    })
    .from(organizations)
    .where(
      and(
        isNotNull(organizations.directory_id),
        isNull(organizations.deleted_at),
        ...(options.organizationIds.length > 0
          ? [inArray(organizations.id, options.organizationIds)]
          : []),
        ...(options.directoryIds.length > 0
          ? [inArray(organizations.directory_id, options.directoryIds)]
          : [])
      )
    );

  if (orgRows.length === 0) {
    console.log(JSON.stringify({ mode: options.apply ? 'apply' : 'dry-run', organizations: 0 }));
    return;
  }

  const report = {
    mode: options.apply ? 'apply' : 'dry-run',
    organizations: [] as Array<{
      organizationId: string;
      directoryId: string;
      scanned: number;
      planned: number;
      applied: number;
      skippedInactive: number;
      skippedNoCandidate: number;
      skippedUnmatched: number;
      skippedAmbiguous: number;
      skippedAlreadyNamed: number;
    }>,
  };

  let remainingLimit = options.limit;

  for (const org of orgRows) {
    const directoryId = org.directoryId;
    if (!directoryId) continue;

    const memberRows = await db
      .select({
        id: kilocode_users.id,
        externalId: kilocode_users.external_id,
        email: kilocode_users.google_user_email,
        normalizedEmail: kilocode_users.normalized_email,
        displayName: kilocode_users.google_user_name,
      })
      .from(organization_memberships)
      .innerJoin(kilocode_users, eq(kilocode_users.id, organization_memberships.kilo_user_id))
      .where(
        and(
          eq(organization_memberships.organization_id, org.id),
          isNull(organization_memberships.deleted_at),
          isNull(kilocode_users.blocked_at),
          isNull(kilocode_users.blocked_reason)
        )
      );

    const directoryUsers = await listWorkOsDirectoryUsers(apiKey, directoryId);
    const plan = planDisplayNameBackfill(directoryUsers, memberRows, remainingLimit);

    let applied = 0;
    for (const update of plan.updates) {
      if (options.verbose) {
        console.error(
          `[${options.apply ? 'apply' : 'dry-run'}] ${update.userId} (${update.matchedBy}): "${update.previousName}" -> "${update.nextName}"`
        );
      }
      if (options.apply) {
        const updated = await db
          .update(kilocode_users)
          .set({ google_user_name: update.nextName })
          .where(
            and(
              eq(kilocode_users.id, update.userId),
              eq(kilocode_users.google_user_name, update.previousName)
            )
          )
          .returning({ id: kilocode_users.id });
        if (updated.length > 0) applied++;
      }
    }

    report.organizations.push({
      organizationId: org.id,
      directoryId,
      scanned: plan.scanned,
      planned: plan.updates.length,
      applied,
      skippedInactive: plan.skippedInactive,
      skippedNoCandidate: plan.skippedNoCandidate,
      skippedUnmatched: plan.skippedUnmatched,
      skippedAmbiguous: plan.skippedAmbiguous,
      skippedAlreadyNamed: plan.skippedAlreadyNamed,
    });

    if (remainingLimit !== null) {
      remainingLimit -= plan.updates.length;
      if (remainingLimit <= 0) break;
    }
  }

  console.log(JSON.stringify(report, null, 2));
}

const isDirectRun =
  typeof process.argv[1] === 'string' && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectRun) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
