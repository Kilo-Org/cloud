import 'server-only';

import { and, eq, inArray, isNull, or, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';

import {
  kilocode_users,
  organization_memberships,
  organization_sso_domains,
  organizations,
} from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { getDeliveredEmailAddress } from '@kilocode/web-shared/lib/email-address';
import {
  OperatorBatchError,
  type OperatorBatchContext,
  type OperatorBatchResult,
} from '@/lib/operator/operator-route';
import { isWorkosNotFound } from '@/lib/organizations/workos-authority';
import {
  backfillSearchableDisplayName,
  preferredProfileDisplayName,
} from '@/lib/user/profile-image-url';
import { getWorkOsClient } from '@/lib/workos';

const WORKOS_TIMEOUT_MS = 10_000;
const WORKOS_MAX_RETRIES = 1;
const MAX_DIRECTORY_LIST_PAGES = 10;
const DIRECTORY_LIST_PAGE_LIMIT = 100;

export const BackfillWorkosDisplayNamesArgsSchema = z.strictObject({
  organizationId: z.string().uuid(),
  directoryId: z.string().min(1).max(256).optional(),
  limit: z.number().int().min(1).max(100).default(100),
});

export type BackfillWorkosDisplayNamesArgs = z.infer<typeof BackfillWorkosDisplayNamesArgsSchema>;

export type WorkosDirectoryUserRecord = {
  id: string;
  firstName: string | null;
  lastName: string | null;
  name: string | null;
  email: string | null;
  emails?: readonly { value?: string | null }[] | null;
  username?: string | null;
  state: 'active' | 'suspended' | 'inactive';
  rawAttributes?: unknown;
};

export type ExistingOrgMember = {
  id: string;
  externalId: string | null;
  googleUserEmail: string;
  googleUserName: string;
};

export type PlannedDisplayNameUpdate = {
  userId: string;
  previousName: string;
  nextName: string;
  matchedBy: 'external_id' | 'email';
};

export type BackfillBatchCounts = {
  scanned: number;
  matched_external_id: number;
  matched_email: number;
  eligible: number;
  updated: number;
  skipped_inactive: number;
  skipped_no_candidate: number;
  skipped_unmatched: number;
  skipped_ambiguous: number;
  skipped_duplicate_match: number;
  skipped_already_named: number;
  skipped_concurrent_change: number;
};

export type BackfillBatchPlan = {
  counts: BackfillBatchCounts;
  updates: PlannedDisplayNameUpdate[];
};

export type WorkosDirectoryRecord = {
  id: string;
  state?: string | null;
};

export type WorkosOrganizationRecord = {
  id: string;
  externalId: string | null;
};

export type WorkosDirectorySyncClient = {
  listDirectories: (options: {
    organizationId: string;
    after?: string;
    limit?: number;
  }) => Promise<{
    data: readonly WorkosDirectoryRecord[];
    listMetadata?: { after?: string | null };
  }>;
  listUsers: (options: { directory: string; after?: string; limit?: number }) => Promise<{
    data: readonly WorkosDirectoryUserRecord[];
    listMetadata: { after?: string | null };
  }>;
};

export type WorkosOrganizationsClient = {
  getOrganizationByExternalId: (externalId: string) => Promise<WorkosOrganizationRecord>;
  listOrganizations: (options: {
    domains?: string[];
    limit?: number;
  }) => Promise<{ data: readonly WorkosOrganizationRecord[] }>;
};

export type WorkosBackfillClient = {
  directorySync: WorkosDirectorySyncClient;
  organizations: WorkosOrganizationsClient;
};

export type OrganizationDirectoryBinding = {
  id: string;
  directoryId: string | null;
  externalOrgId: string | null;
  ssoDomains?: readonly string[];
};

export type BackfillWorkosDisplayNamesDeps = {
  getOrganization: (organizationId: string) => Promise<OrganizationDirectoryBinding | null>;
  getWorkosClient: () => Promise<WorkosBackfillClient>;
  loadCandidateMembers: (
    organizationId: string,
    externalIds: readonly string[],
    emails: readonly string[]
  ) => Promise<readonly ExistingOrgMember[]>;
  applyDisplayNameUpdate: (update: PlannedDisplayNameUpdate) => Promise<boolean>;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeCursor(after: string | null | undefined): string | null {
  return typeof after === 'string' && after.length > 0 ? after : null;
}

export function directoryUserEmails(user: WorkosDirectoryUserRecord): string[] {
  const seen = new Set<string>();
  const add = (value: unknown) => {
    if (typeof value !== 'string') return;
    const normalized = getDeliveredEmailAddress(value);
    if (normalized.includes('@')) seen.add(normalized);
  };

  add(user.email);
  if (Array.isArray(user.emails)) {
    for (const entry of user.emails) {
      if (isRecord(entry)) add(entry.value);
    }
  }
  if (isRecord(user.rawAttributes) && Array.isArray(user.rawAttributes.emails)) {
    for (const entry of user.rawAttributes.emails) {
      if (isRecord(entry)) add(entry.value);
    }
  }
  return [...seen];
}

export function directoryUserHandle(user: WorkosDirectoryUserRecord): string | null {
  if (typeof user.username === 'string' && user.username.trim().length > 0) {
    return user.username.trim();
  }
  if (!isRecord(user.rawAttributes)) return null;
  for (const key of ['userName', 'username'] as const) {
    const raw = user.rawAttributes[key];
    if (typeof raw === 'string' && raw.trim().length > 0) {
      return raw.trim();
    }
  }
  return null;
}

export function directoryUserCandidateName(
  user: WorkosDirectoryUserRecord,
  emails: readonly string[]
): string {
  const firstLast = [user.firstName, user.lastName]
    .map(part => (typeof part === 'string' ? part.trim() : ''))
    .filter(Boolean)
    .join(' ')
    .trim();
  return preferredProfileDisplayName(user.name, firstLast, emails);
}

export function planWorkosDisplayNameBatch(
  directoryUsers: readonly WorkosDirectoryUserRecord[],
  existingMembers: readonly ExistingOrgMember[]
): BackfillBatchPlan {
  const byExternalId = new Map<string, ExistingOrgMember[]>();
  const byEmail = new Map<string, ExistingOrgMember[]>();

  for (const member of existingMembers) {
    if (member.externalId) {
      const list = byExternalId.get(member.externalId) ?? [];
      list.push(member);
      byExternalId.set(member.externalId, list);
    }
    const emailKey = getDeliveredEmailAddress(member.googleUserEmail);
    if (emailKey.includes('@')) {
      const list = byEmail.get(emailKey) ?? [];
      list.push(member);
      byEmail.set(emailKey, list);
    }
  }

  const counts: BackfillBatchCounts = {
    scanned: 0,
    matched_external_id: 0,
    matched_email: 0,
    eligible: 0,
    updated: 0,
    skipped_inactive: 0,
    skipped_no_candidate: 0,
    skipped_unmatched: 0,
    skipped_ambiguous: 0,
    skipped_duplicate_match: 0,
    skipped_already_named: 0,
    skipped_concurrent_change: 0,
  };
  const updates: PlannedDisplayNameUpdate[] = [];
  const plannedUserIds = new Set<string>();

  for (const dirUser of directoryUsers) {
    counts.scanned += 1;
    if (dirUser.state !== 'active') {
      counts.skipped_inactive += 1;
      continue;
    }

    const emails = directoryUserEmails(dirUser);
    const candidateName = directoryUserCandidateName(dirUser, emails);
    if (!candidateName) {
      counts.skipped_no_candidate += 1;
      continue;
    }

    let matched: ExistingOrgMember | null = null;
    let matchedBy: 'external_id' | 'email' | null = null;

    const externalMatches = byExternalId.get(dirUser.id) ?? [];
    if (externalMatches.length > 1) {
      counts.skipped_ambiguous += 1;
      continue;
    }
    if (externalMatches.length === 1) {
      matched = externalMatches[0] ?? null;
      matchedBy = 'external_id';
    } else {
      const emailCandidates = new Map<string, ExistingOrgMember>();
      for (const email of emails) {
        for (const candidate of byEmail.get(email) ?? []) {
          emailCandidates.set(candidate.id, candidate);
        }
      }
      if (emailCandidates.size === 0) {
        counts.skipped_unmatched += 1;
        continue;
      }
      if (emailCandidates.size > 1) {
        counts.skipped_ambiguous += 1;
        continue;
      }
      const [onlyCandidate] = emailCandidates.values();
      // Never match by email onto an account already bound to another directory user.
      if (
        onlyCandidate &&
        onlyCandidate.externalId !== null &&
        onlyCandidate.externalId !== dirUser.id
      ) {
        counts.skipped_ambiguous += 1;
        continue;
      }
      matched = onlyCandidate ?? null;
      matchedBy = 'email';
    }

    if (!matched || !matchedBy) {
      counts.skipped_unmatched += 1;
      continue;
    }

    if (plannedUserIds.has(matched.id)) {
      counts.skipped_duplicate_match += 1;
      continue;
    }

    if (matchedBy === 'external_id') {
      counts.matched_external_id += 1;
    } else {
      counts.matched_email += 1;
    }

    const replacement = backfillSearchableDisplayName(
      matched.googleUserName,
      candidateName,
      [matched.googleUserEmail, ...emails],
      directoryUserHandle(dirUser)
    );
    if (replacement === null) {
      counts.skipped_already_named += 1;
      continue;
    }

    plannedUserIds.add(matched.id);
    counts.eligible += 1;
    updates.push({
      userId: matched.id,
      previousName: matched.googleUserName,
      nextName: replacement,
      matchedBy,
    });
  }

  return { counts, updates };
}

function isActiveDirectoryState(state: string | null | undefined): boolean {
  return state === undefined || state === null || state === 'active' || state === 'linked';
}

async function resolveWorkosOrganizationId(
  organization: OrganizationDirectoryBinding,
  workosOrganizations: WorkosOrganizationsClient
): Promise<string> {
  if (organization.externalOrgId !== null) {
    return organization.externalOrgId;
  }

  const normalizedOrgId = organization.id.toLowerCase();
  const byExternalId = await workosOrganizations
    .getOrganizationByExternalId(organization.id)
    .catch((error: unknown) => {
      if (isWorkosNotFound(error)) return null;
      throw error;
    });
  if (byExternalId !== null) {
    if (byExternalId.externalId?.toLowerCase() !== normalizedOrgId) {
      throw new OperatorBatchError('workos_organization_mismatch', 409);
    }
    return byExternalId.id;
  }

  const domains = [
    ...new Set((organization.ssoDomains ?? []).map(d => d.trim().toLowerCase()).filter(Boolean)),
  ];
  if (domains.length > 0) {
    const byDomains = await workosOrganizations.listOrganizations({ domains, limit: 10 });
    if (byDomains.data.length > 1) {
      throw new OperatorBatchError('workos_organization_ambiguous', 409);
    }
    const [onlyOrg] = byDomains.data;
    if (onlyOrg) {
      if (onlyOrg.externalId !== null && onlyOrg.externalId.toLowerCase() !== normalizedOrgId) {
        throw new OperatorBatchError('workos_organization_mismatch', 409);
      }
      return onlyOrg.id;
    }
  }

  throw new OperatorBatchError('organization_has_no_workos_directory', 422);
}

export async function resolveOrganizationDirectoryId(
  organization: OrganizationDirectoryBinding,
  requestedDirectoryId: string | undefined,
  workos: WorkosBackfillClient
): Promise<string> {
  if (organization.directoryId !== null) {
    if (requestedDirectoryId !== undefined && requestedDirectoryId !== organization.directoryId) {
      throw new OperatorBatchError('directory_mismatch', 400);
    }
    return organization.directoryId;
  }

  const workosOrganizationId = await resolveWorkosOrganizationId(
    organization,
    workos.organizations
  );

  const activeDirectoryIds = new Set<string>();
  const seenCursors = new Set<string>();
  let after: string | null = null;

  for (let pageIndex = 0; pageIndex < MAX_DIRECTORY_LIST_PAGES; pageIndex += 1) {
    const page = await workos.directorySync.listDirectories({
      organizationId: workosOrganizationId,
      ...(after !== null ? { after } : {}),
      limit: DIRECTORY_LIST_PAGE_LIMIT,
    });
    for (const entry of page.data) {
      if (requestedDirectoryId !== undefined && entry.id === requestedDirectoryId) {
        return requestedDirectoryId;
      }
      if (requestedDirectoryId === undefined && isActiveDirectoryState(entry.state)) {
        activeDirectoryIds.add(entry.id);
        if (activeDirectoryIds.size > 1) {
          throw new OperatorBatchError('directory_ambiguous', 409);
        }
      }
    }

    const nextAfter = page.data.length === 0 ? null : normalizeCursor(page.listMetadata?.after);
    if (nextAfter === null) break;
    if (nextAfter === after || seenCursors.has(nextAfter)) {
      throw new OperatorBatchError('workos_pagination_stalled', 502);
    }
    seenCursors.add(nextAfter);
    after = nextAfter;
  }

  if (requestedDirectoryId !== undefined) {
    throw new OperatorBatchError('directory_mismatch', 400);
  }

  if (activeDirectoryIds.size === 0) {
    throw new OperatorBatchError('directory_not_found', 404);
  }
  const [directoryId] = activeDirectoryIds;
  if (!directoryId) {
    throw new OperatorBatchError('directory_not_found', 404);
  }
  return directoryId;
}

const defaultDeps: BackfillWorkosDisplayNamesDeps = {
  async getOrganization(organizationId) {
    const [row] = await db
      .select({
        id: organizations.id,
        directoryId: organizations.directory_id,
        externalOrgId: organizations.external_org_id,
      })
      .from(organizations)
      .where(and(eq(organizations.id, organizationId), isNull(organizations.deleted_at)))
      .limit(1);
    if (!row) return null;
    if (row.directoryId !== null || row.externalOrgId !== null) {
      return row;
    }
    const domainRows = await db
      .select({ domain: organization_sso_domains.domain })
      .from(organization_sso_domains)
      .where(eq(organization_sso_domains.organization_id, row.id));
    return {
      ...row,
      ssoDomains: domainRows.map(entry => entry.domain),
    };
  },

  async getWorkosClient() {
    return getWorkOsClient({
      timeout: WORKOS_TIMEOUT_MS,
      maxRetries: WORKOS_MAX_RETRIES,
    });
  },

  async loadCandidateMembers(organizationId, externalIds, emails) {
    const matchPredicates: SQL[] = [];
    if (externalIds.length > 0) {
      matchPredicates.push(inArray(kilocode_users.external_id, [...externalIds]));
    }
    if (emails.length > 0) {
      matchPredicates.push(inArray(sql`lower(${kilocode_users.google_user_email})`, [...emails]));
    }
    if (matchPredicates.length === 0) return [];

    return db
      .select({
        id: kilocode_users.id,
        externalId: kilocode_users.external_id,
        googleUserEmail: kilocode_users.google_user_email,
        googleUserName: kilocode_users.google_user_name,
      })
      .from(organization_memberships)
      .innerJoin(kilocode_users, eq(kilocode_users.id, organization_memberships.kilo_user_id))
      .where(
        and(
          eq(organization_memberships.organization_id, organizationId),
          eq(kilocode_users.is_bot, false),
          isNull(kilocode_users.blocked_at),
          isNull(kilocode_users.blocked_reason),
          isNull(kilocode_users.account_deletion_requested_at),
          or(...matchPredicates)
        )
      );
  },

  async applyDisplayNameUpdate(update) {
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
    return updated.length === 1;
  },
};

export async function runWorkosDisplayNameBackfillBatch(
  context: OperatorBatchContext<BackfillWorkosDisplayNamesArgs>,
  deps: BackfillWorkosDisplayNamesDeps = defaultDeps
): Promise<OperatorBatchResult> {
  const organization = await deps.getOrganization(context.args.organizationId);
  if (!organization) {
    throw new OperatorBatchError('organization_not_found', 404);
  }

  const workos = await deps.getWorkosClient();
  const directoryId = await resolveOrganizationDirectoryId(
    organization,
    context.args.directoryId,
    workos
  );

  const page = await workos.directorySync.listUsers({
    directory: directoryId,
    ...(context.cursor !== null ? { after: context.cursor } : {}),
    limit: context.args.limit,
  });

  const activeUsers = page.data.filter(user => user.state === 'active');
  const externalIds = [...new Set(activeUsers.map(user => user.id))];
  const emails = [...new Set(activeUsers.flatMap(directoryUserEmails))];

  const existingMembers =
    externalIds.length > 0 || emails.length > 0
      ? await deps.loadCandidateMembers(organization.id, externalIds, emails)
      : [];

  const { counts, updates } = planWorkosDisplayNameBatch(page.data, existingMembers);

  if (context.mode === 'apply') {
    for (const update of updates) {
      const applied = await deps.applyDisplayNameUpdate(update);
      if (applied) {
        counts.updated += 1;
      } else {
        counts.skipped_concurrent_change += 1;
      }
    }
  }

  const rawAfter = normalizeCursor(page.listMetadata.after);
  if (page.data.length > 0 && rawAfter !== null && rawAfter === context.cursor) {
    throw new OperatorBatchError('workos_pagination_stalled', 502);
  }

  return {
    nextCursor: page.data.length === 0 ? null : rawAfter,
    counts,
  };
}
