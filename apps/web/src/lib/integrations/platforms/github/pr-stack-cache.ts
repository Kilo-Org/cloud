import { and, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { github_branch_pull_requests } from '@kilocode/db/schema';
import { GITHUB_ACTION } from '@/lib/integrations/core/constants';
import {
  tenantCachePredicate,
  type WebhookInstallationOwner,
} from './webhook-handlers/tenant-predicates';

/**
 * Canonical stack membership tuple stored on `github_branch_pull_requests`.
 * `null` in any member means the PR is not in a stack (all three are null
 * together). Sizes are always positive integers.
 */
export type PrStackMembership = {
  number: number | null;
  position: number | null;
  size: number | null;
};

export type GitHubStackPullRequest = {
  number: number;
  baseRef: string | null;
};

export type ParsedGitHubStack = {
  number: number | null;
  position: number | null;
  size: number | null;
  /** Present only when the payload carried a `pull_requests` array. */
  pullRequests: GitHubStackPullRequest[] | null;
};

const EMPTY_STACK: PrStackMembership = { number: null, position: null, size: null };

function positiveInteger(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : null;
}

/**
 * Parse a raw GitHub stack object into its validated fields. Returns `null`
 * when the value is not an object, or when a `pull_requests` array is present
 * but malformed. A valid object with missing/invalid numeric members keeps
 * those members `null` so `normalizePrStack` rejects incoherent tuples.
 */
export function parseGitHubStackMembership(raw: unknown): ParsedGitHubStack | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;

  let pullRequests: GitHubStackPullRequest[] | null = null;
  if (Array.isArray(record.pull_requests)) {
    pullRequests = [];
    for (const entry of record.pull_requests) {
      if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return null;
      const pr = entry as Record<string, unknown>;
      const number = positiveInteger(pr.number);
      if (number === null) return null;
      const base =
        typeof pr.base === 'object' && pr.base !== null
          ? (pr.base as Record<string, unknown>)
          : null;
      const baseRef = base && typeof base.ref === 'string' ? base.ref : null;
      pullRequests.push({ number, baseRef });
    }
  }

  return {
    number: positiveInteger(record.number),
    position: positiveInteger(record.position),
    size: positiveInteger(record.size),
    pullRequests,
  };
}

/**
 * Normalize a GitHub stack object for one pull request.
 *
 * When a `pull_requests` array is present it is authoritative: `size` is its
 * length (any top-level `size` field is ignored) and `position` is the PR's
 * 1-based index in the array. A PR absent from the array, or a missing/invalid
 * stack number, yields the fully-null tuple.
 *
 * Flat summary objects require positive integers for number, position and
 * size, reject orphan position/size without a number, and reject a size
 * smaller than the position.
 */
export function normalizePrStack(raw: unknown, prNumber: number): PrStackMembership {
  const parsed = parseGitHubStackMembership(raw);
  if (parsed === null) return { ...EMPTY_STACK };

  if (parsed.pullRequests !== null) {
    if (parsed.number === null) return { ...EMPTY_STACK };
    const index = parsed.pullRequests.findIndex(pr => pr.number === prNumber);
    if (index < 0) return { ...EMPTY_STACK };
    return {
      number: parsed.number,
      position: index + 1,
      size: parsed.pullRequests.length,
    };
  }

  if (parsed.number === null || parsed.position === null || parsed.size === null) {
    return { ...EMPTY_STACK };
  }
  if (parsed.size < parsed.position) return { ...EMPTY_STACK };
  return { number: parsed.number, position: parsed.position, size: parsed.size };
}

function hasBaseChange(changes: unknown): boolean {
  if (typeof changes !== 'object' || changes === null || Array.isArray(changes)) return false;
  const base = (changes as Record<string, unknown>).base;
  return base !== undefined && base !== null;
}

export type ResolvedWebhookPrStack = {
  stack: PrStackMembership;
  /** True when the payload carried a coherent, positive stack membership. */
  hasValidStack: boolean;
  /** `stacked` events are authoritative for both stack and unstacking. */
  stackAction: boolean;
  /** `edited` event whose `changes.base` says the base branch moved. */
  baseRetargeting: boolean;
};

export type WebhookPrStackPayload = {
  action: string;
  stack?: unknown;
  changes?: unknown;
  pull_request: {
    number: number;
    stack?: unknown;
  };
};

export function resolveWebhookPrStack(payload: WebhookPrStackPayload): ResolvedWebhookPrStack {
  const rawStack = payload.stack ?? payload.pull_request.stack ?? null;
  const stack = normalizePrStack(rawStack, payload.pull_request.number);
  return {
    stack,
    hasValidStack: stack.number !== null,
    stackAction: payload.action === GITHUB_ACTION.STACKED,
    baseRetargeting: payload.action === GITHUB_ACTION.EDITED && hasBaseChange(payload.changes),
  };
}

function excluded(column: string): SQL {
  return sql.raw(`excluded.${column}`);
}

/**
 * Conflict-set expressions for the PR webhook upsert. Non-authoritative
 * lifecycle deliveries (opened/reopened/synchronize/closed/ready_for_review/
 * converted_to_draft and non-retargeting edited) with omitted or null stack
 * metadata preserve the existing stack columns. Authoritative unstacking
 * (`stacked` without a coherent stack, or an `edited` base retarget) clears
 * them. Stale open/draft deliveries for terminal PRs and stale `opened`
 * redeliveries preserve existing stack columns and base ref.
 */
export function buildWebhookStackConflictSet(args: {
  action: string;
  resolvedStack: ResolvedWebhookPrStack;
}): {
  stack_number: SQL;
  stack_position: SQL;
  stack_size: SQL;
  pr_base_ref: SQL;
} {
  const { action, resolvedStack } = args;
  const table = github_branch_pull_requests;
  const isOpened = action === GITHUB_ACTION.OPENED;
  const isEdited = action === GITHUB_ACTION.EDITED;
  const isStackAction = resolvedStack.stackAction;

  const staleOpenDraft = sql`(
    excluded.pr_state IN ('open', 'draft')
    AND ${table.pr_state} IN ('merged', 'closed')
  )`;
  const baseChanged = sql`${table.pr_base_ref} IS DISTINCT FROM excluded.pr_base_ref`;
  const editedRetarget = isEdited
    ? resolvedStack.baseRetargeting
      ? sql`true`
      : baseChanged
    : sql`false`;

  let writeStack: SQL;
  if (isStackAction) {
    writeStack = sql`NOT ${staleOpenDraft}`;
  } else if (resolvedStack.hasValidStack) {
    writeStack = isOpened
      ? sql`NOT ${staleOpenDraft} AND ${table.stack_number} IS NULL`
      : sql`NOT ${staleOpenDraft}`;
  } else {
    writeStack = sql`false`;
  }
  // A base retarget invalidates any prior stack membership, even when the
  // edited payload still carries the old stack object.
  const clearStack = sql`NOT ${staleOpenDraft} AND (${editedRetarget})`;

  const stackColumn = (column: 'stack_number' | 'stack_position' | 'stack_size'): SQL =>
    sql`CASE
      WHEN ${clearStack} THEN null
      WHEN ${writeStack} THEN ${excluded(column)}
      ELSE ${table[column]}
    END`;

  const preserveBaseRef = sql`(
    ${staleOpenDraft}
    OR (
      ${
        action !== GITHUB_ACTION.EDITED && action !== GITHUB_ACTION.STACKED ? sql`true` : sql`false`
      }
      AND ${table.pr_base_ref} IS NOT NULL
      AND ${table.pr_base_ref} IS DISTINCT FROM excluded.pr_base_ref
    )
  )`;

  return {
    stack_number: stackColumn('stack_number'),
    stack_position: stackColumn('stack_position'),
    stack_size: stackColumn('stack_size'),
    pr_base_ref: sql`CASE WHEN ${preserveBaseRef} THEN ${table.pr_base_ref} ELSE excluded.pr_base_ref END`,
  };
}

function literal(value: number | null): SQL {
  return value === null ? sql`null` : sql`${value}`;
}

/**
 * Compare-and-set REST PR refresh stack conflict set. The refresh owns the
 * whole row (guarded by `updated_at`), so its canonically normalized stack
 * tuple is written, including clearing to null when the PR is no longer
 * stacked.
 */
export function buildRefreshStackConflictSet(stack: PrStackMembership): {
  stack_number: SQL;
  stack_position: SQL;
  stack_size: SQL;
} {
  return {
    stack_number: literal(stack.number),
    stack_position: literal(stack.position),
    stack_size: literal(stack.size),
  };
}

/**
 * Persist a GitHub Stacks API response into the PR cache. Each row update is
 * guarded against concurrent changes since the pre-read expectation:
 *
 *   - `pr_base_ref` changed concurrently (a retarget) blocks the update;
 *   - a newer stack update (different stack, or a larger `stack_size` on the
 *     same stack) blocks the update.
 *
 * Unrelated columns (observations, review decision flags) are intentionally
 * not part of the guard, so an update still succeeds when only those moved.
 */
export type ExpectedPrStackRow = {
  prBaseRef: string | null;
  stackNumber: number | null;
  stackPosition: number | null;
  stackSize: number | null;
};

export async function persistPrStackMembership(args: {
  gitUrl: string;
  owner: WebhookInstallationOwner;
  stackNumber: number | null;
  fallbackStackNumber: number | null;
  pullRequests: readonly GitHubStackPullRequest[];
  /** Cache snapshot read before the Stacks API call, used as the update guard. */
  expectedByPrNumber?: ReadonlyMap<number, ExpectedPrStackRow>;
}): Promise<void> {
  const stackNumber =
    positiveInteger(args.stackNumber) ?? positiveInteger(args.fallbackStackNumber);
  if (stackNumber === null || args.pullRequests.length === 0) return;

  const { db } = await import('@kilocode/web-shared/lib/drizzle');
  const size = args.pullRequests.length;
  const prNumbers = args.pullRequests.map(pr => pr.number);
  const existingRows = await db
    .select({
      prNumber: github_branch_pull_requests.pr_number,
      prBaseRef: github_branch_pull_requests.pr_base_ref,
      stackNumber: github_branch_pull_requests.stack_number,
      stackPosition: github_branch_pull_requests.stack_position,
      stackSize: github_branch_pull_requests.stack_size,
    })
    .from(github_branch_pull_requests)
    .where(
      and(
        eq(github_branch_pull_requests.git_url, args.gitUrl),
        inArray(github_branch_pull_requests.pr_number, prNumbers),
        tenantCachePredicate(args.owner)
      )
    );
  const currentByPrNumber = new Map<number, (typeof existingRows)[number]>();
  for (const row of existingRows) {
    if (row.prNumber !== null) currentByPrNumber.set(row.prNumber, row);
  }

  for (const [index, pullRequest] of args.pullRequests.entries()) {
    const preRead = args.expectedByPrNumber?.get(pullRequest.number);
    const current = currentByPrNumber.get(pullRequest.number);
    const expected = preRead ?? current;
    if (!expected) continue;
    const position = index + 1;

    // Allow the write when the row is unchanged since the pre-read, when there
    // is no existing stack, or when the incoming stack is a non-downgrading
    // update of the same stack.
    // Compare against both the pre-read snapshot and the row's current state:
    // the write is allowed when the stack columns still match the snapshot (no
    // concurrent stack change), or when the current stack is the same target
    // stack and not a downgrade. A concurrent update to a different stack, an
    // unstack, or a larger size on the same stack blocks the write.
    const stackGuard = sql`(
      (
        ${github_branch_pull_requests.stack_number} IS NOT DISTINCT FROM ${expected.stackNumber}
        AND ${github_branch_pull_requests.stack_position} IS NOT DISTINCT FROM ${
          expected.stackPosition
        }
        AND ${github_branch_pull_requests.stack_size} IS NOT DISTINCT FROM ${expected.stackSize}
      )
      OR (
        ${github_branch_pull_requests.stack_number} = ${stackNumber}
        AND COALESCE(${github_branch_pull_requests.stack_size}, 0) <= ${size}
      )
    )`;

    await db
      .update(github_branch_pull_requests)
      .set({
        stack_number: stackNumber,
        stack_position: position,
        stack_size: size,
        ...(pullRequest.baseRef === null ? {} : { pr_base_ref: pullRequest.baseRef }),
        updated_at: sql`now()`,
      })
      .where(
        and(
          eq(github_branch_pull_requests.git_url, args.gitUrl),
          eq(github_branch_pull_requests.pr_number, pullRequest.number),
          tenantCachePredicate(args.owner),
          sql`${github_branch_pull_requests.pr_base_ref} IS NOT DISTINCT FROM ${
            expected.prBaseRef
          }`,
          stackGuard
        )
      );
  }
}
