import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import { kilocode_users, referral_code_usages, referral_codes } from '@kilocode/db/schema';
import { and, desc, eq, lt, lte, or } from 'drizzle-orm';

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?(?:Z|([+-])(\d{2})(?::?(\d{2}))?)$/;

type ReferralCursor = {
  createdAt: string;
  id: string;
};

function encodeCursor(cursor: ReferralCursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

function isValidTimestamp(value: string): boolean {
  const match = TIMESTAMP_RE.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (year < 1 || month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) {
    return false;
  }
  const isLeapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [31, isLeapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  if (day < 1 || day > (daysInMonth ?? 0)) return false;
  if (match[9] !== undefined) {
    const offsetHour = Number(match[9]);
    const offsetMinute = Number(match[10] ?? 0);
    if (offsetHour > 15 || offsetMinute > 59) return false;
  }
  return true;
}

function decodeCursor(raw: string): ReferralCursor | null {
  if (raw.length === 0 || raw.length > 512 || !BASE64URL_RE.test(raw)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as unknown;
    if (typeof parsed !== 'object' || parsed === null) return null;
    const { createdAt, id } = parsed as { createdAt?: unknown; id?: unknown };
    if (typeof createdAt !== 'string' || typeof id !== 'string') return null;
    if (!isValidTimestamp(createdAt)) return null;
    if (!UUID_RE.test(id)) return null;
    return { createdAt, id };
  } catch {
    return null;
  }
}

type ReferredUser = {
  id: string;
  email: string;
  name: string;
  created_at: string;
  google_user_image_url: string;
  paid_at: string | null;
  amount_usd: number | null;
};

export type AdminUserReferralsResponse = {
  userId: string;
  code: { code: string; maxRedemptions: number } | null;
  referrers: ReferredUser[];
  referredUsers: ReferredUser[];
  nextCursor: string | null;
  hasMore: boolean;
};

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
): Promise<NextResponse<{ error: string } | AdminUserReferralsResponse>> {
  const { authFailedResponse } = await getUserFromAuth({ adminOnly: true });
  if (authFailedResponse) return authFailedResponse;

  const userId = (await params).id;

  const searchParams = new URL(request.url).searchParams;
  const rawLimit = searchParams.get('limit');
  let limit = DEFAULT_LIMIT;
  if (rawLimit !== null) {
    if (!/^[1-9]\d*$/.test(rawLimit)) {
      return NextResponse.json({ error: 'Invalid limit' }, { status: 400 });
    }
    limit = Number(rawLimit);
    if (!Number.isSafeInteger(limit) || limit > MAX_LIMIT) {
      return NextResponse.json({ error: 'Invalid limit' }, { status: 400 });
    }
  }

  const rawCursor = searchParams.get('cursor');
  let cursor: ReferralCursor | null = null;
  if (rawCursor !== null) {
    cursor = decodeCursor(rawCursor);
    if (!cursor) {
      return NextResponse.json({ error: 'Invalid cursor' }, { status: 400 });
    }
  }

  const referredWhere = cursor
    ? and(
        eq(referral_code_usages.referring_kilo_user_id, userId),
        lte(referral_code_usages.created_at, cursor.createdAt),
        or(
          lt(referral_code_usages.created_at, cursor.createdAt),
          lt(referral_code_usages.id, cursor.id)
        )
      )
    : eq(referral_code_usages.referring_kilo_user_id, userId);

  const [userRows, referrerRows, referredRows] = await Promise.all([
    readDb
      .select({
        id: kilocode_users.id,
        code: referral_codes.code,
        maxRedemptions: referral_codes.max_redemptions,
      })
      .from(kilocode_users)
      .leftJoin(referral_codes, eq(referral_codes.kilo_user_id, kilocode_users.id))
      .where(eq(kilocode_users.id, userId))
      .limit(1),
    readDb
      .select({
        id: kilocode_users.id,
        email: kilocode_users.google_user_email,
        name: kilocode_users.google_user_name,
        google_user_image_url: kilocode_users.google_user_image_url,
        created_at: referral_code_usages.created_at,
        paid_at: referral_code_usages.paid_at,
        amount_usd: referral_code_usages.amount_usd,
      })
      .from(referral_code_usages)
      .innerJoin(kilocode_users, eq(kilocode_users.id, referral_code_usages.referring_kilo_user_id))
      .where(eq(referral_code_usages.redeeming_kilo_user_id, userId)),
    readDb
      .select({
        id: kilocode_users.id,
        email: kilocode_users.google_user_email,
        name: kilocode_users.google_user_name,
        google_user_image_url: kilocode_users.google_user_image_url,
        created_at: kilocode_users.created_at,
        paid_at: referral_code_usages.paid_at,
        amount_usd: referral_code_usages.amount_usd,
        usage_created_at: referral_code_usages.created_at,
        usage_id: referral_code_usages.id,
      })
      .from(referral_code_usages)
      .innerJoin(kilocode_users, eq(kilocode_users.id, referral_code_usages.redeeming_kilo_user_id))
      .where(referredWhere)
      .orderBy(desc(referral_code_usages.created_at), desc(referral_code_usages.id))
      .limit(limit + 1),
  ]);

  const userRow = userRows[0];
  if (!userRow) return NextResponse.json({ error: 'User not found' }, { status: 404 });

  const code =
    userRow.code != null
      ? {
          code: userRow.code,
          maxRedemptions: userRow.maxRedemptions ?? 0,
        }
      : null;

  const referrers = referrerRows.map(
    row =>
      ({
        id: row.id,
        email: row.email,
        name: row.name,
        created_at: row.created_at,
        google_user_image_url: row.google_user_image_url,
        paid_at: row.paid_at,
        amount_usd: row.amount_usd,
      }) satisfies ReferredUser
  );

  const hasMore = referredRows.length > limit;
  const pageRows = hasMore ? referredRows.slice(0, limit) : referredRows;
  const lastRow = pageRows[pageRows.length - 1];
  const nextCursor =
    hasMore && lastRow
      ? encodeCursor({ createdAt: lastRow.usage_created_at, id: lastRow.usage_id })
      : null;

  const referredUsers = pageRows.map(
    row =>
      ({
        id: row.id,
        email: row.email,
        name: row.name,
        created_at: row.created_at,
        google_user_image_url: row.google_user_image_url,
        paid_at: row.paid_at,
        amount_usd: row.amount_usd,
      }) satisfies ReferredUser
  );

  const payload: AdminUserReferralsResponse = {
    userId,
    code,
    referrers,
    referredUsers,
    nextCursor,
    hasMore,
  };

  return NextResponse.json(payload, { status: 200 });
}
