'use client';

import { useSearchParams, useRouter, usePathname } from 'next/navigation';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import AdminPage from '@/app/admin/components/AdminPage';
import { BreadcrumbItem, BreadcrumbPage } from '@/components/ui/breadcrumb';
import { KiloclawExtendTrial } from '@/app/admin/components/KiloclawExtendTrial';
import { BulkCreditsTab } from './BulkCreditsTab';

const breadcrumbs = (
  <>
    <BreadcrumbItem>
      <BreadcrumbPage>Bulk Credits &amp; Trials</BreadcrumbPage>
    </BreadcrumbItem>
  </>
);

const tabTriggerClass =
  'text-muted-foreground hover:text-foreground data-[state=active]:border-foreground data-[state=active]:text-foreground rounded-none border-b-2 border-transparent px-0 py-3 text-sm font-medium transition-colors data-[state=active]:border-0 data-[state=active]:border-b-2 data-[state=active]:bg-transparent data-[state=active]:shadow-none';

const VALID_TABS = ['bulk-credits', 'trial-extension'] as const;
type Tab = (typeof VALID_TABS)[number];
const isValidTab = (value: string | null): value is Tab =>
  value !== null && (VALID_TABS as readonly string[]).includes(value);

export default function BulkCreditsPage() {
  const searchParams = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();

  const tabParam = searchParams.get('tab');
  const activeTab: Tab = isValidTab(tabParam) ? tabParam : 'bulk-credits';

  const onTabChange = (value: string) => {
    const params = new URLSearchParams(searchParams.toString());
    if (value === 'bulk-credits') {
      params.delete('tab');
    } else {
      params.set('tab', value);
    }
    const qs = params.toString();
    router.replace(`${pathname}${qs ? `?${qs}` : ''}`, { scroll: false });
  };

  return (
    <AdminPage breadcrumbs={breadcrumbs}>
      <div className="flex w-full flex-col gap-y-6">
        <div>
          <h2 className="text-2xl font-bold">Bulk Credits &amp; Trials</h2>
        </div>

        <Tabs value={activeTab} onValueChange={onTabChange}>
          <TabsList className="h-auto w-full justify-start gap-6 rounded-none border-b bg-transparent p-0">
            <TabsTrigger value="bulk-credits" className={tabTriggerClass}>
              Bulk Credits
            </TabsTrigger>
            <TabsTrigger value="trial-extension" className={tabTriggerClass}>
              KiloClaw Trial Extension
            </TabsTrigger>
          </TabsList>
          <TabsContent value="bulk-credits" className="mt-6">
            <BulkCreditsTab />
          </TabsContent>
          <TabsContent value="trial-extension" className="mt-6">
            <KiloclawExtendTrial />
          </TabsContent>
        </Tabs>
      </div>
    </AdminPage>
  );
}
