import React from 'react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { UserAdminDashboard } from '@/app/admin/components/UserAdmin/UserAdminDashboard';
import type { UserDetailProps } from '@/types/admin';
import { isUserBlacklistedByDomain } from '@kilocode/web-shared/lib/user/domain-gates';
import { requireAdminPage, AdminStepUpGate } from '@/lib/admin/require-admin-page';
import { toClientUser } from '@/lib/user/client-user';
import {
  getPaymentStatusByUserIds,
  describePaymentMethods,
} from '@kilocode/web-shared/lib/admin-utils-serverside';
import { db } from '@kilocode/web-shared/lib/drizzle';
import type { PaymentMethod } from '@kilocode/db/schema';
import {
  kilocode_users,
  user_admin_notes,
  organization_memberships,
  organizations,
  auto_top_up_configs,
  user_auth_provider,
} from '@kilocode/db/schema';
import { eq, inArray, desc } from 'drizzle-orm';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import { getCrossAccountEmailConflicts, inferRowlessAuthProviders } from '@/lib/user';
import { utsRecoveryState } from '@/lib/user/uts-recovery-state';
import { getBalanceForUser } from '@kilocode/web-shared/lib/user/balance';
import { hasReceivedAnyFreeWelcomeCredits } from '@kilocode/web-shared/lib/welcomeCredits';
import { resolveSsoAuthorityForDomain } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { getLowerDomainFromEmail, normalizeEmail } from '@kilocode/web-shared/lib/email-address';
import { getPromoCreditCategories } from '@kilocode/web-shared/lib/promoCreditCategories';
import { toGuiCreditCategory } from '@kilocode/web-shared/lib/PromoCreditCategoryConfig';

async function getUserData(userId: string): Promise<UserDetailProps | null> {
  const user = await findUserById(userId);

  if (!user) {
    return null;
  }

  const loadAdminNotes = async () => {
    const notes = await db.query.user_admin_notes.findMany({
      where: eq(user_admin_notes.kilo_user_id, userId),
      orderBy: desc(user_admin_notes.created_at),
    });

    const adminIds = notes.map(note => note.admin_kilo_user_id).filter(id => id != null);

    const admins =
      adminIds.length > 0
        ? await db.query.kilocode_users.findMany({
            where: inArray(kilocode_users.id, adminIds),
            columns: { id: true, google_user_name: true, google_user_email: true },
            limit: 50,
          })
        : [];

    const adminsById = new Map(admins.map(admin => [admin.id, admin]));

    return notes.map(note => ({
      ...note,
      admin_kilo_user: note.admin_kilo_user_id
        ? (adminsById.get(note.admin_kilo_user_id) ?? null)
        : null,
    }));
  };

  const loadLoginMethods = async () => {
    const authProviders = await db
      .selectDistinct({
        provider: user_auth_provider.provider,
        email: user_auth_provider.email,
      })
      .from(user_auth_provider)
      .where(eq(user_auth_provider.kilo_user_id, userId))
      .orderBy(user_auth_provider.provider);

    const loginMethods: Omit<UserDetailProps['login_methods'][number], 'email_relation'>[] =
      authProviders.length > 0
        ? authProviders.map(method => ({ ...method, source: 'linked' }))
        : inferRowlessAuthProviders(user).map(provider => ({
            provider,
            email: user.google_user_email,
            source: 'inferred',
          }));

    const conflictByEmail = await getCrossAccountEmailConflicts(
      loginMethods.map(method => method.email),
      user.id
    );

    return { loginMethods, conflictByEmail };
  };

  const emailDomain = getLowerDomainFromEmail(user.google_user_email);

  const [
    notesWithAdmin,
    organizationMemberships,
    paymentMethodsByUserId,
    creditInfo,
    hasReceivedCardValidationCredits,
    { loginMethods, conflictByEmail },
    autoTopUpConfig,
    ssoAuthority,
    isBlacklistedByDomain,
    utsRecovery,
  ] = await Promise.all([
    loadAdminNotes(),
    db
      .select({
        membership: organization_memberships,
        organization: organizations,
      })
      .from(organization_memberships)
      .innerJoin(organizations, eq(organization_memberships.organization_id, organizations.id))
      .where(eq(organization_memberships.kilo_user_id, userId))
      .orderBy(desc(organization_memberships.joined_at)),
    getPaymentStatusByUserIds([user.id]),
    getBalanceForUser(user),
    hasReceivedAnyFreeWelcomeCredits(user.id),
    loadLoginMethods(),
    db.query.auto_top_up_configs
      .findFirst({
        where: eq(auto_top_up_configs.owned_by_user_id, userId),
      })
      .then(config => config ?? null),
    emailDomain ? resolveSsoAuthorityForDomain(emailDomain) : Promise.resolve(null),
    isUserBlacklistedByDomain({
      google_user_email: user.google_user_email,
    }),
    utsRecoveryState(user.id),
  ]);

  const isSSOProtectedDomain = ssoAuthority?.status !== 'not_required' && ssoAuthority !== null;

  return {
    ...toClientUser(user),
    paymentMethodStatus: describePaymentMethods(
      (paymentMethodsByUserId[user.id] as PaymentMethod[]) || [],
      user,
      hasReceivedCardValidationCredits
    ),
    creditInfo,
    admin_notes: notesWithAdmin,
    is_blacklisted_by_domain: isBlacklistedByDomain,
    organization_memberships: organizationMemberships,
    autoTopUpConfig,
    is_sso_protected_domain: isSSOProtectedDomain,
    login_methods: loginMethods.map(method => ({
      ...method,
      email_relation: conflictByEmail.get(method.email)
        ? 'conflict'
        : normalizeEmail(method.email) === normalizeEmail(user.google_user_email)
          ? 'primary'
          : 'different',
    })),
    uts_recovery_state: utsRecovery,
  };
}

export default async function UserDetailPage({ params }: { params: Promise<{ id: string }> }) {
  // Check authentication first
  const adminAccess = await requireAdminPage();
  if (!adminAccess.user) {
    return <AdminStepUpGate requirement={adminAccess.stepUp} />;
  }

  // Start promo credit category loading immediately; it does not depend on the user.
  const promoCreditCategoriesPromise = (async () =>
    (await getPromoCreditCategories()).map(toGuiCreditCategory))();
  // Prevent an unhandled rejection when we return early (not found / data error).
  void promoCreditCategoriesPromise.catch(() => undefined);

  const { id } = await params;
  const userId = decodeURIComponent(id);

  const user = await getUserData(userId);

  if (!user) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>User Not Found</CardTitle>
          <CardDescription>The requested user could not be found</CardDescription>
        </CardHeader>
        <CardContent>
          <p className="text-muted-foreground text-sm">
            The user with ID &quot;{userId}&quot; does not exist or you don&apos;t have permission
            to view it.
          </p>
        </CardContent>
      </Card>
    );
  }

  const promoCreditCategories = await promoCreditCategoriesPromise;

  return <UserAdminDashboard {...user} promoCreditCategories={promoCreditCategories} />;
}
