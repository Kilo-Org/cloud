import { adminProcedure, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { TRPCError } from '@trpc/server';
import { code_indexing_manifest, organizations, kilocode_users } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { getTableName, sql } from 'drizzle-orm';
import * as z from 'zod';
import { chunkCountToSizeKbSql } from '@/lib/code-indexing/util';
import {
  CODE_INDEXING_GONE_MESSAGE,
  isCodeIndexingEnabled,
} from '@/lib/code-indexing/availability.server';

const codeIndexingAdminProcedure = adminProcedure.use(async ({ next }) => {
  if (!isCodeIndexingEnabled()) {
    throw new TRPCError({
      code: 'NOT_FOUND',
      message: CODE_INDEXING_GONE_MESSAGE,
    });
  }

  return next();
});

const SHARED_SORT_COLUMNS = [
  'chunk_count',
  'project_count',
  'branch_count',
  'percentage_of_rows',
  'size_kb',
  'last_modified',
] as const;

const sharedPaginationFields = {
  page: z.number().int().min(1).default(1),
  pageSize: z.number().int().min(1).max(100).default(20),
  sortOrder: z.enum(['asc', 'desc']).default('desc'),
};

const PaginationInputSchema = z.object({
  ...sharedPaginationFields,
  sortBy: z.enum(['organization_name', ...SHARED_SORT_COLUMNS]).default('size_kb'),
});

const UserPaginationInputSchema = z.object({
  ...sharedPaginationFields,
  sortBy: z.enum(['user_email', ...SHARED_SORT_COLUMNS]).default('size_kb'),
});

const summaryMetricFields = {
  chunk_count: z.number(),
  project_count: z.number(),
  branch_count: z.number(),
  percentage_of_rows: z.number(),
  size_kb: z.number(),
  last_modified: z.string(),
};

const paginationResponseFields = {
  total: z.number(),
  page: z.number(),
  pageSize: z.number(),
  totalPages: z.number(),
};

const IndexOperationalInfoSchema = z.object({
  items: z.array(
    z.object({
      organization_id: z.string(),
      organization_name: z.string(),
      ...summaryMetricFields,
    })
  ),
  ...paginationResponseFields,
});

const UserIndexOperationalInfoSchema = z.object({
  items: z.array(
    z.object({
      kilo_user_id: z.string(),
      user_email: z.string(),
      ...summaryMetricFields,
    })
  ),
  ...paginationResponseFields,
});

type SummaryStatsInput = {
  page: number;
  pageSize: number;
  sortBy: string;
  sortOrder: 'asc' | 'desc';
};

type SummaryStatsConfig = {
  idColumn: 'organization_id' | 'kilo_user_id';
  labelColumn: 'organization_name' | 'user_email';
  joinTableName: string;
  joinLabelColumn: string;
  userFilter: 'IS NULL' | 'IS NOT NULL';
};

const organizationSummaryConfig: SummaryStatsConfig = {
  idColumn: 'organization_id',
  labelColumn: 'organization_name',
  joinTableName: getTableName(organizations),
  joinLabelColumn: organizations.name.name,
  userFilter: 'IS NULL',
};

const userSummaryConfig: SummaryStatsConfig = {
  idColumn: 'kilo_user_id',
  labelColumn: 'user_email',
  joinTableName: getTableName(kilocode_users),
  joinLabelColumn: kilocode_users.google_user_email.name,
  userFilter: 'IS NOT NULL',
};

async function querySummaryStats(input: SummaryStatsInput, config: SummaryStatsConfig) {
  const { page, pageSize, sortBy, sortOrder } = input;
  const offset = (page - 1) * pageSize;
  const allowedSortColumns = new Set<string>([config.labelColumn, ...SHARED_SORT_COLUMNS]);
  const sortColumn = allowedSortColumns.has(sortBy) ? sortBy : 'size_kb';
  const manifestTableName = getTableName(code_indexing_manifest);
  const manifestIdColumn = code_indexing_manifest[config.idColumn].name;
  const userIdColumn = code_indexing_manifest.kilo_user_id.name;

  const { rows } = await db.execute(sql`
      WITH table_stats AS MATERIALIZED (
          SELECT
              ${sql.identifier(manifestIdColumn)} AS ${sql.identifier(config.idColumn)},
              SUM(chunk_count) as chunk_count,
              SUM(chunk_count) * 100.0 / SUM(SUM(chunk_count)) OVER () as percentage,
              COUNT(DISTINCT project_id) as project_count,
              COUNT(DISTINCT git_branch) as branch_count,
              MAX(created_at) as last_modified
          FROM ${sql.identifier(manifestTableName)}
          WHERE ${sql.identifier(userIdColumn)} ${sql.raw(config.userFilter)}
          GROUP BY ${sql.identifier(manifestIdColumn)}
      ),
      joined AS (
          SELECT
              ts.${sql.identifier(config.idColumn)},
              t.${sql.identifier(config.joinLabelColumn)} as ${sql.identifier(config.labelColumn)},
              ts.chunk_count::int as chunk_count,
              ts.project_count::int as project_count,
              ts.branch_count::int as branch_count,
              ROUND(ts.percentage, 2) as percentage_of_rows,
              ${chunkCountToSizeKbSql(sql.raw('ts.chunk_count'))} as size_kb,
              ts.last_modified
          FROM table_stats ts
          LEFT JOIN ${sql.identifier(config.joinTableName)} t ON ts.${sql.identifier(config.idColumn)} = t.id
      ),
      ranked AS (
          SELECT
              j.*,
              ROW_NUMBER() OVER (ORDER BY ${sql.identifier(sortColumn)} ${sql.raw(sortOrder.toUpperCase())}) as row_num,
              COUNT(*) OVER ()::int as total
          FROM joined j
      )
      SELECT
          COALESCE(MAX(r.total), 0)::int as total,
          COALESCE(
              JSON_AGG(
                  JSON_BUILD_OBJECT(
                      ${sql.raw(`'${config.idColumn}'`)}, r.${sql.identifier(config.idColumn)},
                      ${sql.raw(`'${config.labelColumn}'`)}, r.${sql.identifier(config.labelColumn)},
                      'chunk_count', r.chunk_count,
                      'project_count', r.project_count,
                      'branch_count', r.branch_count,
                      'percentage_of_rows', r.percentage_of_rows,
                      'size_kb', r.size_kb,
                      'last_modified', r.last_modified
                  ) ORDER BY r.row_num
              ) FILTER (WHERE r.row_num > ${offset} AND r.row_num <= ${offset + pageSize}),
              '[]'::json
          ) as items
      FROM ranked r;
      `);

  const resultRow = rows[0] as { total?: number; items?: unknown } | undefined;
  const total = Number(resultRow?.total ?? 0);
  const rawItems = Array.isArray(resultRow?.items) ? resultRow.items : [];
  const items = rawItems.map(row => {
    const record = row as Record<string, unknown>;
    return {
      ...record,
      chunk_count: Number(record.chunk_count),
      project_count: Number(record.project_count),
      branch_count: Number(record.branch_count),
      percentage_of_rows: Number(record.percentage_of_rows),
      size_kb: Number(record.size_kb),
    };
  });

  return {
    items,
    total,
    page,
    pageSize,
    totalPages: Math.ceil(total / pageSize),
  };
}

export const codeIndexingAdminRouter = createTRPCRouter({
  getSummaryStats: codeIndexingAdminProcedure
    .input(PaginationInputSchema)
    .output(IndexOperationalInfoSchema)
    .query(async ({ input }) => {
      return IndexOperationalInfoSchema.parse(
        await querySummaryStats(input, organizationSummaryConfig)
      );
    }),

  getUserSummaryStats: codeIndexingAdminProcedure
    .input(UserPaginationInputSchema)
    .output(UserIndexOperationalInfoSchema)
    .query(async ({ input }) => {
      return UserIndexOperationalInfoSchema.parse(
        await querySummaryStats(input, userSummaryConfig)
      );
    }),
});
