import { PageLayout } from '@/components/PageLayout';
import { buttonVariants } from '@/components/ui/button-variants';
import { ConfigurationSection } from './viewer-configuration';
import type { KFactoryViewerData } from './viewer-data';
import { TaskSection } from './viewer-task';
import { Notice } from './viewer-ui';
import { refreshHref, type KFactoryViewerQuery } from './viewer-query';

export function KFactoryViewer({
  data,
  query,
}: {
  data: KFactoryViewerData;
  query: KFactoryViewerQuery;
}) {
  return (
    <PageLayout
      title="KFactory"
      subtitle="Read-only view of saved KFactory planning work."
      headerActions={
        <a href={refreshHref(query)} className={buttonVariants({ variant: 'outline', size: 'sm' })}>
          Refresh
        </a>
      }
    >
      {data.status === 'unavailable' ? (
        <div className="rounded-xl border border-border bg-card p-6">
          <Notice tone="unavailable">
            KFactory is temporarily unavailable. Try again in a moment.
          </Notice>
        </div>
      ) : (
        <>
          <ConfigurationSection
            configurations={data.configurations}
            tasks={data.tasks}
            configuration={data.configuration}
            query={query}
          />
          <TaskSection tasks={data.tasks} task={data.task} query={query} />
        </>
      )}
    </PageLayout>
  );
}
