'use client';

import { ChevronRight, Files, Layers, RefreshCw, Workflow } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useState, useTransition, type ReactNode } from 'react';
import { buttonVariants } from '@/components/ui/button-variants';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';

export function ViewerRefreshButton() {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  return (
    <button
      type="button"
      className={buttonVariants({ variant: 'outline', size: 'sm' })}
      disabled={pending}
      aria-busy={pending}
      onClick={() => startTransition(() => router.refresh())}
    >
      <RefreshCw size={14} aria-hidden className={pending ? 'animate-spin' : undefined} />
      Refresh
    </button>
  );
}

export function TaskNavigation({
  children,
  initiallyOpen,
  label = 'Browse tasks',
}: {
  children: ReactNode;
  initiallyOpen: boolean;
  label?: string;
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
        <Layers size={16} aria-hidden /> {label}
        <ChevronRight
          className={`ml-auto text-muted-foreground ${open ? 'rotate-90' : ''}`}
          size={16}
          aria-hidden
        />
      </button>
      <div id="task-tree" className={`md:block ${open ? 'block' : 'hidden'}`}>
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
  active: 'documents' | 'execution';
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
          router.push(tab === 'documents' ? documentsHref : executionHref, { scroll: false })
        )
      }
    >
      <TabsList aria-label="Task views" className="h-11 w-full sm:h-9 sm:w-auto">
        <TabsTrigger value="documents" className="h-full flex-1 gap-2">
          <Files size={15} aria-hidden />
          Documents
        </TabsTrigger>
        <TabsTrigger value="execution" className="h-full flex-1 gap-2">
          <Workflow size={15} aria-hidden />
          Execution
        </TabsTrigger>
      </TabsList>
      {pending ? (
        <p role="status" className="type-label mt-3 text-muted-foreground">
          Loading view…
        </p>
      ) : null}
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
