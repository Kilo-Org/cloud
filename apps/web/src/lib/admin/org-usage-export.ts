import 'server-only';

import { sql } from 'drizzle-orm';
import * as z from 'zod';
import type { DrizzleDatabase } from '@kilocode/web-shared/lib/drizzle';
import { csvField } from '@/lib/admin-csv';
import {
  loadDailyDays,
  planRollupSegments,
  responseModelSql,
  usageSourceSql,
  type HourWindow,
} from '@/lib/usage-analytics/query';

export const MAX_ORG_USAGE_EXPORT_MONTHS = 24;

// The export is built in memory, so it refuses trees beyond these bounds
// rather than truncating them. Real hierarchies are far smaller.
export const MAX_ORGANIZATION_DEPTH = 50;
export const MAX_EXPORT_ORGANIZATIONS = 500;

/** A tree the export refuses, with a message for the admin. */
export class OrgUsageExportTooLargeError extends Error {}

const STATEMENT_TIMEOUT_MS = 120_000;

const monthSchema = z.string().regex(/^2\d{3}-(0[1-9]|1[0-2])$/, 'Use YYYY-MM in 2000-2999');

function monthIndex(month: string): number {
  const [year, monthNumber] = month.split('-').map(Number);
  return year * 12 + (monthNumber - 1);
}

function monthFromIndex(index: number): string {
  const year = Math.floor(index / 12);
  return `${String(year).padStart(4, '0')}-${String((index % 12) + 1).padStart(2, '0')}`;
}

const paramsSchema = z
  .object({ organizationId: z.uuid(), from: monthSchema, to: monthSchema })
  .superRefine((value, ctx) => {
    const span = monthIndex(value.to) - monthIndex(value.from);
    if (span < 0) {
      ctx.addIssue({ code: 'custom', path: ['to'], message: 'To month must not precede from' });
    } else if (span + 1 > MAX_ORG_USAGE_EXPORT_MONTHS) {
      ctx.addIssue({
        code: 'custom',
        path: ['to'],
        message: `At most ${MAX_ORG_USAGE_EXPORT_MONTHS} months can be exported`,
      });
    }
  });

export type OrgUsageExportParams = z.infer<typeof paramsSchema>;

export function parseOrgUsageExportParams(
  searchParams: URLSearchParams
): { ok: true; params: OrgUsageExportParams } | { ok: false; error: string } {
  const parsed = paramsSchema.safeParse({
    organizationId: searchParams.get('organizationId') ?? undefined,
    from: searchParams.get('from') ?? undefined,
    to: searchParams.get('to') ?? undefined,
  });
  if (parsed.success) return { ok: true, params: parsed.data };
  const issue = parsed.error.issues[0];
  const field = issue.path[0];
  return {
    ok: false,
    error:
      field === 'organizationId'
        ? 'Invalid organizationId. Use an organization UUID.'
        : `Invalid ${String(field)}: ${issue.message}. Months use YYYY-MM.`,
  };
}

/** Months from `from` through `to`, inclusive, as YYYY-MM. */
export function monthsInRange(from: string, to: string): string[] {
  const months: string[] = [];
  for (let index = monthIndex(from); index <= monthIndex(to); index++) {
    months.push(monthFromIndex(index));
  }
  return months;
}

function firstDayOf(month: string): string {
  return `${month}-01`;
}

function firstDayAfter(month: string): string {
  return firstDayOf(monthFromIndex(monthIndex(month) + 1));
}

function daysInMonth(month: string): number {
  const [year, monthNumber] = month.split('-').map(Number);
  return new Date(Date.UTC(year, monthNumber, 0)).getUTCDate();
}

const ZERO = BigInt(0);
const MICRODOLLARS_PER_DOLLAR = BigInt(1_000_000);

/** USD with six decimals from integer microdollars, without floating point. */
export function formatMicrodollars(microdollars: bigint): string {
  const negative = microdollars < ZERO;
  const absolute = negative ? -microdollars : microdollars;
  const whole = absolute / MICRODOLLARS_PER_DOLLAR;
  const fraction = String(absolute % MICRODOLLARS_PER_DOLLAR).padStart(6, '0');
  return `${negative ? '-' : ''}${whole}.${fraction}`;
}

export type ExportedOrganization = {
  id: string;
  name: string;
  parentId: string | null;
  depth: number;
  deletedAt: string | null;
  numericId: number | null;
};

type MonthlyUsage = { spend: bigint; requests: bigint };

export type OrgUsageExportData = {
  organizations: ExportedOrganization[];
  months: string[];
  /** Spend and requests by organization id and month. */
  monthly: Map<string, Map<string, MonthlyUsage>>;
  byModel: Array<{
    organizationId: string;
    month: string;
    model: string;
    spend: bigint;
    requests: bigint;
  }>;
  coverage: Array<{
    month: string;
    daysInMonth: number;
    hoursInMonth: number;
    hoursBuilt: number;
  }>;
};

/**
 * The organization and its descendants, soft-deleted ones included because
 * their usage still counts. A path guards against cycles.
 */
async function loadOrganizationTree(
  database: DrizzleDatabase,
  rootId: string
): Promise<ExportedOrganization[]> {
  const result = await database.execute<{
    id: string;
    name: string;
    parent_organization_id: string | null;
    depth: number;
    deleted_at: string | null;
    organization_numeric_id: number | null;
  }>(sql`
    WITH RECURSIVE tree AS (
      SELECT o.id, o.name, o.parent_organization_id, o.deleted_at, o.organization_numeric_id,
        0 AS depth, ARRAY[o.id] AS path
      FROM organizations o
      WHERE o.id = ${rootId}::uuid
      UNION ALL
      SELECT c.id, c.name, c.parent_organization_id, c.deleted_at, c.organization_numeric_id,
        t.depth + 1, t.path || c.id
      FROM organizations c
      JOIN tree t ON c.parent_organization_id = t.id
      WHERE NOT c.id = ANY(t.path) AND t.depth <= ${MAX_ORGANIZATION_DEPTH}
    )
    SELECT id, name, parent_organization_id, depth,
      to_char(deleted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS deleted_at,
      organization_numeric_id
    FROM tree
    ORDER BY depth, name, id
    LIMIT ${MAX_EXPORT_ORGANIZATIONS + 1}
  `);
  return result.rows.map(row => ({
    id: row.id,
    name: row.name,
    parentId: row.parent_organization_id,
    depth: Number(row.depth),
    deletedAt: row.deleted_at,
    numericId: row.organization_numeric_id,
  }));
}

/**
 * Spend per organization, month and model, read as the usage dashboard reads
 * it: from `usage_daily` for the days it holds as currently built and from
 * `usage_hourly` for the rest, in one snapshot. Counts the cost of
 * organization members (rows with a user), with the dashboard's reported model.
 */
export async function loadOrgUsageExport(
  database: DrizzleDatabase,
  params: OrgUsageExportParams
): Promise<OrgUsageExportData | null> {
  const months = monthsInRange(params.from, params.to);
  const fromDay = firstDayOf(params.from);
  const toExclusiveDay = firstDayAfter(params.to);
  const window: HourWindow = {
    start: `${fromDay}T00:00:00.000Z`,
    end: `${toExclusiveDay}T00:00:00.000Z`,
  };

  return database.transaction(
    async transaction => {
      const tx = transaction as unknown as DrizzleDatabase;
      // SET does not accept parameters; the timeout is a constant integer.
      await tx.execute(sql.raw(`SET LOCAL statement_timeout = '${STATEMENT_TIMEOUT_MS}'`));

      const organizations = await loadOrganizationTree(tx, params.organizationId);
      if (organizations.length === 0) return null;
      if (organizations.length > MAX_EXPORT_ORGANIZATIONS) {
        throw new OrgUsageExportTooLargeError(
          `The organization has more than ${MAX_EXPORT_ORGANIZATIONS} organizations in its tree, more than this export supports.`
        );
      }
      if (organizations.some(org => org.depth > MAX_ORGANIZATION_DEPTH)) {
        throw new OrgUsageExportTooLargeError(
          `The organization tree is deeper than ${MAX_ORGANIZATION_DEPTH} levels, more than this export supports.`
        );
      }

      const numericIds = organizations.flatMap(org =>
        org.numericId === null ? [] : [org.numericId]
      );
      const idByNumeric = new Map(
        organizations.flatMap(org =>
          org.numericId === null ? [] : ([[org.numericId, org.id]] as const)
        )
      );

      const monthly = new Map<string, Map<string, MonthlyUsage>>();
      const byModel: OrgUsageExportData['byModel'] = [];
      if (numericIds.length > 0) {
        const segments = planRollupSegments(window, await loadDailyDays(tx, window));
        const source = usageSourceSql({ rollup: segments, live: null }, () => [
          sql`u.organization_numeric_id = ANY(${sql.param(numericIds)}::int[])`,
          sql`u.user_numeric_id IS NOT NULL`,
        ]);
        const usage = await tx.execute<{
          organization_numeric_id: number;
          month: string;
          model: string;
          cost: string;
          requests: string;
        }>(sql`
          WITH agg AS (
            SELECT u.organization_numeric_id,
              to_char(u.hour AT TIME ZONE 'UTC', 'YYYY-MM') AS month,
              ${responseModelSql('rollup')} AS model_id,
              SUM(u.cost_microdollars) AS cost,
              SUM(u.request_count) AS requests
            FROM ${source.from}
            GROUP BY 1, 2, 3
          )
          SELECT agg.organization_numeric_id,
            agg.month,
            COALESCE(m.usage_model, 'unknown') AS model,
            SUM(agg.cost)::text AS cost,
            SUM(agg.requests)::text AS requests
          FROM agg
          LEFT JOIN usage_model m ON m.usage_model_id = agg.model_id
          GROUP BY 1, 2, 3
        `);

        for (const row of usage.rows) {
          const organizationId = idByNumeric.get(row.organization_numeric_id);
          if (organizationId === undefined) continue;
          const spend = BigInt(row.cost);
          const requests = BigInt(row.requests);
          byModel.push({ organizationId, month: row.month, model: row.model, spend, requests });

          const byMonth = monthly.get(organizationId) ?? new Map<string, MonthlyUsage>();
          const total = byMonth.get(row.month) ?? { spend: ZERO, requests: ZERO };
          byMonth.set(row.month, {
            spend: total.spend + spend,
            requests: total.requests + requests,
          });
          monthly.set(organizationId, byMonth);
        }
      }

      const built = await tx.execute<{ month: string; hours_built: number }>(sql`
        SELECT to_char(hour AT TIME ZONE 'UTC', 'YYYY-MM') AS month, count(*)::int AS hours_built
        FROM usage_hourly_hours
        WHERE hour >= ${window.start}::timestamptz AND hour < ${window.end}::timestamptz
        GROUP BY 1
      `);
      const builtByMonth = new Map(built.rows.map(row => [row.month, Number(row.hours_built)]));
      const coverage = months.map(month => ({
        month,
        daysInMonth: daysInMonth(month),
        hoursInMonth: daysInMonth(month) * 24,
        hoursBuilt: builtByMonth.get(month) ?? 0,
      }));

      return { organizations, months, monthly, byModel, coverage };
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' }
  );
}

function csv(header: string[], rows: string[][]): string {
  return [header, ...rows].map(row => row.join(',')).join('\r\n') + '\r\n';
}

function compareOrganizations(a: ExportedOrganization, b: ExportedOrganization): number {
  return a.name.localeCompare(b.name) || a.id.localeCompare(b.id);
}

/**
 * The CSV files of the export by file name. Text goes through `csvField`;
 * numbers and months are generated here and written as they are, since the
 * literal-text prefix would corrupt a negative amount.
 */
export function buildOrgUsageCsvs(data: OrgUsageExportData): Record<string, string> {
  const organizations = [...data.organizations].sort(compareOrganizations);
  const nameOf = new Map(data.organizations.map(org => [org.id, org.name]));
  const rank = new Map(organizations.map((org, index) => [org.id, index]));

  const organizationRows = data.organizations.map(org => [
    csvField(org.id),
    csvField(org.name),
    csvField(org.parentId ?? ''),
    String(org.depth),
    csvField(org.deletedAt ?? ''),
  ]);

  const monthlyRows = organizations.flatMap(org =>
    data.months.map(month => {
      const total = data.monthly.get(org.id)?.get(month) ?? { spend: ZERO, requests: ZERO };
      return [
        csvField(org.id),
        csvField(org.name),
        month,
        formatMicrodollars(total.spend),
        total.requests.toString(),
      ];
    })
  );

  const modelRows = [...data.byModel]
    .sort(
      (a, b) =>
        (rank.get(a.organizationId) ?? 0) - (rank.get(b.organizationId) ?? 0) ||
        a.month.localeCompare(b.month) ||
        (a.spend === b.spend ? 0 : a.spend > b.spend ? -1 : 1) ||
        a.model.localeCompare(b.model)
    )
    .map(row => [
      csvField(row.organizationId),
      csvField(nameOf.get(row.organizationId) ?? ''),
      row.month,
      csvField(row.model),
      formatMicrodollars(row.spend),
      row.requests.toString(),
    ]);

  const coverageRows = data.coverage.map(row => [
    row.month,
    String(row.daysInMonth),
    String(row.hoursInMonth),
    String(row.hoursBuilt),
  ]);

  return {
    'organizations.csv': csv(
      ['organization_id', 'organization_name', 'parent_organization_id', 'depth', 'deleted_at'],
      organizationRows
    ),
    'monthly_totals.csv': csv(
      ['organization_id', 'organization_name', 'month', 'spend_usd', 'requests'],
      monthlyRows
    ),
    'spend_by_model.csv': csv(
      ['organization_id', 'organization_name', 'month', 'model', 'spend_usd', 'requests'],
      modelRows
    ),
    'coverage.csv': csv(['month', 'days_in_month', 'hours_in_month', 'hours_built'], coverageRows),
  };
}

export function orgUsageExportFilename(params: OrgUsageExportParams): string {
  return `org-usage-${params.organizationId}-${params.from}-${params.to}.zip`;
}
