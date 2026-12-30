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
import { eq, desc } from 'drizzle-orm';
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
  const userPromise = findUserById(userId);

  const loadAdminNotes = async () => {
    const rows = await db
      .select({
        note: user_admin_notes,
        admin_kilo_user: {
          id: kilocode_users.id,
          google_user_name: kilocode_users.google_user_name,
          google_user_email: kilocode_users.google_user_email,
        },
      })
      .from(user_admin_notes)
      .leftJoin(kilocode_users, eq(user_admin_notes.admin_kilo_user_id, kilocode_users.id))
      .where(eq(user_admin_notes.kilo_user_id, userId))
      .orderBy(desc(user_admin_notes.created_at));

    return rows.map(({ note, admin_kilo_user }) => ({
      ...note,
      admin_kilo_user: admin_kilo_user?.id ? admin_kilo_user : null,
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

    if (authProviders.length > 0) {
      const loginMethods: Omit<UserDetailProps['login_methods'][number], 'email_relation'>[] =
        authProviders.map(method => ({ ...method, source: 'linked' }));
      const conflictByEmail = await getCrossAccountEmailConflicts(
        loginMethods.map(method => method.email),
        userId
      );

      return { loginMethods, conflictByEmail };
    }

    const user = await userPromise;
    if (!user) {
      return { loginMethods: [], conflictByEmail: new Map<string, boolean>() };
    }

    const loginMethods: Omit<UserDetailProps['login_methods'][number], 'email_relation'>[] =
      inferRowlessAuthProviders(user).map(provider => ({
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

  const userDependentPromise = userPromise.then(async user => {
    if (!user) {
      return {
        user: null,
        creditInfo: null,
        ssoAuthority: null,
        isBlacklistedByDomain: false,
      };
    }

    const emailDomain = getLowerDomainFromEmail(user.google_user_email);
    const [creditInfo, ssoAuthority, isBlacklistedByDomain] = await Promise.all([
      getBalanceForUser(user),
      emailDomain ? resolveSsoAuthorityForDomain(emailDomain) : Promise.resolve(null),
      isUserBlacklistedByDomain({
        google_user_email: user.google_user_email,
      }),
    ]);

    return { user, creditInfo, ssoAuthority, isBlacklistedByDomain };
  });

  const [
    notesWithAdmin,
    organizationMemberships,
    paymentMethodsByUserId,
    hasReceivedCardValidationCredits,
    { loginMethods, conflictByEmail },
    autoTopUpConfig,
    utsRecovery,
    userDependent,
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
    getPaymentStatusByUserIds([userId]),
    hasReceivedAnyFreeWelcomeCredits(userId),
    loadLoginMethods(),
    db.query.auto_top_up_configs
      .findFirst({
        where: eq(auto_top_up_configs.owned_by_user_id, userId),
      })
      .then(config => config ?? null),
    utsRecoveryState(userId),
    userDependentPromise,
  ]);

  const user = userDependent.user;
  if (!user) {
    return null;
  }

  const { creditInfo, ssoAuthority, isBlacklistedByDomain } = userDependent;

  const isSSOProtectedDomain = ssoAuthority?.status !== 'not_required' && ssoAuthority !== null;

  return {
    ...toClientUser(user),
    microdollars_used: creditInfo.microdollars_used,
    total_microdollars_acquired: creditInfo.total_microdollars_acquired,
    next_credit_expiration_at: creditInfo.next_credit_expiration_at,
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
