'use client';

import { ChevronRight, Layers, RefreshCw } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useState, useTransition, type ReactNode } from 'react';
import { buttonVariants } from '@/components/ui/button-variants';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import type { KFactoryTaskProgress } from '@/lib/kfactory/tasks';
import { TaskProgressRange } from './viewer-progress';

export function ViewerRefreshButton() {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  return (
    <button
      type="button"
      className={buttonVariants({ variant: 'outline', size: 'sm' })}
      disabled={pending}
      aria-busy={pending}
      aria-label="Refresh"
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
  tasksHref,
  diagramHref,
  tasksProgress,
  children,
}: {
  active: 'documents' | 'tasks' | 'diagram';
  documentsHref: string;
  tasksHref: string;
  diagramHref: string;
  tasksProgress: KFactoryTaskProgress;
  children: ReactNode;
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const hrefByTab = { documents: documentsHref, tasks: tasksHref, diagram: diagramHref };
  const tabTriggerClassName =
    'text-muted-foreground hover:text-foreground data-[state=active]:border-foreground flex flex-1 items-center justify-center gap-2 rounded-none border-0 border-b-2 border-transparent bg-transparent px-0 py-0 pb-1 shadow-none focus-visible:ring-[3px] focus-visible:ring-ring/50 motion-reduce:transition-none data-[state=active]:border-0 data-[state=active]:border-b-2 data-[state=active]:border-foreground data-[state=active]:bg-transparent data-[state=active]:text-foreground data-[state=active]:shadow-none';
  return (
    <Tabs
      className="flex min-h-0 min-w-0 flex-1 flex-col"
      value={active}
      activationMode="manual"
      onValueChange={tab =>
        startTransition(() =>
          router.push(hrefByTab[tab as keyof typeof hrefByTab], { scroll: false })
        )
      }
    >
      <TabsList
        aria-label="Task views"
        className="h-auto w-full justify-start gap-5 rounded-none bg-transparent p-0 sm:w-auto sm:self-start"
      >
        <TabsTrigger value="documents" className={tabTriggerClassName}>
          Documents
        </TabsTrigger>
        <TabsTrigger value="tasks" className={tabTriggerClassName}>
          Tasks
          <TaskProgressRange progress={tasksProgress} widthClassName="w-10" />
          {tasksProgress.total > 0 && tasksProgress.done === tasksProgress.total ? (
            <span className="text-kfactory-success text-[11px] leading-none whitespace-nowrap">
              all {tasksProgress.total} {tasksProgress.total === 1 ? 'task' : 'tasks'} completed
            </span>
          ) : (
            <span className="inline-flex items-center gap-1 text-[11px] leading-none whitespace-nowrap tabular-nums">
              <span className="text-kfactory-warning">{tasksProgress.inProgress} running</span>
              <span className="text-muted-foreground">,</span>
              <span className="text-kfactory-success">{tasksProgress.done} completed</span>
              <span className="text-muted-foreground">,</span>
              <span className="text-muted-foreground">{tasksProgress.total} total</span>
            </span>
          )}
        </TabsTrigger>
        <TabsTrigger value="diagram" className={tabTriggerClassName}>
          Diagram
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
        className="mt-5 flex min-h-0 min-w-0 flex-1 flex-col gap-5 overflow-y-auto transition-opacity aria-busy:opacity-60"
      >
        {children}
      </TabsContent>
    </Tabs>
  );
}
