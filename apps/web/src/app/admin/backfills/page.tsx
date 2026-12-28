import { BreadcrumbItem, BreadcrumbPage } from '@/components/ui/breadcrumb';
import { Card } from '@/components/ui/card';
import { BACKFILL_JOBS } from '@/lib/backfills/manifest';
import AdminPage from '../components/AdminPage';
import { BackfillRow } from './BackfillRow';

const breadcrumbs = (
  <>
    <BreadcrumbItem>
      <BreadcrumbPage>Backfills</BreadcrumbPage>
    </BreadcrumbItem>
  </>
);

export default function BackfillsPage() {
  return (
    <AdminPage breadcrumbs={breadcrumbs}>
      <div className="w-full min-w-0 space-y-3">
        <p className="text-muted-foreground text-sm">
          Backfills run automatically on a schedule. Run a batch now to process up to 50,000 users.
        </p>
        <Card className="@container divide-y">
          {BACKFILL_JOBS.map(job => (
            <BackfillRow key={job} job={job} />
          ))}
        </Card>
      </div>
    </AdminPage>
  );
}
