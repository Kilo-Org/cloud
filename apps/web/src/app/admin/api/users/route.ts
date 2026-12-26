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
import {
  describePaymentMethods,
  getPaymentStatusByUserIds,
} from '@kilocode/web-shared/lib/admin-utils-serverside';
import { getUsersWithAnyFreeWelcomeCredits } from '@kilocode/web-shared/lib/welcomeCredits';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  kilocode_users,
  user_admin_notes,
  referral_codes,
  organization_memberships,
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
  isNotNull,
  gt,
  exists,
  notExists,
  sql,
} from 'drizzle-orm';
import { captureException } from '@sentry/nextjs';
import {
  DEFAULT_PAGE_SIZE,
  MAX_PAGE_NUMBER,
  MAX_PAGE_SIZE,
} from '@kilocode/web-shared/types/pagination';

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
      const escapedSearchTerm = escapeLikePattern(searchTerm);
      const referralCodeOwnerId = (
        await db
          .select({ kilo_user_id: referral_codes.kilo_user_id })
          .from(referral_codes)
          .where(eq(referral_codes.code, searchTerm))
          .limit(1)
      )[0]?.kilo_user_id;

      conditions.push(
        or(
          ilike(kilocode_users.google_user_email, `%${escapedSearchTerm}%`),
          ilike(kilocode_users.google_user_name, `%${escapedSearchTerm}%`),
          eq(kilocode_users.id, searchTerm),
          eq(kilocode_users.stripe_customer_id, searchTerm),
          eq(kilocode_users.openrouter_upstream_safety_identifier, searchTerm),
          eq(kilocode_users.openrouter_downstream_safety_identifier, searchTerm),
          eq(kilocode_users.vercel_downstream_safety_identifier, searchTerm),
          ...(referralCodeOwnerId ? [eq(kilocode_users.id, referralCodeOwnerId)] : [])
        )
      );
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
      conditions.push(isNotNull(kilocode_users.blocked_reason));
    } else if (blockedStatus === 'not_blocked') {
      conditions.push(isNull(kilocode_users.blocked_reason));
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

    const [users, totalUserCountResult] = await Promise.all([
      db.query.kilocode_users.findMany({
        where: whereCondition,
        orderBy: orderCondition,
        limit: limit,
        offset: (page - 1) * limit,
      }),
      db.select({ count: count() }).from(kilocode_users).where(whereCondition),
    ]);

    const totalUserCount = totalUserCountResult[0]?.count || 0;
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
    console.error('Error fetching users:', error);
    captureException(error, {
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
