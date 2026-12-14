import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { UserAdminUsage } from '@/app/admin/components/UserAdmin/UserAdminUsage';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import {
  organization_memberships,
  organization_user_usage,
  organizations,
} from '@kilocode/db/schema';
import { eq, inArray } from 'drizzle-orm';
import AdminPage from '@/app/admin/components/AdminPage';
import {
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from '@/components/ui/breadcrumb';
import { requireAdminPage, AdminStepUpGate } from '@/lib/admin/require-admin-page';

function getUsageOrganizations(userId: string) {
  // Include former memberships with recorded spend without scanning the raw request history.
  const organizationIds = readDb
    .select({ id: organization_memberships.organization_id })
    .from(organization_memberships)
    .where(eq(organization_memberships.kilo_user_id, userId))
    .union(
      readDb
        .select({ id: organization_user_usage.organization_id })
        .from(organization_user_usage)
        .where(eq(organization_user_usage.kilo_user_id, userId))
    );

  return readDb
    .select({ id: organizations.id, name: organizations.name })
    .from(organizations)
    .where(inArray(organizations.id, organizationIds))
    .orderBy(organizations.name, organizations.id);
}

export default async function UserUsagePage({ params }: { params: Promise<{ id: string }> }) {
  const adminAccess = await requireAdminPage();
  if (!adminAccess.user) {
    return <AdminStepUpGate requirement={adminAccess.stepUp} />;
  }

  const { id } = await params;
  const userId = decodeURIComponent(id);
  const [user, usageOrganizations] = await Promise.all([
    findUserById(userId),
    getUsageOrganizations(userId),
  ]);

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

  const breadcrumbs = (
    <>
      <BreadcrumbItem>
        <BreadcrumbLink href="/admin/users">Users</BreadcrumbLink>
      </BreadcrumbItem>
      <BreadcrumbSeparator />
      <BreadcrumbItem>
        <BreadcrumbLink href={`/admin/users/${encodeURIComponent(user.id)}`}>
          {user.google_user_email}
        </BreadcrumbLink>
      </BreadcrumbItem>
      <BreadcrumbSeparator />
      <BreadcrumbItem>
        <BreadcrumbPage>Usage</BreadcrumbPage>
      </BreadcrumbItem>
    </>
  );

  return (
    <AdminPage breadcrumbs={breadcrumbs}>
      <div className="flex w-full flex-col gap-y-8">
        <UserAdminUsage key={user.id} id={user.id} organizations={usageOrganizations} />
      </div>
    </AdminPage>
  );
}
