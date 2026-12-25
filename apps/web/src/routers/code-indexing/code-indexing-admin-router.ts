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

const PaginationInputSchema = z.object({
  page: z.number().int().min(1).default(1),
  pageSize: z.number().int().min(1).max(100).default(20),
  sortBy: z
    .enum([
      'organization_name',
      'chunk_count',
      'project_count',
      'branch_count',
      'percentage_of_rows',
      'size_kb',
      'last_modified',
    ])
    .default('size_kb'),
  sortOrder: z.enum(['asc', 'desc']).default('desc'),
});

const UserPaginationInputSchema = z.object({
  page: z.number().int().min(1).default(1),
  pageSize: z.number().int().min(1).max(100).default(20),
  sortBy: z
    .enum([
      'user_email',
      'chunk_count',
      'project_count',
      'branch_count',
      'percentage_of_rows',
      'size_kb',
      'last_modified',
    ])
    .default('size_kb'),
  sortOrder: z.enum(['asc', 'desc']).default('desc'),
});

const IndexOperationalInfoSchema = z.object({
  items: z.array(
    z.object({
      organization_id: z.string(),
      organization_name: z.string(),
      chunk_count: z.number(),
      project_count: z.number(),
      branch_count: z.number(),
      percentage_of_rows: z.number(),
      size_kb: z.number(),
      last_modified: z.string(),
    })
  ),
  total: z.number(),
  page: z.number(),
  pageSize: z.number(),
  totalPages: z.number(),
});

const UserIndexOperationalInfoSchema = z.object({
  items: z.array(
    z.object({
      kilo_user_id: z.string(),
      user_email: z.string(),
      chunk_count: z.number(),
      project_count: z.number(),
      branch_count: z.number(),
      percentage_of_rows: z.number(),
      size_kb: z.number(),
      last_modified: z.string(),
    })
  ),
  total: z.number(),
  page: z.number(),
  pageSize: z.number(),
  totalPages: z.number(),
});

export const codeIndexingAdminRouter = createTRPCRouter({
  getSummaryStats: codeIndexingAdminProcedure
    .input(PaginationInputSchema)
    .output(IndexOperationalInfoSchema)
    .query(async ({ input }) => {
      const { page, pageSize, sortBy, sortOrder } = input;
      const offset = (page - 1) * pageSize;

      const sortColumnMap: Record<string, string> = {
        organization_name: 'organization_name',
        chunk_count: 'chunk_count',
        project_count: 'project_count',
        branch_count: 'branch_count',
        percentage_of_rows: 'percentage_of_rows',
        size_kb: 'size_kb',
        last_modified: 'last_modified',
      };
      const sortColumn = sortColumnMap[sortBy] || 'size_kb';
      const manifestTableName = getTableName(code_indexing_manifest);
      const orgTableName = getTableName(organizations);
      const orgIdColumn = code_indexing_manifest.organization_id.name;
      const orgNameColumn = organizations.name.name;
      const userIdColumn = code_indexing_manifest.kilo_user_id.name;

      const { rows } = await db.execute(sql`
      WITH table_stats AS MATERIALIZED (
          SELECT
              ${sql.identifier(orgIdColumn)} AS organization_id,
              SUM(chunk_count) as chunk_count,
              SUM(chunk_count) * 100.0 / SUM(SUM(chunk_count)) OVER () as percentage,
              COUNT(DISTINCT project_id) as project_count,
              COUNT(DISTINCT git_branch) as branch_count,
              MAX(created_at) as last_modified
          FROM ${sql.identifier(manifestTableName)}
          WHERE ${sql.identifier(userIdColumn)} IS NULL
          GROUP BY ${sql.identifier(orgIdColumn)}
      ),
      joined AS (
          SELECT
              ts.organization_id,
              o.${sql.identifier(orgNameColumn)} as organization_name,
              ts.chunk_count::int as chunk_count,
              ts.project_count::int as project_count,
              ts.branch_count::int as branch_count,
              ROUND(ts.percentage, 2) as percentage_of_rows,
              ${chunkCountToSizeKbSql(sql.raw('ts.chunk_count'))} as size_kb,
              ts.last_modified
          FROM table_stats ts
          LEFT JOIN ${sql.identifier(orgTableName)} o ON ts.organization_id = o.id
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
                      'organization_id', r.organization_id,
                      'organization_name', r.organization_name,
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
      const items = rawItems.map(row => ({
        ...(row as Record<string, unknown>),
        chunk_count: Number((row as Record<string, unknown>).chunk_count),
        project_count: Number((row as Record<string, unknown>).project_count),
        branch_count: Number((row as Record<string, unknown>).branch_count),
        percentage_of_rows: Number((row as Record<string, unknown>).percentage_of_rows),
        size_kb: Number((row as Record<string, unknown>).size_kb),
      }));

      return IndexOperationalInfoSchema.parse({
        items,
        total,
        page,
        pageSize,
        totalPages: Math.ceil(total / pageSize),
      });
    }),

  getUserSummaryStats: codeIndexingAdminProcedure
    .input(UserPaginationInputSchema)
    .output(UserIndexOperationalInfoSchema)
    .query(async ({ input }) => {
      const { page, pageSize, sortBy, sortOrder } = input;
      const offset = (page - 1) * pageSize;

      const sortColumnMap: Record<string, string> = {
        user_email: 'user_email',
        chunk_count: 'chunk_count',
        project_count: 'project_count',
        branch_count: 'branch_count',
        percentage_of_rows: 'percentage_of_rows',
        size_kb: 'size_kb',
        last_modified: 'last_modified',
      };
      const sortColumn = sortColumnMap[sortBy] || 'size_kb';
      const manifestTableName = getTableName(code_indexing_manifest);
      const usersTableName = getTableName(kilocode_users);
      const userIdColumn = code_indexing_manifest.kilo_user_id.name;
      const userEmailColumn = kilocode_users.google_user_email.name;

      const { rows } = await db.execute(sql`
      WITH table_stats AS MATERIALIZED (
          SELECT
              ${sql.identifier(userIdColumn)} AS kilo_user_id,
              SUM(chunk_count) as chunk_count,
              SUM(chunk_count) * 100.0 / SUM(SUM(chunk_count)) OVER () as percentage,
              COUNT(DISTINCT project_id) as project_count,
              COUNT(DISTINCT git_branch) as branch_count,
              MAX(created_at) as last_modified
          FROM ${sql.identifier(manifestTableName)}
          WHERE ${sql.identifier(userIdColumn)} IS NOT NULL
          GROUP BY ${sql.identifier(userIdColumn)}
      ),
      joined AS (
          SELECT
              ts.kilo_user_id,
              u.${sql.identifier(userEmailColumn)} as user_email,
              ts.chunk_count::int as chunk_count,
              ts.project_count::int as project_count,
              ts.branch_count::int as branch_count,
              ROUND(ts.percentage, 2) as percentage_of_rows,
              ${chunkCountToSizeKbSql(sql.raw('ts.chunk_count'))} as size_kb,
              ts.last_modified
          FROM table_stats ts
          LEFT JOIN ${sql.identifier(usersTableName)} u ON ts.kilo_user_id = u.id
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
                      'kilo_user_id', r.kilo_user_id,
                      'user_email', r.user_email,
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
      const items = rawItems.map(row => ({
        ...(row as Record<string, unknown>),
        chunk_count: Number((row as Record<string, unknown>).chunk_count),
        project_count: Number((row as Record<string, unknown>).project_count),
        branch_count: Number((row as Record<string, unknown>).branch_count),
        percentage_of_rows: Number((row as Record<string, unknown>).percentage_of_rows),
        size_kb: Number((row as Record<string, unknown>).size_kb),
      }));

      return UserIndexOperationalInfoSchema.parse({
        items,
        total,
        page,
        pageSize,
        totalPages: Math.ceil(total / pageSize),
      });
    }),
});
