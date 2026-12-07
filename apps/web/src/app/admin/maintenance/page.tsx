import { Suspense } from 'react';

import AdminPage from '../components/AdminPage';
import { BreadcrumbItem, BreadcrumbPage } from '@/components/ui/breadcrumb';
import { MaintenanceWindows } from '../components/MaintenanceWindows';

const breadcrumbs = (
  <>
    <BreadcrumbItem>
      <BreadcrumbPage>Maintenance</BreadcrumbPage>
    </BreadcrumbItem>
  </>
);

export default function MaintenancePage() {
  return (
    <AdminPage breadcrumbs={breadcrumbs}>
      <div className="flex w-full flex-col gap-y-4">
        <div className="flex items-center justify-between">
          <h2 className="text-2xl font-bold">Maintenance windows</h2>
        </div>

        <Suspense fallback={<div>Loading maintenance windows...</div>}>
          <MaintenanceWindows />
        </Suspense>
      </div>
    </AdminPage>
  );
}
