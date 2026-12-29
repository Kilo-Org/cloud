import { ChevronRight, Layers, Milestone, RefreshCw, Settings2, SquareStack } from 'lucide-react';
import Link from 'next/link';
import { PageContainer } from '@/components/layouts/PageContainer';
import { SetPageTitle } from '@/components/SetPageTitle';
import { buttonVariants } from '@/components/ui/button-variants';
import { cn } from '@/lib/utils';
import { ConfigurationSection } from './viewer-configuration';
import type { KFactoryViewerData } from './viewer-data';
import { TaskSection } from './viewer-task';
import { TaskNavigation } from './viewer-tabs';
import { Notice, ViewerLink } from './viewer-ui';
import {
  KFACTORY_VIEWER_BASE_PATH,
  refreshHref,
  taskHref,
  type KFactoryViewerQuery,
} from './viewer-query';

type ReadyData = Extract<KFactoryViewerData, { status: 'ready' }>;

const treeLink =
  'flex min-h-11 min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-sm text-muted-foreground hover:bg-surface-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring aria-[current=page]:bg-surface-selected aria-[current=page]:text-foreground md:min-h-9';

function TaskTree({
  data,
  query,
  profiles,
  basePath,
}: {
  data: ReadyData;
  query: KFactoryViewerQuery;
  profiles: boolean;
  basePath: string;
}) {
  return (
    <nav
      aria-label="Task explorer"
      className="min-w-0 border-b bg-surface-inset p-3 md:border-r md:border-b-0"
    >
      <TaskNavigation
        key={profiles ? 'profiles' : query.task}
        initiallyOpen={!query.task && !profiles}
      >
        <div className="hidden items-center gap-2 px-2 py-2 md:flex">
          <Layers size={16} aria-hidden className="text-muted-foreground" />
          <h2 className="text-sm font-semibold">Tasks</h2>
          <span className="ml-auto font-mono text-xs text-muted-foreground">
            {data.tasks.length}
          </span>
        </div>
        <ul className="max-h-56 space-y-1 overflow-y-auto py-2 md:max-h-[calc(100dvh-17rem)]">
          {data.tasks.map(item => {
            const active = query.task === item.id && !profiles;
            const label = `Task ${item.id.slice(0, 8)}`;
            const link = (
              <a
                className={cn(treeLink, 'flex-1')}
                href={taskHref(query, item.id, undefined, basePath)}
                aria-current={active && !query.milestone ? 'page' : undefined}
                title={item.id}
              >
                <SquareStack aria-hidden size={15} className="shrink-0" />
                <span className="truncate font-medium">{label}</span>
                <span className="ml-auto shrink-0 text-xs text-muted-foreground">
                  v{item.version}
                </span>
              </a>
            );
            return (
              <li key={item.id}>
                {item.milestoneIds.length === 0 ? (
                  <div className="pl-5">{link}</div>
                ) : (
                  <details className="group" open={active || data.tasks.length <= 4}>
                    <summary className="flex cursor-pointer list-none items-center gap-1 rounded-md focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
                      <ChevronRight
                        aria-hidden
                        size={16}
                        className="shrink-0 text-muted-foreground group-open:rotate-90"
                      />
                      <span className="sr-only">Milestones for {label}</span>
                      {link}
                    </summary>
                    <ul className="mt-1 ml-[35px] space-y-0.5 border-l pl-2">
                      {item.milestoneIds.map(id => (
                        <li key={id}>
                          <a
                            className={treeLink}
                            href={taskHref(query, item.id, id, basePath)}
                            aria-current={active && query.milestone === id ? 'page' : undefined}
                            title={id}
                          >
                            <Milestone size={15} className="shrink-0" aria-hidden />
                            <span className="truncate">{id}</span>
                          </a>
                        </li>
                      ))}
                    </ul>
                  </details>
                )}
              </li>
            );
          })}
        </ul>
        <div className="mt-1 border-t pt-2">
          <Link
            prefetch={false}
            href={`${basePath}?section=profiles`}
            className={treeLink}
            aria-current={profiles ? 'page' : undefined}
          >
            <Settings2 size={16} aria-hidden />
            Profiles
          </Link>
        </div>
      </TaskNavigation>
    </nav>
  );
}

export function KFactoryViewer({
  data,
  query: requested,
  basePath = KFACTORY_VIEWER_BASE_PATH,
}: {
  data: KFactoryViewerData;
  query: KFactoryViewerQuery;
  basePath?: string;
}) {
  const query =
    data.status === 'ready' && data.task.kind === 'ready'
      ? { ...requested, task: data.task.task.id }
      : requested;
  const profiles =
    query.section === 'profiles' || (data.status === 'ready' && data.configuration.kind !== 'none');
  const refresh = (
    <a
      href={refreshHref(query, basePath)}
      className={buttonVariants({ variant: 'outline', size: 'sm' })}
    >
      <RefreshCw size={14} aria-hidden />
      Refresh
    </a>
  );
  return (
    <PageContainer fullBleed className="max-w-[1520px] gap-3 p-3 md:p-6">
      <SetPageTitle title="KFactory" />
      {data.status === 'error' ? (
        <div className="space-y-4">
          <Notice tone="unavailable">
            KFactory couldn't load this view. Refresh to try again.
          </Notice>
          {refresh}
        </div>
      ) : data.status === 'unavailable' ? (
        <div className="space-y-4">
          <Notice tone="unavailable">
            KFactory is temporarily unavailable. Try again in a moment.
          </Notice>
          {refresh}
        </div>
      ) : (
        <div className="grid min-w-0 overflow-clip rounded-xl border md:min-h-[calc(100dvh-8rem)] md:grid-cols-[minmax(13rem,23%)_minmax(0,1fr)]">
          <TaskTree data={data} query={query} profiles={profiles} basePath={basePath} />
          <div className="min-w-0 space-y-4 p-4 md:p-6">
            {profiles || data.task.kind !== 'ready' ? (
              <div className="flex justify-end">{refresh}</div>
            ) : null}
            {profiles ? (
              <ConfigurationSection
                configurations={data.configurations}
                tasks={data.tasks}
                configuration={data.configuration}
                query={query}
                basePath={basePath}
              />
            ) : null}
            {data.task.kind === 'stale' ? (
              <Notice>
                The selected plan is not available.{' '}
                <ViewerLink href={basePath}>Clear plan selection</ViewerLink>
              </Notice>
            ) : !profiles && data.task.kind === 'ready' ? (
              <TaskSection task={data.task} query={query} refresh={refresh} basePath={basePath} />
            ) : !profiles ? (
              <Notice tone="empty">
                {data.tasks.length
                  ? 'Choose a task or milestone.'
                  : 'No KFactory plans yet. Create a task through the KFactory API to get started.'}
              </Notice>
            ) : null}
          </div>
        </div>
      )}
    </PageContainer>
  );
}
