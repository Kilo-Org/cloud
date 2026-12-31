import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { emailDomainSuffixes, findBlacklistedDomains } from '@kilocode/worker-utils/account-access';
import type { UsersApiResponse, SortableField, UserTableProps } from '@/types/admin';
import {
  parseAutoTopUpFilter,
  parseBlockedStatusFilter,
  parseHasValidationFilter,
  parseOrgMembershipFilter,
  parsePaymentStatusFilter,
  sortableFields,
} from '@/types/admin';
import { toClientUser } from '@/lib/user/client-user';
import { escapeLikePattern } from '@/lib/sql-like';
import { sanitizeErrorForTelemetry } from '@/lib/sanitize-error-for-telemetry';
import {
  describePaymentMethods,
  getPaymentStatusByUserIds,
} from '@kilocode/web-shared/lib/admin-utils-serverside';
import { getUsersWithAnyFreeWelcomeCredits } from '@kilocode/web-shared/lib/welcomeCredits';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { unblockedAccountSql } from '@kilocode/db';
import {
  kilocode_users,
  user_admin_notes,
  referral_codes,
  organization_memberships,
  type User,
} from '@kilocode/db/schema';
import {
  ilike,
  or,
  asc,
  desc,
  count,
  inArray,
  eq,
  and,
  isNull,
  not,
  gt,
  exists,
  notExists,
  sql,
  getTableColumns,
} from 'drizzle-orm';
import { captureException } from '@sentry/nextjs';
import {
  DEFAULT_PAGE_SIZE,
  MAX_PAGE_NUMBER,
  MAX_PAGE_SIZE,
} from '@kilocode/web-shared/types/pagination';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STRIPE_CUSTOMER_ID_PATTERN = /^cus_[A-Za-z0-9]+$/;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/i;
const SHA256_BASE64_PATTERN = /^[A-Za-z0-9+/]{43}=$/;

function isExactIdentifierSearchTerm(searchTerm: string): boolean {
  return (
    UUID_PATTERN.test(searchTerm) ||
    STRIPE_CUSTOMER_ID_PATTERN.test(searchTerm) ||
    SHA256_HEX_PATTERN.test(searchTerm) ||
    SHA256_BASE64_PATTERN.test(searchTerm)
  );
}

function shouldLookupReferralCode(searchTerm: string): boolean {
  return !searchTerm.includes('@') && !/\s/.test(searchTerm);
}

export async function GET(
  request: NextRequest
): Promise<NextResponse<{ error: string } | UsersApiResponse>> {
  const { searchParams } = new URL(request.url);
  const parsedPage = Number.parseInt(searchParams.get('page') || '1', 10);
  const page = Number.isFinite(parsedPage) ? Math.min(MAX_PAGE_NUMBER, Math.max(1, parsedPage)) : 1;
  const parsedLimit = Number.parseInt(searchParams.get('limit') || String(DEFAULT_PAGE_SIZE), 10);
  const limit = Number.isFinite(parsedLimit)
    ? Math.min(MAX_PAGE_SIZE, Math.max(1, parsedLimit))
    : DEFAULT_PAGE_SIZE;
  const sortBy = (searchParams.get('sortBy') || 'created_at') as SortableField;
  const sortOrder = searchParams.get('sortOrder') === 'asc' ? 'asc' : 'desc';
  const searchTerm = searchParams.get('search')?.trim() || '';
  const notesSearchTerm = searchParams.get('notesSearch')?.trim() || '';
  const hasValidationStytch = parseHasValidationFilter(searchParams.get('hasValidationStytch'));
  const hasValidationNovelCard = parseHasValidationFilter(
    searchParams.get('hasValidationNovelCard')
  );
  const blockedStatus = parseBlockedStatusFilter(searchParams.get('blockedStatus'));
  const orgMembership = parseOrgMembershipFilter(searchParams.get('orgMembership'));
  const paymentStatus = parsePaymentStatusFilter(searchParams.get('paymentStatus'));
  const autoTopUp = parseAutoTopUpFilter(searchParams.get('autoTopUp'));

  try {
    const { authFailedResponse } = await getUserFromAuth({ adminOnly: true });
    if (authFailedResponse) {
      return authFailedResponse;
    }

    const sortField = sortableFields.includes(sortBy) ? sortBy : 'created_at';

    const conditions = [];

    if (searchTerm) {
      const referralCodeOwnerId = shouldLookupReferralCode(searchTerm)
        ? (
            await db
              .select({ kilo_user_id: referral_codes.kilo_user_id })
              .from(referral_codes)
              .where(eq(referral_codes.code, searchTerm))
              .limit(1)
          )[0]?.kilo_user_id
        : undefined;

      const identifierConditions = [
        eq(kilocode_users.id, searchTerm),
        eq(kilocode_users.stripe_customer_id, searchTerm),
        eq(kilocode_users.openrouter_upstream_safety_identifier, searchTerm),
        eq(kilocode_users.openrouter_downstream_safety_identifier, searchTerm),
        eq(kilocode_users.vercel_downstream_safety_identifier, searchTerm),
        ...(referralCodeOwnerId ? [eq(kilocode_users.id, referralCodeOwnerId)] : []),
      ];

      if (isExactIdentifierSearchTerm(searchTerm)) {
        conditions.push(or(...identifierConditions));
      } else {
        const escapedSearchTerm = escapeLikePattern(searchTerm);
        conditions.push(
          or(
            ilike(kilocode_users.google_user_email, `%${escapedSearchTerm}%`),
            ilike(kilocode_users.google_user_name, `%${escapedSearchTerm}%`),
            ...identifierConditions
          )
        );
      }
    }

    if (notesSearchTerm) {
      const escapedNotesSearchTerm = escapeLikePattern(notesSearchTerm);
      conditions.push(
        or(
          ilike(kilocode_users.blocked_reason, `%${escapedNotesSearchTerm}%`),
          exists(
            db
              .select({ one: sql`1` })
              .from(user_admin_notes)
              .where(
                and(
                  eq(user_admin_notes.kilo_user_id, kilocode_users.id),
                  ilike(user_admin_notes.note_content, `%${escapedNotesSearchTerm}%`)
                )
              )
          )
        )
      );
    }

    if (hasValidationStytch === 'true') {
      conditions.push(eq(kilocode_users.has_validation_stytch, true));
    } else if (hasValidationStytch === 'false') {
      conditions.push(
        or(
          eq(kilocode_users.has_validation_stytch, false),
          isNull(kilocode_users.has_validation_stytch)
        )
      );
    }

    if (hasValidationNovelCard === 'true') {
      conditions.push(eq(kilocode_users.has_validation_novel_card_with_hold, true));
    } else if (hasValidationNovelCard === 'false') {
      conditions.push(eq(kilocode_users.has_validation_novel_card_with_hold, false));
    }

    if (blockedStatus === 'blocked') {
      conditions.push(not(unblockedAccountSql()));
    } else if (blockedStatus === 'not_blocked') {
      conditions.push(unblockedAccountSql());
    }

    if (orgMembership === 'in_org') {
      conditions.push(
        exists(
          db
            .select({ one: sql`1` })
            .from(organization_memberships)
            .where(eq(organization_memberships.kilo_user_id, kilocode_users.id))
        )
      );
    } else if (orgMembership === 'not_in_org') {
      conditions.push(
        notExists(
          db
            .select({ one: sql`1` })
            .from(organization_memberships)
            .where(eq(organization_memberships.kilo_user_id, kilocode_users.id))
        )
      );
    }

    if (paymentStatus === 'paid') {
      conditions.push(gt(kilocode_users.total_microdollars_acquired, 0));
    } else if (paymentStatus === 'never_paid') {
      conditions.push(
        or(
          eq(kilocode_users.total_microdollars_acquired, 0),
          isNull(kilocode_users.total_microdollars_acquired)
        )
      );
    }

    if (autoTopUp === 'enabled') {
      conditions.push(eq(kilocode_users.auto_top_up_enabled, true));
    } else if (autoTopUp === 'disabled') {
      conditions.push(eq(kilocode_users.auto_top_up_enabled, false));
    }

    const whereCondition = conditions.length > 0 ? and(...conditions) : undefined;

    const orderFunction = sortOrder === 'asc' ? asc : desc;
    const orderCondition = orderFunction(kilocode_users[sortField]);

    const offset = (page - 1) * limit;
    let users: User[];
    let totalUserCount: number;

    if (searchTerm) {
      const usersWithTotalCount = await db
        .select({
          ...getTableColumns(kilocode_users),
          total_count: sql<number>`COUNT(*) OVER()::int`,
        })
        .from(kilocode_users)
        .where(whereCondition)
        .orderBy(orderCondition)
        .limit(limit)
        .offset(offset);

      if (usersWithTotalCount.length > 0) {
        totalUserCount = usersWithTotalCount[0].total_count;
      } else if (offset === 0) {
        totalUserCount = 0;
      } else {
        const [totalUserCountResult] = await db
          .select({ count: count() })
          .from(kilocode_users)
          .where(whereCondition);
        totalUserCount = totalUserCountResult?.count || 0;
      }

      users = usersWithTotalCount.map(({ total_count: _totalCount, ...user }) => user);
    } else {
      const [foundUsers, totalUserCountResult] = await Promise.all([
        db.query.kilocode_users.findMany({
          where: whereCondition,
          orderBy: orderCondition,
          limit: limit,
          offset,
        }),
        db.select({ count: count() }).from(kilocode_users).where(whereCondition),
      ]);
      users = foundUsers;
      totalUserCount = totalUserCountResult[0]?.count || 0;
    }

    const totalPages = Math.ceil(totalUserCount / limit);

    if (users.length === 0) {
      return NextResponse.json({
        users: [],
        pagination: {
          page,
          limit,
          total: totalUserCount,
          totalPages,
        },
      } satisfies UsersApiResponse);
    }

    const userIds = users.map(user => user.id);
    const domainSuffixesByUserId = new Map(
      users.map(user => [user.id, emailDomainSuffixes(user.google_user_email)])
    );

    const [paymentMethodsByUserId, notes, usersWithValidationCredits, blacklistedDomains] =
      await Promise.all([
        getPaymentStatusByUserIds(userIds),
        db.query.user_admin_notes.findMany({
          where: inArray(user_admin_notes.kilo_user_id, userIds),
          orderBy: desc(user_admin_notes.created_at),
        }),
        getUsersWithAnyFreeWelcomeCredits(userIds),
        findBlacklistedDomains(db, [...new Set([...domainSuffixesByUserId.values()].flat())]),
      ]);

    const notesByUserId = Map.groupBy(notes, note => note.kilo_user_id);

    const usersWithPaymentStatus: UserTableProps[] = users.map(user => ({
      ...toClientUser(user),
      paymentMethodStatus: describePaymentMethods(
        paymentMethodsByUserId[user.id] || [],
        user,
        usersWithValidationCredits.has(user.id)
      ),
      admin_notes: notesByUserId.get(user.id)?.map(o => ({ ...o, admin_kilo_user: null })) || [],
      is_blacklisted_by_domain: (domainSuffixesByUserId.get(user.id) ?? []).some(domain =>
        blacklistedDomains.has(domain)
      ),
    }));

    const response: UsersApiResponse = {
      users: usersWithPaymentStatus,
      pagination: {
        page,
        limit,
        total: totalUserCount,
        totalPages,
      },
    };

    return NextResponse.json(response);
  } catch (error) {
    const redactionTerms = [
      ...new Set(
        [searchTerm, notesSearchTerm]
          .filter(term => term.length >= 3)
          .flatMap(term => [term, escapeLikePattern(term)])
      ),
    ].sort((a, b) => b.length - a.length);
    const safeError = sanitizeErrorForTelemetry(error, redactionTerms);
    console.error('Error fetching users:', safeError);
    captureException(safeError, {
      tags: { source: 'admin_list_users' },
      extra: {
        page,
        limit,
        sortBy,
        sortOrder,
        hasSearchTerm: !!searchTerm,
        hasNotesSearchTerm: !!notesSearchTerm,
        blockedStatus,
      },
      level: 'error',
    });
    return NextResponse.json({ error: 'Failed to fetch users' }, { status: 500 });
  }
}
