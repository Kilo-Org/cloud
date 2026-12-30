import type { UserDetailProps } from '@/types/admin';
import AdminPage from '@/app/admin/components/AdminPage';
import {
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from '@/components/ui/breadcrumb';
import { UserAdminTabbedSections } from '@/app/admin/components/UserAdmin/UserAdminTabbedSections';
import type { GuiCreditCategory } from '@kilocode/web-shared/lib/PromoCreditCategoryConfig';
import { UtsAccountCanary } from './UtsAccountCanary';

export function UserAdminDashboard({
  promoCreditCategories,
  ...user
}: UserDetailProps & { promoCreditCategories: readonly GuiCreditCategory[] }) {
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
        <UtsAccountCanary userId={user.id} />
        <UserAdminTabbedSections {...user} promoCreditCategories={promoCreditCategories} />
      </div>
    </AdminPage>
  );
}
