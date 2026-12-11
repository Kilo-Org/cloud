import type { UserDetailProps } from '@/types/admin';
import AdminPage from '@/app/admin/components/AdminPage';
import {
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from '@/components/ui/breadcrumb';
import { UserAdminTabbedSections } from '@/app/admin/components/UserAdmin/UserAdminTabbedSections';
import { getPromoCreditCategories } from '@kilocode/web-shared/lib/promoCreditCategories';
import { toGuiCreditCategory } from '@kilocode/web-shared/lib/PromoCreditCategoryConfig';
import { isUtsAccountCanary } from '@kilocode/web-shared/lib/uts-bff/account-snapshot';
import { UtsAccountCanary } from './UtsAccountCanary';

export async function UserAdminDashboard({ ...user }: UserDetailProps) {
  const guiCreditCategories = (await getPromoCreditCategories()).map(toGuiCreditCategory);
  const breadcrumbs = (
    <>
      <BreadcrumbItem>
        <BreadcrumbLink href="/admin/users">Users</BreadcrumbLink>
      </BreadcrumbItem>
      <BreadcrumbSeparator />
      <BreadcrumbItem>
        <BreadcrumbPage>{user.google_user_email}</BreadcrumbPage>
      </BreadcrumbItem>
    </>
  );

  return (
    <AdminPage breadcrumbs={breadcrumbs}>
      <div className="flex w-full flex-col gap-y-4">
        {isUtsAccountCanary(user.id) && <UtsAccountCanary userId={user.id} />}
        <UserAdminTabbedSections {...user} promoCreditCategories={guiCreditCategories} />
      </div>
    </AdminPage>
  );
}
