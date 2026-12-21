import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import { kilocode_users, referral_code_usages, referral_codes } from '@kilocode/db/schema';
import { eq } from 'drizzle-orm';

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
};

export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
): Promise<NextResponse<{ error: string } | AdminUserReferralsResponse>> {
  const { authFailedResponse } = await getUserFromAuth({ adminOnly: true });
  if (authFailedResponse) return authFailedResponse;

  const userId = (await params).id;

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
      })
      .from(referral_code_usages)
      .innerJoin(kilocode_users, eq(kilocode_users.id, referral_code_usages.redeeming_kilo_user_id))
      .where(eq(referral_code_usages.referring_kilo_user_id, userId)),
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

  const referredUsers = referredRows.map(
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
  };

  return NextResponse.json(payload, { status: 200 });
}
