import { Layers, Settings2 } from 'lucide-react';
import Link from 'next/link';
import { SetPageActions } from '@/components/SetPageActions';
import { SetPageTitle } from '@/components/SetPageTitle';
import { ConfigurationSection } from './viewer-configuration';
import type { KFactoryViewerData } from './viewer-data';
import { TaskSection } from './viewer-task';
import { TaskNavigation, ViewerRefreshButton } from './viewer-tabs';
import { TaskTreeLinks, type TaskTreeLinkItem } from './viewer-task-tree';
import { Notice, ViewerLink } from './viewer-ui';
import {
  configurationHref,
  KFACTORY_VIEWER_BASE_PATH,
  taskHref,
  type KFactoryViewerQuery,
} from './viewer-query';

type ReadyData = Extract<KFactoryViewerData, { status: 'ready' }>;

const treeLink =
  'flex min-h-11 min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-sm text-muted-foreground hover:bg-surface-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring aria-[current=page]:bg-surface-selected aria-[current=page]:text-foreground md:min-h-9';

const chromeTabList =
  'bg-muted text-muted-foreground inline-flex h-9 items-center justify-center rounded-lg p-1';
const chromeTab =
  'inline-flex h-7 cursor-pointer items-center justify-center gap-1.5 rounded-md border border-transparent px-3 text-sm font-medium whitespace-nowrap transition-all hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background focus-visible:outline-none aria-[current=page]:border-border aria-[current=page]:bg-background aria-[current=page]:text-foreground aria-[current=page]:shadow-sm';

function ViewerSectionTabs({
  profiles,
  query,
  basePath,
}: {
  profiles: boolean;
  query: KFactoryViewerQuery;
  basePath: string;
}) {
  const tasksHref = query.task
    ? taskHref(query, query.task, query.milestone, basePath)
    : basePath;
  const profilesHref = `${basePath}?section=profiles`;
  return (
    <nav aria-label="KFactory sections" className={chromeTabList}>
      <Link
        prefetch={false}
        href={tasksHref}
        aria-current={!profiles ? 'page' : undefined}
        className={chromeTab}
      >
        <Layers size={14} aria-hidden />
        Tasks
      </Link>
      <Link
        prefetch={false}
        href={profilesHref}
        aria-current={profiles ? 'page' : undefined}
        className={chromeTab}
      >
        <Settings2 size={14} aria-hidden />
        Profiles
      </Link>
    </nav>
  );
}

function TaskTree({
  data,
  query,
  basePath,
}: {
  data: ReadyData;
  query: KFactoryViewerQuery;
  basePath: string;
}) {
  const items: TaskTreeLinkItem[] = data.tasks.map(item => {
    const active = query.task === item.id;
    return {
      id: item.id,
      title: item.title,
      href: taskHref(query, item.id, undefined, basePath),
      active: active && !query.milestone,
      defaultOpen: active || data.tasks.length <= 4,
      progress: item.progress,
      milestones: item.milestones.map(milestone => ({
        id: milestone.id,
        title: milestone.title,
        href: taskHref(query, item.id, milestone.id, basePath),
        active: active && query.milestone === milestone.id,
        progress: milestone.progress,
      })),
    };
  });
  return (
    <nav
      aria-label="Task explorer"
      className="min-h-0 min-w-0 overflow-y-auto border-b bg-surface-inset p-3 md:border-r md:border-b-0"
    >
      <TaskNavigation key={query.task} initiallyOpen={!query.task}>
        <TaskTreeLinks items={items} />
      </TaskNavigation>
    </nav>
  );
}

function ProfileTree({
  configurations,
  configuration,
  query,
  basePath,
}: {
  configurations: ReadyData['configurations'];
  configuration: ReadyData['configuration'];
  query: KFactoryViewerQuery;
  basePath: string;
}) {
  return (
    <nav
      aria-label="Profile explorer"
      className="min-h-0 min-w-0 overflow-y-auto border-b bg-surface-inset p-3 md:border-r md:border-b-0"
    >
      <TaskNavigation key="profiles" initiallyOpen label="Browse profiles">
        <ul className="max-h-56 space-y-1 overflow-y-auto py-2 md:max-h-none md:overflow-visible">
          {configurations.map(item => {
            const active =
              configuration.kind === 'ready' && configuration.configuration.id === item.id;
            return (
              <li key={item.id}>
                <Link
                  prefetch={false}
                  className={treeLink}
                  href={configurationHref(query, item.id, undefined, basePath)}
                  aria-current={active ? 'page' : undefined}
                  title={item.id}
                >
                  <Settings2 size={15} aria-hidden className="shrink-0" />
                  <span className="truncate font-medium">Profile {item.id.slice(0, 8)}</span>
                  <span className="ml-auto shrink-0 text-xs text-muted-foreground">
                    v{item.version}
                  </span>
                </Link>
              </li>
            );
          })}
          {configurations.length === 0 ? (
            <li className="px-2 py-2 text-sm text-muted-foreground">No profiles yet.</li>
          ) : null}
        </ul>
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
  return (
    <div className="flex h-[calc(100dvh-3.5rem)] w-full min-w-0 flex-col overflow-hidden">
      <SetPageTitle title="KFactory">
        <ViewerSectionTabs profiles={profiles} query={query} basePath={basePath} />
      </SetPageTitle>
      <SetPageActions>
        <ViewerRefreshButton />
      </SetPageActions>
      {data.status === 'error' ? (
        <div className="space-y-4 p-4 md:p-6">
          <Notice tone="unavailable">
            KFactory couldn't load this view. Refresh to try again.
          </Notice>
        </div>
      ) : data.status === 'unavailable' ? (
        <div className="space-y-4 p-4 md:p-6">
          <Notice tone="unavailable">
            KFactory is temporarily unavailable. Try again in a moment.
          </Notice>
        </div>
      ) : (
        <div className="grid min-h-0 min-w-0 flex-1 grid-rows-[auto_minmax(0,1fr)] overflow-hidden md:grid-cols-[minmax(13rem,23%)_minmax(0,1fr)] md:grid-rows-1">
          {profiles ? (
            <ProfileTree
              configurations={data.configurations}
              configuration={data.configuration}
              query={query}
              basePath={basePath}
            />
          ) : (
            <TaskTree data={data} query={query} basePath={basePath} />
          )}
          <div className="flex min-h-0 min-w-0 flex-col overflow-hidden">
            {profiles ? (
              <div className="min-h-0 flex-1 overflow-y-auto p-4 md:p-6">
                <ConfigurationSection
                  tasks={data.tasks}
                  configuration={data.configuration}
                  query={query}
                  basePath={basePath}
                />
              </div>
            ) : data.task.kind === 'stale' ? (
              <div className="min-h-0 flex-1 overflow-y-auto p-4 md:p-6">
                <Notice>
                  The selected plan is not available.{' '}
                  <ViewerLink href={basePath}>Clear plan selection</ViewerLink>
                </Notice>
              </div>
            ) : data.task.kind === 'ready' ? (
              <TaskSection task={data.task} query={query} basePath={basePath} />
            ) : (
              <div className="min-h-0 flex-1 overflow-y-auto p-4 md:p-6">
                <Notice tone="empty">
                  {data.tasks.length
                    ? 'Choose a task or milestone.'
                    : 'No KFactory plans yet. Create a task through the KFactory API to get started.'}
                </Notice>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
