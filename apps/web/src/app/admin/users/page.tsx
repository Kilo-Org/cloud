import { Suspense } from 'react';
import { UsersTable } from '../components/UsersTable';
import { UtsOnlyAccountRetire } from '../components/UtsOnlyAccountRetire';
import AdminPage from '../components/AdminPage';
import { BreadcrumbItem, BreadcrumbPage } from '@/components/ui/breadcrumb';

const breadcrumbs = (
  <>
    <BreadcrumbItem>
      <BreadcrumbPage>Users</BreadcrumbPage>
    </BreadcrumbItem>
  </>
);

export default async function UsersPage() {
  return (
    <AdminPage breadcrumbs={breadcrumbs}>
      <div className="flex w-full flex-col gap-y-4">
        <UtsOnlyAccountRetire />
        <Suspense fallback={<div>Loading users...</div>}>
          <UsersTable />
        </Suspense>
      </div>
    </AdminPage>
  );
}
