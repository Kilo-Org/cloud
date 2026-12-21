'use client';

import { Suspense } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { BreadcrumbItem, BreadcrumbPage } from '@/components/ui/breadcrumb';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { AbuseBulkBlock } from '../components/AbuseBulkBlock';
import AdminPage from '../components/AdminPage';
import { BlacklistedDomains } from '../components/BlacklistedDomains';
import { ChatGptReservations } from '../components/ChatGptReservations';
import { SafetyIdentifiers } from '../components/SafetyIdentifiers';

const tools = [
  { value: 'bulk-block', label: 'Bulk Block', Content: AbuseBulkBlock },
  { value: 'blacklisted-domains', label: 'Blacklisted Domains', Content: BlacklistedDomains },
  { value: 'safety-identifiers', label: 'Safety Identifiers', Content: SafetyIdentifiers },
  { value: 'chatgpt-reservations', label: 'ChatGPT Reservations', Content: ChatGptReservations },
];

function AbuseTools() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const activeTool = tools.find(tool => tool.value === searchParams.get('tool')) ?? tools[0];

  function selectTool(value: string) {
    // Each tool owns its own `tab` parameter, so start on its default view.
    router.push(`/admin/abuse?tool=${value}`, { scroll: false });
  }

  return (
    <Tabs value={activeTool.value} onValueChange={selectTool}>
      <TabsList aria-label="Abuse prevention tools" className="h-auto flex-wrap justify-start">
        {tools.map(({ value, label }) => (
          <TabsTrigger key={value} value={value}>
            {label}
          </TabsTrigger>
        ))}
      </TabsList>
      {tools.map(({ value, Content }) => (
        <TabsContent key={value} value={value} className="mt-4">
          <Content />
        </TabsContent>
      ))}
    </Tabs>
  );
}

export default function AbusePreventionPage() {
  return (
    <AdminPage
      breadcrumbs={
        <BreadcrumbItem>
          <BreadcrumbPage>Abuse Prevention</BreadcrumbPage>
        </BreadcrumbItem>
      }
    >
      <div className="flex w-full min-w-0 flex-col gap-4">
        <h1 className="text-2xl font-bold">Abuse Prevention</h1>
        <Suspense fallback={<div>Loading tools…</div>}>
          <AbuseTools />
        </Suspense>
      </div>
    </AdminPage>
  );
}
