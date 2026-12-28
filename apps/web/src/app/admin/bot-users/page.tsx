import { Suspense } from 'react';
import AdminPage from '../components/AdminPage';
import { AdminServiceAccounts } from '../components/AdminServiceAccounts';
import { InternalBotUsers } from '../components/InternalBotUsers';
import { BreadcrumbItem, BreadcrumbPage } from '@/components/ui/breadcrumb';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';

const breadcrumbs = (
  <>
    <BreadcrumbItem>
      <BreadcrumbPage>Bot Users</BreadcrumbPage>
    </BreadcrumbItem>
  </>
);

export default async function AdminBotUsersPage() {
  return (
    <AdminPage breadcrumbs={breadcrumbs}>
      <div className="flex w-full flex-col gap-y-4">
        <div className="flex items-center justify-between">
          <h2 className="text-2xl font-bold">Bot Users</h2>
        </div>
        <Tabs defaultValue="service-accounts" className="w-full">
          <TabsList>
            <TabsTrigger value="service-accounts">Org Service Accounts</TabsTrigger>
            <TabsTrigger value="system-bots">Kilo System Bots</TabsTrigger>
          </TabsList>
          <TabsContent value="service-accounts" className="mt-4">
            <AdminServiceAccounts />
          </TabsContent>
          <TabsContent value="system-bots" className="mt-4">
            <Suspense fallback={<div>Loading internal bot users...</div>}>
              <InternalBotUsers />
            </Suspense>
          </TabsContent>
        </Tabs>
      </div>
    </AdminPage>
  );
}
