'use client';

import { ChevronRight, Files, Layers, Workflow } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useState, useTransition, type ReactNode } from 'react';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { KFACTORY_VIEWER_TABS, type KFactoryViewerTab } from './viewer-query-constants';

export function TaskNavigation({
  children,
  initiallyOpen,
}: {
  children: ReactNode;
  initiallyOpen: boolean;
}) {
  const [open, setOpen] = useState(initiallyOpen);
  return (
    <>
      <button
        type="button"
        className="flex min-h-11 w-full items-center gap-2 px-2 text-sm font-medium md:hidden"
        aria-controls="task-tree"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <Layers size={16} aria-hidden /> Browse tasks
        <ChevronRight
          className={`ml-auto text-muted-foreground ${open ? 'rotate-90' : ''}`}
          size={16}
          aria-hidden
        />
      </button>
      <div id="task-tree" className={`sticky top-14 md:block ${open ? 'block' : 'hidden'}`}>
        {children}
      </div>
    </>
  );
}

export function ViewerTabs({
  active,
  documentsHref,
  executionHref,
  children,
}: {
  active: KFactoryViewerTab;
  documentsHref: string;
  executionHref: string;
  children: ReactNode;
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  return (
    <Tabs
      value={active}
      activationMode="manual"
      onValueChange={tab =>
        startTransition(() =>
          router.push(tab === KFACTORY_VIEWER_TABS.documents ? documentsHref : executionHref, {
            scroll: false,
          })
        )
      }
    >
      <TabsList aria-label="Task views" className="h-11 w-full sm:h-9 sm:w-auto">
        <TabsTrigger value={KFACTORY_VIEWER_TABS.documents} className="h-full flex-1 gap-2">
          <Files size={15} aria-hidden />
          Documents
        </TabsTrigger>
        <TabsTrigger value={KFACTORY_VIEWER_TABS.execution} className="h-full flex-1 gap-2">
          <Workflow size={15} aria-hidden />
          Execution
        </TabsTrigger>
      </TabsList>
      <TabsContent
        key={active}
        value={active}
        aria-busy={pending}
        className="mt-5 min-w-0 space-y-5 transition-opacity aria-busy:opacity-60"
      >
        {children}
      </TabsContent>
    </Tabs>
  );
}
